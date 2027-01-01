import type Hls from "hls.js";
import type shaka from "shaka-player";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { DashCueCollector } from "../lib/dashCues";
import { afterRefusedStart, createPictureWatch, playbackLogLine } from "../lib/playbackWatch";
import type { Ladder } from "../lib/qualityLadder";
import { logPlayback } from "../lib/startup";
import { initStreamGateway, isUrlTokenExpired, native, playbackUrl, proxyUrl, unwrapProxyUrl } from "../sources/native";
import { candKey, type StreamCandidate } from "../sources/types";
import type { PlayerController } from "./controller";
import { openDash } from "./openDash";
import type { Warm } from "./moveOver";
import { openHls, type HlsOptions } from "./openHls";
import { openLocalFile } from "./openLocalFile";
import { openTorrent } from "./openTorrent";
import { followFileTracks } from "./textTracks";

/** The same link isn't renewed more often than this. */
const REFRESH_GAP_MS = 60_000;

/**
 * One stream, opened once on the <video>. Everything that belongs to this opening lives here and
 * goes with it: hls.js or Shaka, the quality ladder, the listeners. Opening the stream again (a
 * retry, another audio track, a far jump) makes a new one, so nothing has to be reset by hand and
 * nothing late can reach the stream that came after: `isCurrent()` is false by then.
 */
export class Attach {
  hls: Hls | null = null;
  shaka: shaka.Player | null = null;
  /** Picks the version of an HLS stream while the viewer leaves the quality on Auto. */
  ladder: { make: () => Ladder | null; auto: Ladder | null } | null = null;
  dashHeights: number[] = [];
  /** Shaka's cues for the text track being shown are collected here and drawn by our own renderer. */
  dashCues: DashCueCollector | null = null;
  dashSubId: string | null = null;
  /** The HLS stream's first presentation timestamp (s), to line up subtitle segments loaded beside it. */
  initPts: number | null = null;
  /** Audio tracks whose playlist won't load. */
  readonly deadAudio = new Set<number>();
  /** The element has a plain address, so its own error event means something. */
  plain = false;
  /** How long the server has left a request without one byte of an answer. 0 while nothing is asked. */
  silentFor = () => 0;
  /** Set while a file on this PC plays as it is: prepares it properly instead. */
  prepareInstead: (() => void) | null = null;
  /** A saved file is playing from a copy FFmpeg made, not as it is. */
  repacked = false;
  torrentId: number | null = null;
  readonly startedAt = performance.now();

  private closed = false;
  private readonly cleanups: (() => void)[] = [];

  constructor(
    readonly pc: PlayerController,
    readonly video: HTMLVideoElement,
    readonly source: StreamCandidate,
    readonly run: number,
    /** The same stream was open just before (a retry, a new link): what the viewer chose still holds. */
    readonly sameStream: boolean,
  ) {}

  isCurrent() {
    return !this.closed && this.run === this.pc.run;
  }

  /** Undone when this opening ends. */
  onClose(fn: () => void) {
    this.cleanups.push(fn);
  }

  fail(why: string, detail?: string) {
    if (!this.isCurrent()) return;
    if (why === "video format not supported" && this.pc.conversion.instead()) return;
    this.pc.failover(why, this.run, detail);
  }

  /* ------------------------------------------------------------- opening */

  start() {
    const c = this.source;
    if (c.kind === "file") this.onClose(followFileTracks(this));
    this.watchPicture();
    // A link that has run out is renewed first.
    if (c.pageUrl && isUrlTokenExpired(c.url) && !this.refreshedLately(c)) this.renew(c, "expired stream");
    else this.open(c);
  }

  /** The element already plays this stream, rehearsed beside the last one: take charge of it as it is. */
  takeOver(w: Warm) {
    if (!w.hls) {
      this.plain = true;
      this.onClose(followFileTracks(this));
    }
    this.watchPicture();
    if (w.hls) openHls(this, w.hls.lib, w.url, this.source, { warm: { hls: w.hls.player, level: w.hls.level, initPts: w.hls.initPts } });
  }

  private open(target: StreamCandidate) {
    this.pc.phase("resolved");
    if (!native) return void this.openNow(target);
    void initStreamGateway().finally(() => {
      if (this.isCurrent()) void this.openNow(target);
    });
  }

  private async openNow(target: StreamCandidate) {
    const { pc } = this;
    if (target.kind === "hls") {
      // Straight to the viewer's spot, not the film's first segment first.
      await this.openHls(playbackUrl(target.url), target, pc.resumeAt > 0 ? { startPosition: pc.resumeAt } : {});
    } else if (target.kind === "dash") {
      const isLocalProxy = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/|$)/i.test(target.url);
      const url =
        native && !unwrapProxyUrl(target.url).proxied && !isLocalProxy && /^https?:/i.test(target.url) && (target.headers || target.pageUrl)
          ? proxyUrl(target.url, target.headers, target.pageUrl)
          : target.url;
      // Shaka is loaded only for DASH streams, hls.js (about 600 kB) only for HLS ones.
      const lib = await import("shaka-player").then((m) => ((m as { default?: typeof shaka }).default ?? m) as typeof shaka, () => null);
      if (!lib) return this.fail("DASH player failed to load");
      await pc.shakaGone;
      if (this.isCurrent()) openDash(this, lib, playbackUrl(url), target, url);
    } else if (/^magnet:/i.test(target.url.trim())) {
      await openTorrent(this, target);
    } else if (target.localPath) {
      openLocalFile(this, target, target.localPath);
    } else {
      pc.conversion.open(this, target);
    }
  }

  async openHls(url: string, target: StreamCandidate, opts: HlsOptions) {
    const lib = await import("hls.js").then((m) => m.default, () => null);
    if (!lib) return this.fail("player failed to load");
    await this.pc.shakaGone;
    if (this.isCurrent()) openHls(this, lib, url, target, opts);
  }

  /** Gives the element an address it plays by itself. */
  loadPlain(url: string) {
    if (!this.isCurrent()) return;
    const v = this.video;
    this.plain = true;
    v.crossOrigin = "anonymous";
    v.src = url;
    v.addEventListener("loadedmetadata", this.seekAndPlay, { once: true });
  }

  /* ------------------------------------------------------------- playing */

  /** The stream can be moved around in now: go to the viewer's spot, and play unless they had it paused. */
  readonly seekAndPlay = () => {
    const { pc, video: v } = this;
    if (!this.isCurrent()) return;
    pc.pendingSeek = null;
    // The WebView opened a file's sound but not its picture (some MKV files): prepare it instead.
    if (v.videoWidth === 0 && v.duration > 0 && this.prepareLocal()) return;
    const off = pc.snap.mediaOffset;
    const known = Math.max(Number.isFinite(v.duration) ? off + v.duration : 0, pc.knownDuration);
    const rel = pc.resumeAt - off;
    if (pc.resumeAt > 0 && pc.resumeAt < (known || Infinity) - 5 && rel > 0) v.currentTime = rel;
    pc.audio.pick(this);
    if (pc.keepPaused) {
      pc.keepPaused = false;
      pc.hold();
      return;
    }
    pc.held = false;
    this.play(0);
  };

  /** Play, and see to it when the browser refuses: its silence is a black screen. */
  private play(tries: number) {
    const { pc, video: v } = this;
    v.play().catch((err: unknown) => {
      const settled = () => !this.isCurrent() || pc.held || !v.paused;
      if (settled()) return;
      const name = (err as { name?: string } | null)?.name;
      const next = afterRefusedStart(name, tries);
      if (next === "hold") {
        pc.hold();
        pc.notify("Press play to start");
      } else if (next === "retry") {
        setTimeout(() => {
          if (!settled()) this.play(tries + 1);
        }, 400);
      } else if (next === "switch") {
        pc.failover("couldn't start playing", this.run, name);
      }
    });
  }

  /** The same opening loads its stream another way: same spot, and it has to prove itself again. */
  beginAgain() {
    this.pc.rememberSpot(this.video);
    this.pc.keepPaused = this.pc.isHeldPaused();
    this.pc.phase("open");
  }

  /** Playing the file as it is didn't work: have it prepared, once. */
  prepareLocal(): boolean {
    const prepare = this.prepareInstead;
    if (!prepare || this.pc.localPrepared || this.pc.started) return false;
    this.prepareInstead = null;
    this.plain = false;
    const v = this.video;
    v.pause();
    v.removeAttribute("src");
    v.load();
    prepare();
    return true;
  }

  /* ------------------------------------------------------------- expired links */

  refreshedLately(c: StreamCandidate) {
    return Date.now() - (this.pc.refreshedAt.get(candKey(c)) ?? 0) < REFRESH_GAP_MS;
  }

  /** The link ran out while it played: get a new one, and carry on at the same spot. */
  renewMidStream(target: StreamCandidate, why: string, httpCode: number | undefined, dispose: () => void) {
    const { pc } = this;
    pc.saveNow();
    this.beginAgain();
    pc.watchdog.clear();
    pc.notify(`Refreshing ${target.providerName} stream link…`);
    dispose();
    this.renew(target, httpCode ? `HTTP ${httpCode}` : why);
  }

  private renew(target: StreamCandidate, why: string) {
    const { pc } = this;
    const id = candKey(target);
    pc.refreshedAt.set(id, Date.now());
    pc.refresh?.abort();
    const ctl = new AbortController();
    pc.refresh = ctl;
    pc.phase("resolve");
    const done = () => {
      if (!this.isCurrent() || ctl.signal.aborted) return false;
      if (pc.refresh === ctl) pc.refresh = null;
      return true;
    };
    // A new address comes in through the session, which opens it anew: this opening is over by then.
    pc.session.refresh(id, ctl.signal).then(
      (fresh) => {
        if (!done()) return;
        if (!fresh?.probe?.ok) return this.fail(fresh?.probe?.error ?? why);
        if (fresh.url !== target.url) return;
        this.open(fresh);
        pc.watchdog.restart();
      },
      (err: unknown) => {
        if (done()) this.fail(err instanceof Error ? err.message : why);
      },
    );
  }

  /* ------------------------------------------------------------- picture */

  /** Sound with no picture never counts as an error to the browser: it plays on over a black screen. */
  private watchPicture() {
    const { pc, video: v, source: c } = this;
    let watch = createPictureWatch();
    let decided = false;
    const onEmptied = () => {
      if (!decided) watch = createPictureWatch();
    };
    const onTime = () => {
      if (decided || !this.isCurrent()) return;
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
        logPlayback(playbackLogLine("playing", pc.snap.source ?? c, { width: v.videoWidth, height: v.videoHeight, codec: this.codec, afterMs: this.age }));
        return;
      }
      // A link pasted by hand may well be audio only.
      if (c.providerId === "manual") return;
      // A saved file has no other server to move to: `failover` has it converted instead.
      if (!c.localPath && pc.conversion.instead()) return;
      pc.failover("no picture", this.run);
    };
    v.addEventListener("emptied", onEmptied);
    v.addEventListener("timeupdate", onTime);
    this.onClose(() => {
      v.removeEventListener("emptied", onEmptied);
      v.removeEventListener("timeupdate", onTime);
    });
  }

  /** For the log: the video format on screen, and how long ago this was opened. */
  get codec() {
    return this.hls?.levels[this.hls.currentLevel]?.videoCodec;
  }
  get age() {
    return performance.now() - this.startedAt;
  }

  /* ------------------------------------------------------------- closing */

  /** Takes Shaka off the element. It lets go in its own time, and the next stream waits for that. */
  dropShaka() {
    const sp = this.shaka;
    this.shaka = null;
    this.dashHeights = [];
    if (sp) this.pc.shakaGone = sp.destroy().catch(() => {});
  }
  dropHls() {
    this.hls?.destroy();
    this.hls = null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.plain = false;
    this.prepareInstead = null;
    if (this.source.localPath && isTauri()) void invoke("cancel_local_prepare").catch(() => {});
    for (const fn of this.cleanups) fn();
    this.video.removeEventListener("loadedmetadata", this.seekAndPlay);
    this.pc.rememberSpot(this.video);
    if (this.torrentId != null) void invoke("torrent_stop", { id: this.torrentId }).catch(() => {});
    this.ladder = null;
    this.dropHls();
    this.dropShaka();
  }
}
