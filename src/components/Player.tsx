import type Hls from "hls.js";
import type shaka from "shaka-player";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useSlidingIndicators } from "../lib/useSlidingIndicator";
import { useModalFocusTrap } from "../lib/useModalFocusTrap";
import { fmtTime } from "../lib/format";
import { browserSaysOffline, checkReachable, waitForReachable } from "../lib/connectivity";
import { useOnlineStatus } from "../lib/online";
import { ENHANCE_MODES } from "../lib/enhance";
import { useEnhance } from "./player/useEnhance";
import { usePlayerShortcuts } from "./player/shortcuts";
import { useMediaSession } from "./player/useMediaSession";
import { useTrickplay } from "./player/useTrickplay";
import { useSubtitles } from "./player/useSubtitles";
import { useStreamEngine } from "./player/useStreamEngine";
import { useFullscreen, useIdleChrome, usePip } from "./player/useChrome";
import { fetchSkipSegments, mergeSkipRanges, type SkipSegments } from "../lib/skipSegments";
import { chapterTicks, chapterTitleAt, preferFileSkip, skipFromChapters, type Chapter } from "../lib/chapters";
import { TranscriptSheet } from "./TranscriptSheet";
import { WindowButtons } from "./TitleBar";
import { keepSleepTimer, keptSleepTimer } from "../lib/sleepTimer";
import { hasAudioFx, loadAudioFx, releaseAudioFx, resumeAudioFx, saveAudioFx, setAudioFx, type AudioFx } from "../lib/audioFx";
import { createHoverStore, createPlayhead, Scrubber, TimeReadout, usePlayhead } from "./Playhead";
import {
  UP_NEXT_AT,
  inUpNextWindow,
  loadSessionMute,
  loadingStage,
  nextSpeed,
  pickNextServer,
  saveSessionMute,
  scrubPoint,
  showsSpinner,
  upNextVisible,
  wheelVolumeSteps,
  type WheelState,
} from "../lib/playerControls";
import { DashCueCollector } from "../lib/dashCues";
import { playbackLogLine } from "../lib/playbackWatch";
import { logPlayback } from "../lib/startup";
import { langBase } from "../lib/subtitles";
import { type Audio, useSettings } from "../lib/settings";
import { isBelowHd } from "../sources/hd";
import { isUrlTokenExpired } from "../sources/native";
import type { StreamCandidate } from "../sources/types";
import type { SourceSession } from "../sources/session";
import { getDetail, peekDetail } from "../lib/catalog";
import type { Media, MediaDetail } from "../lib/types";
import { normalizeVideoResolution } from "../lib/downloadRank";
import { AudioToggle } from "./AudioToggle";
import { Icon } from "./Icon";
import { loadShowQuality, saveShowQuality } from "../lib/showQuality";
import { loadShowSpeed, saveShowSpeed, showKeyFor } from "../lib/showSpeed";
import { SubtitleOverlay } from "./SubtitleOverlay";
import { SubtitleSheet } from "./SubtitleSheet";
import { EMBED_HELP_MS, MAX_VOL, SLOW_MS, SPEEDS, TIME_LEFT_KEY, bufferedAhead, candKey, revealIn, readEmbedMessage, volMeter, withStart, type Sheet, type EpisodeNav, type PlayerMedia, type SleepTimer, type VideoFit } from "./player/shared";
import { EpisodeSheet, ServerSheet, UpNext, CaughtUpCard, StillWatchingCard, FinaleCard } from "./player/sheets";
import { QuickMenu, type QuickKind } from "./player/QuickMenu";
import { useDownloadPace } from "../lib/downloadPace";
import { useNextTitle } from "../lib/franchise";
import { autoStreak, autoplayHeld, noteAutoAdvance, noteUserInput } from "../lib/stillWatching";
import { AudioPanel, CastPanel, FailureCard, OfflineCard, PicturePanel, ShortcutsDialog } from "./player/panels";
import { Ambilight } from "./player/Ambilight";

export type { EpisodeNav };

interface Props {
  /** The shared source session: the one list of servers, and where playback results are reported. */
  session: SourceSession;
  /** candKey of the stream to start from (the session's pick when omitted). */
  initialSource?: string;
  title: string;
  subtitle?: string;
  startAt?: number;
  onProgress?: (pos: number, dur: number) => void;
  onEnded?: () => void;
  onNext?: () => void;
  autoNext?: boolean;
  onBack: () => void;
  /** Open the title info page directly from the player. */
  onInfo?: () => void;
  /** Re-run the source search when every candidate has died. */
  onRetry?: () => void;
  nextLabel?: string;
  audio?: Audio;
  onAudio?: (a: Audio) => void;
  originalLanguage?: string;
  episodes?: EpisodeNav;
  season?: number;
  episode?: number;
  media?: PlayerMedia;
  nextAiring?: import("../lib/types").Media["nextAiring"];
  ongoing?: boolean;
  /** Full catalog entry: its film series and recommendations feed the closing card. */
  detail?: MediaDetail;
  onOpenTitle?: (m: Media) => void;
}


/** Longest the player waits on "offline" while the OS still reports a network (see holdForConnection). */
const OFFLINE_HOLD_MAX_MS = 45_000;

export function Player({ session, initialSource, title, subtitle, startAt, onProgress, onEnded, onNext, autoNext, nextLabel, onBack, onInfo, onRetry, audio, onAudio, originalLanguage, episodes, media, season, episode, nextAiring, ongoing, detail, onOpenTitle }: Props) {
  const wrap = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  // The side sheet's tabs and every segmented picker inside it (subtitle sheet included) glide.
  const sheetInd = useSlidingIndicators<HTMLElement>(".ps-tabs, .seg3");
  const playerSettings = useSettings();
  const cinemaGlow = !!playerSettings.cinemaGlow;
  const autoSkipIntro = !!playerSettings.autoSkipIntro;
  const canvas = useRef<HTMLCanvasElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  /** The HLS stream's first presentation timestamp (s), for aligning side-loaded subtitle segments. */
  const initPtsRef = useRef<number | null>(null);
  /** Night mode / dialogue boost (lib/audioFx), remembered across sessions. */
  const [audioFx, setAudioFxState] = useState<AudioFx>(() => loadAudioFx());
  /**
   * Local files with several audio tracks: WebView2 can't switch them (no audioTracks API), so the
   * chosen track is prepared as its own file. `localAudioMode` marks that the list is ours.
   */
  const localAudioRef = useRef<number | null>(null);
  const localAudioModeRef = useRef(false);
  /** DASH: Shaka's cues for the selected text track are collected here and shown by our renderer. */
  const dashCollectorRef = useRef<DashCueCollector | null>(null);
  const dashSubIdRef = useRef<string | null>(null);
  const shakaRef = useRef<shaka.Player | null>(null);
  const dashHeightsRef = useRef<number[]>([]);
  const resumeAt = useRef(startAt ?? 0);
  /** Where the viewer asked to go, until the stream is there: a converted file takes a moment. */
  const pendingSeekRef = useRef<number | null>(null);
  // One list of servers, owned by the session and shared with the screens before this one.
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const candidates = snap.candidates;
  /** A server being checked because the viewer picked it. */
  const [checking, setChecking] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string>(
    () => initialSource ?? (snap.pick ? candKey(snap.pick) : candidates[0] ? candKey(candidates[0]) : ""),
  );
  const [retrySeq, setRetrySeq] = useState(0);
  /** Which <video> element this is: raised to replace one that froze. */
  const [videoGen, setVideoGen] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [hasStarted, setHasStarted] = useState(false);
  const [liveStreamId, setLiveStreamId] = useState<string | null>(null);
  // The playhead is a store, not state: see components/Playhead.tsx.
  const playhead = useMemo(() => createPlayhead(), []);
  const setTime = playhead.set;
  const [dur, setDur] = useState(0);
  /** Full media duration known from ffprobe for live-growing local HLS transmuxes. */
  const knownDurationRef = useRef(0);
  const mediaOffsetRef = useRef(0);
  const [mediaOffsetSec, setMediaOffsetSec] = useState(0);
  const setBuffered = playhead.setBuffered;
  // Never start nearly silent: a saved volume under 15% (or an unreadable one) resets to 100%,
  // preventing accidental trackpad wheel drains from keeping every future launch quiet.
  const [vol, setVol] = useState(() => {
    let v = NaN;
    try {
      v = Number(localStorage.getItem("abx.vol"));
    } catch {
      /* storage blocked */
    }
    return Number.isFinite(v) && v >= 0.15 ? Math.min(MAX_VOL, v) : 1;
  });
  // Muting carries over to the next episode (the player is rebuilt for each), not to the next launch.
  const [muted, setMuted] = useState(loadSessionMute);
  const volRef = useRef(vol);
  volRef.current = vol;
  /** The last volume you could hear, for unmuting a slider that was dragged to zero. */
  const lastAudibleVolRef = useRef(vol > 0.001 ? vol : 1);
  const wheelRef = useRef<WheelState>({ acc: 0, at: 0 });
  // Speed carries over between episodes of the same show, never to other shows or films.
  const showKey = showKeyFor(media, episode);
  const [speed, setSpeed] = useState(() => loadShowSpeed(showKey));
  const speedRef = useRef(speed);
  speedRef.current = speed;
  useEffect(() => {
    // Only write when the viewer changed it, so opening an episode never rewrites the entry.
    if (speed !== loadShowSpeed(showKey)) saveShowSpeed(showKey, speed);
  }, [speed, showKey]);
  /** The picture size picked for this show (or, for a film, since it opened): every server starts at it. */
  const [rememberedHeight] = useState(() => loadShowQuality(showKey));
  const pinnedHeightRef = useRef(rememberedHeight);
  const [waiting, setWaiting] = useState(true);
  /** The stream died and the session is looking for another one. */
  const [recovering, setRecovering] = useState(false);
  /** Every server failed: what went wrong, shown with the ways out. */
  const [fatal, setFatal] = useState<{ why: string; server?: string } | null>(null);
  /** The viewer's own connection dropped: the server is kept, and playback resumes when it's back. */
  const [offline, setOffline] = useState(false);
  /** The video reached its end (Up next stays up then, with autoplay off). */
  const [ended, setEnded] = useState(false);
  const [preparingLocal, setPreparingLocal] = useState(false);
  const [localPreparePct, setLocalPreparePct] = useState<number | null>(null);
  const [preparingTorrent, setPreparingTorrent] = useState(false);
  const activeTorrentIdRef = useRef<number | null>(null);
  const stopActiveTorrent = useCallback(() => {
    const id = activeTorrentIdRef.current;
    if (id == null) return;
    activeTorrentIdRef.current = null;
    if (isTauri()) {
      void invoke("torrent_stop", { id }).catch(() => {});
    }
  }, []);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  /** Small menu above the control bar (player/QuickMenu.tsx). The side panel replaces it. */
  const [quick, setQuick] = useState<QuickKind | null>(null);
  const quickBtn = useRef<HTMLElement | null>(null);
  const closeQuick = useCallback((restoreFocus = false) => {
    setQuick(null);
    if (restoreFocus) quickBtn.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (sheet) setQuick(null);
  }, [sheet]);
  // Shortcuts open a sheet straight onto a tab that may sit past the edge of the tab strip.
  useEffect(() => {
    if (!sheet) return;
    const id = requestAnimationFrame(() => {
      const tab = document.querySelector<HTMLElement>(".psheet .ps-tabs .on");
      revealIn(tab?.closest<HTMLElement>(".ps-tabs") ?? null, tab);
    });
    return () => cancelAnimationFrame(id);
  }, [sheet]);
  const [videoFit, setVideoFit] = useState<VideoFit>("contain");
  const [sleepTimer, setSleepTimer] = useState<SleepTimer>(() => {
    const at = keptSleepTimer();
    return at == null ? null : { kind: "at", endsAt: at };
  });
  /** "After this episode" just stopped here: the next one is offered, not counted down to. */
  const [sleptHere, setSleptHere] = useState(false);
  const sleepTimerRef = useRef<SleepTimer>(null);
  sleepTimerRef.current = sleepTimer;
  const [, setSleepTick] = useState(0);
  const [castDetail, setCastDetail] = useState<MediaDetail | null>(() => (media?.key ? peekDetail(media.key) ?? null : null));
  const [castLoading, setCastLoading] = useState(false);
  /**
   * One toast at a time. A new message while one is up swaps the text in place (keeping its id, so
   * it doesn't re-enter on every wheel notch); `out` plays the exit before it unmounts. Keyed on the
   * text it used to re-run nothing when the same message came twice, and went silent.
   */
  // `meter`: a continuous setting (volume, speed) shows its level as a bar; `mark` notches a reference point.
  const [toast, setToast] = useState<{ msg: string; id: number; out: boolean; meter?: { v: number; mark?: number } } | null>(null);
  const [levels, setLevels] = useState<{ height: number; width?: number }[]>([]);
  const [level, setLevel] = useState(-1);
  const [activeLevel, setActiveLevel] = useState(-1);
  const [videoHeight, setVideoHeight] = useState<number | undefined>(undefined);
  // The seek-bar hover point is a store too (components/Playhead.tsx): only the scrubber follows it.
  const hoverStore = useMemo(() => createHoverStore(), []);
  /** The ±seconds badge that appears on the side you skipped towards; repeated presses add up. */
  // `again`: this press added to a running seek (+10s → +20s), so the disc re-pops instead of re-entering.
  const [bump, setBump] = useState<{ total: number; n: number; again?: boolean } | null>(null);
  const bumpTimer = useRef<number>();
  const [timeLeft, setTimeLeft] = useState(() => localStorage.getItem(TIME_LEFT_KEY) === "1");
  const [keysOpen, setKeysOpen] = useState(false);
  const pkeysRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(keysOpen, pkeysRef);

  const idx = useMemo(() => candidates.findIndex((c) => candKey(c) === activeId), [candidates, activeId]);
  const cur = idx >= 0 ? candidates[idx] : undefined;
  const isEmbed = cur?.kind === "embed";
  const activeKey = cur ? candKey(cur) : activeId;

  useEffect(() => {
    if (isEmbed) setQuick(null);
  }, [isEmbed]);

  useEffect(() => {
    if (cur && candKey(cur) !== activeId) {
      setActiveId(candKey(cur));
    }
  }, [cur, activeId]);

  // Watch keeps appending late backup servers to `candidates`; read them through refs so a
  // new backup never re-runs the attach effect (which would restart the stream).
  const candsRef = useRef(candidates);
  candsRef.current = candidates;
  const curRef = useRef(cur);
  curRef.current = cur;
  const activeIdRef = useRef(activeKey);
  activeIdRef.current = activeKey;
  const videoHeightRef = useRef<number | undefined>(undefined);
  videoHeightRef.current = videoHeight;
  const attachStartRef = useRef<number>(performance.now());

  const toastTimer = useRef<number>();
  const mountedRef = useRef(true);
  const verifyCtlRef = useRef<AbortController | null>(null);
  const verifyGenRef = useRef(0);
  const refreshCtlRef = useRef<AbortController | null>(null);
  const activeSessionRef = useRef(0);
  const failedSessionRef = useRef(-1);
  const flash = (msg: string, meter?: { v: number; mark?: number }) => {
    if (!mountedRef.current) return;
    setToast((prev) => ({ msg, meter, id: prev && !prev.out ? prev.id : (prev?.id ?? 0) + 1, out: false }));
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => {
      setToast((prev) => (prev ? { ...prev, out: true } : prev));
      toastTimer.current = window.setTimeout(() => setToast(null), 220);
    }, 2400);
  };
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      verifyCtlRef.current?.abort();
      verifyCtlRef.current = null;
      refreshCtlRef.current?.abort();
      refreshCtlRef.current = null;
      clearTimeout(toastTimer.current);
      clearTimeout(bumpTimer.current);
    };
  }, []);

  /* ---------------------------------------------------------------- playhead */

  /** Last position an embed reported, since we can't read its <video>. */
  const embedPos = useRef({ time: 0, duration: 0 });
  const [embedClock, setEmbedClock] = useState({ time: 0, duration: 0 });
  const position = () => {
    const v = video.current;
    if (curRef.current?.kind === "embed") return embedPos.current;
    const off = mediaOffsetRef.current;
    const rawDur = v?.duration ?? 0;
    const mediaDur = Number.isFinite(rawDur) && rawDur > 0 ? off + rawDur : 0;
    const duration = Math.max(mediaDur, knownDurationRef.current);
    return { time: pendingSeekRef.current ?? off + (v?.currentTime ?? 0), duration };
  };
  /** Save the playhead now (before switching source or audio) so the next stream resumes there. */
  const saveNow = () => {
    const p = position();
    if (p.time > 1) resumeAt.current = p.time;
    if (p.duration) onProgress?.(p.time, p.duration);
  };
  const saveNowRef = useRef(saveNow);
  saveNowRef.current = saveNow;

  /* --------------------------------------------------------------- failover */

  const started = useRef(false);
  const stallTimer = useRef<number>();
  const clearStall = useCallback(() => clearTimeout(stallTimer.current), []);
  const reported = useRef(new Set<string>());
  const localRetriesRef = useRef(0);
  const forceLocalRemuxRef = useRef(false);
  const carryPausedRef = useRef(false);
  const intentionallyPausedRef = useRef(false);
  useEffect(() => {
    localRetriesRef.current = 0;
    forceLocalRemuxRef.current = false;
  }, [cur?.localPath]);

  /** Back online: replay the same stream from where it stopped (a fresh attach, same server). */
  const resumeAfterReconnect = useCallback(() => {
    if (!mountedRef.current) return;
    verifyCtlRef.current?.abort();
    verifyCtlRef.current = null;
    ++verifyGenRef.current;
    clearStall();
    activeSessionRef.current += 1;
    started.current = false;
    setOffline(false);
    setHasStarted(false);
    setFatal(null);
    setRecovering(false);
    setWaiting(true);
    setRetrySeq((n) => n + 1);
    flash(`Back online · resuming${resumeAt.current > 5 ? ` at ${fmtTime(resumeAt.current)}` : ""}`);
  }, [clearStall]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Wait for the connection without touching the server list, then pick up at the same spot.
   * With the network adapter down that wait has no limit. With it up, "unreachable" only means
   * the probe hosts didn't answer, which a network that blocks them could fake: after
   * OFFLINE_HOLD_MAX_MS `giveUp` runs and the ordinary failover takes over.
   */
  const holdForConnection = useCallback(
    (ctl: AbortController, gen: number, giveUp: () => void) => {
      setRecovering(false);
      setWaiting(false);
      setOffline(true);
      const stale = () => !mountedRef.current || ctl.signal.aborted || gen !== verifyGenRef.current;
      const wait = new AbortController();
      const stop = () => wait.abort();
      ctl.signal.addEventListener("abort", stop);
      const heldAt = performance.now();
      const limit = window.setInterval(() => {
        if (stale()) return window.clearInterval(limit);
        if (browserSaysOffline() || performance.now() - heldAt < OFFLINE_HOLD_MAX_MS) return;
        window.clearInterval(limit);
        wait.abort();
        setOffline(false);
        setRecovering(true);
        setWaiting(true);
        giveUp();
      }, 1000);
      void waitForReachable(wait.signal).then((back) => {
        window.clearInterval(limit);
        ctl.signal.removeEventListener("abort", stop);
        if (!back || stale()) return;
        resumeAfterReconnect();
      });
    },
    [resumeAfterReconnect],
  );

  // The current stream died: tell the session, and play whatever it hands back at the same spot.
  // Unless the viewer's own connection is what died: then nothing is blamed, and nothing is switched.
  const failover = useCallback((why: string, forSession?: number, detail?: string) => {
    if (!mountedRef.current) return;
    if (forSession != null && forSession !== activeSessionRef.current) return;
    if (failedSessionRef.current === activeSessionRef.current) return;
    failedSessionRef.current = activeSessionRef.current;

    const el = video.current;
    const hls = hlsRef.current;
    logPlayback(
      playbackLogLine("failed", curRef.current, {
        why,
        detail,
        started: started.current,
        width: el?.videoWidth,
        height: el?.videoHeight,
        readyState: el?.readyState,
        codec: hls?.levels[hls.currentLevel]?.videoCodec,
        afterMs: performance.now() - attachStartRef.current,
      }),
    );

    clearStall();
    saveNowRef.current();
    // Paused while its stream died: whatever takes over waits for the viewer too.
    const wasPaused = keepPausedRef.current || intentionallyPausedRef.current || (!!el && started.current && el.paused && !el.ended);
    keepPausedRef.current = wasPaused;
    setPlaying(false);
    setHasStarted(false);
    started.current = false;
    setLiveStreamId(null);

    const deadId = activeIdRef.current;
    verifyCtlRef.current?.abort();
    refreshCtlRef.current?.abort();
    refreshCtlRef.current = null;
    setChecking(null);

    if (curRef.current?.localPath) {
      if (localRetriesRef.current < 2) {
        localRetriesRef.current += 1;
        if (localRetriesRef.current === 2) forceLocalRemuxRef.current = true;
        const v = video.current;
        if (v && v.currentTime > 1) resumeAt.current = mediaOffsetRef.current + v.currentTime;
        activeSessionRef.current += 1;
        setFatal(null);
        setRecovering(true);
        setWaiting(true);
        setRetrySeq((n) => n + 1);
        flash(localRetriesRef.current === 2 ? "Re-preparing this download…" : "Reloading this download…");
        return;
      }
      setRecovering(false);
      setWaiting(false);
      setFatal({ why, server: curRef.current.providerName });
      return;
    }

    const ctl = new AbortController();
    verifyCtlRef.current = ctl;
    const gen = ++verifyGenRef.current;
    const stale = () => !mountedRef.current || ctl.signal.aborted || gen !== verifyGenRef.current;
    setWaiting(true);
    setRecovering(true);
    setFatal(null);
    const deadName = curRef.current?.providerName;

    const blameAndSwitch = () => {
      reported.current.delete(deadId);
      session.report(deadId, false, { error: why || "won't play" });
      const backupReady = session.getSnapshot().candidates.some((c) => candKey(c) !== deadId && c.probe?.ok && c.kind !== "embed");
      if (!backupReady) flash(`Checking backup servers (${why})…`);
      // A rejected search counts as "nothing found": it must not leave the spinner up for good.
      void session.failover(deadId, ctl.signal).catch(() => null).then((next) => {
        if (stale()) return;
        if (verifyCtlRef.current === ctl) verifyCtlRef.current = null;
        setRecovering(false);
        if (next) {
          const nextId = candKey(next);
          activeIdRef.current = nextId;
          carryPausedRef.current = wasPaused;
          setActiveId(nextId);
          flash(`Switched to ${next.providerName} (${why})`);
          return;
        }
        // Nothing else would play: say so on screen with the ways out, instead of a toast that
        // fades and leaves a black screen behind it.
        setWaiting(false);
        setFatal({ why, server: deadName });
      });
    };
    void checkReachable().then((reachable) => {
      if (stale()) return;
      if (reachable) blameAndSwitch();
      else holdForConnection(ctl, gen, blameAndSwitch);
    });
  }, [clearStall, session, holdForConnection]); // eslint-disable-line react-hooks/exhaustive-deps

  // The OS reports the network gone or back. Playback carries on from the buffer meanwhile; if it
  // is already starved, hand over now instead of after the stall watchdog's 15 s.
  const online = useOnlineStatus();
  const wasOnline = useRef(online);
  useEffect(() => {
    if (wasOnline.current === online) return;
    wasOnline.current = online;
    if (online) return;
    if (curRef.current?.localPath) return;
    const v = video.current;
    const starved = !!v && started.current && !v.paused && v.readyState < 3;
    if (starved) failover("connection lost", activeSessionRef.current);
    else if (started.current) flash("You're offline · playing what's already buffered");
  }, [online, failover]); // eslint-disable-line react-hooks/exhaustive-deps

  // First frame from a source is the proof it plays: the session marks it ready and learns from it.
  const onPlaying = useCallback(() => {
    const c = curRef.current;
    if (!c) return;
    const key = candKey(c);
    setLiveStreamId(key);
    setFatal(null);
    if (reported.current.has(key)) return;
    reported.current.add(key);
    // A web player can't be asked about its picture: all we know is that its page loaded.
    if (c.kind === "embed") logPlayback(playbackLogLine("playing", c, { afterMs: performance.now() - attachStartRef.current }));
    session.report(key, true, {
      latencyMs: Math.max(1, Math.round(performance.now() - attachStartRef.current)),
      // By width too: a widescreen 1920×800 film is 1080p, not "800p".
      quality: normalizeVideoResolution(video.current?.videoWidth, video.current?.videoHeight || videoHeightRef.current),
      // With several versions, this may be a lower one it only started on.
      onlySize:
        c.kind !== "embed" &&
        !!video.current?.videoWidth &&
        // A playlist the browser plays by itself doesn't say how many it has.
        (hlsRef.current ? hlsRef.current.levels.length === 1 : shakaRef.current ? dashHeightsRef.current.length === 1 : c.kind === "file"),
      // The element's own length is the strongest evidence of which title is really playing.
      durationSec: video.current?.duration,
    });
  }, [session]);

  // Subtitles (player/useSubtitles.ts), lifted as one block so its hooks keep their order.
  const {
    activeCurUrlRef,
    activePrimaryCues,
    activeSecondaryCues,
    addSubtitleFiles,
    attachIdentityRef,
    audioTracks,
    canSaveSidecar,
    chooseSecondary,
    chooseSub,
    dragDepthRef,
    dragOverSub,
    epNumber,
    epSeason,
    evaluateCuesRef,
    keepPausedRef,
    lastActiveSubRef,
    loadOnlineResult,
    loadedOnlineMap,
    loadingOnlineId,
    manualAudio,
    nudge,
    nudgeSecondary,
    offset,
    offsetRef,
    onlineError,
    onlineLoading,
    onlineResults,
    onlineSearched,
    patchPref,
    patchTrackData,
    pref,
    resetOffset,
    resetSecondaryOffset,
    saveSidecar,
    savedTrackIds,
    savingTrackId,
    searchOnline,
    secOffset,
    secondarySub,
    secondarySubRef,
    selectedAudioTrack,
    selectedSub,
    selectedSubRef,
    setAudioTracks,
    setDragOverSub,
    setHlsReady,
    setHlsSubs,
    setNativeSubs,
    setSelectedAudioTrack,
    streamIdentityRef,
    subTracks,
    timingShiftUnsupported,
    toggleSub,
    trackData,
    cycleSub,
  } = useSubtitles({ media, flash, cur, mountedRef, isEmbed, title, originalLanguage, video, hlsRef, curRef, playing, episodes, dashSubIdRef, audio, shakaRef, season, initPtsRef, episode, dashCollectorRef, activeKey, mediaOffsetRef, videoGen });

  useDownloadPace({ video, embed: isEmbed, local: !!cur?.localPath, bufferEnd: bufferedAhead });
  // Scrub previews (player/useTrickplay.ts).
  const thumb = useTrickplay({ video, curRef, hoverStore, sourceUrl: cur?.url, retrySeq, isEmbed, localPath: cur?.localPath });

  // Sound effects and >100% pre-amp boost belong to the <video> element. It is kept from one server to
  // the next, and must stay connected then: cut off, it shows a still picture (lib/audioFx).
  // Only an element that is really gone (a web player or a rebuild took its place) is released.
  useEffect(() => {
    const v = video.current;
    if (!v || isEmbed) return;
    const boost = muted ? 1 : Math.max(1, vol);
    if (audioFx.night || audioFx.dialogue || boost > 1.001 || hasAudioFx(v)) {
      setAudioFx(v, { ...audioFx, boost });
    }
  }, [audioFx, muted, vol, isEmbed, cur?.url, retrySeq, videoGen]);
  useEffect(() => {
    const v = video.current;
    return () => {
      if (v && video.current !== v) releaseAudioFx(v);
    };
  }, [isEmbed, videoGen]);

  const dropSoundEffects = () => {
    const v = video.current;
    if (!v || !hasAudioFx(v)) return false;
    // Night mode and dialogue boost come back next time: the saved choice isn't touched.
    setAudioFxState({ night: false, dialogue: false });
    volRef.current = Math.min(1, volRef.current);
    setVol(volRef.current);
    return true;
  };

  // Stream engine (player/useStreamEngine.ts): attach, audio tracks, watchdog. One block, same hook order.
  const { armStall, chooseAudioTrack, onVideoError, clearIntentionalPause, holdStart, seekConverted, resumeCutConversion } = useStreamEngine({
    activeCurUrlRef,
    activeSessionRef,
    activeTorrentIdRef,
    attachIdentityRef,
    attachStartRef,
    audio,
    audioTracks,
    carryPausedRef,
    clearStall,
    cur,
    curRef,
    dashCollectorRef,
    dashHeightsRef,
    dashSubIdRef,
    dropSoundEffects,
    embedPos,
    evaluateCuesRef,
    failover,
    flash,
    forceLocalRemuxRef,
    hlsRef,
    initPtsRef,
    intentionallyPausedRef,
    keepPausedRef,
    knownDurationRef,
    localAudioModeRef,
    localAudioRef,
    manualAudio,
    mediaOffsetRef,
    mountedRef,
    originalLanguage,
    patchTrackData,
    pendingSeekRef,
    pinnedHeightRef,
    preparingLocal,
    preparingTorrent,
    refreshCtlRef,
    resumeAt,
    retrySeq,
    saveNowRef,
    secondarySubRef,
    selectedAudioTrack,
    selectedSubRef,
    session,
    setActiveLevel,
    setAudioTracks,
    setDur,
    setEmbedClock,
    setEnded,
    setFatal,
    setHasStarted,
    setHlsReady,
    setHlsSubs,
    setLevel,
    setLevels,
    setLiveStreamId,
    setMediaOffsetSec,
    setNativeSubs,
    setPlaying,
    setPreparingLocal,
    setLocalPreparePct,
    setPreparingTorrent,
    setRecovering,
    setRetrySeq,
    setSelectedAudioTrack,
    setTime,
    setVideoGen,
    setVideoHeight,
    setWaiting,
    shakaRef,
    stallTimer,
    started,
    stopActiveTorrent,
    streamIdentityRef,
    video,
    videoGen,
  });

  /* ------------------------------------------------------------------ embeds */

  // Built once per source so later playhead updates don't reload the iframe.
  const embedSrc = useMemo(
    () => (cur?.kind === "embed" ? withStart(cur.url, cur.startParam, resumeAt.current) : ""),
    [cur?.url, cur?.kind, cur?.startParam, retrySeq], // eslint-disable-line react-hooks/exhaustive-deps
  );

  // Embeds can't be watched directly, but most post their playhead to the parent window.
  useEffect(() => {
    if (!isEmbed) return;
    const onMsg = (e: MessageEvent) => {
      const m = readEmbedMessage(e.data);
      if (!m) return;
      if (m.time != null && m.duration) {
        embedPos.current = { time: m.time, duration: m.duration };
        setEmbedClock(embedPos.current);
        if (m.time > 0) {
          setWaiting(false);
          started.current = true;
          setHasStarted(true);
          setPlaying(true);
          onPlaying();
        }
      }
      if (m.ended) {
        const p = embedPos.current;
        if (p.duration) onProgress?.(p.duration, p.duration);
        setEnded(true);
        if (sleepTimerRef.current?.kind === "episode") {
          setSleepTimer(null);
          setSleptHere(true);
          flash("Sleep timer — stopped after episode");
          return;
        }
        // "Keep watching" means stay, here as for our own video.
        finishEpisodeRef.current();
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [isEmbed, cur?.url, onProgress, onEnded, onPlaying]);

  /* ------------------------------------------------------------ enhancement */

  const { enhance, pickEnhance, profile: enhProfile, setProfile: setEnhProfile, strain: enhStrain, retryEnhance, enhancing, enhError, enhStats, compareAt, setCompareAt, comparing, onCompareDrag, vivid, setVivid } = useEnhance({
    video,
    canvas,
    sourceUrl: cur?.url,
    videoGen,
    isEmbed,
    preparingLocal,
    statsActive: sheet === "picture",
    flash,
  });
  const toggleAudioFx = (k: keyof AudioFx) => {
    // Worked out here, not inside the state updater: updaters must be pure (StrictMode runs them
    // twice, which rebuilt the audio graph and fired the toast twice).
    const next = { ...audioFx, [k]: !audioFx[k] };
    setAudioFxState(next);
    saveAudioFx(next);
    const v = video.current;
    const boost = muted ? 1 : Math.max(1, volRef.current);
    // Applied inside the click (a user gesture), so a new AudioContext starts running.
    if (v && !isEmbed && !setAudioFx(v, { ...next, boost })) flash("Sound effects aren't available in this player");
  };

  /* ------------------------------------------------------------- the rest */

  useEffect(() => {
    const v = video.current;
    if (!v) return;
    v.volume = Math.max(0, Math.min(1, vol));
    v.muted = muted;
    // The default rate too: every new source (hls.js / Shaka attaching, a retry, a refreshed link)
    // runs the media load algorithm, which resets playbackRate to defaultPlaybackRate. With only
    // playbackRate set, a server switch at 1.5× quietly played at 1× while the chip still said 1.5×.
    v.defaultPlaybackRate = speed;
    v.playbackRate = speed;
    if (!isEmbed) {
      const boost = muted ? 1 : Math.max(1, vol);
      if (audioFx.night || audioFx.dialogue || boost > 1.001 || hasAudioFx(v)) {
        setAudioFx(v, { ...audioFx, boost });
      }
    }
    try { localStorage.setItem("abx.vol", String(vol)); } catch { /* ignore */ }
  }, [vol, muted, speed, isEmbed, audioFx, cur?.url, retrySeq, videoGen]);
  useEffect(() => saveSessionMute(muted), [muted]);

  // Report progress every 5s (video element or the embed's last report).
  useEffect(() => {
    const t = setInterval(() => {
      const v = video.current;
      if (curRef.current?.kind === "embed") {
        const p = embedPos.current;
        if (p.duration && p.time > 0) onProgress?.(p.time, p.duration);
      } else if (v && (v.duration || knownDurationRef.current) && !v.paused) {
        const p = position();
        if (p.duration) onProgress?.(p.time, p.duration);
      }
    }, 5000);
    return () => clearInterval(t);
  }, [onProgress]);

  const { idle, poke, onPointerActivity, overChromeRef } = useIdleChrome(wrap, playing);

  /** The viewer's pause. Before the first frame it also holds the start timer, which would switch servers. */
  const pause = () => {
    holdStart();
    video.current?.pause();
  };
  const toggle = () => {
    const v = video.current;
    if (!v || curRef.current?.kind === "embed") return;
    v.paused ? v.play().catch(() => {}) : pause();
  };
  const seekTo = (t: number) => {
    const v = video.current;
    if (!v || curRef.current?.kind === "embed") return;
    const off = mediaOffsetRef.current;
    const rawDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    const maxDur = Math.max(off + rawDur, knownDurationRef.current);
    if (!maxDur) return;
    const clamped = Math.max(0, Math.min(maxDur - 0.25, t));
    if (seekConverted(clamped)) return;
    if (off > 0 && (clamped < off || (rawDur > 0 && clamped - off > rawDur + 10))) {
      pendingSeekRef.current = clamped;
      activeSessionRef.current += 1;
      setWaiting(true);
      setTime(clamped);
      setRetrySeq((n) => n + 1);
      return;
    }
    const relMax = rawDur > 0 ? Math.max(0, rawDur - 0.25) : Math.max(0, maxDur - off - 0.25);
    v.currentTime = Math.max(0, Math.min(relMax, clamped - off));
    // Move the playhead on screen now, not at the next timeupdate.
    setTime(off + v.currentTime);
  };
  // The transcript is a long list: with a new function each time it would redraw on every tick.
  const seekToRef = useRef(seekTo);
  seekToRef.current = seekTo;
  const seekFromTranscript = useCallback((t: number) => seekToRef.current(t), []);
  const syncFromTranscript = useCallback((n: number) => nudge(n - offsetRef.current), [nudge, offsetRef]);
  const seek = (d: number) => {
    const v = video.current;
    if (!v || curRef.current?.kind === "embed" || (!v.duration && !knownDurationRef.current)) return;
    seekTo((pendingSeekRef.current ?? mediaOffsetRef.current + v.currentTime) + d);
    setBump((b) => {
      const again = !!b && Math.sign(b.total) === Math.sign(d);
      return { total: again ? b!.total + d : d, n: (b?.n ?? 0) + 1, again };
    });
    clearTimeout(bumpTimer.current);
    bumpTimer.current = window.setTimeout(() => setBump(null), 750);
  };
  const setVolumeLevel = (target: number) => {
    const n = Math.max(0, Math.min(MAX_VOL, +target.toFixed(2)));
    volRef.current = n;
    if (n > 0.001) lastAudibleVolRef.current = n;
    setMuted(false);
    setVol(n);
    const v = video.current;
    if (v && !isEmbed && (n > 1.001 || audioFx.night || audioFx.dialogue || hasAudioFx(v))) {
      setAudioFx(v, { ...audioFx, boost: Math.max(1, n) });
    }
    return n;
  };
  const changeVol = (d: number) => {
    // Worked out here rather than inside the state updater: updaters must be pure (StrictMode
    // runs them twice, which fired the toast twice).
    const n = setVolumeLevel(volRef.current + d);
    flash(`Volume ${Math.round(n * 100)}%${n > 1.001 ? " (Boost)" : ""}`, volMeter(n));
  };
  /**
   * Mute / unmute. Unmuting a slider that was dragged all the way down brings back the last level
   * you could hear: it used to flip the mute flag and stay silent, with no way to tell why.
   */
  const toggleMute = (announce = false) => {
    const audible = volRef.current > 0.001;
    if (muted || !audible) {
      const n = audible ? volRef.current : setVolumeLevel(lastAudibleVolRef.current || 1);
      setMuted(false);
      if (announce) flash(`Sound on · ${Math.round(n * 100)}%`, volMeter(n));
    } else {
      setMuted(true);
      if (announce) flash("Muted", volMeter(0));
    }
  };
  const changeSpeed = (dir: 1 | -1) => {
    const n = nextSpeed(SPEEDS, speed, dir);
    setSpeed(n);
    const last = Math.max(1, SPEEDS.length - 1);
    flash(n === 1 ? "Normal speed" : `Speed ${n}×`, { v: SPEEDS.indexOf(n) / last, mark: SPEEDS.indexOf(1) / last });
  };
  const cycleFit = () => {
    const order: VideoFit[] = ["contain", "cover", "fill"];
    const next = order[(order.indexOf(videoFit) + 1) % order.length];
    setVideoFit(next);
    flash(next === "contain" ? "Picture: Fit" : next === "cover" ? "Picture: Fill (crop)" : "Picture: Stretch");
  };
  const pickSleepTimer = (next: SleepTimer) => {
    setSleepTimer(next);
    keepSleepTimer(next?.kind === "at" ? next.endsAt : null);
    if (!next) flash("Sleep timer off");
    else if (next.kind === "episode") flash("Sleep timer · after this episode");
    else {
      const mins = Math.max(1, Math.round((next.endsAt - Date.now()) / 60_000));
      flash(`Sleep timer · ${mins}m`);
    }
  };
  useEffect(() => {
    if (!sleepTimer || sleepTimer.kind !== "at") return;
    const check = () => {
      if (Date.now() >= sleepTimer.endsAt) {
        // Between two episodes there is nothing to pause yet: it fires once this one plays.
        if (video.current?.paused && video.current.readyState < 3) return;
        pause();
        setSleepTimer(null);
        keepSleepTimer(null);
        flash("Sleep timer — playback paused");
      } else {
        setSleepTick((n) => n + 1);
      }
    };
    const id = window.setInterval(check, 5000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sleepTimer]);
  useEffect(() => {
    const k = media?.key;
    if (!k) {
      setCastDetail(null);
      return;
    }
    setCastDetail(peekDetail(k) ?? null);
  }, [media?.key]);
  useEffect(() => {
    if (sheet !== "cast" || !media?.key) return;
    const cached = peekDetail(media.key);
    if (cached) {
      setCastDetail(cached);
      return;
    }
    if (castDetail?.key === media.key) return;
    let live = true;
    setCastLoading(true);
    getDetail(media.key)
      .then((res) => {
        if (live && mountedRef.current) setCastDetail(res);
      })
      .catch(() => {})
      .finally(() => {
        if (live && mountedRef.current) setCastLoading(false);
      });
    return () => {
      live = false;
    };
  }, [sheet, media?.key, castDetail?.key]);
  // Volume from the mouse wheel, over the picture or the volume control.
  const onWheelVolume = (e: React.WheelEvent) => {
    if (isEmbed || sheet || !e.deltaY) return;
    poke();
    const steps = wheelVolumeSteps(wheelRef.current, e.deltaY, e.deltaMode, performance.now());
    if (steps) changeVol(steps * 0.05);
  };
  const { pipOk, pipOn, togglePip } = usePip(video, isEmbed, flash);

  const { isFull, setFull, toggleFull } = useFullscreen(wrap, mountedRef);
  // The player clips its overflow, so nothing should ever scroll it. If a scrollIntoView or
  // focus() somewhere inside does, the whole stage stays shifted (worst in fullscreen): undo it.
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const undo = () => {
      if (el.scrollLeft || el.scrollTop) el.scrollTo(0, 0);
    };
    el.addEventListener("scroll", undo, { passive: true });
    return () => el.removeEventListener("scroll", undo);
  }, []);
  const leave = () => {
    // The 5-second progress timer may not have fired yet: save where you actually stopped.
    saveNow();
    if (isFull) void setFull(false);
    onBack();
  };
  const goInfo = () => {
    if (!onInfo) return;
    saveNow();
    if (isFull) void setFull(false);
    onInfo();
  };

  /**
   * Play from another server. One the viewer picked by hand is remembered as this show's server
   * once it plays; `auto` is for moves the viewer didn't choose a server for.
   */
  const switchTo = async (id: string, opts?: { demoteCurrent?: boolean; auto?: boolean }): Promise<boolean> => {
    let c = session.get(id);
    if (!c) return false;
    const prevId = activeIdRef.current;
    if (id === prevId && c.probe?.ok !== false && !isUrlTokenExpired(c.url)) return false;

    verifyCtlRef.current?.abort();
    verifyCtlRef.current = null;
    refreshCtlRef.current?.abort();
    refreshCtlRef.current = null;
    const gen = ++verifyGenRef.current;
    if (!opts?.auto) session.choose(id);

    const expired = isUrlTokenExpired(c.url);
    const needsVerify =
      (!c.probe || !c.probe.ok || expired) &&
      c.providerId !== "manual" &&
      !/^magnet:/i.test(c.url);

    // Check standby, failed, or token-expired servers before tearing down the current stream.
    if (needsVerify) {
      const ctl = new AbortController();
      verifyCtlRef.current = ctl;
      setChecking(id);
      let r: StreamCandidate | null = null;
      if (c.probe?.ok && expired && c.pageUrl) {
        r = await session.refresh(id, ctl.signal);
        if (!r && !ctl.signal.aborted && gen === verifyGenRef.current && mountedRef.current) {
          r = await session.verify(id, ctl.signal);
        }
      } else {
        r = await session.verify(id, ctl.signal);
      }
      if (!mountedRef.current || ctl.signal.aborted || gen !== verifyGenRef.current) return false;
      if (verifyCtlRef.current === ctl) verifyCtlRef.current = null;
      setChecking(null);
      if (!r?.probe?.ok) {
        flash(
          r?.probe?.error && r.probe.error !== "no stream"
            ? `${c.providerName}: ${r.probe.error}`
            : `${c.providerName} doesn't have this one`,
        );
        return false;
      }
      c = r;
    } else {
      setChecking(null);
    }
    if (!mountedRef.current || gen !== verifyGenRef.current) return false;

    const nextId = candKey(c);
    // Advance session token & clear timers BEFORE switching state so late events from the outgoing stream are ignored.
    clearStall();
    activeSessionRef.current += 1;

    if (opts?.demoteCurrent && prevId && prevId !== nextId) {
      reported.current.delete(prevId);
      session.report(prevId, false, { error: "wasn't playing right" });
    }

    saveNowRef.current();
    clearTimeout(bumpTimer.current);
    setBump(null);
    started.current = false;
    setHasStarted(false);
    setPlaying(false);
    setWaiting(true);
    setLiveStreamId(null);
    setFatal(null);
    setOffline(false);
    setRecovering(false);

    if (nextId === activeIdRef.current) {
      setRetrySeq((n) => n + 1);
    } else {
      activeIdRef.current = nextId;
      setActiveId(nextId);
    }
    flash(`Now playing from ${c.providerName}${resumeAt.current > 5 ? ` at ${fmtTime(resumeAt.current)}` : ""}`);
    return true;
  };

  const refreshServerList = useCallback(() => {
    if (!onRetry) return;
    saveNowRef.current();
    setSheet(null);
    onRetry();
  }, [onRetry]);

  /** "Not playing right?": move to the next viable server (never ping-ponging back to failed ones). */
  const nextServer = async () => {
    const tried = new Set<string>();
    const startGen = verifyGenRef.current;
    for (let attempt = 0; attempt < 3; attempt++) {
      const to = pickNextServer(session.getSnapshot().candidates, activeIdRef.current, tried);
      if (!to) {
        if (attempt === 0) flash("No other working server available — open Servers to retry or refresh");
        return;
      }
      const key = candKey(to);
      tried.add(key);
      const ok = await switchTo(key, { demoteCurrent: attempt === 0, auto: true });
      if (ok || !mountedRef.current) return;
      // Stop cascading if the user triggered another manual verification/switch while we were checking.
      if (verifyGenRef.current > startGen + attempt + 1) return;
    }
  };
  const changeAudio = (a: Audio) => {
    saveNow();
    onAudio?.(a);
  };

  /* ---------------------------------------------------------------- up next */

  // Seconds left, but only while it matters (the last UP_NEXT_AT seconds): the player re-renders
  // for the countdown, not for every tick of a two-hour film.
  const nativeRemaining = usePlayhead(playhead, (t) => {
    if (isEmbed || !dur) return null;
    const left = dur - t;
    return left <= UP_NEXT_AT && left > 0.5 ? Math.ceil(left) : null;
  });
  const clock = isEmbed ? embedClock : { time: 0, duration: dur };
  const remaining = isEmbed
    ? (embedClock.duration ? embedClock.duration - embedClock.time : Infinity)
    : nativeRemaining ?? Infinity;
  const [upNextDismissed, setUpNextDismissed] = useState(false);
  const upNextDismissedRef = useRef(false);
  upNextDismissedRef.current = upNextDismissed;
  // "Still watching?": after a few unattended autoplays the next one waits for a yes (lib/stillWatching).
  const [askStill, setAskStill] = useState(0);
  const finishEpisodeRef = useRef(() => {});
  finishEpisodeRef.current = () => {
    // "Keep watching" means stay here: don't auto-advance behind the viewer's back.
    if (upNextDismissedRef.current) return;
    if (autoNext && onNext) {
      if (autoplayHeld()) {
        setAskStill(autoStreak());
        return;
      }
      noteAutoAdvance();
    }
    onEnded?.();
  };
  useEffect(() => {
    const here = () => noteUserInput();
    window.addEventListener("keydown", here, true);
    window.addEventListener("pointerdown", here, true);
    window.addEventListener("wheel", here, { capture: true, passive: true });
    return () => {
      window.removeEventListener("keydown", here, true);
      window.removeEventListener("pointerdown", here, true);
      window.removeEventListener("wheel", here, { capture: true } as EventListenerOptions);
    };
  }, []);
  // "Keep watching" holds for this run to the end. Seek back out of the last stretch and the card
  // (and autoplay at the end) come back, instead of being gone for the rest of the episode.
  const inUpNext = inUpNextWindow(remaining, ended);
  useEffect(() => {
    if (!inUpNext) setUpNextDismissed(false);
  }, [inUpNext]);
  /** Every way of moving to the next episode saves the playhead first (it used to lose up to 5 s). */
  const goNext = () => {
    if (!onNext) return;
    saveNowRef.current();
    onNext();
  };
  const goNextRef = useRef(goNext);
  goNextRef.current = goNext;
  // Single click toggles play, double click toggles fullscreen: without a short wait the double
  // click also paused and resumed, which stutters the picture.
  const clickTimer = useRef<number>();
  const clickConsumedRef = useRef(false);
  useEffect(() => () => clearTimeout(clickTimer.current), []);
  // Flush latest playhead when navigating away cleanly (mouse Back, Alt+Left, Command Palette).
  useEffect(() => () => saveNowRef.current(), []);

  // With autoplay off the card used to vanish exactly at the end (0.5 s left), when it's needed most.
  useEffect(() => {
    if (!ended) setSleptHere(false);
  }, [ended]);
  const showUpNext = upNextVisible({ hasNext: !!onNext, dismissed: upNextDismissed, remaining, duration: clock.duration, ended });
  const showCaughtUp = !onNext && !upNextDismissed && (ongoing || Boolean(nextAiring)) && (ended || (clock.duration > 120 && remaining <= UP_NEXT_AT && remaining > 0.5));
  // Closure at the true end of a finished show: say so instead of leaving a black frame.
  const atEnd = ended || (clock.duration > 120 && remaining <= UP_NEXT_AT && remaining > 0.5);
  const closing = !onNext && !upNextDismissed && !ongoing && !nextAiring && !episodes?.nextAiring && atEnd;
  const nextTitle = useNextTitle(detail, closing);
  // A film gets the card only when there is something to offer, and before its end only for the next
  // part of its own series: nobody wants a recommendation over the last shot.
  const showFinale = closing && (episode != null || (nextTitle != null && (ended || nextTitle.why === "series")));

  // Keyboard shortcuts (player/shortcuts.ts), bound once; this render's actions are read through a ref.
  usePlayerShortcuts({
    video,
    sheet,
    setSheet,
    quickOpen: quick != null,
    closeQuick: () => closeQuick(true),
    keysOpen,
    setKeysOpen,
    isEmbed,
    isFull,
    hasEpisodes: !!episodes,
    hasSubtitle: () => !!(selectedSubRef.current || secondarySubRef.current),
    poke,
    toggle,
    seek,
    seekTo,
    getTime: () => position().time,
    getDuration: () => position().duration,
    changeVol,
    toggleMute,
    changeSpeed,
    toggleSub,
    cycleSub,
    nudge,
    toggleFull,
    setFull,
    togglePip,
    skipActive: () => skipActiveRef.current(),
    cycleFit,
    goNext,
    goInfo,
    leave,
  });

  // Hardware media keys, headset buttons and the Windows media flyout (player/useMediaSession.ts).
  useMediaSession({ video, title, subtitle, artwork: media?.backdrop, hasNext: !!onNext, seek, pause, goNext: () => goNextRef.current() });

  // Stable callbacks for the side sheet, so its lists don't re-render with every playhead tick.
  const latest = useRef({ switchTo, saveNow, episodes });
  latest.current = { switchTo, saveNow, episodes };
  const pickServer = useCallback((c: StreamCandidate) => void latest.current.switchTo(candKey(c)), []);
  const triggerCheckStandbys = useCallback(() => void session.checkAll(), [session]);
  const stopChecking = useCallback(() => session.stopBackground(), [session]);
  const pickEpisode = useCallback((s: number | undefined, e: number) => {
    latest.current.saveNow();
    latest.current.episodes?.go(s, e);
  }, []);

  /* ---------------------------------------------------------------- scrubber */

  const scrubRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  // Read by the pointer and timeupdate handlers, which must not see a render-old value.
  const draggingRef = useRef(false);
  const atX = (clientX: number) => scrubPoint(clientX, scrubRef.current?.getBoundingClientRect(), dur);
  const onScrubDown = (e: React.PointerEvent) => {
    if (!dur || e.button !== 0 || draggingRef.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    setDragging(true);
    const p = atX(e.clientX);
    setTime(p.t);
    hoverStore.set(p);
  };
  const onScrubMove = (e: React.PointerEvent) => {
    if (!dur) return;
    const p = atX(e.clientX);
    hoverStore.set(p);
    if (draggingRef.current) setTime(p.t);
  };
  const onScrubUp = (e: React.PointerEvent) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    seekTo(atX(e.clientX).t);
    // Released outside the bar: the preview goes too (pointerleave already fired during capture).
    const r = scrubRef.current?.getBoundingClientRect();
    if (r && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top - 8 || e.clientY > r.bottom + 8)) hoverStore.set(null);
  };
  /**
   * The drag ended without a release: capture lost to Alt+Tab, a system dialog or a cancelled touch.
   * It used to leave `dragging` stuck on, freezing the playhead on screen (timeupdate skips while
   * dragging) and keeping the controls up for good. Nothing is committed: the bar goes back to
   * where the video really is.
   */
  const onScrubCancel = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    hoverStore.set(null);
    const v = video.current;
    if (v) setTime(mediaOffsetRef.current + v.currentTime);
  };
  const onScrubLeave = () => {
    if (!draggingRef.current) hoverStore.set(null);
  };
  const toggleTimeLeft = useCallback(
    () =>
      setTimeLeft((x) => {
        try {
          localStorage.setItem(TIME_LEFT_KEY, x ? "0" : "1");
        } catch {
          /* ignore */
        }
        return !x;
      }),
    [],
  );
  /** What the scrubber tooltip calls the stretch you're pointing at. */
  const partAt = (t: number) =>
    sk?.intro && t >= sk.intro[0] && t < sk.intro[1] ? "Intro" : sk?.outro && t >= sk.outro[0] && t < sk.outro[1] ? "Credits" : chapterTitleAt(chapters, t);

  const hide = idle && playing && !sheet && !quick && !showUpNext && !showFinale && !showCaughtUp && !dragging && !keysOpen;
  const embedHide = isEmbed && idle && !sheet && !keysOpen;
  const q = cur?.probe?.quality ?? cur?.quality;
  const curLevel = level >= 0 ? levels[level]?.height : activeLevel >= 0 ? levels[activeLevel]?.height : undefined;
  // A widescreen film is cropped top and bottom: 1920×800 is 1080p, as everywhere else in the app.
  const curLevelObj = level >= 0 ? levels[level] : activeLevel >= 0 ? levels[activeLevel] : undefined;
  const shownQ = (curLevelObj ? normalizeVideoResolution(curLevelObj.width, curLevelObj.height) : undefined) ?? curLevel ?? (videoHeight ? normalizeVideoResolution(video.current?.videoWidth, videoHeight) ?? videoHeight : undefined) ?? q;
  const primTrack = selectedSub ? subTracks.find((t) => t.id === selectedSub) : undefined;
  const secTrack = secondarySub ? subTracks.find((t) => t.id === secondarySub) : undefined;
  const primLangCode = primTrack ? langBase(primTrack.lang) : "";
  const subPillText = primTrack
    ? secTrack
      ? `${primLangCode && primLangCode !== "und" ? primLangCode.toUpperCase() : "SUB"}×2`
      : primLangCode && primLangCode !== "und"
        ? primLangCode.toUpperCase()
        : "ON"
    : secTrack
      ? "DUAL"
      : null;
  const isActivelyStreaming = Boolean(
    cur && (playing || hasStarted || (liveStreamId !== null && liveStreamId === activeKey)),
  );
  const isConnecting = Boolean(cur && !isActivelyStreaming && waiting);
  const working = candidates.filter((c) => c.probe?.ok);
  const playableCount = working.filter((c) => !isBelowHd(c)).length || working.length;
  const playable = Math.max(playableCount, cur && isActivelyStreaming ? 1 : 0);
  const curLatency = cur?.probe?.ok && typeof cur.probe.latencyMs === "number" && cur.probe.latencyMs > 0 ? cur.probe.latencyMs : undefined;
  const spDotClass = isActivelyStreaming
    ? "live"
    : isConnecting
      ? "wait"
      : checking
        ? "busy"
        : !cur || cur.probe?.ok === false
          ? "off"
          : "";
  const spMeta = [
    isConnecting ? "Connecting" : null,
    isEmbed && shownQ ? (shownQ >= 2160 ? "4K" : `${shownQ}p`) : null,
    curLatency ? (curLatency >= 1000 ? `${(curLatency / 1000).toFixed(1)} s` : `${curLatency} ms`) : null,
  ].filter(Boolean).join(" · ");

  // A local file's own chapter markers: seek-bar ticks, tooltip names, and exact skip ranges.
  const [chapters, setChapters] = useState<Chapter[]>([]);
  /** The local file whose chapter probe has answered (with chapters, none, or an error). */
  const [chaptersFor, setChaptersFor] = useState<string | null>(null);
  useEffect(() => {
    setChapters([]);
    const path = cur?.localPath;
    if (!path || !isTauri()) return;
    let live = true;
    invoke<Chapter[]>("probe_local_chapters", { path })
      .then((list) => {
        if (live && mountedRef.current) setChapters(list);
      })
      .catch(() => {})
      .finally(() => {
        if (live && mountedRef.current) setChaptersFor(path);
      });
    return () => {
      live = false;
    };
  }, [cur?.localPath]);
  const fileSkip = useMemo(() => skipFromChapters(chapters, dur > 0 ? dur : undefined), [chapters, Math.round(dur)]); // eslint-disable-line react-hooks/exhaustive-deps
  const ticks = useMemo(() => chapterTicks(chapters, dur), [chapters, Math.round(dur)]); // eslint-disable-line react-hooks/exhaustive-deps
  // A local file asks online only after its own chapters had their say.
  const chaptersReady = !cur?.localPath || !isTauri() || chaptersFor === cur.localPath;

  // Universal intro/outro skip segments: merge candidate-provided ranges with TheIntroDB v4 / AniSkip v2.
  const [fetchedSkip, setFetchedSkip] = useState<SkipSegments | null>(null);
  const durRef = useRef(dur);
  durRef.current = dur;
  useEffect(() => {
    setFetchedSkip(null);
    if (!cur || isEmbed) return;
    if (cur.skip?.intro && cur.skip?.outro) return;
    if (!chaptersReady || (fileSkip.intro && fileSkip.outro)) return;
    if (!media?.tmdbId && !media?.imdbId && !media?.malId) return;
    const ctl = new AbortController();
    fetchSkipSegments(
      {
        kind: media?.kind,
        tmdbId: media?.tmdbId,
        imdbId: media?.imdbId,
        // The part of the season this episode is in has its own MAL entry, and counts from 1 again.
        malId: session.req.media.malId ?? media?.malId,
        malEpisode: session.req.courEpisode,
        season: epSeason,
        episode: epNumber,
        durationSec: dur > 0 ? dur : undefined,
      },
      { signal: ctl.signal },
    )
      .then((res) => {
        if (!ctl.signal.aborted && mountedRef.current) setFetchedSkip(res);
      })
      .catch(() => {});
    return () => ctl.abort();
    // Asked again once the duration is known (rounded, so live duration jitter doesn't refetch):
    // AniSkip matches on episode length, and the first ask happens before metadata arrives.
  }, [cur?.url, isEmbed, cur?.skip?.intro, cur?.skip?.outro, chaptersReady, !!(fileSkip.intro && fileSkip.outro), media?.kind, media?.tmdbId, media?.imdbId, media?.malId, epSeason, epNumber, Math.round(dur / 10)]); // eslint-disable-line react-hooks/exhaustive-deps

  // The source's own ranges, then the file's chapters, then the online lookup.
  const sk = useMemo(() => mergeSkipRanges(cur?.skip, preferFileSkip(fileSkip, fetchedSkip)), [cur?.skip, fileSkip, fetchedSkip]);
  const outroEnd = sk?.outro ? (Number.isFinite(sk.outro[1]) ? sk.outro[1] : (dur > 0 ? dur : Infinity)) : undefined;
  const inIntro = usePlayhead(playhead, (t) => !!sk?.intro && t >= sk.intro[0] && t < sk.intro[1] - 1.5);
  const inOutro = usePlayhead(playhead, (t) => !!sk?.outro && outroEnd != null && t >= sk.outro[0] && t < outroEnd - 1.5);
  const skipActive = () => {
    const v = video.current;
    const target = inIntro ? sk?.intro?.[1] : inOutro ? sk?.outro?.[1] : undefined;
    const maxDur = position().duration;
    if (!v || target == null) return;
    const clamped = Number.isFinite(target)
      ? (maxDur ? Math.min(maxDur - 0.25, target) : target)
      : (maxDur ? Math.max(0, maxDur - 0.25) : undefined);
    if (clamped != null && Number.isFinite(clamped)) {
      seekTo(clamped);
      flash(inIntro ? "Skipped intro" : "Skipped credits");
    }
  };
  const skipActiveRef = useRef(skipActive);
  skipActiveRef.current = skipActive;
  // Auto-skip: once per intro per stream, so going back to watch it doesn't skip it again.
  const autoSkippedRef = useRef<string | null>(null);
  const rewatchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [rewatchIntroAt, setRewatchIntroAt] = useState<number | null>(null);
  useEffect(() => {
    if (!autoSkipIntro || !inIntro || isEmbed || !sk?.intro) return;
    // Keyed on the episode: after "Watch intro", switching server must not skip it again.
    const id = `${title}|${season ?? ""}:${episode ?? ""}|${sk.intro[0]}`;
    if (autoSkippedRef.current === id) return;
    autoSkippedRef.current = id;
    const introStart = sk.intro[0];
    skipActiveRef.current();
    setRewatchIntroAt(introStart);
    if (rewatchTimerRef.current) clearTimeout(rewatchTimerRef.current);
    rewatchTimerRef.current = setTimeout(() => setRewatchIntroAt(null), 8000);
  }, [autoSkipIntro, inIntro, isEmbed, sk?.intro, cur?.url]);
  useEffect(() => () => {
    if (rewatchTimerRef.current) clearTimeout(rewatchTimerRef.current);
  }, []);
  const isPrimAss = Boolean(primTrack && (primTrack.format === "ass" || primTrack.format === "ssa") && primTrack.raw);
  // Subtitles toggled off with C: keep handing the overlay the ASS track it was rendering (marked
  // disabled), so it hides the renderer instead of destroying and later reloading its WASM worker.
  const parkedAss = !primTrack && lastActiveSubRef.current?.prim
    ? subTracks.find((t) => t.id === lastActiveSubRef.current?.prim && (t.format === "ass" || t.format === "ssa") && t.raw)
    : undefined;
  const overlayAss = isPrimAss ? primTrack : parkedAss;
  const enhMode = ENHANCE_MODES.find((m) => m.id === enhance) ?? ENHANCE_MODES[0];
  const openSheet = (s: Sheet) => setSheet((x) => (x === s ? null : s));
  /** Control-bar buttons: the quick menu first; with the side panel open they switch its tab. */
  const openQuick = (k: QuickKind, e: { currentTarget: HTMLElement }) => {
    if (sheet) return openSheet(k);
    quickBtn.current = e.currentTarget;
    setQuick((x) => (x === k ? null : k));
  };

  const preparing = preparingLocal || preparingTorrent;
  const spinner = showsSpinner({ waiting, failed: !!fatal || offline, isEmbed, hasStarted, playing, preparing });
  const paused = !isEmbed && !playing && !spinner;
  const hasOtherServer = Boolean(pickNextServer(candidates, activeKey));

  /** Quality buttons: -1 hands the choice back to the engine's ABR, otherwise pin that rung. */
  const chooseLevel = (i: number) => {
    pinnedHeightRef.current = i === -1 ? undefined : dashHeightsRef.current[i] ?? levels[i]?.height;
    saveShowQuality(showKey, pinnedHeightRef.current);
    if (hlsRef.current) {
      hlsRef.current.currentLevel = i;
      setLevel(i);
    } else if (shakaRef.current) {
      if (i === -1) {
        shakaRef.current.configure("abr.enabled", true);
        setLevel(-1);
        return;
      }
      const targetH = dashHeightsRef.current[i] ?? levels[i]?.height;
      const match = shakaRef.current
        .getVariantTracks()
        .filter((t) => t.height === targetH)
        .sort((a, b) => b.bandwidth - a.bandwidth)[0];
      if (match) {
        shakaRef.current.configure("abr.enabled", false);
        shakaRef.current.selectVariantTrack(match, true, 2);
        setLevel(i);
      }
    }
  };
  const stage = loadingStage({
    recovering,
    preparingTorrent,
    preparingLocal,
    localPreparePct,
    online: !cur?.localPath,
    hasStarted,
    server: cur?.providerName,
  });
  // A connect or rebuffer that drags on offers the next server, rather than leaving you to watch a
  // spinner until the 15-20 s watchdog gives up on its own.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!spinner) return;
    const t = window.setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(t);
  }, [spinner, activeKey, hasStarted]);

  // A web player's page loading says nothing about its video: a dead or ad-only page looks the same
  // from here. Unless it reports a position, offer the way out where it can't be missed.
  const [embedHelp, setEmbedHelp] = useState(false);
  useEffect(() => {
    setEmbedHelp(false);
    if (!isEmbed || !hasStarted) return;
    const t = window.setTimeout(() => setEmbedHelp(true), EMBED_HELP_MS);
    return () => clearTimeout(t);
  }, [isEmbed, hasStarted, activeKey, retrySeq]);
  const showEmbedHelp = isEmbed && embedHelp && !(embedClock.time > 0) && !sheet;

  return (
    <div
      ref={wrap}
      className={`player ${isEmbed ? "is-embed" : ""} ${hide || embedHide ? "idle" : ""} ${isFull ? "is-full" : ""} ${sheet ? "has-sheet" : ""} ${quick ? "has-quick" : ""} ${paused ? "is-paused" : ""} ${showUpNext || showCaughtUp || showFinale ? "has-upnext" : ""}`}
      onMouseMove={onPointerActivity}
      onPointerDown={() => poke(true)}
      onMouseLeave={() => {
        overChromeRef.current = false;
      }}
      onDragEnter={(e) => {
        if (isEmbed || !e.dataTransfer?.types?.includes("Files")) return;
        dragDepthRef.current += 1;
        setDragOverSub(true);
      }}
      onDragOver={(e) => {
        if (isEmbed || !e.dataTransfer?.types?.includes("Files")) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={() => {
        if (isEmbed) return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragOverSub(false);
      }}
      onDrop={(e) => {
        if (isEmbed) return;
        dragDepthRef.current = 0;
        setDragOverSub(false);
        if (!e.dataTransfer?.files?.length) return;
        e.preventDefault();
        void addSubtitleFiles(e.dataTransfer.files);
      }}
    >
      <div
        className={`screen fit-${videoFit}`}
        onClick={(e) => {
          // A fresh click sequence starts un-consumed.
          if (e.detail <= 1) clickConsumedRef.current = false;
          if (sheet) {
            // This click only closes the panel. Remember that, so the next click (to resume) isn't
            // read as the second half of a double click that toggles fullscreen.
            clickConsumedRef.current = true;
            return setSheet(null);
          }
          if (isEmbed) return toggle();
          clearTimeout(clickTimer.current);
          // detail > 1 is the second click of a double click: let onDoubleClick have it.
          if (e.detail > 1) return;
          clickTimer.current = window.setTimeout(toggle, 220);
        }}
        onDoubleClick={(e) => {
          if (isEmbed || sheet) return;
          if (clickConsumedRef.current) {
            // Close-panel click + resume click: play/pause instead of flipping fullscreen.
            clickConsumedRef.current = false;
            clearTimeout(clickTimer.current);
            toggle();
            return;
          }
          if ((e.target as HTMLElement | null)?.closest?.("button, a, input, select, textarea, .pbar, .ptop, .pbot, .psheet, .pnext, .pload-card")) {
            return;
          }
          clearTimeout(clickTimer.current);
          toggleFull();
        }}
        onWheel={onWheelVolume}
      >
        {isEmbed ? (
          <iframe
            key={`${cur.url}:${retrySeq}`}
            src={embedSrc}
            className={`embed-frame ${vivid ? "vivid" : ""}`}
            allow="autoplay; fullscreen; picture-in-picture; encrypted-media; gyroscope; accelerometer"
            allowFullScreen
            referrerPolicy="origin"
            onLoad={() => {
              setWaiting(false);
              started.current = true;
              setHasStarted(true);
              setPlaying(true);
              onPlaying();
            }}
          />
        ) : (
          <>
            {cinemaGlow && <Ambilight video={video} playing={playing} />}
            <video
              key={videoGen}
              ref={video}
              playsInline
              crossOrigin="anonymous"
              className={enhancing === "on" ? "under" : ""}
              onPlay={() => {
                clearIntentionalPause();
                setPlaying(true);
                setEnded(false);
                setAskStill(0);
                resumeAudioFx();
              }}
              onPause={() => {
                setPlaying(false);
                // Pausing is often the last thing you do before closing the app.
                if (started.current) saveNow();
              }}
              onWaiting={() => {
                setWaiting(true);
                armStall();
              }}
              onPlaying={(e) => {
                setWaiting(false);
                clearStall();
                started.current = true;
                setHasStarted(true);
                // Belt and braces for the chosen speed: a player library may have reset the rate
                // while attaching (0 is Shaka holding playback for a rebuffer: leave that alone).
                const v = e.currentTarget;
                if (v.playbackRate !== 0 && v.playbackRate !== speedRef.current) v.playbackRate = speedRef.current;
                onPlaying();
              }}
              onCanPlay={() => {
                // Before the first frame, being able to play isn't playing: `playing` ends the wait.
                if (!started.current) return;
                setWaiting(false);
                clearStall();
              }}
              onTimeUpdate={(e) => {
                const v = e.currentTarget;
                const off = mediaOffsetRef.current;
                if (!draggingRef.current && pendingSeekRef.current == null) setTime(off + v.currentTime);
                setBuffered(off + bufferedAhead(v));
              }}
              onLoadedMetadata={(e) => {
                const h = e.currentTarget.videoHeight || undefined;
                videoHeightRef.current = h;
                setVideoHeight(h);
              }}
              onResize={(e) => {
                const h = e.currentTarget.videoHeight || undefined;
                videoHeightRef.current = h;
                setVideoHeight(h);
              }}
              onProgress={(e) => setBuffered(mediaOffsetRef.current + bufferedAhead(e.currentTarget))}
              onDurationChange={(e) => {
                const raw = e.currentTarget.duration;
                const off = mediaOffsetRef.current;
                setDur(Number.isFinite(raw) && raw > 0 ? Math.max(off + raw, knownDurationRef.current) : knownDurationRef.current);
              }}
              onSeeking={() => {
                setEnded(false);
                setAskStill(0);
              }}
              onEnded={() => {
                if (resumeCutConversion()) return;
                const v = video.current;
                if (v) {
                  const endPos = knownDurationRef.current || (mediaOffsetRef.current + v.duration);
                  onProgress?.(endPos, endPos);
                }
                setEnded(true);
                if (sleepTimerRef.current?.kind === "episode") {
                  setSleepTimer(null);
                  setSleptHere(true);
                  flash("Sleep timer — stopped after episode");
                  return;
                }
                // "Keep watching" means stay here: don't auto-advance behind the viewer's back.
                finishEpisodeRef.current();
              }}
              onError={(e) => {
                onVideoError(e.currentTarget);
              }}
            />
            <canvas
              key={`${enhance}:${cur?.url ?? ""}`}
              ref={canvas}
              className={`enhance-canvas ${enhancing === "on" ? "on" : ""}`}
              style={comparing ? { clipPath: `inset(0 0 0 ${compareAt}%)` } : undefined}
              aria-hidden
            />
            {comparing && (
              <div className="compare" style={{ ["--at" as string]: `${compareAt}%` }} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
                <span className="compare-tag left">Original</span>
                <span className="compare-tag right">Anime4K</span>
                <div
                  className="compare-handle"
                  role="slider"
                  aria-label="Before and after divider"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(compareAt ?? 50)}
                  tabIndex={0}
                  onPointerDown={onCompareDrag}
                  onPointerMove={onCompareDrag}
                  // Double-click puts the divider back in the middle. It snaps rather than glides: the
                  // split itself is the canvas clip-path above, set from the same number, and must match.
                  onDoubleClick={() => setCompareAt(50)}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                      e.preventDefault();
                      e.stopPropagation();
                      setCompareAt((x) => Math.max(2, Math.min(98, (x ?? 50) + (e.key === "ArrowLeft" ? -2 : 2))));
                    }
                  }}
                >
                  <span />
                </div>
              </div>
            )}
            <SubtitleOverlay
              key={`subs-${videoGen}`}
              cues={activePrimaryCues}
              secondaryCues={activeSecondaryCues}
              subPref={pref}
              controlsVisible={!(hide || embedHide)}
              videoRef={video}
              assRaw={overlayAss?.raw}
              assFormat={overlayAss?.format}
              offsetSec={offset - mediaOffsetSec}
              subEnabled={Boolean(primTrack)}
            />
          </>
        )}
        {spinner && (
          // Before the first frame: a card that says what is loading and from where. A rebuffer
          // mid-film: only the ring and a word, shown after a beat so short stalls don't flash.
          <div className={`pload ${hasStarted && !recovering && !preparing ? "rebuffer" : ""}`} role="status" aria-live="polite">
            <div className="pload-card">
              <span className="pload-ring" aria-hidden />
              <span className="pload-tx">
                <strong>{stage}</strong>
                {preparingLocal && localPreparePct != null && localPreparePct > 0 && (
                  <div
                    className="pload-bar"
                    role="progressbar"
                    aria-label="Audio optimization progress"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(localPreparePct)}
                  >
                    <span style={{ width: `${Math.min(100, Math.max(0, localPreparePct))}%` }} />
                  </div>
                )}
                {!hasStarted && <span className="pload-sub">{[title, subtitle].filter(Boolean).join(" · ")}</span>}
              </span>
              {slow && hasOtherServer && !recovering && !(preparingLocal && cur?.localPath) && (
                <button
                  type="button"
                  className="pload-next"
                  onClick={(e) => {
                    e.stopPropagation();
                    nextServer();
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <Icon name="refresh" size={14} />
                  Try next server
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {showEmbedHelp && (
        <div className="embed-help" role="status">
          <span>Not playing?</span>
          <button type="button" className="pload-next" onClick={() => (hasOtherServer ? void nextServer() : openSheet("servers"))}>
            <Icon name={hasOtherServer ? "refresh" : "layers"} size={14} />
            {hasOtherServer ? "Try next server" : "Choose a server"}
          </button>
          <button type="button" className="embed-help-x" onClick={() => setEmbedHelp(false)} aria-label="Dismiss" title="Dismiss">
            <Icon name="x" size={14} />
          </button>
        </div>
      )}

      {/* Sits under the chrome but over the iframe, so moving to the top edge wakes the controls. */}
      <div className="ptop-hover-zone" aria-hidden />

      <div className="chrome">
        {/* Over the picture but under both bars: the click that closes a quick menu doesn't also pause. */}
        {quick && <div className="pq-scrim" onClick={(e) => { e.stopPropagation(); closeQuick(); }} onDoubleClick={(e) => e.stopPropagation()} />}
        <header
          className="ptop"
          data-tauri-drag-region={isFull ? undefined : true}
          // A double click here is Windows' own maximize, not the picture's fullscreen.
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <button className="pbtn round" onClick={leave} aria-label="Back" title="Back (Esc)"><Icon name="back" size={20} /></button>
          {onInfo ? (
            <button type="button" className="ptitle ptitle-btn" onClick={goInfo} title="Title details (I)" aria-label={`Open title details for ${title}`}>
              {media?.logo ? <img className="plogo" src={media.logo} alt={title} /> : <div className="pt">{title}</div>}
              <div className="ps">{[subtitle, media?.year].filter(Boolean).join(" · ")}</div>
            </button>
          ) : (
            <div className="ptitle">
              {media?.logo ? <img className="plogo" src={media.logo} alt={title} /> : <div className="pt">{title}</div>}
              <div className="ps">{[subtitle, media?.year].filter(Boolean).join(" · ")}</div>
            </div>
          )}
          <div className="ptop-actions">
            {sleepTimer && (
              <button
                type="button"
                className="pbtn sleep-pill on"
                onClick={() => openSheet("picture")}
                title="Sleep timer active — click to adjust"
              >
                <Icon name="clock" size={14} />
                <span>
                  {sleepTimer.kind === "episode"
                    ? "After ep"
                    : `${Math.max(1, Math.ceil((sleepTimer.endsAt - Date.now()) / 60_000))}m`}
                </span>
              </button>
            )}
            {isEmbed && audio && onAudio && <AudioToggle compact value={audio} onChange={changeAudio} />}
            <button className={`server-pill ${sheet === "servers" ? "on" : ""}`} onClick={() => openSheet("servers")} title="Servers (S)">
              <span className={`sp-dot ${spDotClass}`} />
              <span className="sp-name">{cur?.providerName ?? "No server"}</span>
              <span className="sp-meta">{spMeta}</span>
              <span className="sp-count" title={`${playable} ready server${playable === 1 ? "" : "s"}`}>{playable}</span>
            </button>
            {candidates.length > 1 && (
              <button className="pbtn icon" onClick={nextServer} aria-label="Try the next server" title="Not playing? Try the next server">
                <Icon name="refresh" size={17} />
              </button>
            )}
            {episodes && (
              <button className={`pbtn ${sheet === "episodes" ? "on" : ""}`} onClick={() => openSheet("episodes")} title="Episodes (E)">
                <Icon name="tv" size={17} /><span>Episodes</span>
              </button>
            )}
            {isEmbed && (
              <button className={`pbtn icon ${sheet === "picture" ? "on" : ""}`} onClick={() => openSheet("picture")} title="Picture">
                <Icon name="spark" size={17} />
              </button>
            )}
            {!isEmbed && <button className={`pbtn icon ${keysOpen ? "on" : ""}`} onClick={() => setKeysOpen((x) => !x)} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)"><Icon name="keys" size={18} /></button>}
            {isEmbed && <button className="pbtn icon" onClick={toggleFull} aria-label="Fullscreen" title="Fullscreen (F)"><Icon name={isFull ? "unfull" : "full"} size={18} /></button>}
          </div>
          {!isFull && <WindowButtons />}
        </header>

        {!isEmbed && (
          <div className={`center-controls ${paused && !fatal && !comparing && !keysOpen && !(showUpNext && ended) ? "show" : ""}`} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
            <button className="cc-btn" onClick={() => seek(-10)} aria-label="Back 10 seconds"><Icon name="replay10" size={24} /></button>
            <button className="cc-btn play" onClick={toggle} aria-label="Play"><Icon name="play" size={28} /></button>
            <button className="cc-btn" onClick={() => seek(10)} aria-label="Forward 10 seconds"><Icon name="fwd10" size={24} /></button>
          </div>
        )}

        {!isEmbed && (
          <footer className="pbot" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
            <Scrubber
              ph={playhead}
              dur={dur}
              thumb={thumb}
              dragging={dragging}
              hoverStore={hoverStore}
              intro={sk?.intro}
              outro={sk?.outro}
              ticks={ticks}
              scrubRef={scrubRef}
              partAt={partAt}
              onPointerDown={onScrubDown}
              onPointerMove={onScrubMove}
              onPointerUp={onScrubUp}
              onPointerCancel={onScrubCancel}
              onPointerLeave={onScrubLeave}
              onSeekTo={seekTo}
            />
            {quick && (
              <QuickMenu
                key={quick}
                kind={quick}
                onClose={closeQuick}
                onMore={() => setSheet(quick)}
                subTracks={subTracks}
                selectedSub={selectedSub}
                onSub={chooseSub}
                offset={offset}
                timingUnsupported={timingShiftUnsupported}
                onNudge={nudge}
                onResetOffset={resetOffset}
                audio={audio}
                onAudio={onAudio ? changeAudio : undefined}
                audioTracks={audioTracks}
                selectedAudioTrack={selectedAudioTrack}
                onAudioTrack={chooseAudioTrack}
                audioFx={audioFx}
                onAudioFx={toggleAudioFx}
                enhance={enhance}
                onEnhance={pickEnhance}
                speed={speed}
                onSpeed={setSpeed}
                levels={levels}
                level={level}
                onLevel={chooseLevel}
              />
            )}
            <div className="prow">
              <div className="pc">
                <button className={`pbtn play-toggle ${playing ? "" : "is-play"}`} onClick={toggle} aria-label={playing ? "Pause" : "Play"}><Icon name={playing ? "pause" : "play"} size={20} /></button>
                <button className="pbtn icon" onClick={() => seek(-10)} aria-label="Back 10 seconds"><Icon name="replay10" size={20} /></button>
                <button className="pbtn icon" onClick={() => seek(10)} aria-label="Forward 10 seconds"><Icon name="fwd10" size={20} /></button>
                {onNext && <button className="pbtn icon" onClick={goNext} aria-label="Next episode" title="Next episode (N)"><Icon name="next" size={20} /></button>}
                <div className="vol" onWheel={onWheelVolume}>
                  <button className="pbtn icon" onClick={() => toggleMute()} aria-label={muted || vol === 0 ? "Unmute" : "Mute"} title={muted || vol === 0 ? "Unmute (M)" : "Mute (M)"}><Icon name={muted || vol === 0 ? "mute" : "vol"} size={20} /></button>
                  <input
                    type="range"
                    min={0}
                    max={MAX_VOL}
                    step={0.05}
                    value={muted ? 0 : vol}
                    style={{ ["--v" as any]: `${((muted ? 0 : vol) / MAX_VOL) * 100}%`, ["--mark" as any]: `${(1 / MAX_VOL) * 100}%` }}
                    onChange={(e) => setVolumeLevel(Number(e.target.value))}
                    aria-label="Volume"
                  />
                  {!muted && vol > 1.001 && <span className="vol-boost">{Math.round(vol * 100)}%</span>}
                </div>
                <TimeReadout ph={playhead} dur={dur} timeLeft={timeLeft} onToggle={toggleTimeLeft} />
              </div>
              <div className="pc">
                {audio && onAudio && <AudioToggle compact value={audio} onChange={changeAudio} />}
                <button
                  className={`pbtn icon sub-pill-btn ${primTrack || secTrack ? "lit" : ""} ${sheet === "subtitles" || quick === "subtitles" ? "on" : ""}`}
                  onClick={(e) => openQuick("subtitles", e)}
                  aria-haspopup="dialog"
                  aria-expanded={quick === "subtitles"}
                  title="Subtitles (C toggles · Shift+C cycles)"
                  aria-label="Subtitles"
                >
                  <Icon name="subtitles" size={20} />
                  {subPillText && <span className={`sub-pill-badge ${secTrack ? "dual" : ""}`}>{subPillText}</span>}
                </button>
                <button
                  className={`pbtn icon ${sheet === "audio" || quick === "audio" ? "on" : ""}`}
                  onClick={(e) => openQuick("audio", e)}
                  aria-haspopup="dialog"
                  aria-expanded={quick === "audio"}
                  aria-label="Audio"
                  title="Audio & sound"
                >
                  <Icon name="sliders" size={19} />
                </button>
                <button
                  className={`pbtn chipbtn ${sheet === "picture" || quick === "picture" ? "on" : ""}`}
                  onClick={(e) => openQuick("picture", e)}
                  aria-haspopup="dialog"
                  aria-expanded={quick === "picture"}
                  title={enhancing === "error" && enhError ? `Native fallback: ${enhError}` : "Picture & playback"}
                >
                  {shownQ != null && shownQ >= 2160 && <span className="q">4K</span>}
                  {enhance !== "off" && <span className={`enh-dot ${enhancing}`} title={enhancing === "error" ? enhError ?? "Native playback fallback" : enhMode.name} />}
                  <span>
                    {shownQ ? (shownQ >= 2160 ? "" : `${shownQ}p`) : "Auto"}
                    {enhance !== "off" && enhancing === "error" ? " · Native" : ""}
                    {speed !== 1 ? ` · ${speed}×` : ""}
                  </span>
                </button>
                {pipOk && <button className={`pbtn icon ${pipOn ? "on" : ""}`} onClick={() => void togglePip()} aria-label="Picture-in-picture" aria-pressed={pipOn} title="Picture-in-picture (P)"><Icon name="pip" size={20} /></button>}
                <button className="pbtn icon" onClick={toggleFull} aria-label="Fullscreen" title="Fullscreen (F)"><Icon name={isFull ? "unfull" : "full"} size={20} /></button>
              </div>
            </div>
          </footer>
        )}
      </div>

      {!isEmbed && rewatchIntroAt != null && !inIntro && !inOutro && (
        <button
          className="skip-btn"
          onClick={(e) => {
            e.stopPropagation();
            seekTo(rewatchIntroAt);
            setRewatchIntroAt(null);
          }}
        >
          <Icon name="rew" size={16} /> Watch intro
        </button>
      )}

      {!isEmbed && (inIntro || inOutro) && (
        <button
          className="skip-btn"
          title="Shortcut: X"
          onClick={(e) => {
            e.stopPropagation();
            skipActive();
          }}
        >
          {inIntro ? "Skip intro" : "Skip credits"} <Icon name="next" size={16} />
        </button>
      )}

      {askStill > 0 && (
        <StillWatchingCard
          title={title}
          count={askStill}
          still={media?.backdrop}
          onContinue={() => {
            noteUserInput();
            setAskStill(0);
            goNext();
          }}
          onStop={() => {
            setAskStill(0);
            leave();
          }}
        />
      )}

      {showFinale && (
        <FinaleCard
          title={title}
          season={season}
          still={media?.backdrop}
          film={episode == null}
          next={nextTitle}
          onOpenNext={
            onOpenTitle &&
            ((m) => {
              saveNowRef.current();
              onOpenTitle(m);
            })
          }
          onBackToShow={() => {
            saveNowRef.current();
            if (onInfo) goInfo();
            else leave();
          }}
          onDismiss={() => setUpNextDismissed(true)}
        />
      )}

      {showUpNext && askStill === 0 && (
        <UpNext
          label={episodes?.nextLabel ?? nextLabel ?? "Next episode"}
          still={media?.backdrop}
          seconds={ended || !Number.isFinite(remaining) ? 0 : Math.ceil(remaining)}
          auto={!!autoNext && sleepTimer?.kind !== "episode" && !sleptHere && !autoplayHeld()}
          onPlay={goNext}
          onDismiss={() => setUpNextDismissed(true)}
        />
      )}

      {showCaughtUp && (
        <CaughtUpCard
          nextAiring={nextAiring ?? episodes?.nextAiring}
          still={media?.backdrop}
          onBackToShow={() => {
            saveNowRef.current();
            if (onInfo) goInfo();
            else leave();
          }}
          onDismiss={() => setUpNextDismissed(true)}
        />
      )}

      {fatal && (
        <FailureCard
          fatal={fatal}
          hasOtherServer={hasOtherServer}
          onRetry={onRetry}
          onInfo={onInfo}
          nextServer={nextServer}
          refreshServerList={refreshServerList}
          setSheet={setSheet}
          goInfo={goInfo}
        />
      )}

      {offline && !fatal && (
        <OfflineCard cur={cur} resumeAt={resumeAt} resumeAfterReconnect={resumeAfterReconnect} flash={flash} setSheet={setSheet} />
      )}

      {/* inert while closed: off-screen controls must not take focus or be read out. */}
      <aside ref={sheetInd} className={`psheet ${sheet ? "open" : ""}`} aria-hidden={!sheet} {...(sheet ? {} : { inert: "" })}>
        <div className="ps-head">
          <div className="ps-tabs" role="tablist">
            <button role="tab" aria-selected={sheet === "servers"} className={sheet === "servers" ? "on" : ""} onClick={() => setSheet("servers")}>Servers</button>
            {episodes && <button role="tab" aria-selected={sheet === "episodes"} className={sheet === "episodes" ? "on" : ""} onClick={() => setSheet("episodes")}>Episodes</button>}
            <button role="tab" aria-selected={sheet === "subtitles"} className={sheet === "subtitles" ? "on" : ""} onClick={() => setSheet("subtitles")}>Subtitles</button>
            {!isEmbed && <button role="tab" aria-selected={sheet === "transcript"} className={sheet === "transcript" ? "on" : ""} onClick={() => setSheet("transcript")}>Transcript</button>}
            <button role="tab" aria-selected={sheet === "audio"} className={sheet === "audio" ? "on" : ""} onClick={() => setSheet("audio")}>Audio</button>
            <button role="tab" aria-selected={sheet === "picture"} className={sheet === "picture" ? "on" : ""} onClick={() => setSheet("picture")}>Picture</button>
            {media?.key && <button role="tab" aria-selected={sheet === "cast"} className={sheet === "cast" ? "on" : ""} onClick={() => setSheet("cast")}>Cast</button>}
          </div>
          <button className="pbtn icon" onClick={() => setSheet(null)} aria-label="Close"><Icon name="x" size={16} /></button>
        </div>

        <div className="ps-body" key={sheet ?? "none"}>
          {sheet === "servers" && (
            <ServerSheet
              snap={snap}
              playingKey={isActivelyStreaming ? activeKey : undefined}
              busyKey={checking ?? (isConnecting ? activeKey : null)}
              busyNote={checking ? "Checking…" : "Connecting…"}
              onPick={pickServer}
              onCheckAll={triggerCheckStandbys}
              onStop={stopChecking}
              onRefreshList={onRetry ? refreshServerList : undefined}
            />
          )}

          {sheet === "episodes" && episodes && <EpisodeSheet nav={episodes} onPick={pickEpisode} />}

          {sheet === "subtitles" && (
            <SubtitleSheet
              isEmbed={isEmbed}
              tracks={subTracks}
              selectedId={selectedSub}
              secondaryId={secondarySub}
              onSelectPrimary={chooseSub}
              onSelectSecondary={chooseSecondary}
              offset={offset}
              secondaryOffset={secOffset}
              timingUnsupported={timingShiftUnsupported}
              onNudge={nudge}
              onResetOffset={resetOffset}
              onNudgeSecondary={nudgeSecondary}
              onResetSecondaryOffset={resetSecondaryOffset}
              onUploadFiles={(files) => void addSubtitleFiles(files)}
              subPref={pref}
              onPatchPref={patchPref}
              media={media}
              season={epSeason}
              episode={epNumber}
              canSaveSidecar={canSaveSidecar}
              onSaveSidecar={(track) => void saveSidecar(track)}
              savingTrackId={savingTrackId}
              savedTrackIds={savedTrackIds}
              onlineResults={onlineResults}
              onlineLoading={onlineLoading}
              onlineSearched={onlineSearched}
              onlineError={onlineError}
              onSearchOnline={(qTitle, qLang, epOverride) => void searchOnline(qTitle, qLang, epOverride)}
              onLoadOnline={(res, asDual) => void loadOnlineResult(res, asDual)}
              loadingOnlineId={loadingOnlineId}
              loadedOnlineMap={loadedOnlineMap}
              isAssTrack={isPrimAss}
            />
          )}

          {sheet === "audio" && (
            <AudioPanel
              audio={audio}
              onAudio={onAudio}
              changeAudio={changeAudio}
              audioTracks={audioTracks}
              selectedAudioTrack={selectedAudioTrack}
              chooseAudioTrack={chooseAudioTrack}
              isEmbed={isEmbed}
              muted={muted}
              vol={vol}
              setVolumeLevel={setVolumeLevel}
              flash={flash}
              audioFx={audioFx}
              toggleAudioFx={toggleAudioFx}
              cur={cur}
            />
          )}

          {sheet === "transcript" && !isEmbed && (
            <TranscriptSheet
              ph={playhead}
              primary={primTrack ? trackData[primTrack.id]?.cues ?? primTrack.cues : undefined}
              secondary={secTrack ? trackData[secTrack.id]?.cues ?? secTrack.cues : undefined}
              primaryOffset={offset}
              secondaryOffset={secOffset}
              primaryLabel={primTrack?.label}
              secondaryLabel={secTrack?.label}
              onSeek={seekFromTranscript}
              onSyncTo={syncFromTranscript}
            />
          )}

          {sheet === "picture" && (
            <PicturePanel
              isEmbed={isEmbed}
              vivid={vivid}
              setVivid={setVivid}
              enhance={enhance}
              pickEnhance={pickEnhance}
              profile={enhProfile}
              setProfile={setEnhProfile}
              strain={enhStrain}
              retryEnhance={retryEnhance}
              enhancing={enhancing}
              enhError={enhError}
              enhStats={enhStats}
              comparing={comparing}
              setCompareAt={setCompareAt}
              cinemaGlow={cinemaGlow}
              videoFit={videoFit}
              setVideoFit={setVideoFit}
              flash={flash}
              sleepTimer={sleepTimer}
              pickSleepTimer={pickSleepTimer}
              episodes={episodes}
              speed={speed}
              setSpeed={setSpeed}
              levels={levels}
              level={level}
              chooseLevel={chooseLevel}
            />
          )}
          {sheet === "cast" && (
            <CastPanel media={media} castDetail={castDetail} castLoading={castLoading} onInfo={onInfo} goInfo={goInfo} />
          )}
        </div>
      </aside>

      {bump && (
        <div className={`seek-bump ${bump.total > 0 ? "fwd" : "back"} ${bump.again ? "again" : ""}`} key={bump.n} aria-hidden>
          <Icon name={bump.total > 0 ? "fwd" : "rew"} size={22} />
          <span>{bump.total > 0 ? "+" : "−"}{Math.abs(bump.total)}s</span>
        </div>
      )}

      {keysOpen && <ShortcutsDialog pkeysRef={pkeysRef} setKeysOpen={setKeysOpen} />}

      {dragOverSub && !isEmbed && (
        <div className="drop-sub-overlay" aria-hidden>
          <div className="drop-sub-card">
            <Icon name="subtitles" size={38} />
            <strong>Drop subtitle file to load</strong>
            <span>Supports .srt, .vtt, .ass, .ssa</span>
          </div>
        </div>
      )}

      {toast && (
        <div className={`ptoast ${toast.out ? "out" : ""}`} key={toast.id} role="status" aria-live="polite">
          <i className="dot" />
          {toast.msg}
          {toast.meter && (
            <span className="pt-meter" aria-hidden style={toast.meter.mark != null ? { ["--mark" as string]: `${toast.meter.mark * 100}%` } : undefined}>
              <i style={{ transform: `scaleX(${Math.max(0, Math.min(1, toast.meter.v))})` }} />
            </span>
          )}
        </div>
      )}
    </div>
  );
}

