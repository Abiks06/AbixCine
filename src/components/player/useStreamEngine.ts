/**
 * The stream engine: attaches the chosen candidate to the <video> (hls.js, Shaka for DASH,
 * plain files, torrents, local files with FFmpeg-prepared audio), audio-track choice, the
 * start/stall watchdog, mid-stream token refresh and failover hand-off. Lifted verbatim out of
 * Player.tsx (PERF-06): same hooks in the same order, with the player's state passed in.
 */
import type Hls from "hls.js";
import type { Fragment } from "hls.js";
import type shaka from "shaka-player";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef } from "react";
import { DashCueCollector } from "../../lib/dashCues";
import { langLabel, preferredAudioTrackIndex } from "../../lib/subtitles";
import { getSettings, type Audio } from "../../lib/settings";
import type { StreamCandidate } from "../../sources/types";
import { shouldHandlePlainVideoError } from "../../lib/playerControls";
import { initStreamGateway, isUrlTokenExpired, localFileUrl, native, playbackUrl, proxyUrl, reportGatewayFailure, streamGatewayActive, unwrapProxyUrl } from "../../sources/native";
import type { SourceSession } from "../../sources/session";
import { type UnifiedSubTrack } from "../SubtitleSheet";
import { candKey, type TrackCueCache } from "./shared";
import { canDecodeHevc, isHevcCodec, noteHevcFailed } from "../../lib/hevcSupport";
import { dropAudioContext, resumeAudioFx } from "../../lib/audioFx";
import { bufferedAhead } from "./shared";
import { afterRefusedStart, bufferedTotal, createFreezeWatch, createPictureWatch, createStartGuard, isStuck, playbackLogLine, START_CAP_MS } from "../../lib/playbackWatch";
import { logPlayback } from "../../lib/startup";
import {
  canConvertOnline,
  convertFurther,
  levelFor,
  mayNeedConversion,
  nextRemoteToken,
  probeRemote,
  remoteCovers,
  startRemote,
  stopRemote,
  wasCutShort,
  type ConvertLevel,
  type RemoteAudioTrack,
  type RemoteProbe,
} from "../../lib/remoteMedia";
import type * as React from "react";
import { levelForHeight } from "../../lib/showQuality";
import { decodesHere, MIN_HD_QUALITY, pickHlsStart } from "../../sources/hd";
import { bufferGoal, createLadder, FULL_BUFFER_SEC, type Ladder } from "../../lib/qualityLadder";
import { normalizeVideoResolution } from "../../lib/downloadRank";

/** A stream that hasn't started in this long may drop below HD: the line can't carry it. */
const HD_START_PATIENCE_MS = 6000;
/** Just under 1280x536, the smallest frame that counts as 720p (a wide film). */
const HD_MIN_PIXELS = 680_000;
const PACE_MS = 500;
/** With less than this left to play, a change of video format needs the decoder restarted. */
const CODEC_CHANGE_MARGIN_SEC = 1;

export interface StreamEngineContext {
  activeCurUrlRef: React.MutableRefObject<string>;
  activeSessionRef: React.MutableRefObject<number>;
  activeTorrentIdRef: React.MutableRefObject<number | null>;
  attachIdentityRef: React.MutableRefObject<string>;
  attachStartRef: React.MutableRefObject<number>;
  audio: Audio | undefined;
  audioTracks: { id: number; label: string; lang: string; }[];
  clearStall: () => void;
  cur: StreamCandidate | undefined;
  curRef: React.MutableRefObject<StreamCandidate | undefined>;
  dashCollectorRef: React.MutableRefObject<DashCueCollector | null>;
  dashHeightsRef: React.MutableRefObject<number[]>;
  dashSubIdRef: React.MutableRefObject<string | null>;
  /** Turn sound effects and boost off for this visit; false when none run on the current video. */
  dropSoundEffects: () => boolean;
  embedPos: React.MutableRefObject<{ time: number; duration: number; }>;
  evaluateCuesRef: React.MutableRefObject<() => void>;
  failover: (why: string, forSession?: number, detail?: string) => void;
  flash: (msg: string) => void;
  forceLocalRemuxRef: React.MutableRefObject<boolean>;
  hlsRef: React.MutableRefObject<Hls | null>;
  /** Paused on purpose before anything played: opening it must not start it. */
  intentionallyPausedRef: React.MutableRefObject<boolean>;
  initPtsRef: React.MutableRefObject<number | null>;
  keepPausedRef: React.MutableRefObject<boolean>;
  knownDurationRef: React.MutableRefObject<number>;
  localAudioModeRef: React.MutableRefObject<boolean>;
  localAudioRef: React.MutableRefObject<number | null>;
  manualAudio: React.MutableRefObject<boolean>;
  mediaOffsetRef: React.MutableRefObject<number>;
  mountedRef: React.MutableRefObject<boolean>;
  originalLanguage: string | undefined;
  patchTrackData: (url: string, id: string, entry: TrackCueCache) => void;
  /** The failed stream was paused: the server that takes over stays paused too. */
  carryPausedRef: React.MutableRefObject<boolean>;
  /** Where the viewer asked to go, until the stream is there. */
  pendingSeekRef: React.MutableRefObject<number | null>;
  /** The picture size the viewer picked, kept across servers and episodes; undefined is Auto. */
  pinnedHeightRef: React.MutableRefObject<number | undefined>;
  preparingLocal: boolean;
  preparingTorrent: boolean;
  refreshCtlRef: React.MutableRefObject<AbortController | null>;
  resumeAt: React.MutableRefObject<number>;
  retrySeq: number;
  saveNowRef: React.MutableRefObject<() => void>;
  secondarySubRef: React.MutableRefObject<string | null>;
  selectedAudioTrack: number;
  selectedSubRef: React.MutableRefObject<string | null>;
  session: SourceSession;
  setActiveLevel: React.Dispatch<React.SetStateAction<number>>;
  setAudioTracks: React.Dispatch<React.SetStateAction<{ id: number; label: string; lang: string; }[]>>;
  setDur: React.Dispatch<React.SetStateAction<number>>;
  setEmbedClock: React.Dispatch<React.SetStateAction<{ time: number; duration: number; }>>;
  setEnded: React.Dispatch<React.SetStateAction<boolean>>;
  setFatal: React.Dispatch<React.SetStateAction<{ why: string; server?: string | undefined; } | null>>;
  setHasStarted: React.Dispatch<React.SetStateAction<boolean>>;
  setHlsReady: React.Dispatch<React.SetStateAction<boolean>>;
  setHlsSubs: (tracks: UnifiedSubTrack[]) => void;
  setLevel: React.Dispatch<React.SetStateAction<number>>;
  setLevels: React.Dispatch<React.SetStateAction<{ height: number; }[]>>;
  setLiveStreamId: React.Dispatch<React.SetStateAction<string | null>>;
  setMediaOffsetSec: React.Dispatch<React.SetStateAction<number>>;
  setNativeSubs: (tracks: UnifiedSubTrack[]) => void;
  setPlaying: React.Dispatch<React.SetStateAction<boolean>>;
  setPreparingLocal: React.Dispatch<React.SetStateAction<boolean>>;
  setLocalPreparePct: React.Dispatch<React.SetStateAction<number | null>>;
  setPreparingTorrent: React.Dispatch<React.SetStateAction<boolean>>;
  setRecovering: React.Dispatch<React.SetStateAction<boolean>>;
  setRetrySeq: React.Dispatch<React.SetStateAction<number>>;
  setSelectedAudioTrack: React.Dispatch<React.SetStateAction<number>>;
  setTime: (t: number) => void;
  setVideoGen: React.Dispatch<React.SetStateAction<number>>;
  setVideoHeight: React.Dispatch<React.SetStateAction<number | undefined>>;
  setWaiting: React.Dispatch<React.SetStateAction<boolean>>;
  shakaRef: React.MutableRefObject<shaka.Player | null>;
  stallTimer: React.MutableRefObject<number | undefined>;
  started: React.MutableRefObject<boolean>;
  stopActiveTorrent: () => void;
  streamIdentityRef: React.MutableRefObject<string>;
  video: React.RefObject<HTMLVideoElement>;
  /** Changes when the <video> element itself is replaced. */
  videoGen: number;
}

/** A track inside a file, as the audio menu lists it. */
const fileAudioOption = (a: RemoteAudioTrack) => {
  const ch = a.channels === 6 ? " 5.1" : a.channels === 8 ? " 7.1" : a.channels === 1 ? " mono" : "";
  const base = a.title || (a.language ? langLabel(a.language) : `Track ${a.index + 1}`);
  return { id: a.index, label: `${base}${ch}`, lang: a.language ?? "und" };
};

export function useStreamEngine(ctx: StreamEngineContext) {
  const {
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
  } = ctx;
  /* ----------------------------------------------------------------- audio */

  const plainMediaActiveRef = useRef(false);
  const shakaDestroyRef = useRef<Promise<void> | null>(null);
  const gatewayFallbackKeyRef = useRef<string | null>(null);
  /** The audio track chosen by hand, to find it again when the same stream is opened anew. */
  const pickedAudioRef = useRef<{ lang?: string; name?: string } | null>(null);
  /** Audio tracks of this attach whose playlist won't load. */
  const deadAudioRef = useRef(new Set<number>());
  const seekAndPlayRef = useRef<() => void>(() => {});
  /** Picks the version of the current HLS stream while the viewer leaves the quality on Auto. */
  const ladderRef = useRef<{ make: () => Ladder | null; auto: Ladder | null } | null>(null);

  /** The online conversion running for this attach, 0 when there is none. */
  const remoteTokenRef = useRef(0);
  /** How far the current online file had to be converted, and what is in it. */
  const remoteRef = useRef<{ key: string; level: ConvertLevel; probe: RemoteProbe | null }>({ key: "", level: 0, probe: null });
  const remoteSeekRef = useRef(0);
  const remoteSeekTimerRef = useRef<number>();
  /** Where a conversion last ended early: twice at the same spot is the real end. */
  const remoteCutAtRef = useRef(-1);
  const stopRemoteConversion = () => {
    clearTimeout(remoteSeekTimerRef.current);
    remoteSeekRef.current += 1;
    stopRemote(remoteTokenRef.current);
    remoteTokenRef.current = 0;
  };
  /** Leaving this attach: the next one starts where the viewer is, or where they asked to go. */
  const rememberSpot = (v: HTMLVideoElement) => {
    if (pendingSeekRef.current != null) resumeAt.current = pendingSeekRef.current;
    else if (v.currentTime > 1) resumeAt.current = mediaOffsetRef.current + v.currentTime;
  };
  /** Paused by the viewer, or about to open paused: a new attach mustn't start playing by itself. */
  const isHeldPaused = (v: HTMLVideoElement | null) =>
    keepPausedRef.current || intentionallyPausedRef.current || Boolean(started.current && v?.paused && !v.ended);
  /** The same attach opens its stream another way: same spot, and it has to prove itself again. */
  const beginAgain = (v: HTMLVideoElement) => {
    rememberSpot(v);
    keepPausedRef.current = isHeldPaused(v);
    started.current = false;
    setHasStarted(false);
    setWaiting(true);
  };
  /** Attach the same stream again, from `at` when given. */
  const reattach = (at?: number) => {
    const v = video.current;
    if (at != null) pendingSeekRef.current = at;
    keepPausedRef.current = isHeldPaused(v);
    activeSessionRef.current += 1;
    setWaiting(true);
    setRetrySeq((n) => n + 1);
  };
  /** The online file didn't play the way it was opened: convert it (further) before giving up on its server. */
  const convertInstead = (): boolean => {
    const c = curRef.current;
    if (!canConvertOnline(c)) return false;
    const key = candKey(c);
    const last = remoteRef.current.key === key ? remoteRef.current : { key, level: 0 as ConvertLevel, probe: null };
    const next = convertFurther(last.level, last.probe?.videoCodec);
    if (next == null) return false;
    // Repacked properly and still no picture: it is the decoder, so the next HEVC file isn't tried that way.
    if (last.level === 1 && next === 2) noteHevcFailed(c.probe?.quality ?? c.quality);
    remoteRef.current = { ...last, level: next };
    reattach();
    return true;
  };
  /** Jump inside a converted stream: only a window around the viewer exists, so a far jump converts from there. */
  const seekConverted = (at: number): boolean => {
    const token = remoteTokenRef.current;
    const v = video.current;
    if (!token || !v) return false;
    clearTimeout(remoteSeekTimerRef.current);
    const mine = (remoteSeekRef.current += 1);
    const rel = at - mediaOffsetRef.current;
    const land = () => {
      pendingSeekRef.current = null;
      v.currentTime = rel;
      setTime(at);
    };
    for (let i = 0; i < v.buffered.length; i++) {
      if (rel >= v.buffered.start(i) && rel < v.buffered.end(i) - 0.25) {
        land();
        return true;
      }
    }
    pendingSeekRef.current = at;
    setTime(at);
    // Several quick presses are one jump.
    remoteSeekTimerRef.current = window.setTimeout(() => {
      void remoteCovers(token, rel).then((covered) => {
        if (mine !== remoteSeekRef.current || token !== remoteTokenRef.current) return;
        if (covered && !preparingLocalRef.current) land();
        else reattach(at);
      });
    }, 350);
    return true;
  };
  /** The converted stream ended. True when that wasn't the film's end and it is being picked up again. */
  const resumeCutConversion = (): boolean => {
    const v = video.current;
    if (!remoteTokenRef.current || !v) return false;
    const at = mediaOffsetRef.current + v.currentTime;
    if (!wasCutShort(at, knownDurationRef.current)) return false;
    if (remoteCutAtRef.current >= 0 && Math.abs(at - remoteCutAtRef.current) < 30) {
      // Near the end the stated length was simply wrong. Anywhere else the server stopped there, and
      // the film mustn't count as watched.
      const left = knownDurationRef.current - at;
      if (left < 120 || at > knownDurationRef.current * 0.9) return false;
      failover("stream was cut short", activeSessionRef.current);
      return true;
    }
    remoteCutAtRef.current = at;
    reattach(at);
    keepPausedRef.current = false;
    return true;
  };
  const preparingLocalRef = useRef(preparingLocal);
  preparingLocalRef.current = preparingLocal;

  const destroyAttachedPlayers = () => {
    plainMediaActiveRef.current = false;
    ladderRef.current = null;
    hlsRef.current?.destroy();
    hlsRef.current = null;
    const sp = shakaRef.current;
    shakaRef.current = null;
    dashHeightsRef.current = [];
    if (sp) {
      const done = sp.destroy().catch(() => {});
      shakaDestroyRef.current = done.then(() => {
        if (shakaDestroyRef.current === done) shakaDestroyRef.current = null;
      });
    }
  };
  /**
   * Leaving the player (or moving to a web player, which drops the <video>): stop the element's own
   * download too. A detached video with a plain file or torrent URL keeps fetching until it is
   * garbage-collected. A switch between our own streams skips this: the next attach resets it.
   */
  const releaseMediaIfUnmounted = (v: HTMLVideoElement) => {
    if (mountedRef.current && v.isConnected) return;
    plainMediaActiveRef.current = false;
    try {
      v.pause();
      v.removeAttribute("src");
      v.load();
    } catch {
      /* already gone */
    }
  };

  /** The track to play: the one chosen by hand if there is one, else what matches sub (Japanese) or dub (English). */
  const wantedAudioTrack = (tracks: { lang?: string; name?: string }[]) => {
    if (!manualAudio.current) return preferredAudioTrackIndex(tracks, audio, originalLanguage);
    const want = pickedAudioRef.current;
    if (!want) return -1;
    const same = tracks.findIndex((t) => t.lang === want.lang && t.name === want.name);
    return same >= 0 || !want.lang ? same : tracks.findIndex((t) => t.lang === want.lang);
  };
  /** On a stream with several audio tracks, play the right one. */
  const pickAudioTrack = () => {
    const hls = hlsRef.current;
    if (hls && hls.audioTracks.length > 1) {
      const i = wantedAudioTrack(hls.audioTracks.map((t, n) => (deadAudioRef.current.has(n) ? {} : { lang: t.lang, name: t.name })));
      if (i >= 0) {
        if (i !== hls.audioTrack) hls.audioTrack = i;
        setSelectedAudioTrack(i);
      }
      return;
    }
    const sp = shakaRef.current;
    if (sp) {
      const dashAudio = sp.getAudioTracks();
      if (dashAudio.length > 1) {
        const i = wantedAudioTrack(dashAudio.map((t) => ({ name: t.label ?? undefined, lang: t.language })));
        if (i >= 0 && dashAudio[i]) {
          if (!dashAudio[i].active) sp.selectAudioTrack(dashAudio[i]);
          setSelectedAudioTrack(i);
        }
      }
      return;
    }
    const tracks = (video.current as (HTMLVideoElement & { audioTracks?: ArrayLike<{ label?: string; language?: string; enabled: boolean }> }) | null)?.audioTracks;
    if (tracks && tracks.length > 1) {
      const found = wantedAudioTrack(Array.from(tracks, (track) => ({ lang: track.language, name: track.label })));
      if (found >= 0) {
        for (let i = 0; i < tracks.length; i++) tracks[i].enabled = i === found;
        setSelectedAudioTrack(found);
      } else {
        setSelectedAudioTrack(Array.from(tracks).findIndex((track) => track.enabled));
      }
    }
  };
  const chooseAudioTrack = (id: number) => {
    const hls = hlsRef.current;
    const sp = shakaRef.current;
    if (localAudioModeRef.current && (curRef.current?.localPath || canConvertOnline(curRef.current))) {
      if (id === selectedAudioTrack) return;
      // Prepare (or reuse) the copy with this track, and pick up where the viewer was.
      const v = video.current;
      if (!curRef.current.localPath) activeSessionRef.current += 1;
      manualAudio.current = true;
      localAudioRef.current = id;
      if (v && v.currentTime > 1) resumeAt.current = mediaOffsetRef.current + v.currentTime;
      keepPausedRef.current = Boolean(v?.paused && v.currentTime > 1);
      setSelectedAudioTrack(id);
      flash(`Audio: ${audioTracks.find((t) => t.id === id)?.label ?? `Track ${id + 1}`} · preparing…`);
      setRetrySeq((n) => n + 1);
      return;
    }
    if (hls?.audioTracks[id]) {
      manualAudio.current = true;
      pickedAudioRef.current = { lang: hls.audioTracks[id].lang, name: hls.audioTracks[id].name };
      hls.audioTrack = id;
    } else if (sp) {
      const dashAudio = sp.getAudioTracks();
      if (!dashAudio[id]) return;
      manualAudio.current = true;
      pickedAudioRef.current = { lang: dashAudio[id].language, name: dashAudio[id].label ?? undefined };
      sp.selectAudioTrack(dashAudio[id]);
    } else {
      const tracks = (video.current as (HTMLVideoElement & { audioTracks?: ArrayLike<{ label?: string; language?: string; enabled: boolean }> }) | null)?.audioTracks;
      if (!tracks?.[id]) return;
      manualAudio.current = true;
      pickedAudioRef.current = { lang: tracks[id].language, name: tracks[id].label };
      for (let i = 0; i < tracks.length; i++) tracks[i].enabled = i === id;
    }
    setSelectedAudioTrack(id);
    flash(`Audio: ${audioTracks.find((t) => t.id === id)?.label ?? `Track ${id + 1}`}`);
  };

  // WebViews that expose embedded tracks can switch them directly; HLS tracks are handled above.
  useEffect(() => {
    const v = video.current;
    if (!v || cur?.kind !== "file") return;

    type NativeAudioTrack = { label?: string; language?: string; enabled: boolean };
    type NativeAudioTrackList = ArrayLike<NativeAudioTrack> & EventTarget;
    const nativeVideo = v as HTMLVideoElement & { audioTracks?: NativeAudioTrackList };
    let audioList: NativeAudioTrackList | undefined;

    const refreshAudio = () => {
      // The list comes from the file itself (probe_local_audio): the WebView's empty one mustn't replace it.
      if (localAudioModeRef.current) return;
      const next = nativeVideo.audioTracks;
      if (next !== audioList) {
        audioList?.removeEventListener("addtrack", refreshAudio);
        audioList?.removeEventListener("removetrack", refreshAudio);
        audioList?.removeEventListener("change", refreshAudio);
        audioList = next;
        audioList?.addEventListener("addtrack", refreshAudio);
        audioList?.addEventListener("removetrack", refreshAudio);
        audioList?.addEventListener("change", refreshAudio);
      }
      const tracks = Array.from(audioList ?? []);
      setAudioTracks(tracks.map((track, i) => ({
        id: i,
        label: track.label || track.language || `Track ${i + 1}`,
        lang: track.language || "und",
      })));
      const enabled = tracks.findIndex((track) => track.enabled);
      setSelectedAudioTrack(enabled);
      if (!manualAudio.current && tracks.length > 1) pickAudioTrack();
    };

    const refreshSubtitles = () => {
      if (hlsRef.current) {
        for (let i = 0; i < v.textTracks.length; i++) {
          if (v.textTracks[i].mode === "showing") v.textTracks[i].mode = "hidden";
        }
        return;
      }
      const activeCur = curRef.current;
      const hasEmbeddedCandidate =
        (activeCur?.providerId === "local" || activeCur?.providerId === "downloads") &&
        Boolean(activeCur.subtitles?.some((t) => t.source === "embedded" || t.streamIndex != null || t.url.startsWith("embedded://")));
      if (hasEmbeddedCandidate) {
        for (let i = 0; i < v.textTracks.length; i++) {
          if (v.textTracks[i].mode !== "disabled") v.textTracks[i].mode = "disabled";
        }
        setNativeSubs([]);
        return;
      }
      const currentPrim = selectedSubRef.current;
      const currentSec = secondarySubRef.current;
      const tracks: UnifiedSubTrack[] = [];
      for (let i = 0; i < v.textTracks.length; i++) {
        const track = v.textTracks[i];
        if (track.kind !== "subtitles" && track.kind !== "captions") continue;
        const id = `native-sub-${i}`;
        const isSelected = id === currentPrim || id === currentSec;
        if (track.mode === "showing") {
          track.mode = isSelected ? "hidden" : "disabled";
        } else if (!isSelected && track.mode !== "disabled") {
          track.mode = "disabled";
        }
        tracks.push({
          id,
          label: track.label || track.language || `Track ${i + 1}`,
          lang: track.language || "und",
          origin: "native" as const,
          nativeTrack: track,
        });
      }
      setNativeSubs(tracks);
    };

    v.addEventListener("loadedmetadata", refreshAudio);
    v.textTracks.addEventListener("addtrack", refreshSubtitles);
    v.textTracks.addEventListener("removetrack", refreshSubtitles);
    v.textTracks.addEventListener("change", refreshSubtitles);
    refreshAudio();
    refreshSubtitles();
    return () => {
      v.removeEventListener("loadedmetadata", refreshAudio);
      v.textTracks.removeEventListener("addtrack", refreshSubtitles);
      v.textTracks.removeEventListener("removetrack", refreshSubtitles);
      v.textTracks.removeEventListener("change", refreshSubtitles);
      audioList?.removeEventListener("addtrack", refreshAudio);
      audioList?.removeEventListener("removetrack", refreshAudio);
      audioList?.removeEventListener("change", refreshAudio);
    };
  }, [cur?.url, videoGen]); // eslint-disable-line react-hooks/exhaustive-deps

  /** The viewer picked a version of an HLS stream, or -1 for Auto. False when none is playing. */
  const chooseHlsLevel = (index: number): boolean => {
    const hls = hlsRef.current;
    if (!hls) return false;
    const ladder = ladderRef.current;
    if (ladder) ladder.auto = index === -1 ? ladder.make() : null;
    // From the next segment on. `currentLevel` empties the buffer first, which freezes 4K for seconds.
    hls.nextLevel = index === -1 ? ladder?.auto?.current ?? -1 : index;
    return true;
  };

  /* --------------------------------------------------------------- watchdog */

  // A server that passed its checks can still fail to start or stall for good mid-episode.
  // Then move on to the next one at the same spot instead of spinning forever.
  /** With more than this in the buffer, a stream that stops loading isn't given up on yet. */
  const KEEP_TRYING_ABOVE_SEC = 12;
  const START_TIMEOUT = 20_000;
  const STALL_TIMEOUT = 15_000;
  const LOCAL_STALL_TIMEOUT = 30_000;
  const startGuardRef = useRef(createStartGuard());
  const armStall = useCallback(() => {
    clearStall();
    const v = video.current;
    if (!v || intentionallyPausedRef.current || (v.paused && started.current)) return;
    const armedSession = activeSessionRef.current;
    const wait = started.current ? (curRef.current?.localPath ? LOCAL_STALL_TIMEOUT : STALL_TIMEOUT) : startGuardRef.current.left(performance.now());
    const dueAt = Date.now() + wait;
    stallTimer.current = window.setTimeout(() => {
      if (armedSession !== activeSessionRef.current || intentionallyPausedRef.current) return;
      const vv = video.current;
      // Long overdue: the computer slept. The stream had no chance to load meanwhile, so it gets one now.
      if (Date.now() - dueAt > 5000) {
        if (!started.current) startGuardRef.current.reset(performance.now(), START_TIMEOUT);
        armStallRef.current();
        return;
      }
      if (vv && isStuck({ started: started.current, paused: vv.paused, readyState: vv.readyState })) {
        failover(started.current ? "stalled" : "didn't start", armedSession);
      }
    }, wait);
  }, [clearStall, failover]);
  const armStallRef = useRef(armStall);
  armStallRef.current = armStall;
  /** A fresh attach gets the full start time again. */
  const restartStartTimer = useCallback(() => {
    // Finding a torrent's peers, or a new link for an expired one, takes longer than reaching a server.
    const slow = /^magnet:/i.test(curRef.current?.url.trim() ?? "") || !!refreshCtlRef.current;
    startGuardRef.current.reset(performance.now(), slow ? START_CAP_MS : START_TIMEOUT);
    armStallRef.current();
  }, [curRef, refreshCtlRef]);

  /** Paused on purpose before anything played: no timer, no spinner, until the viewer presses play. */
  const holdStart = useCallback(() => {
    if (started.current) return;
    intentionallyPausedRef.current = true;
    clearStall();
    setWaiting(false);
  }, [clearStall, setWaiting, started]);

  /** Start playing, and see to it when the browser refuses: its silence is a black screen. */
  const startPlayback = useCallback(
    (v: HTMLVideoElement) => {
      const sessionNo = activeSessionRef.current;
      const attempt = (tries: number) => {
        v.play().catch((err: unknown) => {
          const settled = () => sessionNo !== activeSessionRef.current || intentionallyPausedRef.current || !v.paused;
          if (settled()) return;
          const next = afterRefusedStart((err as { name?: string } | null)?.name, tries);
          if (next === "hold") {
            holdStart();
            flash("Press play to start");
          } else if (next === "retry") {
            window.setTimeout(() => {
              if (!settled()) attempt(tries + 1);
            }, 400);
          } else if (next === "switch") {
            failover("couldn't start playing", sessionNo, (err as { name?: string } | null)?.name);
          }
        });
      };
      attempt(0);
    },
    [activeSessionRef, failover, flash, holdStart],
  );

  /* ---------------------------------------------------------- attach source */

  const lastRefreshedAtRef = useRef(new Map<string, number>());
  const localDirectPathRef = useRef<string | null>(null);
  const localRemuxAttemptedRef = useRef(false);
  const localRetryFnRef = useRef<(() => void) | null>(null);
  const localPathTrackRef = useRef<string | null>(null);

  useEffect(() => {
    const c = curRef.current;
    if (!c) return;
    if (localPathTrackRef.current !== (c.localPath ?? null)) {
      localRemuxAttemptedRef.current = false;
      localPathTrackRef.current = c.localPath ?? null;
    }
    localDirectPathRef.current = null;
    localRetryFnRef.current = null;
    let unlistenProgress: UnlistenFn | null = null;
    const sessionNo = (activeSessionRef.current += 1);
    attachStartRef.current = performance.now();
    started.current = false;
    setHasStarted(false);
    setPlaying(false);
    setLiveStreamId(null);
    setRecovering(false);
    setFatal(null);
    setEnded(false);
    setPreparingLocal(false);
    setLocalPreparePct(null);
    setPreparingTorrent(false);
    mediaOffsetRef.current = 0;
    setMediaOffsetSec(0);
    stopActiveTorrent();
    setAudioTracks([]);
    // A token refresh of the same stream keeps the viewer's audio pick (re-applied once tracks list).
    pendingSeekRef.current = null;
    const knownBefore = knownDurationRef.current;
    const sameStream = !!streamIdentityRef.current && attachIdentityRef.current === streamIdentityRef.current;
    attachIdentityRef.current = streamIdentityRef.current;
    deadAudioRef.current.clear();
    const carryPaused = carryPausedRef.current;
    carryPausedRef.current = false;
    if (!sameStream) {
      setSelectedAudioTrack(-1);
      manualAudio.current = false;
      pickedAudioRef.current = null;
      keepPausedRef.current = carryPaused;
      intentionallyPausedRef.current = false;
      localAudioRef.current = null;
      gatewayFallbackKeyRef.current = null;
    }
    localAudioModeRef.current = false;
    setLevels([]);
    setLevel(-1);
    setActiveLevel(-1);
    setVideoHeight(undefined);
    setTime(0);
    setDur(0);
    knownDurationRef.current = 0;
    destroyAttachedPlayers();
    refreshCtlRef.current?.abort();
    refreshCtlRef.current = null;
    if (c.kind === "embed") {
      setWaiting(true);
      embedPos.current = { time: resumeAt.current, duration: 0 };
      setEmbedClock({ time: 0, duration: 0 });
      return;
    }
    const v = video.current;
    if (!v) return;
    setWaiting(true);
    // Reset any previous stream immediately so the upscaler never reads stale readyState/dimensions
    // while hls.js or local media preparation loads asynchronously, and enforce anonymous CORS.
    v.pause();
    v.removeAttribute("src");
    v.crossOrigin = "anonymous";
    v.load();

    const seekAndPlay = () => {
      pendingSeekRef.current = null;
      // If WebView2 opened a direct local file's audio but failed to decode its video track
      // (e.g. picky MKV container), fall back immediately to streaming fMP4 HLS remux.
      if (localDirectPathRef.current && v.videoWidth === 0 && v.duration > 0 && localRetryFnRef.current && !localRemuxAttemptedRef.current) {
        plainMediaActiveRef.current = false;
        v.pause();
        v.removeAttribute("src");
        v.load();
        const retry = localRetryFnRef.current;
        localRetryFnRef.current = null;
        retry();
        return;
      }
      const off = mediaOffsetRef.current;
      const knownDur = Math.max(Number.isFinite(v.duration) ? off + v.duration : 0, knownDurationRef.current || 0);
      const relTarget = resumeAt.current - off;
      if (resumeAt.current > 0 && resumeAt.current < (knownDur || Infinity) - 5 && relTarget > 0) {
        v.currentTime = relTarget;
      }
      pickAudioTrack();
      // A refreshed link for a paused video stays paused at the same spot.
      if (keepPausedRef.current) {
        intentionallyPausedRef.current = true;
        keepPausedRef.current = false;
        clearStall();
        setWaiting(false);
        return;
      }
      intentionallyPausedRef.current = false;
      startPlayback(v);
    };
    seekAndPlayRef.current = seekAndPlay;
    let cancelled = false;
    const isCurrentAttach = () => !cancelled && sessionNo === activeSessionRef.current;
    const failCurrent = (why: string, detail?: string) => {
      if (!isCurrentAttach()) return;
      if (why === "video format not supported" && convertInstead()) return;
      failover(why, sessionNo, detail);
    };
    const refreshExpiredStream = (
      target: StreamCandidate,
      fallbackMsg: string,
      httpCode: number | undefined,
      disposeCurrent: () => void,
    ) => {
      const targetId = candKey(target);
      lastRefreshedAtRef.current.set(targetId, Date.now());
      saveNowRef.current();
      beginAgain(v);
      clearStall();
      flash(`Refreshing ${target.providerName} stream link…`);

      disposeCurrent();

      refreshCtlRef.current?.abort();
      const refreshCtl = new AbortController();
      refreshCtlRef.current = refreshCtl;

      void session
        .refresh(targetId, refreshCtl.signal)
        .then((refreshed) => {
          if (!isCurrentAttach() || refreshCtl.signal.aborted || !mountedRef.current) return;
          if (refreshCtlRef.current === refreshCtl) refreshCtlRef.current = null;
          if (!refreshed?.probe?.ok) {
            failCurrent(refreshed?.probe?.error ?? (httpCode ? `HTTP ${httpCode}` : fallbackMsg));
            return;
          }
          if (refreshed.url === target.url) {
            attachStream(refreshed);
            restartStartTimer();
          }
        })
        .catch((err: unknown) => {
          if (!isCurrentAttach() || refreshCtl.signal.aborted || !mountedRef.current) return;
          if (refreshCtlRef.current === refreshCtl) refreshCtlRef.current = null;
          failCurrent(err instanceof Error ? err.message : "stream token refresh failed");
        });
    };
    const loadFile = (url: string) => {
      if (!isCurrentAttach()) return;
      plainMediaActiveRef.current = true;
      v.crossOrigin = "anonymous";
      v.src = url;
      v.addEventListener("loadedmetadata", seekAndPlay, { once: true });
    };
    const attachHls = (
      H: typeof Hls,
      streamUrl: string,
      target: StreamCandidate,
      opts?: { startPosition?: number; isLocalTransmux?: boolean; knownDurationSec?: number },
    ) => {
      if (!isCurrentAttach()) return;
      if (opts?.knownDurationSec && Number.isFinite(opts.knownDurationSec) && opts.knownDurationSec > 0) {
        knownDurationRef.current = opts.knownDurationSec;
        setDur(opts.knownDurationSec);
      }
      v.crossOrigin = "anonymous";
      if (!H.isSupported()) {
        plainMediaActiveRef.current = true;
        v.src = streamUrl;
        v.addEventListener("loadedmetadata", seekAndPlay, { once: true });
        return;
      }
      plainMediaActiveRef.current = false;
      const isLocal = Boolean(opts?.isLocalTransmux);
      const hls = new H({
        enableWorker: true,
        lowLatencyMode: false,
        startFragPrefetch: true,
        capLevelToPlayerSize: false,
        ...(opts?.startPosition != null ? { startPosition: opts.startPosition } : {}),
        // Grows to a full minute while it plays (see bufferGoal). A file on this PC has nothing to wait for.
        maxBufferLength: isLocal ? FULL_BUFFER_SEC : bufferGoal(0),
        // Seconds alone decide: by size, hls.js would load two minutes of a small version.
        ...(isLocal ? {} : { maxBufferSize: 0 }),
        maxMaxBufferLength: 120,
        backBufferLength: 30,
        fragLoadingTimeOut: 20_000,
        manifestLoadingTimeOut: 15_000,
        levelLoadingTimeOut: 15_000,
        fragLoadingMaxRetry: isLocal ? 8 : 4,
        fragLoadingRetryDelay: isLocal ? 400 : 700,
        manifestLoadingMaxRetry: isLocal ? 8 : 3,
        levelLoadingMaxRetry: isLocal ? 8 : 3,
        xhrSetup: (xhr) => {
          xhr.withCredentials = false;
        },
      });
      hlsRef.current = hls;
      hls.subtitleDisplay = false;
      let recoveries = 0;
      let netRecoveries = 0;
      let lastRecoveryAt = 0;
      let parseRetries = 0;
      let lastParseErrorAt = 0;
      let loadRetryTimer = 0;
      let midStreamRefreshing = false;
      let lastNetErrCode: number | undefined;
      const isLiveHls = () => isCurrentAttach() && hlsRef.current === hls;
      let ladder: typeof ladderRef.current = null;
      /** Film left before the picture stops, in seconds the viewer waits. */
      const ahead = () => (hls.mainForwardBufferInfo?.len ?? 0) / Math.max(v.playbackRate, 0.25);
      let loading: Fragment | null = null;
      let lastLevel = -1;
      let playedSec = 0;
      // Twice a second: let the buffer grow, and give up a segment that can't arrive in time.
      const pace = window.setInterval(() => {
        if (!isLiveHls()) return window.clearInterval(pace);
        const auto = ladder?.auto;
        if (!isLocal) {
          if (!v.paused && !v.seeking && v.readyState >= 3) playedSec += PACE_MS / 1000;
          const now = hls.levels[hls.loadLevel];
          hls.config.maxBufferLength = bufferGoal(playedSec, now?.averageBitrate || now?.maxBitrate, auto?.climbing);
        }
        if (!auto || !loading) return;
        const st = loading.stats;
        if (!st.loading.start || st.loading.end || st.aborted || loading.level !== auto.current) return;
        const to = auto.rescue(performance.now(), ahead(), { elapsedMs: performance.now() - st.loading.start, loadedBytes: st.loaded, totalBytes: st.total });
        if (to === loading.level) return;
        loading = null;
        // Drops the segment on its way and asks for the smaller one; what is buffered stays.
        hls.stopLoad();
        hls.loadLevel = to;
        hls.startLoad();
      }, PACE_MS);
      hls.on(H.Events.DESTROYING, () => window.clearInterval(pace));
      let shownCodec = "";
      let climbTo = -1;
      hls.on(H.Events.FRAG_BUFFERED, (_, d) => {
        if (!isLiveHls() || d.frag.type !== "main" || d.frag.sn === "initSegment") return;
        const codec = (hls.levels[d.frag.level]?.videoCodec ?? "").split(".")[0];
        const changed = !!shownCodec && !!codec && codec !== shownCodec;
        shownCodec = codec || shownCodec;
        // A bigger picture replaces the smaller one that is buffered, from the next segment on, instead
        // of waiting behind it.
        if (climbTo >= 0) {
          const to = climbTo;
          climbTo = -1;
          if (ladder?.auto?.current === to && d.frag.level !== to) hls.nextLevel = to;
        }
        // Another video format that arrives when the last one has all but run out: Chromium plays on
        // without a picture until the next segment. A seek to where it is restarts the decoder.
        if (changed && started.current && !v.seeking && d.frag.start - v.currentTime < CODEC_CHANGE_MARGIN_SEC && v.currentTime < d.frag.end) {
          v.currentTime = v.currentTime + 0.001;
        }
      });
      hls.on(H.Events.FRAG_LOADING, (_, d) => {
        if (d.frag.type === "main" && d.frag.sn !== "initSegment") loading = d.frag;
      });
      initPtsRef.current = null;
      hls.on(H.Events.INIT_PTS_FOUND, (_, d) => {
        if (!isLiveHls()) return;
        if (initPtsRef.current == null && d.initPTS != null && d.timescale) initPtsRef.current = d.initPTS / d.timescale;
      });
      hls.on(H.Events.MANIFEST_PARSED, (_, d) => {
        if (!isLiveHls()) return;
        lastNetErrCode = undefined;
        const start = pickHlsStart(
          d.levels,
          // Not on a version the check found dead.
          Math.min(getSettings().preferredQuality, target.probe?.worksUpTo ?? Infinity),
          decodesHere,
        );
        const rungs = d.levels
          .map((l, index) => ({
            index,
            quality: decodesHere(l.videoCodec, l.height) ? normalizeVideoResolution(l.width, l.height) ?? l.height : 0,
            rate: l.averageBitrate || l.maxBitrate,
          }));
        const make = () => (start >= 0 ? createLadder(rungs, start, MIN_HD_QUALITY) : null);
        ladder = { make, auto: make() };
        ladderRef.current = ladder;
        if (ladder.auto) {
          hls.startLevel = start;
          hls.loadLevel = start;
        }
        lastLevel = start;
        window.setTimeout(() => {
          if (!started.current && isLiveHls()) ladder?.auto?.allowSmall();
        }, HD_START_PATIENCE_MS);
        // The server answered: a slow line gets the full time for its first segment too.
        if (!started.current && stallTimer.current && startGuardRef.current.loaded(performance.now())) armStallRef.current();
        setHlsReady(true);
        setLevels(d.levels.map((l) => ({ height: l.height, width: l.width || undefined })));
        const pinned = levelForHeight(
          d.levels.map((l) => ({ height: decodesHere(l.videoCodec, l.height) ? l.height : 0 })),
          pinnedHeightRef.current,
          target.probe?.worksUpTo,
        );
        if (pinned >= 0) {
          hls.startLevel = pinned;
          hls.loadLevel = pinned;
          ladder.auto = null;
          lastLevel = pinned;
          setLevel(pinned);
        }
        seekAndPlay();
      });
      hls.on(H.Events.FRAG_LOADED, (_, d) => {
        if (!isLiveHls()) return;
        if (d.frag.type === "main" && d.frag.sn !== "initSegment") loading = null;
        // A version that wouldn't load made hls.js move to another by itself, and back to its own rules:
        // carry on from there with ours, also when the viewer had picked the one that failed.
        const given = hls.autoLevelEnabled;
        if (given && ladder && !ladder.auto && (ladder.auto = ladder.make())) setLevel(-1);
        const auto = ladder?.auto;
        if (auto && d.frag.type === "main" && d.frag.sn !== "initSegment") {
          const { stats, duration } = d.frag;
          if (given) auto.failed(lastLevel, d.frag.level, performance.now());
          lastLevel = d.frag.level;
          if (d.frag.level === auto.current) {
            auto.loaded({ bits: stats.total * 8, tookMs: stats.loading.end - stats.loading.start, durationSec: duration / Math.max(v.playbackRate, 0.25) });
          }
          const to = auto.next(performance.now(), ahead());
          if ((hls.levels[to]?.height ?? 0) > (hls.levels[d.frag.level]?.height ?? 0)) climbTo = to;
          if (hls.autoLevelEnabled || hls.loadLevel !== to) hls.loadLevel = to;
        }
        lastNetErrCode = undefined;
        netRecoveries = 0;
        // Repairs are for a burst of trouble: after 15 s of healthy playback the budget is restored,
        // so three isolated hiccups across a long film don't add up to a failover.
        if (recoveries && performance.now() - lastRecoveryAt > 15_000) recoveries = 0;
        if (!started.current && stallTimer.current && startGuardRef.current.loaded(performance.now())) armStallRef.current();
      });
      hls.on(H.Events.LEVEL_SWITCHED, (_, d) => {
        if (!isLiveHls()) return;
        setActiveLevel(d.level);
      });
      hls.on(H.Events.AUDIO_TRACKS_UPDATED, (_, d) => {
        // A converted file carries one track; the list comes from the file itself.
        if (!isLiveHls() || localAudioModeRef.current) return;
        setAudioTracks((d.audioTracks ?? []).map((t, i) => ({
          id: i,
          label: t.name || t.lang || `Track ${i + 1}`,
          lang: t.lang ?? "und",
        })));
        setSelectedAudioTrack(hls.audioTrack);
        pickAudioTrack();
      });
      hls.on(H.Events.AUDIO_TRACK_SWITCHED, (_, d) => {
        if (!isLiveHls()) return;
        setSelectedAudioTrack(d.id);
      });
      hls.on(H.Events.SUBTITLE_TRACKS_UPDATED, (_, d) => {
        if (!isLiveHls()) return;
        setHlsSubs(
          (d.subtitleTracks ?? []).map((t, i) => ({
            id: `hls-${i}`,
            label: t.name || t.lang || `Track ${i + 1}`,
            lang: t.lang ?? "und",
            origin: "hls" as const,
            isDefault: Boolean(t.default),
            isForced: Boolean(t.forced),
            hlsIndex: i,
          })),
        );
      });
      hls.on(H.Events.SUBTITLE_FRAG_PROCESSED, () => {
        if (!isLiveHls()) return;
        evaluateCuesRef.current();
      });
      hls.on(H.Events.ERROR, (_, d) => {
        if (!isLiveHls()) return;
        const netStatus =
          d.networkDetails && typeof d.networkDetails === "object" && "status" in d.networkDetails
            ? Number((d.networkDetails as { status?: number }).status)
            : undefined;
        const code = d.response?.code ?? (netStatus && Number.isFinite(netStatus) && netStatus > 0 ? netStatus : undefined);
        if (d.type === H.ErrorTypes.NETWORK_ERROR && code) {
          lastNetErrCode = code;
        }
        if (d.details === H.ErrorDetails.BUFFER_STALLED_ERROR) ladder?.auto?.allowSmall();
        if (!d.fatal) return;

        // No version of this stream is in a format this PC can decode: repairing can't change that.
        if (
          d.details === H.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR ||
          d.details === H.ErrorDetails.BUFFER_INCOMPATIBLE_CODECS_ERROR
        ) {
          failCurrent("video format not supported", d.reason ?? d.details);
          return;
        }

        // One garbled segment is usually a bad download: fetch it again before touching the decoder.
        if (d.details === H.ErrorDetails.FRAG_PARSING_ERROR) {
          if (performance.now() - lastParseErrorAt > 60_000) parseRetries = 0;
          lastParseErrorAt = performance.now();
          if (parseRetries < 2) {
            parseRetries += 1;
            window.setTimeout(() => {
              if (isLiveHls()) hls.startLoad();
            }, 1500);
            return;
          }
        }

        // Media errors get two local repair attempts (the second also swaps the audio codec), then the next source.
        if (d.type === H.ErrorTypes.MEDIA_ERROR && recoveries < 2) {
          lastRecoveryAt = performance.now();
          if (recoveries++ === 1) hls.swapAudioCodec();
          hls.recoverMediaError();
          return;
        }

        const httpCode = code ?? (d.type === H.ErrorTypes.NETWORK_ERROR ? lastNetErrCode : undefined);
        const isAuthOrExpired =
          httpCode === 401 ||
          httpCode === 403 ||
          httpCode === 410 ||
          isUrlTokenExpired(target.url) ||
          (typeof d.url === "string" && isUrlTokenExpired(d.url));
        const targetId = candKey(target);
        const lastRefresh = lastRefreshedAtRef.current.get(targetId) ?? 0;

        // If the loopback HTTP gateway failed (blocked by security software / closed socket), fall back to `abxs:` once.
        if (
          d.type === H.ErrorTypes.NETWORK_ERROR &&
          !isLocal &&
          streamGatewayActive() &&
          (httpCode == null || httpCode === 0) &&
          gatewayFallbackKeyRef.current !== targetId &&
          unwrapProxyUrl(target.url).proxied
        ) {
          gatewayFallbackKeyRef.current = targetId;
          void reportGatewayFailure();
          beginAgain(v);
          if (hlsRef.current === hls) hlsRef.current = null;
          hls.destroy();
          attachHls(H, target.url, target, resumeAt.current > 0 ? { startPosition: resumeAt.current } : undefined);
          restartStartTimer();
          return;
        }

        // Another audio track of the same stream beats another server.
        if (d.details === H.ErrorDetails.AUDIO_TRACK_LOAD_ERROR || d.details === H.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT) {
          deadAudioRef.current.add(hls.audioTrack);
          const others = hls.audioTracks.map((t, i) => (deadAudioRef.current.has(i) ? {} : { lang: t.lang, name: t.name }));
          const wanted = wantedAudioTrack(others);
          const next = wanted >= 0 ? wanted : others.findIndex((_, i) => !deadAudioRef.current.has(i));
          if (next >= 0) {
            hls.audioTrack = next;
            setSelectedAudioTrack(next);
            hls.startLoad();
            flash(`That audio track won't load · playing ${hls.audioTracks[next].name || hls.audioTracks[next].lang || "another one"}`);
            return;
          }
        }

        // Plenty left to watch: keep asking until it runs low. Most outages are over by then.
        if (
          d.type === H.ErrorTypes.NETWORK_ERROR &&
          !isAuthOrExpired &&
          started.current &&
          bufferedAhead(v) - v.currentTime > KEEP_TRYING_ABOVE_SEC
        ) {
          clearTimeout(loadRetryTimer);
          loadRetryTimer = window.setTimeout(() => {
            if (isLiveHls()) hls.startLoad();
          }, 5000);
          return;
        }

        // One transient network recovery before failing over to another server.
        if (
          d.type === H.ErrorTypes.NETWORK_ERROR &&
          !isAuthOrExpired &&
          netRecoveries < 1 &&
          (httpCode == null || httpCode === 0 || httpCode >= 500 || httpCode === 429)
        ) {
          netRecoveries += 1;
          hls.startLoad();
          return;
        }

        if (
          d.type === H.ErrorTypes.NETWORK_ERROR &&
          isAuthOrExpired &&
          target.pageUrl &&
          !midStreamRefreshing &&
          Date.now() - lastRefresh >= 60_000
        ) {
          midStreamRefreshing = true;
          refreshExpiredStream(target, d.details, httpCode, () => {
            if (hlsRef.current === hls) hlsRef.current = null;
            hls.destroy();
          });
          return;
        }

        failCurrent(httpCode ? `${d.details} (${httpCode})` : d.details);
      });
      hls.loadSource(streamUrl);
      hls.attachMedia(v);
    };
    const attachDash = (shakaMod: typeof shaka, streamUrl: string, target: StreamCandidate, rawProxyUrl: string) => {
      if (!isCurrentAttach()) return;
      plainMediaActiveRef.current = false;
      v.crossOrigin = "anonymous";
      shakaMod.polyfill?.installAll?.();
      if (!shakaMod.Player.isBrowserSupported()) {
        failCurrent("DASH playback is not supported in this browser");
        return;
      }
      const player = new shakaMod.Player();
      shakaRef.current = player;
      const collector = new DashCueCollector((cues) => {
        const id = dashSubIdRef.current;
        if (!isCurrentAttach() || !id || shakaRef.current !== player) return;
        patchTrackData(activeCurUrlRef.current, id, { cues, format: "vtt", loading: false });
      });
      dashCollectorRef.current = collector;
      dashSubIdRef.current = null;
      player.configure({
        streaming: {
          bufferingGoal: 60,
          rebufferingGoal: 2,
          bufferBehind: 30,
        },
        // A soft limit: a stream with nothing this big still plays.
        abr: {
          enabled: true,
          restrictions: { minPixels: HD_MIN_PIXELS },
          // The browser's own estimate stops at 10 Mbit/s, below any 4K stream.
          ...(getSettings().preferredQuality >= 2160 ? { useNetworkInformation: false, defaultBandwidthEstimate: 25_000_000 } : {}),
        },
        // Shaka parses the DASH text tracks; our renderer draws them (styling, dual subs, timing).
        textDisplayFactory: () => collector as unknown as shaka.extern.TextDisplayer,
      });

      const syncDashTracks = () => {
        if (!isCurrentAttach() || shakaRef.current !== player) return;
        const variants = player.getVariantTracks();
        const heights = Array.from(
          new Set(variants.map((t) => t.height ?? 0).filter((h) => h > 0)),
        ).sort((a, b) => a - b);
        dashHeightsRef.current = heights;
        setLevels(heights.map((height) => ({ height })));
        const activeVar = variants.find((t) => t.active);
        setActiveLevel(activeVar?.height ? heights.indexOf(activeVar.height) : -1);

        const dashAudio = player.getAudioTracks();
        setAudioTracks(
          dashAudio.map((t, i) => ({
            id: i,
            label: t.label || t.language || `Track ${i + 1}`,
            lang: t.language || "und",
          })),
        );
        const activeAudioIdx = dashAudio.findIndex((t) => t.active);
        if (activeAudioIdx >= 0) setSelectedAudioTrack(activeAudioIdx);

        setHlsSubs(
          player.getTextTracks().map((t, i) => ({
            id: `dash-${t.id}`,
            label: t.label || t.language || `Track ${i + 1}`,
            lang: t.language || "und",
            origin: "dash" as const,
            isDefault: Boolean(t.primary),
            isForced: Boolean(t.forced),
            dashTrackId: t.id,
          })),
        );
      };

      const allowSd = () => {
        if (isCurrentAttach() && shakaRef.current === player) player.configure("abr.restrictions.minPixels", 0);
      };
      window.setTimeout(() => {
        if (!started.current) allowSd();
      }, HD_START_PATIENCE_MS);
      player.addEventListener("buffering", (e) => {
        if ((e as unknown as { buffering?: boolean }).buffering && started.current && !v.seeking) allowSd();
      });

      player.addEventListener("trackschanged", () => {
        syncDashTracks();
        pickAudioTrack();
      });
      player.addEventListener("adaptation", () => {
        if (!isCurrentAttach() || shakaRef.current !== player) return;
        const activeVar = player.getVariantTracks().find((t) => t.active);
        const heights = dashHeightsRef.current;
        setActiveLevel(activeVar?.height ? heights.indexOf(activeVar.height) : -1);
      });

      let dashDead = false;
      const handleDashError = (rawErr: unknown, fromEvent: boolean) => {
        if (!isCurrentAttach() || dashDead || shakaRef.current !== player) return;
        const err = rawErr as Partial<shaka.util.Error> | undefined;
        const code = typeof err?.code === "number" ? err.code : undefined;
        if (code === shakaMod.util.Error.Code.LOAD_INTERRUPTED) return;
        if (fromEvent && err?.severity !== shakaMod.util.Error.Severity.CRITICAL) return;

        const errData = Array.isArray(err?.data) ? (err.data as unknown[]) : undefined;
        const httpCode =
          code === shakaMod.util.Error.Code.BAD_HTTP_STATUS && errData && typeof errData[1] === "number"
            ? errData[1]
            : undefined;
        const errUrl = errData && typeof errData[0] === "string" ? errData[0] : undefined;
        const isAuthOrExpired =
          httpCode === 401 ||
          httpCode === 403 ||
          httpCode === 410 ||
          isUrlTokenExpired(target.url) ||
          (errUrl ? isUrlTokenExpired(errUrl) : false);
        const targetId = candKey(target);
        const lastRefresh = lastRefreshedAtRef.current.get(targetId) ?? 0;

        dashDead = true;
        if (
          streamGatewayActive() &&
          (httpCode == null || httpCode === 0) &&
          gatewayFallbackKeyRef.current !== targetId &&
          unwrapProxyUrl(rawProxyUrl).proxied
        ) {
          gatewayFallbackKeyRef.current = targetId;
          void reportGatewayFailure();
          beginAgain(v);
          if (shakaRef.current === player) {
            shakaRef.current = null;
            dashHeightsRef.current = [];
          }
          void player
            .destroy()
            .catch(() => {})
            .then(() => {
              if (isCurrentAttach()) {
                attachDash(shakaMod, rawProxyUrl, target, rawProxyUrl);
                restartStartTimer();
              }
            });
          return;
        }
        if (
          isAuthOrExpired &&
          target.pageUrl &&
          Date.now() - lastRefresh >= 60_000
        ) {
          refreshExpiredStream(target, `DASH error ${code ?? "unknown"}`, httpCode, () => {
            if (shakaRef.current === player) {
              shakaRef.current = null;
              dashHeightsRef.current = [];
            }
            const done = player.destroy().catch(() => {});
            shakaDestroyRef.current = done.then(() => {
              if (shakaDestroyRef.current === done) shakaDestroyRef.current = null;
            });
          });
          return;
        }
        failCurrent(httpCode ? `DASH error ${code ?? "network"} (${httpCode})` : `DASH error ${code ?? "playback"}`);
      };

      player.addEventListener("error", (ev) => {
        handleDashError((ev as Event & { detail?: unknown }).detail, true);
      });

      void (async () => {
        try {
          if (shakaDestroyRef.current) await shakaDestroyRef.current;
          if (!isCurrentAttach() || shakaRef.current !== player) {
            await player.destroy().catch(() => {});
            return;
          }
          await player.attach(v);
          if (!isCurrentAttach() || shakaRef.current !== player) {
            await player.destroy().catch(() => {});
            return;
          }
          await player.load(streamUrl);
          if (!isCurrentAttach() || shakaRef.current !== player) return;
          setHlsReady(true);
          syncDashTracks();
          const pinned = levelForHeight(dashHeightsRef.current.map((height) => ({ height })), pinnedHeightRef.current);
          if (pinned >= 0) {
            const track = player
              .getVariantTracks()
              .filter((t) => t.height === dashHeightsRef.current[pinned])
              .sort((a, b) => b.bandwidth - a.bandwidth)[0];
            if (track) {
              player.configure("abr.enabled", false);
              player.selectVariantTrack(track, true);
              setLevel(pinned);
            }
          }
          seekAndPlay();
        } catch (err: unknown) {
          handleDashError(err, false);
        }
      })();
    };
    /** The file's own audio tracks, when there is a choice. Another one means converting it again. */
    const offerFileAudio = (probe: RemoteProbe, playing: number) => {
      if (probe.audio.length < 2) return;
      localAudioModeRef.current = true;
      setAudioTracks(probe.audio.map(fileAudioOption));
      setSelectedAudioTrack(playing);
    };
    const attachOnlineFile = (target: StreamCandidate) => {
      const key = candKey(target);
      const known = remoteRef.current.key === key ? remoteRef.current : { key, level: 0 as ConvertLevel, probe: null };
      if (known !== remoteRef.current) remoteCutAtRef.current = -1;
      remoteRef.current = known;
      const direct = () => loadFile(playbackUrl(target.url));
      if (!canConvertOnline(target) || (known.level === 0 && !mayNeedConversion(target))) return direct();

      const token = nextRemoteToken();
      remoteTokenRef.current = token;
      setPreparingLocal(true);
      if (sameStream && known.probe) {
        // A jump or an audio change: the clock stays where the viewer put it.
        knownDurationRef.current = knownBefore;
        setDur(knownBefore);
        setTime(resumeAt.current);
        pendingSeekRef.current = resumeAt.current;
      }
      const tooLong = window.setTimeout(() => {
        if (remoteTokenRef.current === token) failCurrent("took too long to convert");
      }, START_CAP_MS);
      void (async () => {
        const probe = known.probe ?? (await probeRemote(target, token).catch(() => null));
        if (!isCurrentAttach()) return;
        const options = probe?.audio.map(fileAudioOption) ?? [];
        const byDefault = Math.max(0, probe?.audio.findIndex((a) => a.isDefault) ?? 0);
        const preferred = manualAudio.current ? -1 : preferredAudioTrackIndex(options, audio, originalLanguage);
        const audioIndex = localAudioRef.current ?? (options.length > 1 && preferred >= 0 ? preferred : byDefault);
        const quality = target.probe?.quality ?? target.quality;
        const level = levelFor(probe, canDecodeHevc(quality), audioIndex !== byDefault, known.level);
        remoteRef.current = { key, level, probe };
        if (level === 0) {
          stopRemoteConversion();
          setPreparingLocal(false);
          direct();
          if (probe) offerFileAudio(probe, byDefault);
          return;
        }
        const stream = await startRemote(target, token, {
          startAt: resumeAt.current > 4 ? resumeAt.current : 0,
          audioIndex: probe && probe.audio.length > 1 ? audioIndex : null,
          transcodeHevc: level === 2,
        });
        const { default: H } = await import("hls.js");
        if (shakaDestroyRef.current) await shakaDestroyRef.current;
        if (!isCurrentAttach()) return;
        setPreparingLocal(false);
        mediaOffsetRef.current = stream.startOffsetSec;
        setMediaOffsetSec(stream.startOffsetSec);
        if (probe) offerFileAudio(probe, audioIndex);
        attachHls(H, stream.url, target, {
          startPosition: Math.max(0, resumeAt.current - stream.startOffsetSec),
          isLocalTransmux: true,
          knownDurationSec: probe?.durationSec ?? undefined,
        });
      })()
        .catch((error: unknown) => {
          if (!isCurrentAttach()) return;
          setPreparingLocal(false);
          failCurrent("couldn't convert this stream", error instanceof Error ? error.message : String(error));
        })
        .finally(() => clearTimeout(tooLong));
    };
    const attachStreamNow = (target: StreamCandidate) => {
      // hls.js (~600 kB) and shaka-player are dynamically loaded only for HLS / DASH streams.
      if (target.kind === "hls") {
        // playbackUrl: the zero-copy loopback gateway when reachable, else the abxs: proxy as-is.
        import("hls.js").then(
          async (m) => {
            if (shakaDestroyRef.current) await shakaDestroyRef.current;
            if (!isCurrentAttach()) return;
            // Straight to the viewer's spot, not the film's first segment first.
            attachHls(m.default, playbackUrl(target.url), target, resumeAt.current > 0 ? { startPosition: resumeAt.current } : undefined);
          },
          () => failCurrent("player failed to load"),
        );
      } else if (target.kind === "dash") {
        const isAlreadyProxied = unwrapProxyUrl(target.url).proxied;
        const isLocalProxy = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(target.url);
        const dashUrl =
          native && !isAlreadyProxied && !isLocalProxy && /^https?:/i.test(target.url) && (target.headers || target.pageUrl)
            ? proxyUrl(target.url, target.headers, target.pageUrl)
            : target.url;
        import("shaka-player").then(
          async (m) => {
            if (shakaDestroyRef.current) await shakaDestroyRef.current;
            if (!isCurrentAttach()) return;
            attachDash(((m as { default?: typeof shaka }).default ?? m) as typeof shaka, playbackUrl(dashUrl), target, dashUrl);
          },
          () => failCurrent("DASH player failed to load"),
        );
      } else if (/^magnet:/i.test(target.url.trim())) {
        const magnetUri = target.url.trim();
        if (!isTauri()) {
          setWaiting(false);
          failCurrent("torrent playback requires the desktop app");
          return;
        }
        setPreparingTorrent(true);
        const rawFileIdx = (target as { fileIdx?: unknown }).fileIdx;
        const fileIdx = typeof rawFileIdx === "number" && Number.isFinite(rawFileIdx) ? rawFileIdx : null;
        void (async () => {
          try {
            const supported = await invoke<boolean>("torrent_is_supported").catch(() => false);
            if (!isCurrentAttach()) return;
            if (!supported) {
              setPreparingTorrent(false);
              setWaiting(false);
              failCurrent("torrent streaming is not enabled in this build");
              return;
            }
            const info = await invoke<unknown>("torrent_start_stream", {
              magnetOrHash: magnetUri,
              fileIdx,
            });
            const rec = info && typeof info === "object" ? (info as Record<string, unknown>) : null;
            const streamId = rec && typeof rec.id === "number" && Number.isFinite(rec.id) ? rec.id : null;
            const streamUrl =
              typeof info === "string"
                ? info.trim()
                : typeof rec?.url === "string"
                  ? rec.url.trim()
                  : typeof rec?.streamUrl === "string"
                    ? rec.streamUrl.trim()
                    : typeof rec?.stream_url === "string"
                      ? rec.stream_url.trim()
                      : "";
            if (!isCurrentAttach()) {
              if (streamId != null) {
                void invoke("torrent_stop", { id: streamId }).catch(() => {});
              }
              return;
            }
            if (!/^https?:\/\//i.test(streamUrl)) {
              if (streamId != null) {
                void invoke("torrent_stop", { id: streamId }).catch(() => {});
              }
              setPreparingTorrent(false);
              setWaiting(false);
              failCurrent("torrent stream returned an invalid URL");
              return;
            }
            activeTorrentIdRef.current = streamId;
            setPreparingTorrent(false);
            loadFile(streamUrl);
          } catch (error: unknown) {
            if (!isCurrentAttach()) return;
            setPreparingTorrent(false);
            setWaiting(false);
            failCurrent(`torrent stream failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        })();
      } else if (target.localPath) {
        const localPath = target.localPath;
        const audioIndex = localAudioRef.current;
        const forceRemux = forceLocalRemuxRef.current;
        forceLocalRemuxRef.current = false;
        // HEVC this WebView can't decode goes straight to a converted (H.264) stream.
        const hevcBlocked = isHevcCodec(target.localVideoCodec) && !canDecodeHevc();
        const shouldFastPath = Boolean(
          !forceRemux && target.localWebReady && audioIndex == null && !localRemuxAttemptedRef.current && !hevcBlocked,
        );

        const loadLocalAudioTracks = () => {
          invoke<RemoteAudioTrack[]>("probe_local_audio", { path: localPath })
            .then((list) => {
              if (!isCurrentAttach() || list.length < 2) return;
              localAudioModeRef.current = true;
              const formatted = list.map(fileAudioOption);
              setAudioTracks(formatted);
              const defIdx = Math.max(0, list.findIndex((a) => a.isDefault));
              setSelectedAudioTrack(audioIndex ?? defIdx);
              if (audioIndex == null && !manualAudio.current && audio) {
                const preferredIdx = preferredAudioTrackIndex(
                  formatted.map((t) => ({ name: t.label, lang: t.lang })),
                  audio,
                  originalLanguage,
                );
                if (preferredIdx >= 0 && formatted[preferredIdx] && formatted[preferredIdx].id !== defIdx) {
                  chooseAudioTrack(formatted[preferredIdx].id);
                }
              }
            })
            .catch(() => {});
        };

        const runPrepareLocal = (forceRemux = false) => {
          let prepareActive = false;
          localDirectPathRef.current = null;
          setLocalPreparePct(null);
          setPreparingLocal(true);
          prepareActive = true;
          let activeUnlisten: UnlistenFn | null = null;
          void listen<{ path: string; percent: number }>("abx://local-prepare-progress", (e) => {
            if (!isCurrentAttach()) return;
            if (e.payload?.path === localPath && Number.isFinite(e.payload.percent)) {
              setLocalPreparePct(e.payload.percent);
            }
          })
            .then((fn) => {
              // Already prepared, or a different stream by now: nothing left to report.
              if (!isCurrentAttach() || !prepareActive) {
                fn();
                return;
              }
              activeUnlisten = fn;
              unlistenProgress = fn;
            })
            .catch(() => {});

          type PreparedResult = string | { url: string; isHls?: boolean; durationSec?: number | null; startOffsetSec?: number | null };
          const startAtSec = resumeAt.current > 4 ? resumeAt.current : undefined;
          invoke<PreparedResult>("prepare_local_media", {
            path: localPath,
            ...(audioIndex != null ? { audioIndex } : {}),
            ...(forceRemux ? { forceRemux: true } : {}),
            ...(startAtSec != null ? { startAt: startAtSec } : {}),
            // Rust only converts when the file really is HEVC. A file known to be another codec
            // skips the flag, so its cached copy is found before ffprobe runs on a replay.
            ...(!canDecodeHevc() && (!target.localVideoCodec || isHevcCodec(target.localVideoCodec)) ? { transcodeHevc: true } : {}),
          })
            .then((raw) => {
              prepareActive = false;
              activeUnlisten?.();
              if (unlistenProgress === activeUnlisten) unlistenProgress = null;
              if (!isCurrentAttach()) return;
              setPreparingLocal(false);
              setLocalPreparePct(null);
              const preparedUrl = typeof raw === "string" ? raw : raw.url;
              const preparedIsHls = typeof raw !== "string" && Boolean(raw.isHls);
              const knownDurationSec =
                typeof raw !== "string" && typeof raw.durationSec === "number" && Number.isFinite(raw.durationSec) && raw.durationSec > 0
                  ? raw.durationSec
                  : undefined;
              const startOffsetSec =
                typeof raw !== "string" && typeof raw.startOffsetSec === "number" && Number.isFinite(raw.startOffsetSec) && raw.startOffsetSec > 0
                  ? raw.startOffsetSec
                  : 0;
              mediaOffsetRef.current = startOffsetSec;
              setMediaOffsetSec(startOffsetSec);
              if (knownDurationSec) {
                knownDurationRef.current = knownDurationSec;
                setDur(knownDurationSec);
              }
              if (preparedIsHls) {
                import("hls.js").then(
                  async (m) => {
                    if (shakaDestroyRef.current) await shakaDestroyRef.current;
                    if (!isCurrentAttach()) return;
                    attachHls(m.default, preparedUrl, target, {
                      startPosition: resumeAt.current > 0 ? Math.max(0, resumeAt.current - startOffsetSec) : 0,
                      isLocalTransmux: true,
                      knownDurationSec,
                    });
                    loadLocalAudioTracks();
                  },
                  () => failCurrent("player failed to load"),
                );
              } else {
                loadFile(localFileUrl(preparedUrl));
                loadLocalAudioTracks();
              }
            })
            .catch((error: unknown) => {
              prepareActive = false;
              activeUnlisten?.();
              if (unlistenProgress === activeUnlisten) unlistenProgress = null;
              if (!isCurrentAttach()) return;
              setPreparingLocal(false);
              setLocalPreparePct(null);
              setWaiting(false);
              failCurrent(`audio conversion failed: ${error instanceof Error ? error.message : String(error)}`);
            });
          void prepareActive;
        };

        if (shouldFastPath) {
          localDirectPathRef.current = localPath;
          localRetryFnRef.current = () => {
            localRemuxAttemptedRef.current = true;
            localDirectPathRef.current = null;
            runPrepareLocal(true);
          };
          loadFile(localFileUrl(localPath));
          loadLocalAudioTracks();
        } else {
          localRetryFnRef.current = null;
          runPrepareLocal(forceRemux);
        }
      } else {
        attachOnlineFile(target);
      }
    };
    const attachStream = (target: StreamCandidate) => {
      if (!native) return attachStreamNow(target);
      void initStreamGateway().finally(() => {
        if (isCurrentAttach()) attachStreamNow(target);
      });
    };
    // Re-validate and refresh stale/expired stream URLs before playback.
    const candidateId = candKey(c);
    const lastPreRefresh = lastRefreshedAtRef.current.get(candidateId) ?? 0;
    if (c.pageUrl && isUrlTokenExpired(c.url) && Date.now() - lastPreRefresh >= 60_000) {
      lastRefreshedAtRef.current.set(candidateId, Date.now());
      const refreshCtl = new AbortController();
      refreshCtlRef.current = refreshCtl;
      // The session swaps in the fresh link, which re-runs this effect with the new URL.
      void session
        .refresh(candidateId, refreshCtl.signal)
        .then((refreshed) => {
          if (!isCurrentAttach() || refreshCtl.signal.aborted || !mountedRef.current) return;
          if (refreshCtlRef.current === refreshCtl) refreshCtlRef.current = null;
          if (!refreshed?.probe?.ok) {
            failCurrent(refreshed?.probe?.error ?? "expired stream");
            return;
          }
          if (refreshed.url === c.url) {
            attachStream(refreshed);
          }
        })
        .catch((err: unknown) => {
          if (!isCurrentAttach() || refreshCtl.signal.aborted || !mountedRef.current) return;
          if (refreshCtlRef.current === refreshCtl) refreshCtlRef.current = null;
          failCurrent(err instanceof Error ? err.message : "expired stream refresh failed");
        });
      return () => {
        cancelled = true;
        plainMediaActiveRef.current = false;
        if (c.localPath && isTauri()) {
          void invoke("cancel_local_prepare").catch(() => {});
        }
        unlistenProgress?.();
        unlistenProgress = null;
        localDirectPathRef.current = null;
        localRetryFnRef.current = null;
        setLocalPreparePct(null);
        refreshCtl.abort();
        if (refreshCtlRef.current === refreshCtl) refreshCtlRef.current = null;
        v.removeEventListener("loadedmetadata", seekAndPlay);
        rememberSpot(v);
        stopRemoteConversion();
        stopActiveTorrent();
        destroyAttachedPlayers();
        releaseMediaIfUnmounted(v);
      };
    }
    attachStream(c);
    return () => {
      cancelled = true;
      plainMediaActiveRef.current = false;
      if (c.localPath && isTauri()) {
        void invoke("cancel_local_prepare").catch(() => {});
      }
      unlistenProgress?.();
      unlistenProgress = null;
      localDirectPathRef.current = null;
      localRetryFnRef.current = null;
      setLocalPreparePct(null);
      refreshCtlRef.current?.abort();
      refreshCtlRef.current = null;
      v.removeEventListener("loadedmetadata", seekAndPlay);
      rememberSpot(v);
      stopRemoteConversion();
      stopActiveTorrent();
      destroyAttachedPlayers();
      releaseMediaIfUnmounted(v);
    };
  }, [cur?.url, cur?.kind, cur?.localPath, retrySeq, failover, clearStall, stopActiveTorrent]); // eslint-disable-line react-hooks/exhaustive-deps

  // Arm the start timer. Declared after the attach effect, which begins a new playback session: armed
  // any earlier, the timer belongs to the session before it and goes off without doing anything.
  useEffect(() => {
    if (!cur || cur.kind === "embed" || preparingLocal || preparingTorrent) return;
    started.current = false;
    setHasStarted(false);
    restartStartTimer();
    // More playable video arrived: the stream is slow, not dead, so its start timer begins again.
    const v = video.current;
    const onProgress = () => {
      if (v && !started.current && stallTimer.current && startGuardRef.current.buffered(performance.now(), bufferedTotal(v.buffered))) armStall();
    };
    v?.addEventListener("progress", onProgress);
    return () => {
      v?.removeEventListener("progress", onProgress);
      clearStall();
    };
  }, [cur?.url, cur?.kind, preparingLocal, preparingTorrent, retrySeq, armStall, clearStall, restartStartTimer]);

  /* ---------------------------------------------------------------- picture */

  // Sound with no picture never counts as an error to the browser: it plays on over a black screen.
  // Declared after the attach effect, so `sessionNo` is the attach this picture belongs to.
  useEffect(() => {
    const v = video.current;
    if (!v || !cur || cur.kind === "embed") return;
    const sessionNo = activeSessionRef.current;
    let watch = createPictureWatch();
    let decided = false;
    const onEmptied = () => {
      if (!decided) watch = createPictureWatch();
    };
    const onTimeUpdate = () => {
      const c = curRef.current;
      if (decided || !c || sessionNo !== activeSessionRef.current) return;
      const verdict = watch.sample({
        currentTime: v.currentTime,
        videoWidth: v.videoWidth,
        frames: v.getVideoPlaybackQuality?.().totalVideoFrames,
        readyState: v.readyState,
        paused: v.paused,
        seeking: v.seeking,
        hidden: document.hidden,
      });
      if (verdict === "waiting") return;
      decided = true;
      if (verdict === "seen") {
        const hls = hlsRef.current;
        logPlayback(
          playbackLogLine("playing", c, {
            width: v.videoWidth,
            height: v.videoHeight,
            codec: hls?.levels[hls.currentLevel]?.videoCodec,
            afterMs: performance.now() - attachStartRef.current,
          }),
        );
        return;
      }
      // A link pasted by hand may well be audio only.
      if (c.providerId === "manual") return;
      // A saved file has no other server to move to: convert it instead of reopening it as it is.
      if (c.localPath) forceLocalRemuxRef.current = true;
      else if (convertInstead()) return;
      failover("no picture", sessionNo);
    };
    v.addEventListener("emptied", onEmptied);
    v.addEventListener("timeupdate", onTimeUpdate);
    return () => {
      v.removeEventListener("emptied", onEmptied);
      v.removeEventListener("timeupdate", onTimeUpdate);
    };
  }, [cur?.url, cur?.kind, cur?.localPath, retrySeq, failover]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ------------------------------------------------------------ still picture */

  // Loaded, "playing", and not moving: nothing reports that, so the clock itself is watched. One
  // watch for the whole visit, so a stream that freezes again after a rebuild moves on.
  const freezeWatchRef = useRef(createFreezeWatch());
  useEffect(() => {
    if (!cur || cur.kind === "embed") return;
    const sessionNo = activeSessionRef.current;
    const timer = window.setInterval(() => {
      const v = video.current;
      if (!v || !started.current || sessionNo !== activeSessionRef.current) return;
      const verdict = freezeWatchRef.current.sample({
        at: performance.now(),
        currentTime: v.currentTime,
        readyState: v.readyState,
        paused: v.paused,
        seeking: v.seeking,
        ended: v.ended,
        rate: v.playbackRate,
        hidden: document.hidden,
      });
      if (verdict === "ok") return;
      logPlayback(playbackLogLine("froze", curRef.current, { why: verdict, readyState: v.readyState, afterMs: performance.now() - attachStartRef.current }));
      if (verdict === "nudge") {
        resumeAudioFx();
        // A seek to where it already is empties and restarts the decoders.
        const here = v.currentTime;
        v.currentTime = here;
        return;
      }
      // Again, on a new element and a new sound output: without sound effects once, then elsewhere.
      const quieter = verdict === "switch" && dropSoundEffects();
      if (verdict === "switch" && !quieter) {
        failover("picture froze", sessionNo);
        return;
      }
      // What going back and opening the title again would do, without leaving: a new element and a new
      // sound output. The attach effect's cleanup remembers the spot.
      flash(quieter ? "Playback froze again · restarting it without sound effects" : "Playback froze · restarting it here");
      dropAudioContext();
      setVideoGen((n) => n + 1);
      reattach();
    }, 500);
    return () => window.clearInterval(timer);
  }, [cur?.url, cur?.kind, cur?.localPath, retrySeq, failover]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleLocalMediaError = useCallback((): boolean => {
    if (
      !localDirectPathRef.current ||
      localRemuxAttemptedRef.current ||
      started.current ||
      !localRetryFnRef.current
    ) {
      return false;
    }
    const v = video.current;
    if (v) {
      try {
        plainMediaActiveRef.current = false;
        v.pause();
        v.removeAttribute("src");
        v.load();
      } catch {
        /* ignore */
      }
    }
    const retry = localRetryFnRef.current;
    localRetryFnRef.current = null;
    retry();
    return true;
  }, [started, video]);

  const onVideoError = useCallback(
    (v: HTMLVideoElement) => {
      if (handleLocalMediaError()) return;
      if (
        !shouldHandlePlainVideoError({
          plainMediaActive: plainMediaActiveRef.current,
          hasHls: Boolean(hlsRef.current),
          hasShaka: Boolean(shakaRef.current),
          srcAttr: v.getAttribute("src"),
          currentSrc: v.currentSrc,
          kind: curRef.current?.kind,
          preparing: preparingLocal || preparingTorrent,
        })
      ) {
        return;
      }
      const target = curRef.current;
      const src = v.currentSrc || v.src || "";
      // Loopback gateway fallback for plain progressively-streamed files
      if (
        target &&
        streamGatewayActive() &&
        /^http:\/\/127\.0\.0\.1:\d+\//i.test(src) &&
        unwrapProxyUrl(target.url).proxied &&
        gatewayFallbackKeyRef.current !== candKey(target)
      ) {
        gatewayFallbackKeyRef.current = candKey(target);
        void reportGatewayFailure();
        beginAgain(v);
        v.crossOrigin = "anonymous";
        v.src = target.url;
        v.addEventListener("loadedmetadata", seekAndPlayRef.current, { once: true });
        v.load();
        restartStartTimer();
        return;
      }
      const code = v.error?.code;
      if (code !== 2 && convertInstead()) return;
      const reason =
        code === 3
          ? "video format not supported"
          : code === 2
            ? "network error"
            : "unsupported or unreachable stream";
      failover(reason, activeSessionRef.current);
    },
    [handleLocalMediaError, hlsRef, shakaRef, curRef, preparingLocal, preparingTorrent, failover, activeSessionRef],
  );

  const clearIntentionalPause = useCallback(() => {
    // Resumed after sitting paused on a refreshed link: its start time counts from now.
    const held = intentionallyPausedRef.current;
    intentionallyPausedRef.current = false;
    if (held && !started.current) restartStartTimer();
  }, [restartStartTimer, started]);

  return { armStall, chooseAudioTrack, chooseHlsLevel, handleLocalMediaError, onVideoError, clearIntentionalPause, holdStart, seekConverted, resumeCutConversion };
}
