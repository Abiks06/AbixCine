import { createPlayhead } from "../components/Playhead";
import { MAX_VOL, SPEEDS, bufferedAhead, readEmbedMessage, volMeter, withStart } from "../components/player/shared";
import type { UnifiedSubTrack } from "../components/SubtitleSheet";
import { dropAudioContext, hasAudioFx, loadAudioFx, releaseAudioFx, resumeAudioFx, saveAudioFx, setAudioFx, type AudioFx } from "../lib/audioFx";
import { browserSaysOffline, checkReachable, waitForReachable } from "../lib/connectivity";
import { normalizeVideoResolution } from "../lib/downloadRank";
import { fmtTime } from "../lib/format";
import { bufferedTotal, createFreezeWatch, playbackLogLine } from "../lib/playbackWatch";
import { isHevcCodec, noteHevcFailed } from "../lib/hevcSupport";
import { loadSessionMute, nextSpeed, pickNextServer, saveSessionMute, shouldHandlePlainVideoError } from "../lib/playerControls";
import type { Audio } from "../lib/settings";
import { loadShowQuality, saveShowQuality } from "../lib/showQuality";
import { loadShowSpeed, saveShowSpeed } from "../lib/showSpeed";
import { logPlayback, logPlaybackStopped } from "../lib/startup";
import { isUrlTokenExpired, native, reportGatewayFailure, streamGatewayActive, unwrapProxyUrl } from "../sources/native";
import type { SourceSession } from "../sources/session";
import { candKey, type StreamCandidate } from "../sources/types";
import { Attach } from "./attach";
import { AudioTracks, type AudioTrackOption } from "./audioTracks";
import { Conversion } from "./conversion";
import type { Notify } from "./feedback";
import { MoveOver, type Warm } from "./moveOver";
import { bestVariant } from "./openDash";
import { hasStarted, nextPhase, type Phase, type PhaseEvent } from "./phase";
import { createStore } from "./store";
import { TextTracks } from "./textTracks";
import { Watchdog } from "./watchdog";

/** Longest the player waits on "offline" while the OS still reports a network (see holdForConnection). */
const OFFLINE_HOLD_MAX_MS = 45_000;
const PROGRESS_MS = 5000;
const FREEZE_SAMPLE_MS = 500;
const VOLUME_KEY = "abx.vol";
/**
 * How loud a muted film plays: nobody can hear it, not even through every sound effect. Really muted, the sound
 * output goes to sleep after some fifteen seconds. A film keeps time by its sound, so at unmuting the picture
 * would stand still until the output is awake again, about a second.
 */
const HUSHED = 1e-6;
/** Until the first click or key a browser lets a film start by itself only when it is really muted. The app always does. */
const soundMayStart = () => native || navigator.userActivation?.hasBeenActive !== false;

export type SoundEffect = "night" | "dialogue";

export interface PlayerOptions {
  audio?: Audio;
  originalLanguage?: string;
  /** What speed and picture size are remembered under. */
  showKey?: string;
  onProgress?: (pos: number, dur: number) => void;
  /** The film reached its end by itself. */
  onFinished?: () => void;
}

/** What the player shows. Changes rarely: the playhead, which doesn't, has its own store. */
export interface PlayerSnapshot {
  phase: Phase;
  /** The element isn't playing. Beside the phase, since a film can be paused in most of them. */
  paused: boolean;
  source: StreamCandidate | undefined;
  /** candKey of the server that is playing. */
  sourceKey: string;
  /** Goes up when the same address is opened again. */
  attempt: number;
  /** Which <video> element this is: raised to replace one that froze. */
  videoGen: number;
  /** A second element is wanted, unseen: another stream is tried out on it beside the film (moveOver.ts). */
  standby: boolean;
  /** A 4K stream that is ready, where changing to it is up to the viewer. */
  offer4k: { key: string; name: string } | null;
  /** Paused before it played: the frame it waits on is there to look at. */
  still: boolean;
  /** Address of a web player, with the viewer's spot in it. */
  embedSrc: string;
  /** Every server failed: what went wrong. */
  failure: { why: string; server?: string } | null;
  /** A server being checked because the viewer picked it. */
  checking: string | null;
  preparing: "local" | "torrent" | null;
  preparePct: number | null;
  /** Offline: where playback picks up again. */
  resumeAt: number;
  duration: number;
  /** Where in the film the element's own time 0 is (a file converted from halfway). */
  mediaOffset: number;
  videoWidth: number | undefined;
  videoHeight: number | undefined;
  manifestReady: boolean;
  levels: { height: number; width?: number }[];
  /** The version the viewer picked, or -1 for Auto. */
  level: number;
  activeLevel: number;
  audioTracks: AudioTrackOption[];
  audioTrack: number;
  /** Subtitle tracks in the stream's own playlist, and those the WebView finds in a file. */
  streamSubs: UnifiedSubTrack[];
  nativeSubs: UnifiedSubTrack[];
  vol: number;
  muted: boolean;
  speed: number;
  audioFx: AudioFx;
}

/** Everything known about a stream only once it is open. */
const UNKNOWN = {
  preparing: null,
  preparePct: null,
  still: false,
  duration: 0,
  mediaOffset: 0,
  videoWidth: undefined,
  videoHeight: undefined,
  levels: [],
  level: -1,
  activeLevel: -1,
  audioTracks: [],
} satisfies Partial<PlayerSnapshot>;

/**
 * Never start nearly silent: a saved volume under 15% (or an unreadable one) resets to 100%,
 * preventing accidental trackpad wheel drains from keeping every future launch quiet.
 */
function loadVolume(): number {
  let v = NaN;
  try {
    v = Number(localStorage.getItem(VOLUME_KEY));
  } catch {
    /* storage blocked */
  }
  return Number.isFinite(v) && v >= 0.15 ? Math.min(MAX_VOL, v) : 1;
}

const sameStream = (a: StreamCandidate | undefined, b: StreamCandidate | undefined) =>
  a?.url === b?.url && a?.kind === b?.kind && a?.localPath === b?.localPath;

const liveViews = (pc: PlayerController) => ({
  source: {
    get current() {
      return pc.snap.source;
    },
  },
  mediaOffset: {
    get current() {
      return pc.snap.mediaOffset;
    },
  },
});

/**
 * Plays a title: opens streams on the <video>, watches them, and moves on when one dies. Plain code
 * outside React: components read `store` and call methods, and hand over the element with `setVideo`.
 * A stream is opened by the code that decides to, not by an effect that notices something changed,
 * so there is no order of effects to get right.
 *
 * The first part is for components. The second is for the modules beside this one.
 */
export class PlayerController {
  readonly store;
  readonly playhead = createPlayhead();
  /** The element, for components that draw from it or on it. */
  readonly video: { current: HTMLVideoElement | null } = { current: null };
  /** The source and the clock's offset, for hooks that read a ref: always the value of this moment. */
  readonly now = liveViews(this);
  readonly audio = new AudioTracks(this);
  readonly text = new TextTracks(this);
  options: PlayerOptions;

  constructor(
    readonly session: SourceSession,
    init: { source?: string; startAt?: number; notify: Notify } & PlayerOptions,
  ) {
    const { source, startAt, notify, ...options } = init;
    this.options = options;
    this.notify = notify;
    this.resumeAt = startAt ?? 0;
    this.pinnedHeight = loadShowQuality(options.showKey);
    const known = session.getSnapshot();
    const first = known.pick ?? known.candidates[0];
    const sourceKey = source ?? (first ? candKey(first) : "");
    const start = this.find(sourceKey);
    const vol = loadVolume();
    this.audibleVol = vol;
    this.store = createStore<PlayerSnapshot>({
      phase: "loading",
      paused: true,
      source: start,
      sourceKey,
      attempt: 0,
      videoGen: 0,
      standby: false,
      offer4k: null,
      embedSrc: this.embedAddress(start),
      failure: null,
      checking: null,
      resumeAt: this.resumeAt,
      ...UNKNOWN,
      manifestReady: false,
      audioTrack: -1,
      streamSubs: [],
      nativeSubs: [],
      vol,
      muted: loadSessionMute(),
      speed: loadShowSpeed(options.showKey),
      audioFx: loadAudioFx(),
    });
  }

  /* =============================================================== components */

  /** Starts playing, until the returned function is called. Can be started again after that. */
  mount(): () => void {
    this.live = true;
    const offSession = this.session.subscribe(this.onSession);
    window.addEventListener("message", this.onMessage);
    const progress = setInterval(this.reportProgress, PROGRESS_MS);
    const freeze = setInterval(this.watchFreeze, FREEZE_SAMPLE_MS);
    const look = setInterval(this.mover.look, FREEZE_SAMPLE_MS);
    this.source = this.find(this.snap.sourceKey);
    this.open();
    return () => {
      offSession();
      window.removeEventListener("message", this.onMessage);
      clearInterval(progress);
      clearInterval(freeze);
      clearInterval(look);
      this.dispose();
    };
  }

  /** Follows React's ref: the new element, or null when the old one is gone from the page. */
  readonly setVideo = (el: HTMLVideoElement | null) => {
    const old = this.video.current;
    if (old === el) return;
    if (old) {
      // Leaving any way there is (Back, the mouse's side button, a link): the last seconds count too.
      if (this.attach && this.started) this.saveNow();
      this.closeAttach();
      this.release(old);
      releaseAudioFx(old);
      for (const [type, fn] of this.elementEvents) old.removeEventListener(type, fn);
    }
    this.video.current = el;
    if (!el) return;
    for (const [type, fn] of this.elementEvents) el.addEventListener(type, fn);
    this.awaitingElement = false;
    const warm = this.warm;
    this.warm = null;
    if (warm?.video === el && this.live) this.carryOn(warm);
    else if (this.live && !this.attach) this.openOnElement();
  };
  /** The same for the element another stream is tried out on. */
  readonly setStandby = (el: HTMLVideoElement | null) => this.mover.setElement(el);

  /** Where the viewer is, in the film's own time, and how long it is. */
  position(): { time: number; duration: number } {
    if (this.isEmbed) return this.embedAt;
    const v = this.video.current;
    const off = this.snap.mediaOffset;
    const raw = v?.duration ?? 0;
    const media = Number.isFinite(raw) && raw > 0 ? off + raw : 0;
    return { time: this.pendingSeek ?? off + (v?.currentTime ?? 0), duration: Math.max(media, this.knownDuration) };
  }

  /** Save the playhead now (before switching source or audio) so the next stream resumes there. */
  saveNow() {
    const p = this.position();
    if (p.time > 1) this.resumeAt = p.time;
    if (p.duration) this.options.onProgress?.(p.time, p.duration);
  }

  play() {
    void this.video.current?.play().catch(() => {});
  }
  /** The viewer's pause. Before the first frame it also holds the start timer, which would switch servers. */
  pause() {
    if (!this.started) this.hold();
    this.video.current?.pause();
  }
  toggle() {
    const v = this.video.current;
    if (!v || this.isEmbed) return;
    if (v.paused) this.play();
    else this.pause();
  }

  /** Go to a time in the film. */
  readonly seek = (t: number) => {
    const v = this.video.current;
    if (!v || this.isEmbed) return;
    const off = this.snap.mediaOffset;
    const raw = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    const max = Math.max(off + raw, this.knownDuration);
    if (!max) return;
    const to = Math.max(0, Math.min(max - 0.25, t));
    if (this.conversion.seek(to)) return;
    // Outside the part of the file that was converted: convert it from there.
    if (off > 0 && (to < off || (raw > 0 && to - off > raw + 10))) {
      this.reopen(to);
      this.playhead.set(to);
      return;
    }
    v.currentTime = Math.max(0, Math.min(raw > 0 ? Math.max(0, raw - 0.25) : Math.max(0, max - off - 0.25), to - off));
    // Move the playhead on screen now, not at the next timeupdate.
    this.playhead.set(off + v.currentTime);
  };
  /** Skip by some seconds. False when there is nothing to skip in yet. */
  seekBy(d: number): boolean {
    const v = this.video.current;
    if (!v || this.isEmbed || (!v.duration && !this.knownDuration)) return false;
    this.seek(this.position().time + d);
    return true;
  }
  /** The viewer is dragging along the seek bar: the playhead follows the pointer, not the film. */
  setScrubbing(on: boolean) {
    this.scrubbing = on;
  }

  /* ---------------------------------------------------------------- servers */

  /**
   * Play from another server. One the viewer picked by hand is remembered as this show's server
   * once it plays; `auto` is for moves the viewer didn't choose a server for.
   */
  async switchServer(id: string, opts: { demoteCurrent?: boolean; auto?: boolean } = {}): Promise<boolean> {
    let c = this.session.get(id);
    if (!c) return false;
    const before = this.snap.sourceKey;
    const run = this.run;
    const expired = isUrlTokenExpired(c.url);
    if (id === before && c.probe?.ok !== false && !expired) return false;

    const ctl = this.supersede();
    if (!opts.auto) this.session.choose(id);

    // Check standby, failed, or token-expired servers before tearing down the current stream.
    if ((!c.probe?.ok || expired) && c.providerId !== "manual" && !/^magnet:/i.test(c.url)) {
      this.store.set({ checking: id });
      let r: StreamCandidate | null = null;
      if (c.probe?.ok && c.pageUrl) r = await this.session.refresh(id, ctl.signal).catch(() => null);
      if (!r && !ctl.signal.aborted) r = await this.session.verify(id, ctl.signal);
      if (ctl.signal.aborted) return false;
      this.store.set({ checking: null });
      if (!r?.probe?.ok) {
        const why = r?.probe?.error;
        this.notify(why && why !== "no stream" ? `${c.providerName}: ${why}` : `${c.providerName} doesn't have this one`);
        return false;
      }
      c = r;
    }

    const next = candKey(c);
    this.saveNow();
    if (opts.demoteCurrent && before && before !== next) {
      this.proven.delete(before);
      this.session.report(before, false, { error: "wasn't playing right" });
    }
    if (next !== before) this.openServer(next);
    else if (this.run === run) {
      // Not when the check brought a new link: the session said so, and that opened it already.
      this.keepPaused = this.isHeldPaused();
      this.openServer(next);
    }
    this.notify(`Now playing from ${c.providerName}${this.resumeAt > 5 ? ` at ${fmtTime(this.resumeAt)}` : ""}`);
    return true;
  }

  /** The viewer wants the 4K that is ready. It isn't this server they chose, so it isn't remembered as such. */
  readonly take4k = () => {
    const key = this.snap.offer4k?.key;
    this.mover.withdraw();
    if (key) void this.switchServer(key, { auto: true });
  };

  /** "Not playing right?": move to the next viable server (never ping-ponging back to failed ones). */
  readonly nextServer = async () => {
    const tried = new Set<string>();
    for (let attempt = 0; attempt < 3; attempt++) {
      const to = pickNextServer(this.session.getSnapshot().candidates, this.snap.sourceKey, tried);
      if (!to) {
        if (attempt === 0) this.notify("No other working server available — open Servers to retry or refresh");
        return;
      }
      const key = candKey(to);
      tried.add(key);
      const switching = this.switchServer(key, { demoteCurrent: attempt === 0, auto: true });
      const mine = this.decision;
      // Stop when the viewer picked another server while this one was being checked.
      if ((await switching) || !this.live || this.decision !== mine) return;
    }
  };

  /** Play the same stream again from where it stopped. */
  readonly retry = () => {
    if (!this.live) return;
    this.supersede();
    this.open();
    this.notify(`Back online · resuming${this.resumeAt > 5 ? ` at ${fmtTime(this.resumeAt)}` : ""}`);
  };

  /** The OS reports the network gone or back. Playback carries on from the buffer meanwhile. */
  setOnline(online: boolean) {
    if (online === this.online) return;
    this.online = online;
    if (online || this.snap.source?.localPath || !this.started) return;
    const v = this.video.current;
    // Already starved: hand over now instead of after the stall timer's 15 s.
    if (v && !v.paused && v.readyState < 3) this.failover("connection lost");
    else this.notify("You're offline · playing what's already buffered");
  }

  /* ---------------------------------------------------- sound, speed, quality */

  setAudioTrack(id: number) {
    this.audio.choose(id);
  }

  /** Night mode and dialogue boost, remembered across sessions. */
  toggleAudioFx(k: SoundEffect) {
    const audioFx = { ...this.snap.audioFx, [k]: !this.snap.audioFx[k] };
    this.store.set({ audioFx });
    saveAudioFx(audioFx);
    // Applied inside the click (a user gesture), so a new AudioContext starts running.
    if (!this.applySound()) this.notify("Sound effects aren't available in this player");
  }

  /** Sets the volume (up to 200%) and unmutes. Returns what it became. */
  setVolume(target: number): number {
    const vol = Math.max(0, Math.min(MAX_VOL, +target.toFixed(2)));
    if (vol > 0.001) this.audibleVol = vol;
    this.store.set({ vol, muted: false });
    try {
      localStorage.setItem(VOLUME_KEY, String(vol));
    } catch {
      /* storage blocked */
    }
    saveSessionMute(false);
    this.applySound();
    return vol;
  }
  changeVolume(d: number) {
    const n = this.setVolume(this.snap.vol + d);
    this.notify(`Volume ${Math.round(n * 100)}%${n > 1.001 ? " (Boost)" : ""}`, volMeter(n));
  }
  /** Unmuting a slider that was dragged all the way down brings back the last level you could hear. */
  toggleMute(announce = false) {
    const { vol, muted } = this.snap;
    if (muted || vol <= 0.001) {
      const n = this.setVolume(vol > 0.001 ? vol : this.audibleVol);
      if (announce) this.notify(`Sound on · ${Math.round(n * 100)}%`, volMeter(n));
      return;
    }
    this.store.set({ muted: true });
    saveSessionMute(true);
    this.applySound();
    if (announce) this.notify("Muted", volMeter(0));
  }

  /** Speed carries over between episodes of the same show, never to other shows or films. */
  readonly setSpeed = (speed: number) => {
    this.store.set({ speed });
    saveShowSpeed(this.options.showKey, speed);
    this.applySound();
  };
  changeSpeed(dir: 1 | -1) {
    const n = nextSpeed(SPEEDS, this.snap.speed, dir);
    this.setSpeed(n);
    const last = Math.max(1, SPEEDS.length - 1);
    this.notify(n === 1 ? "Normal speed" : `Speed ${n}×`, { v: SPEEDS.indexOf(n) / last, mark: SPEEDS.indexOf(1) / last });
  }

  /** Pick a version of the stream, or -1 for Auto. Remembered for the show. */
  setLevel(i: number) {
    const a = this.attach;
    this.pinnedHeight = i === -1 ? undefined : (a?.dashHeights[i] ?? this.snap.levels[i]?.height);
    saveShowQuality(this.options.showKey, this.pinnedHeight);
    if (a?.hls) {
      if (a.ladder) a.ladder.auto = i === -1 ? a.ladder.make() : null;
      // From the next segment on. `currentLevel` empties the buffer first, which freezes 4K for seconds.
      a.hls.nextLevel = i === -1 ? (a.ladder?.auto?.current ?? -1) : i;
    } else if (a?.shaka) {
      const track = i === -1 ? undefined : bestVariant(a.shaka, this.pinnedHeight);
      if (i !== -1 && !track) return;
      a.shaka.configure("abr.enabled", !track);
      if (track) a.shaka.selectVariantTrack(track, true, 2);
    } else return;
    this.store.set({ level: i });
  }

  /** The page of a web player has loaded. All that can be known is that it is there. */
  readonly embedLoaded = () => this.onFrame();

  /* ================================================== the modules beside this */

  /** Which opening of a stream this is. Whatever belongs to an earlier one is ignored. */
  run = 0;
  attach: Attach | null = null;
  readonly notify: Notify;
  readonly conversion = new Conversion(this);
  readonly mover = new MoveOver(this);
  /** Where the next stream starts. */
  resumeAt = 0;
  /** Where the viewer asked to go, until the stream is there: a converted file takes a moment. */
  pendingSeek: number | null = null;
  /** Full length known from ffprobe, for a file that is still being converted. */
  knownDuration = 0;
  /** The same, of the stream that was open before this one. */
  durationBefore = 0;
  /** The picture size picked for this show: every server starts at it. Undefined is Auto. */
  pinnedHeight: number | undefined;
  /** The stream about to open belongs to a viewer who has it paused. */
  keepPaused = false;
  /** Paused on purpose before anything played: opening it must not start it. */
  held = false;
  /** This file has been prepared because it wouldn't play as it is: don't try that again. */
  localPrepared = false;
  forceRemux = false;
  /** This file's picture can't be decoded here: have it converted to H.264 if it is HEVC. */
  convertPicture = false;
  /** The server whose stream the loopback gateway couldn't carry. */
  gatewayFailedFor: string | null = null;
  /** When each server's link was last renewed. */
  readonly refreshedAt = new Map<string, number>();
  refresh: AbortController | null = null;
  /** Resolves when the last Shaka has let go of the element. */
  shakaGone: Promise<void> | null = null;
  readonly watchdog = new Watchdog({
    video: () => this.video.current,
    started: () => this.started,
    held: () => this.held,
    local: () => !!this.snap.source?.localPath,
    slowStart: () => /^magnet:/i.test(this.snap.source?.url.trim() ?? "") || !!this.refresh,
    backupReady: () => this.backupReady(),
    silentFor: () => this.attach?.silentFor() ?? 0,
    run: () => this.run,
    stuck: (why, run) => this.failover(why, run),
  });

  get snap(): PlayerSnapshot {
    return this.store.get();
  }
  get started() {
    return hasStarted(this.snap.phase);
  }
  phase(event: PhaseEvent) {
    this.store.set({ phase: nextPhase(this.snap.phase, event) });
  }
  setKnownDuration(sec: number) {
    this.knownDuration = sec;
    this.store.set({ duration: sec });
  }
  setNativeSubs(tracks: UnifiedSubTrack[]) {
    const now = this.snap.nativeSubs;
    // The element reports a change for every mode we set: only a different list counts.
    const same =
      now.length === tracks.length && now.every((t, i) => t.id === tracks[i].id && t.label === tracks[i].label && t.lang === tracks[i].lang && t.nativeTrack === tracks[i].nativeTrack);
    if (!same) this.store.set({ nativeSubs: tracks });
  }

  /** Something has to be made ready before there is anything to load. The start timer waits for it. */
  setPreparing(preparing: PlayerSnapshot["preparing"]) {
    this.store.set({ preparing, preparePct: null });
    this.phase(preparing ? "resolve" : "resolved");
    if (preparing) this.watchdog.clear();
    else this.watchdog.restart();
  }

  /** Paused before anything played: no timer, no spinner, until the viewer presses play. */
  hold() {
    this.held = true;
    this.watchdog.clear();
    this.phase("hold");
  }
  /** Paused by the viewer, or about to open paused: a new opening mustn't start playing by itself. */
  isHeldPaused() {
    const v = this.video.current;
    return this.keepPaused || this.held || Boolean(this.started && v?.paused && !v.ended);
  }
  /** The next opening starts where the viewer is, or where they asked to go. */
  rememberSpot(v: HTMLVideoElement) {
    if (this.pendingSeek != null) this.resumeAt = this.pendingSeek;
    else if (v.currentTime > 1) this.resumeAt = this.snap.mediaOffset + v.currentTime;
  }

  /** Another server has passed its check, so there is one to move to. */
  backupReady() {
    return this.session.hasBackup(this.snap.sourceKey);
  }

  /**
   * The film goes on in `w`, which plays at the same spot on the element beside it. Raising
   * `videoGen` makes that element the one on the page, and `setVideo` carries on from there.
   */
  takeOver(w: Warm) {
    this.supersede();
    this.warm = w;
    this.session.carrySubtitles(this.snap.sourceKey, w.key);
    this.store.set({ videoGen: this.snap.videoGen + 1, standby: false, sourceKey: w.key, source: this.session.get(w.key) ?? w.source });
  }

  /** Open the same stream again, from `at` when given, paused if it was. */
  reopen(at?: number, opts: { paused?: boolean } = {}) {
    if (at != null) this.pendingSeek = at;
    this.keepPaused = opts.paused ?? this.isHeldPaused();
    this.open();
  }

  /**
   * The current stream died: tell the session, and play whatever it hands back at the same spot.
   * Unless the viewer's own connection is what died: then nothing is blamed, and nothing is switched.
   */
  failover(why: string, run = this.run, detail?: string) {
    if (!this.live || run !== this.run || this.failedRun === run) return;
    this.failedRun = run;
    const v = this.video.current;
    const { source, sourceKey: deadKey } = this.snap;
    logPlayback(
      playbackLogLine("failed", source, {
        why,
        detail,
        started: this.started,
        width: v?.videoWidth,
        height: v?.videoHeight,
        readyState: v?.readyState,
        codec: this.attach?.codec,
        afterMs: this.attach?.age,
      }),
    );
    this.watchdog.clear();
    this.saveNow();
    // Paused while its stream died: whatever takes over waits for the viewer too.
    const wasPaused = this.isHeldPaused();
    this.keepPaused = wasPaused;
    const ctl = this.supersede();
    this.store.set({ paused: true, preparing: null, preparePct: null, failure: null });
    this.phase("die");
    const giveUp = () => {
      this.store.set({ failure: { why, server: source?.providerName } });
      this.phase("giveUp");
    };

    if (source?.localPath) {
      if (this.localRetries >= 2) return giveUp();
      this.localRetries += 1;
      if (why === "no picture" || why === "video format not supported") this.pictureFailed(source, why === "no picture");
      if (this.localRetries === 2) this.forceRemux = true;
      this.notify(this.convertPicture ? "Converting this download…" : this.localRetries === 2 ? "Re-preparing this download…" : "Reloading this download…");
      this.open();
      return;
    }

    const back = this.mover.wayBack(deadKey);
    const blameAndSwitch = () => {
      this.proven.delete(deadKey);
      this.session.report(deadKey, false, { error: why || "won't play" });
      if (!this.backupReady()) this.notify(`Checking backup servers (${why})…`);
      // A rejected search counts as "nothing found": it must not leave the spinner up for good.
      void this.session
        .failover(deadKey, ctl.signal, ...(back ? [back] : []))
        .catch(() => null)
        .then((next) => {
          if (ctl.signal.aborted) return;
          // Nothing else would play: say so on screen with the ways out, instead of a toast that
          // fades and leaves a black screen behind it.
          if (!next) return giveUp();
          this.carryPaused = wasPaused;
          this.openServer(candKey(next));
          this.notify(`Switched to ${next.providerName} (${why})`);
        });
    };
    void checkReachable().then((reachable) => {
      if (ctl.signal.aborted) return;
      if (reachable) blameAndSwitch();
      else this.holdForConnection(ctl, blameAndSwitch);
    });
  }

  /* ================================================================== private */

  /**
   * A saved file's picture couldn't be shown. The WebView doesn't open HEVC in an MKV even where it
   * can decode it, so that is repacked first; anything else is the decoder, and needs converting.
   */
  private pictureFailed(source: StreamCandidate, black: boolean) {
    this.forceRemux = true;
    if (this.convertPicture || (!this.attach?.repacked && /\.mkv$/i.test(source.localPath ?? ""))) return;
    this.convertPicture = true;
    if (black && isHevcCodec(source.localVideoCodec)) noteHevcFailed(source.probe?.quality ?? source.quality);
  }

  private live = false;
  private online = true;
  private scrubbing = false;
  /** The element on the page is about to be replaced: nothing opens on it any more. */
  private awaitingElement = false;
  /** Last position a web player reported, since its <video> can't be read. */
  private embedAt = { time: 0, duration: 0 };
  /** The last volume you could hear, for unmuting a slider that was dragged to zero. */
  private audibleVol = 1;
  /** Which stream is open, whatever its address: a renewed link is still the same one. */
  private identity = "";
  /** Servers the session has been told do play. */
  private readonly proven = new Set<string>();
  private failedRun = -1;
  private localRetries = 0;
  private localPath: string | undefined;
  /** The failed stream was paused: the server that takes over stays paused too. */
  private carryPaused = false;
  private freeze = createFreezeWatch();
  /** What is being decided about servers (a check, a search for a backup). A newer decision ends it. */
  private decision: AbortController | null = null;

  private get isEmbed() {
    return this.snap.source?.kind === "embed";
  }
  private set source(source: StreamCandidate | undefined) {
    this.store.set({ source });
  }
  private find(key: string) {
    return this.session.getSnapshot().candidates.find((c) => candKey(c) === key);
  }
  private embedAddress(c: StreamCandidate | undefined) {
    return c?.kind === "embed" ? withStart(c.url, c.startParam, this.resumeAt) : "";
  }

  /** From here on, earlier checks and searches decide nothing. */
  private supersede(): AbortController {
    this.decision?.abort();
    this.refresh?.abort();
    this.refresh = null;
    this.store.set({ checking: null });
    return (this.decision = new AbortController());
  }

  /** The session's list changed: a new link for the server that is playing means opening it again. */
  private readonly onSession = () => {
    const now = this.find(this.snap.sourceKey);
    const before = this.snap.source;
    if (now === before) return;
    this.source = now;
    if (sameStream(now, before)) return;
    this.keepPaused = this.isHeldPaused();
    this.open();
  };

  private openServer(key: string) {
    this.store.set({ sourceKey: key, source: this.find(key) });
    this.open();
  }

  /** A stream that is playing already, until the page has put its element in place. */
  private warm: Warm | null = null;

  /** `open()` for a stream that plays already: the same clean start, without a stop. */
  private carryOn(w: Warm) {
    const { source } = this.snap;
    const v = w.video;
    if (!source) return;
    const wasPaused = v.paused;
    this.run += 1;
    this.watchdog.clear();
    this.identity = `${w.key}::`;
    this.sameStream = false;
    this.openedUrl = source.url;
    this.localPath = undefined;
    this.pendingSeek = null;
    this.durationBefore = this.knownDuration;
    this.knownDuration = 0;
    this.keepPaused = this.carryPaused = this.held = false;
    this.gatewayFailedFor = null;
    this.freeze = createFreezeWatch();
    this.audio.carryOver();
    this.text.reset();
    this.store.set({
      ...UNKNOWN,
      phase: "playing",
      paused: wasPaused,
      failure: null,
      duration: v.duration,
      videoWidth: v.videoWidth || undefined,
      videoHeight: v.videoHeight || undefined,
      audioTrack: -1,
      manifestReady: false,
      streamSubs: [],
      nativeSubs: [],
    });
    // Its picture was there this long after it was asked for.
    this.openedAt = performance.now() - w.startMs;
    this.applySound();
    this.attach = new Attach(this, v, source, this.run, false);
    this.attach.takeOver(w);
    // Sound coming on may make the browser stop it.
    if (!wasPaused && v.paused) this.play();
    this.playhead.set(v.currentTime);
    this.showBuffered(v);
    this.onFrame();
    this.notify(`Now in 4K · ${source.providerName}`);
  }

  /** Opens the current source, ending whatever was open. */
  private open() {
    const { source, sourceKey } = this.snap;
    this.mover.stop();
    this.closeAttach();
    this.run += 1;
    this.watchdog.clear();
    const identity = source ? `${sourceKey}::${source.localPath ?? ""}` : "";
    const same = !!identity && identity === this.identity;
    this.identity = identity;
    this.sameStream = same;
    this.pendingSeek = null;
    this.durationBefore = this.knownDuration;
    this.knownDuration = 0;
    this.audio.reset(same);
    if (source?.localPath !== this.localPath) {
      this.localPath = source?.localPath;
      this.localRetries = 0;
      this.localPrepared = false;
      this.forceRemux = false;
      this.convertPicture = false;
    }
    if (!same) {
      this.keepPaused = this.carryPaused;
      this.held = false;
      this.gatewayFailedFor = null;
      this.text.reset();
    }
    this.carryPaused = false;
    const sameAddress = this.openedUrl === source?.url;
    // Another stream starts with a clean record: only its own freezes count against it.
    if (!sameAddress) this.freeze = createFreezeWatch();
    this.playhead.set(0);
    this.store.set({
      ...UNKNOWN,
      phase: nextPhase(this.snap.phase, source ? "open" : "clear"),
      paused: true,
      failure: null,
      embedSrc: this.embedAddress(source),
      attempt: this.snap.attempt + (sameAddress ? 1 : 0),
      ...(same ? {} : { audioTrack: -1 }),
      // Opened anew, the same address lists its tracks again: until then the old list stands.
      ...(sameAddress ? {} : { manifestReady: false, streamSubs: [], nativeSubs: [] }),
    });
    this.openedUrl = source?.url;
    if (source?.kind === "embed") {
      this.embedAt = { time: this.resumeAt, duration: 0 };
      this.openedAt = performance.now();
      if (this.video.current) this.release(this.video.current);
      return;
    }
    // Otherwise it opens in setVideo(), when the page has the element for it.
    if (source && this.video.current && !this.awaitingElement) this.openOnElement();
  }
  private sameStream = false;
  private openedUrl: string | undefined;
  private openedAt = performance.now();

  private openOnElement() {
    const v = this.video.current;
    const { source } = this.snap;
    if (!v || !source || source.kind === "embed") return;
    // Reset any previous stream immediately so the upscaler never reads stale readyState/dimensions
    // while hls.js or local media preparation loads asynchronously, and enforce anonymous CORS.
    v.pause();
    v.removeAttribute("src");
    v.crossOrigin = "anonymous";
    v.load();
    this.openedAt = performance.now();
    this.applySound();
    this.attach = new Attach(this, v, source, this.run, this.sameStream);
    this.attach.start();
    if (!this.snap.preparing) this.watchdog.restart();
  }

  private closeAttach() {
    const a = this.attach;
    this.attach = null;
    a?.close();
    this.refresh?.abort();
    this.refresh = null;
  }

  /** A detached video with a plain file or torrent URL keeps downloading until it is garbage-collected. */
  private release(v: HTMLVideoElement) {
    v.pause();
    v.removeAttribute("src");
    v.load();
  }

  private dispose() {
    if (this.isEmbed) this.saveNow();
    this.mover.close();
    this.live = false;
    this.watchdog.clear();
    this.closeAttach();
    this.decision?.abort();
    this.decision = null;
    if (this.video.current) this.release(this.video.current);
    logPlaybackStopped();
  }

  /**
   * Wait for the connection without touching the server list, then pick up at the same spot.
   * With the network adapter down that wait has no limit. With it up, "unreachable" only means
   * the probe hosts didn't answer, which a network that blocks them could fake: after
   * OFFLINE_HOLD_MAX_MS `giveUp` runs and the ordinary failover takes over.
   */
  private holdForConnection(ctl: AbortController, giveUp: () => void) {
    this.store.set({ resumeAt: this.resumeAt });
    this.phase("disconnect");
    const wait = new AbortController();
    const stop = () => {
      clearInterval(limit);
      wait.abort();
    };
    const heldAt = performance.now();
    const limit = setInterval(() => {
      if (browserSaysOffline() || performance.now() - heldAt < OFFLINE_HOLD_MAX_MS) return;
      stop();
      this.phase("die");
      giveUp();
    }, 1000);
    ctl.signal.addEventListener("abort", stop);
    void waitForReachable(wait.signal).then((back) => {
      clearInterval(limit);
      ctl.signal.removeEventListener("abort", stop);
      if (back && !ctl.signal.aborted) this.retry();
    });
  }

  /**
   * Volume, speed and sound effects, applied together: the one place that touches them. False when
   * effects were asked for and can't be had.
   */
  private applySound(): boolean {
    const v = this.video.current;
    if (!v || this.isEmbed) return true;
    const { vol, muted, speed, audioFx } = this.snap;
    const hush = (muted || vol <= 0.001) && soundMayStart();
    v.volume = hush ? HUSHED : Math.max(0, Math.min(1, vol));
    v.muted = muted && !hush;
    // The default rate too: every new source (hls.js / Shaka attaching, a retry, a refreshed link)
    // runs the media load algorithm, which resets playbackRate to defaultPlaybackRate.
    v.defaultPlaybackRate = speed;
    // 0 is Shaka holding playback for a rebuffer: leave that alone.
    if (v.playbackRate !== 0) v.playbackRate = speed;
    // The element is kept from one server to the next, and must stay connected to its effects then:
    // cut off, it shows a still picture (lib/audioFx).
    const boost = muted ? 1 : Math.max(1, vol);
    if (!audioFx.night && !audioFx.dialogue && boost <= 1.001 && !hasAudioFx(v)) return true;
    return setAudioFx(v, { ...audioFx, boost });
  }

  /** Turn sound effects and boost off for this visit; false when none run on the current video. */
  private dropSoundEffects(): boolean {
    const v = this.video.current;
    if (!v || !hasAudioFx(v)) return false;
    // They come back next time: the saved choice isn't touched.
    this.store.set({ audioFx: { night: false, dialogue: false }, vol: Math.min(1, this.snap.vol) });
    return true;
  }

  /* --------------------------------------------------------------- watching */

  private readonly reportProgress = () => {
    const v = this.video.current;
    if (this.isEmbed ? !(this.embedAt.time > 0) : !v || v.paused) return;
    const p = this.position();
    if (p.duration) this.options.onProgress?.(p.time, p.duration);
  };

  /**
   * Loaded, "playing", and not moving: nothing reports that, so the clock itself is watched. One
   * watch per server, so one that freezes again after a rebuild is left for another.
   */
  private readonly watchFreeze = () => {
    const v = this.video.current;
    if (!v || !this.attach || !this.started) return;
    const verdict = this.freeze.sample({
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
    logPlayback(playbackLogLine("froze", this.snap.source, { why: verdict, readyState: v.readyState, afterMs: this.attach.age }));
    if (verdict === "nudge") {
      resumeAudioFx();
      // A seek to where it already is empties and restarts the decoders.
      const here = v.currentTime;
      v.currentTime = here;
      return;
    }
    // Again, on a new element and a new sound output: without sound effects once, then elsewhere.
    const quieter = verdict === "switch" && this.dropSoundEffects();
    if (verdict === "switch" && !quieter) return this.failover("picture froze");
    // What going back and opening the title again would do, without leaving: a new element and a new
    // sound output, at the same spot.
    this.notify(quieter ? "Playback froze again · restarting it without sound effects" : "Playback froze · restarting it here");
    dropAudioContext();
    this.awaitingElement = true;
    this.mover.stop();
    this.store.set({ videoGen: this.snap.videoGen + 1 });
    this.reopen();
  };

  /** The first frame is the proof a source plays: the session marks it ready and learns from it. */
  private onFrame() {
    const { source: c, sourceKey: key } = this.snap;
    this.store.set({ failure: null, ...(this.isEmbed ? { paused: false } : {}) });
    this.phase("frame");
    if (!c || this.proven.has(key)) return;
    this.proven.add(key);
    const afterMs = performance.now() - this.openedAt;
    // A web player can't be asked about its picture: all we know is that its page loaded.
    if (this.isEmbed) logPlayback(playbackLogLine("playing", c, { afterMs }));
    const v = this.isEmbed ? null : this.video.current;
    const a = this.attach;
    // The film has only just begun: it comes before any search.
    this.mover.ease();
    this.session.report(key, true, {
      latencyMs: Math.max(1, Math.round(afterMs)),
      // By width too: a widescreen 1920×800 film is 1080p, not "800p".
      quality: normalizeVideoResolution(v?.videoWidth, v?.videoHeight || this.snap.videoHeight),
      // With several versions, this may be a lower one it only started on. A playlist the browser
      // plays by itself doesn't say how many it has.
      onlySize: !!v?.videoWidth && (a?.hls ? a.hls.levels.length === 1 : a?.shaka ? a.dashHeights.length === 1 : c.kind === "file"),
      // The element's own length is the strongest evidence of which title is really playing.
      durationSec: v?.duration,
    });
  }

  private finish(at: number) {
    if (at) this.options.onProgress?.(at, at);
    this.phase("end");
    this.options.onFinished?.();
  }

  /** Embeds can't be watched directly, but most post their playhead to the parent window. */
  private readonly onMessage = (e: MessageEvent) => {
    if (!this.isEmbed) return;
    const m = readEmbedMessage(e.data);
    if (!m) return;
    if (m.time != null && m.duration) {
      this.embedAt = { time: m.time, duration: m.duration };
      this.playhead.set(m.time);
      this.store.set({ duration: m.duration });
      if (m.time > 0) this.onFrame();
    }
    if (m.ended) this.finish(this.embedAt.duration);
  };

  private readonly elementEvents: [string, () => void][] = [
    ["play", () => {
      // Resumed after sitting paused on a refreshed link: its start time counts from now.
      const held = this.held;
      this.held = false;
      this.phase("play");
      this.store.set({ paused: false });
      if (held && !this.started) this.watchdog.restart();
      // Someone is waiting now: the shorter time counts from here.
      else if (this.started) this.watchdog.arm();
      resumeAudioFx();
    }],
    ["pause", () => {
      this.store.set({ paused: true });
      // Pausing is often the last thing you do before closing the app.
      if (this.started) this.saveNow();
      if (this.started) this.watchdog.arm();
    }],
    ["waiting", () => {
      this.phase("starved");
      this.watchdog.arm();
    }],
    ["playing", () => {
      const v = this.video.current!;
      this.watchdog.clear();
      // Belt and braces for the chosen speed: a player library may have reset the rate while attaching.
      if (v.playbackRate !== 0 && v.playbackRate !== this.snap.speed) v.playbackRate = this.snap.speed;
      this.onFrame();
    }],
    ["canplay", () => {
      // Before the first frame, being able to play isn't playing: `playing` ends the wait.
      if (!this.started) return;
      this.phase("fed");
      this.watchdog.clear();
    }],
    ["timeupdate", () => {
      const v = this.video.current!;
      if (!this.scrubbing && this.pendingSeek == null) this.playhead.set(this.snap.mediaOffset + v.currentTime);
      this.showBuffered(v);
    }],
    ["progress", () => {
      const v = this.video.current!;
      this.showBuffered(v);
      // More playable video arrived: the stream is slow, not dead, so its start timer begins again.
      this.watchdog.buffered(bufferedTotal(v.buffered));
    }],
    ["loadeddata", () => this.showStill()],
    ["seeked", () => this.showStill()],
    ["loadedmetadata", () => this.readSize()],
    ["resize", () => this.readSize()],
    ["durationchange", () => {
      const raw = this.video.current!.duration;
      const media = Number.isFinite(raw) && raw > 0 ? this.snap.mediaOffset + raw : 0;
      this.store.set({ duration: Math.max(media, this.knownDuration) });
    }],
    ["seeking", () => {
      this.phase("seek");
      // Paused, the element never says that it is waiting for the new spot.
      if (this.started && this.video.current!.paused) this.watchdog.arm();
    }],
    ["ended", () => {
      if (this.conversion.resumeCut()) return;
      const v = this.video.current!;
      this.finish(this.knownDuration || this.snap.mediaOffset + v.duration);
    }],
    ["error", () => this.onError()],
  ];

  private showBuffered(v: HTMLVideoElement) {
    this.playhead.setBuffered(this.snap.mediaOffset + bufferedAhead(v));
  }
  private showStill() {
    const v = this.video.current!;
    // Not on its way to the viewer's spot: the frame there is now belongs to another one.
    if (this.held && !this.started && !v.seeking && v.readyState >= 2) this.store.set({ still: true });
  }
  private readSize() {
    const v = this.video.current!;
    this.store.set({ videoWidth: v.videoWidth || undefined, videoHeight: v.videoHeight || undefined });
  }

  /** The element's own error. With hls.js or Shaka in charge, theirs says more and this one is ignored. */
  private onError() {
    const v = this.video.current!;
    const a = this.attach;
    if (!a || a.prepareLocal()) return;
    const c = this.snap.source;
    const plain = shouldHandlePlainVideoError({
      plainMediaActive: a.plain,
      hasHls: !!a.hls,
      hasShaka: !!a.shaka,
      srcAttr: v.getAttribute("src"),
      currentSrc: v.currentSrc,
      kind: c?.kind,
      preparing: !!this.snap.preparing,
    });
    if (!plain || !c) return;
    // The loopback gateway failed on a plain file: use the app's own proxy instead, once.
    if (streamGatewayActive() && /^http:\/\/127\.0\.0\.1:\d+\//i.test(v.currentSrc || v.src) && unwrapProxyUrl(c.url).proxied && this.gatewayFailedFor !== candKey(c)) {
      this.gatewayFailedFor = candKey(c);
      void reportGatewayFailure();
      a.beginAgain();
      a.loadPlain(c.url);
      v.load();
      this.watchdog.restart();
      return;
    }
    const code = v.error?.code;
    if (code !== 2 && this.conversion.instead()) return;
    this.failover(code === 3 ? "video format not supported" : code === 2 ? "network error" : "unsupported or unreachable stream");
  }
}
