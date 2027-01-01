import type Hls from "hls.js";
import { normalizeVideoResolution } from "../lib/downloadRank";
import { playbackLogLine } from "../lib/playbackWatch";
import { mayNeedConversion } from "../lib/remoteMedia";
import { getSettings } from "../lib/settings";
import { levelForHeight } from "../lib/showQuality";
import { logPlayback } from "../lib/startup";
import { decodesHere } from "../sources/hd";
import { initStreamGateway, isUrlTokenExpired, native, playbackUrl } from "../sources/native";
import { candKey, type StreamCandidate } from "../sources/types";
import type { PlayerController } from "./controller";
import { createHls, startLevel } from "./openHls";

/** Seconds of film in hand before a second stream is loaded beside it. */
const SPARE_SEC = 20;
/** With less than this left the film needs the line for itself, and the rehearsal ends. */
const SHORT_SEC = 8;
/** The browser loads only about ten seconds of a plain file ahead, and then rests. */
const FILE_SPARE_SEC = 7;
const FILE_SHORT_SEC = 3;
/** Nothing new is opened for the search below the first, until the second is there again. */
const EASE_BELOW_SEC = 6;
const EASE_ABOVE_SEC = 10;
/** So much of the new stream has to be there before it plays, and it has to come this much faster than it is watched. */
const READY_SEC = 10;
const FASTER = 1.5;
const LOAD_LIMIT_MS = 25_000;
const LIMIT_MS = 60_000;
/** Played unseen for this long, with this many pictures a second and no more than this share dropped. */
const PROOF_SEC = 1.5;
const PROOF_LIMIT_SEC = 6;
const PROOF_FPS = 10;
const PROOF_DROPPED = 0.15;
/** Two frames of a film: closer than that nobody sees or hears the change. */
const IN_STEP_SEC = 0.04;
/** Further off than this it jumps; nearer, it runs a little faster or slower until it is there. */
const JUMP_SEC = 0.35;
const MAX_JUMPS = 5;
/** Another cut of the film has another length. */
const SAME_LENGTH_SEC = 2;
const MAX_TRIES = 3;
const TRY_GAP_MS = 15_000;
/** So near the end it isn't worth it. */
const MIN_LEFT_SEC = 300;
const MIN_LEFT_SHARE = 0.1;
const TICK_MS = 100;
const OFFER_MS = 20_000;
/** After the change: waiting this long, this soon, means the line can't carry it. */
const STARVED_MS = 2500;
const ON_TRIAL_MS = 30_000;
/** Until then a stream that dies gives the film back to the one before it. */
const WAY_BACK_MS = 120_000;

/** A stream that has been playing unseen, with all it takes to go on with it. */
export interface Warm {
  key: string;
  source: StreamCandidate;
  video: HTMLVideoElement;
  url: string;
  /** From being opened to its first picture. */
  startMs: number;
  hls?: { lib: typeof Hls; player: Hls; level: number; initPts: number | null };
}

/** The end of the loaded stretch around `t`, or undefined when that isn't loaded. */
function loadedTo(v: HTMLVideoElement, t: number): number | undefined {
  for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= t + 0.1 && v.buffered.end(i) > t) return v.buffered.end(i);
  return undefined;
}
function loadedSec(v: HTMLVideoElement) {
  let sec = 0;
  for (let i = 0; i < v.buffered.length; i++) sec += v.buffered.end(i) - v.buffered.start(i);
  return sec;
}
const isFile = (c: StreamCandidate | undefined) => c?.kind === "file";

/**
 * From a 1080p stream to the 4K one that turned up later, without a stop.
 *
 * The new stream is opened on a second <video>, unseen and silent, while the film plays on. There it
 * has to show that it arrives fast enough, that this PC can decode it, and that it is the same cut of
 * the film. Then it is brought in step with the film, and the two change places: the page shows the
 * element that was already playing. Whatever goes wrong before that, the film never noticed.
 */
export class MoveOver {
  /** Once per film. */
  private moved: { key: string; from: string; at: number } | null = null;
  private tries = 0;
  private notBefore = 0;
  private now: Rehearsal | null = null;
  /** Streams that can't be moved to unnoticed: the viewer is offered them instead. */
  private unfit = new Set<string>();
  private offerTimer?: ReturnType<typeof setTimeout>;
  private offered = false;
  private starvedAt = 0;

  constructor(private pc: PlayerController) {}

  /** Seconds the viewer can watch before the film runs out. */
  private spare(v: HTMLVideoElement) {
    return ((loadedTo(v, v.currentTime) ?? v.currentTime) - v.currentTime) / this.pc.snap.speed;
  }

  /** Is the film safe for now, with a second stream beside it? */
  private hasSpare(v: HTMLVideoElement) {
    const sec = this.spare(v);
    // Paused, it uses nothing up, and loads little more either.
    return sec >= (v.paused ? SHORT_SEC : SPARE_SEC) || (isFile(this.pc.snap.source) && sec >= FILE_SPARE_SEC);
  }
  isShort(v: HTMLVideoElement) {
    return !v.paused && (this.pc.snap.phase !== "playing" || this.spare(v) < (isFile(this.pc.snap.source) ? FILE_SHORT_SEC : SHORT_SEC));
  }

  /** Lets the search for 4K know whether the film can spare the line. */
  ease() {
    const { pc } = this;
    const v = pc.video.current;
    if (!v || getSettings().preferredQuality < 2160) return;
    if (v.paused) return pc.session.easeOff(false);
    const sec = this.spare(v);
    const enough = isFile(pc.snap.source) ? FILE_SHORT_SEC : EASE_BELOW_SEC;
    if (pc.snap.phase !== "playing" || sec < enough) pc.session.easeOff(true);
    else if (sec >= Math.min(EASE_ABOVE_SEC, enough * 2)) pc.session.easeOff(false);
  }

  /** Twice a second while a title is open. */
  readonly look = () => {
    const { pc } = this;
    const v = pc.video.current;
    const { source, sourceKey, phase } = pc.snap;
    if (getSettings().preferredQuality < 2160 || !v || !pc.attach || !pc.started || !source || source.localPath) return;
    this.ease();
    if (this.moved) return this.onTrial(v);
    if (this.now || this.tries >= MAX_TRIES || phase !== "playing" || performance.now() < this.notBefore) return;
    // A smaller size picked by hand for this show says enough.
    if (pc.pinnedHeight && pc.pinnedHeight < 2160) return;
    const next = pc.session.better4k();
    if (!next || v.seeking || document.hidden || document.pictureInPictureElement) return;
    const { time, duration } = pc.position();
    if (!duration || duration - time < Math.max(MIN_LEFT_SEC, duration * MIN_LEFT_SHARE)) return;
    const key = candKey(next);
    if (pc.session.byHand(sourceKey) || this.unfit.has(key) || !this.canRehearse(next)) return this.offer(next);
    if (!this.hasSpare(v)) return;
    this.tries += 1;
    this.now = new Rehearsal(pc, this, next, (why, fault) => this.ended(key, next, why, fault));
  };

  /** Only what plays as it is: a file that is converted on this PC, or a torrent, can't run beside the film. */
  private canRehearse(c: StreamCandidate) {
    if (c.localPath || /^magnet:/i.test(c.url.trim()) || isUrlTokenExpired(c.url)) return false;
    return c.kind === "hls" || (c.kind === "file" && !mayNeedConversion(c));
  }

  /** The rehearsal ended without a change. `fault`: whose: the stream's, nobody's, or it only can't be done unnoticed. */
  private ended(key: string, c: StreamCandidate, why: string, fault: "stream" | "none" | "unfit") {
    this.now = null;
    logPlayback(playbackLogLine("failed", c, { why: `4K beside the film: ${why}` }));
    // The viewer is offered it at once.
    if (fault === "unfit") return void this.unfit.add(key);
    this.notBefore = performance.now() + TRY_GAP_MS;
    if (fault === "stream") this.pc.session.reject4k(key);
  }

  /** One button, for a while, where a change would be noticed or isn't ours to make. */
  private offer(c: StreamCandidate) {
    if (this.offered) return;
    this.offered = true;
    this.pc.store.set({ offer4k: { key: candKey(c), name: c.providerName } });
    this.offerTimer = setTimeout(() => this.withdraw(), OFFER_MS);
  }
  withdraw() {
    clearTimeout(this.offerTimer);
    if (this.pc.snap.offer4k) this.pc.store.set({ offer4k: null });
  }

  /** The page made the second element, or took it away. */
  readonly setElement = (el: HTMLVideoElement | null) => {
    if (el) this.now?.begin(el);
  };

  /** The film moves over to `w` now. */
  changed(from: string, w: Warm) {
    this.now = null;
    this.moved = { key: w.key, from, at: performance.now() };
    this.withdraw();
  }

  /** The first half minute shows whether the line can carry it. If not: back to the stream that played. */
  private onTrial(v: HTMLVideoElement) {
    const { pc } = this;
    if (!this.moved || this.moved.key !== pc.snap.sourceKey || performance.now() - this.moved.at > ON_TRIAL_MS) return;
    if (v.paused || v.seeking || pc.snap.phase !== "buffering") this.starvedAt = 0;
    else if (!this.starvedAt) this.starvedAt = performance.now();
    else if (performance.now() - this.starvedAt > STARVED_MS) pc.failover("4K was too slow");
  }

  /** The stream that played before this one took over, if this one dies soon after. */
  wayBack(deadKey: string): string | undefined {
    const m = this.moved;
    return m && m.key === deadKey && performance.now() - m.at < WAY_BACK_MS ? m.from : undefined;
  }

  /** Another stream is opened, or the player closes. */
  stop() {
    const was = this.now;
    this.now = null;
    was?.stop();
  }
  close() {
    this.stop();
    clearTimeout(this.offerTimer);
  }
}

/** One try: a 4K stream on an element of its own, beside the film. */
class Rehearsal {
  private el: HTMLVideoElement | null = null;
  private hls: Warm["hls"];
  private url = "";
  private over = false;
  private timer: ReturnType<typeof setInterval>;
  private readonly run: number;
  private readonly from: string;
  private readonly createdAt = performance.now();
  private openedAt = 0;
  private startMs = 0;
  /** Seconds loaded, and when the last of them came in. */
  private got = { sec: 0, at: 0 };
  private placedAt = 0;
  /** Playing beside the film: since when, how often it was put in its place, and how late it lands. */
  private cue: { at: number; paused: boolean } | null = null;
  private jumps = 0;
  private lead = 0.15;
  private proof: { at: number; frames: number; dropped: number } | null = null;
  private proved = false;
  private readonly offHls: (() => void)[] = [];

  constructor(
    private pc: PlayerController,
    private owner: MoveOver,
    private c: StreamCandidate,
    private onEnd: (why: string, fault: "stream" | "none" | "unfit") => void,
  ) {
    this.run = pc.run;
    this.from = pc.snap.sourceKey;
    this.timer = setInterval(this.tick, TICK_MS);
    pc.store.set({ standby: true });
  }

  /** The film's place on the new stream's own clock, which starts at the film's beginning. */
  private get at() {
    return this.pc.position().time;
  }

  /** The page has the element: open the stream on it, a little ahead of the film. */
  begin(el: HTMLVideoElement) {
    if (this.over || this.el) return;
    this.el = el;
    el.muted = true;
    el.preload = "auto";
    el.crossOrigin = "anonymous";
    void this.open(el).catch((e: unknown) => this.end(e instanceof Error ? e.message : "didn't open", "stream"));
  }

  private async open(el: HTMLVideoElement) {
    const { pc, c } = this;
    if (native) await initStreamGateway().catch(() => {});
    this.url = playbackUrl(c.url);
    const begin = () => this.at + (pc.video.current?.paused ? 0 : 2 * pc.snap.speed);
    if (c.kind === "file") {
      if (this.over) return;
      this.openedAt = performance.now();
      el.addEventListener("loadedmetadata", () => this.place(begin()), { once: true });
      el.src = this.url;
      return;
    }
    const lib = await import("hls.js").then((m) => m.default);
    if (this.over) return;
    if (!lib.isSupported()) return this.end("no hls.js here", "unfit");
    this.openedAt = performance.now();
    const player = createHls(lib, { startPosition: begin() });
    // The film is safe for twenty seconds, and the new stream may have to last as long at once.
    player.config.maxBufferLength = 30;
    player.subtitleDisplay = false;
    const hls = (this.hls = { lib, player, level: -1, initPts: null as number | null });
    const { Events } = lib;
    const on: Hls["on"] = (event, fn) => {
      player.on(event, fn);
      this.offHls.push(() => player.off(event, fn));
    };
    on(Events.MANIFEST_PARSED, (_, d) => {
      const pinned = levelForHeight(
        d.levels.map((l) => ({ height: decodesHere(l.videoCodec, l.height) ? l.height : 0 })),
        pc.pinnedHeight,
        c.probe?.worksUpTo,
      );
      hls.level = pinned >= 0 ? pinned : startLevel(d.levels, c);
      if (hls.level >= 0) {
        player.startLevel = hls.level;
        player.loadLevel = hls.level;
      }
    });
    on(Events.AUDIO_TRACKS_UPDATED, (_, d) => {
      if (d.audioTracks.length < 2) return;
      const i = pc.audio.wanted(d.audioTracks.map((t) => ({ lang: t.lang, name: t.name })));
      if (i >= 0 && i !== player.audioTrack) player.audioTrack = i;
      else if (i < 0 && pc.audio.byHand) this.end("not in the language that was picked", "unfit");
    });
    on(Events.INIT_PTS_FOUND, (_, d) => {
      if (hls.initPts == null && d.initPTS != null && d.timescale) hls.initPts = d.initPTS / d.timescale;
    });
    on(Events.ERROR, (_, d) => {
      if (d.fatal) this.end(d.details, "stream");
    });
    player.loadSource(this.url);
    player.attachMedia(el);
  }

  private place(t: number) {
    this.placedAt = performance.now();
    if (this.el) this.el.currentTime = t;
  }

  private readonly tick = () => {
    const { pc, el } = this;
    const film = pc.video.current;
    const now = performance.now();
    if (!film || pc.run !== this.run || pc.snap.sourceKey !== this.from) return this.end("the film moved on", "none");
    if (document.hidden || document.pictureInPictureElement) return this.end("nobody is looking", "none");
    if (this.owner.isShort(film)) return this.end("the film needs the line", "none");
    if (now - this.createdAt > LIMIT_MS) return this.end("took too long", "stream");
    if (!el || !this.openedAt) return;
    if (el.error) return this.end("won't play", "stream");
    const t = this.at;
    const { speed } = pc.snap;
    const sec = loadedSec(el);
    if (sec > this.got.sec + 0.05) this.got = { sec, at: now };
    if (!el.seeking && el.readyState >= 1) {
      const { duration } = pc.position();
      if (Number.isFinite(el.duration) && Math.abs(el.duration - duration) > SAME_LENGTH_SEC) return this.end(`another length (${Math.round(el.duration)} s, not ${Math.round(duration)})`, "unfit");
    }
    if (film.seeking) return;
    if (!this.cue) this.load(el, t, speed, now);
    else this.follow(el, film, t, speed, now);
  };

  /** Until enough of it is here, and has come fast enough. */
  private load(el: HTMLVideoElement, t: number, speed: number, now: number) {
    const to = loadedTo(el, t);
    if (now - this.openedAt > LOAD_LIMIT_MS) return this.end("too slow", "stream");
    if (to == null) {
      // The viewer went somewhere else meanwhile, or the film has passed what was loaded.
      if (el.readyState >= 1 && now - this.placedAt > 3000 && Math.abs(el.currentTime - t) > 4 * speed) this.place(t + 2 * speed);
      return;
    }
    const need = (isFile(this.c) ? FILE_SPARE_SEC : READY_SEC) * speed;
    const rate = this.got.sec / Math.max(0.1, (this.got.at - this.openedAt) / 1000);
    if (el.readyState < 2 || to - t < need || rate < FASTER * speed) return;
    this.startMs ||= now - this.openedAt;
    if (!this.keepsSubtitles()) return this.end("the subtitles are in the stream that plays", "unfit");
    this.enter(el, t, speed, now);
  }

  /** Put it where the film is, or will be by the time it gets there, and let it play. */
  private enter(el: HTMLVideoElement, t: number, speed: number, now: number) {
    const paused = !!this.pc.video.current?.paused;
    this.cue = { at: now, paused };
    this.proof = null;
    el.playbackRate = speed;
    this.place(t + (paused ? 0 : this.lead * speed));
    if (paused && this.proved) el.pause();
    else el.play().catch((e: unknown) => this.end((e as { name?: string } | null)?.name ?? "didn't start", "none"));
  }

  /** It plays: see that the picture keeps up, and close the gap to the film. */
  private follow(el: HTMLVideoElement, film: HTMLVideoElement, t: number, speed: number, now: number) {
    const cue = this.cue!;
    if (cue.paused !== film.paused) return this.enter(el, t, speed, now);
    if (el.seeking || el.readyState < 3) {
      if (now - cue.at > 6000) this.end("stopped to load", "stream");
      return;
    }
    if (!this.proved && !this.prove(el, speed)) {
      // Paused, the film isn't going anywhere: nothing to keep in step with.
      if (film.paused) return;
    }
    if (film.paused) {
      // The very same frame, and then it is the film.
      if (!el.paused) return this.enter(el, t, speed, now);
      if (now - cue.at >= TICK_MS) this.change(el);
      return;
    }
    const off = el.currentTime - t;
    if (Math.abs(off) > JUMP_SEC) {
      if (now - cue.at < 400) return;
      if (++this.jumps > MAX_JUMPS) return this.end("couldn't keep step", "stream");
      this.lead = Math.max(0, Math.min(3, this.lead - off / speed));
      return this.enter(el, t, speed, now);
    }
    const rate = Math.abs(off) > 0.01 ? speed * (1 - Math.max(-0.12, Math.min(0.12, off * 1.5))) : speed;
    if (Math.abs(el.playbackRate - rate) > 0.002) el.playbackRate = rate;
    const to = loadedTo(el, el.currentTime);
    if (this.proved && Math.abs(off) <= IN_STEP_SEC && to != null && to - t >= (isFile(this.c) ? FILE_SHORT_SEC : SHORT_SEC) * speed) this.change(el);
  }

  /** Is this PC up to it? Asked of the pictures that were really decoded. */
  private prove(el: HTMLVideoElement, speed: number): boolean {
    if ((normalizeVideoResolution(el.videoWidth, el.videoHeight) ?? 0) < 2160) {
      // Its first pictures may still be on their way.
      if (el.videoWidth) this.end("isn't 4K after all", "stream");
      return false;
    }
    const q = el.getVideoPlaybackQuality();
    const p = (this.proof ??= { at: el.currentTime, frames: q.totalVideoFrames, dropped: q.droppedVideoFrames });
    const sec = (el.currentTime - p.at) / speed;
    if (sec < PROOF_SEC) return false;
    const frames = q.totalVideoFrames - p.frames;
    const good = frames - (q.droppedVideoFrames - p.dropped);
    this.proved = good / sec >= PROOF_FPS && good >= frames * (1 - PROOF_DROPPED);
    if (!this.proved && sec > PROOF_LIMIT_SEC) this.end("this PC can't keep up with it", "stream");
    return this.proved;
  }

  /** Subtitles that exist only inside the stream that plays would be lost, unless the new one has that language too. */
  private keepsSubtitles(): boolean {
    const lang = (l: string | undefined) => (l ?? "").toLowerCase().split(/[-_]/)[0].slice(0, 2);
    const has = [...(this.hls?.player.subtitleTracks ?? []), ...(this.c.subtitles ?? [])].map((t) => lang(t.lang));
    return this.pc.text.inStream.every((t) => has.includes(lang(t.lang)));
  }

  private change(el: HTMLVideoElement) {
    this.finish();
    const w: Warm = { key: candKey(this.c), source: this.c, video: el, url: this.url, startMs: this.startMs, hls: this.hls };
    this.owner.changed(this.from, w);
    this.pc.takeOver(w);
  }

  private finish() {
    this.over = true;
    clearInterval(this.timer);
    for (const off of this.offHls) off();
  }

  /** Give up, and leave no trace: the film plays on. */
  private end(why: string, fault: "stream" | "none" | "unfit") {
    if (this.over) return;
    this.stop();
    this.onEnd(why, fault);
  }

  stop() {
    if (this.over) return;
    this.finish();
    this.hls?.player.destroy();
    const { el } = this;
    if (el) {
      el.pause();
      el.removeAttribute("src");
      el.load();
    }
    this.pc.store.set({ standby: false });
  }
}
