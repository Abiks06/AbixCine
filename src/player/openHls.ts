import type Hls from "hls.js";
import type { Fragment, Level, MediaPlaylist } from "hls.js";
import { bufferedAhead } from "../components/player/shared";
import { checkReachable } from "../lib/connectivity";
import { normalizeVideoResolution } from "../lib/downloadRank";
import { bufferGoal, createLadder, FULL_BUFFER_SEC } from "../lib/qualityLadder";
import { getSettings } from "../lib/settings";
import { levelForHeight } from "../lib/showQuality";
import { decodesHere, MIN_HD_QUALITY, pickHlsStart } from "../sources/hd";
import { isUrlTokenExpired, reportGatewayFailure, streamGatewayActive, unwrapProxyUrl } from "../sources/native";
import { candKey, type StreamCandidate } from "../sources/types";
import type { Attach } from "./attach";

/** A stream that hasn't started in this long may drop below HD: the line can't carry it. */
export const HD_START_PATIENCE_MS = 6000;
const PACE_MS = 500;
/** With less than this left to play, a change of video format needs the decoder restarted. */
const CODEC_CHANGE_MARGIN_SEC = 1;
/** With more than this in the buffer, a stream that stops loading isn't given up on yet. */
const KEEP_TRYING_ABOVE_SEC = 12;
/** ...but not for ever while the film is paused: the buffer never runs low then. */
const PAUSED_PATIENCE_MS = 30_000;

export interface HlsOptions {
  startPosition?: number;
  /** Made on this PC (a converted file), not fetched from a server. */
  isLocal?: boolean;
  /** Length of the film, when the playlist is still growing and can't say. */
  knownDurationSec?: number;
  /** Already playing on this element, rehearsed beside the last stream (moveOver.ts). */
  warm?: { hls: Hls; level: number; initPts: number | null };
}

/** One set of rules for every HLS stream, also for one that is only rehearsed. */
export function createHls(H: typeof Hls, opts: Pick<HlsOptions, "startPosition" | "isLocal"> = {}): Hls {
  const isLocal = !!opts.isLocal;
  return new H({
    enableWorker: true,
    lowLatencyMode: false,
    startFragPrefetch: true,
    capLevelToPlayerSize: false,
    ...(opts.startPosition != null ? { startPosition: opts.startPosition } : {}),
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
    // A server that passed its check moments ago and now refuses gets two more tries, about 3 s in all.
    manifestLoadingMaxRetry: isLocal ? 8 : 2,
    levelLoadingMaxRetry: isLocal ? 8 : 3,
    xhrSetup: (xhr) => {
      xhr.withCredentials = false;
    },
  });
}

/** The version to begin with, or -1 to leave it to hls.js. Not one the check found dead. */
export const startLevel = (levels: readonly Level[], target: StreamCandidate) =>
  pickHlsStart(levels, Math.min(getSettings().preferredQuality, target.probe?.worksUpTo ?? Infinity), decodesHere);

const statusOf = (details: unknown) => {
  const status = details && typeof details === "object" && "status" in details ? Number((details as { status?: number }).status) : NaN;
  return Number.isFinite(status) && status > 0 ? status : undefined;
};

/** Plays an HLS stream with hls.js: its own quality ladder, a paced buffer, and repairs before giving up. */
export function openHls(a: Attach, H: typeof Hls, streamUrl: string, target: StreamCandidate, opts: HlsOptions) {
  const { pc, video: v } = a;
  if (opts.knownDurationSec && Number.isFinite(opts.knownDurationSec) && opts.knownDurationSec > 0) pc.setKnownDuration(opts.knownDurationSec);
  if (!H.isSupported()) return a.loadPlain(streamUrl);
  a.plain = false;
  v.crossOrigin = "anonymous";
  const isLocal = !!opts.isLocal;
  const { warm } = opts;
  const hls = warm?.hls ?? createHls(H, opts);
  a.hls = hls;
  a.initPts = null;
  hls.subtitleDisplay = false;
  const isLive = () => a.isCurrent() && a.hls === hls;

  /* ------------------------------------------------------------- quality */

  let ladder: Attach["ladder"] = null;
  /** Film left before the picture stops, in seconds the viewer waits. */
  const ahead = () => (hls.mainForwardBufferInfo?.len ?? 0) / Math.max(v.playbackRate, 0.25);
  let loading: Fragment | null = null;
  let lastLevel = -1;
  // A stream that took over from another has to hold its own at once: it may load far ahead.
  let playedSec = warm ? FULL_BUFFER_SEC : 0;
  /** When the request was made that has had no answer yet, 0 when there is none. */
  let askedAt = 0;
  let tickedAt = performance.now();
  a.silentFor = () => (askedAt && !loading?.stats.loaded ? performance.now() - askedAt : 0);
  // Twice a second: let the buffer grow, and give up a segment that can't arrive in time.
  const pace = setInterval(() => {
    if (!isLive()) return clearInterval(pace);
    // The computer slept: nobody could answer meanwhile.
    if (askedAt && performance.now() - tickedAt > 5000) askedAt = performance.now();
    tickedAt = performance.now();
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
  hls.on(H.Events.DESTROYING, () => {
    clearInterval(pace);
    clearTimeout(loadRetryTimer);
  });

  let shownCodec = "";
  let climbTo = -1;
  hls.on(H.Events.FRAG_BUFFERED, (_, d) => {
    if (!isLive() || d.frag.type !== "main" || d.frag.sn === "initSegment") return;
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
    if (changed && pc.started && !v.seeking && d.frag.start - v.currentTime < CODEC_CHANGE_MARGIN_SEC && v.currentTime < d.frag.end) {
      v.currentTime = v.currentTime + 0.001;
    }
  });
  hls.on(H.Events.FRAG_LOADING, (_, d) => {
    if (d.frag.type !== "main" || d.frag.sn === "initSegment") return;
    loading = d.frag;
    // Asked again after a timeout is still the same silence.
    askedAt ||= performance.now();
  });
  hls.on(H.Events.INIT_PTS_FOUND, (_, d) => {
    if (!isLive()) return;
    if (a.initPts == null && d.initPTS != null && d.timescale) a.initPts = d.initPTS / d.timescale;
  });
  const onManifest = (d: { levels: Level[] }) => {
    if (!isLive()) return;
    lastNetErrCode = undefined;
    const start = warm ? warm.level : startLevel(d.levels, target);
    const rungs = d.levels.map((l, index) => ({
      index,
      quality: decodesHere(l.videoCodec, l.height) ? normalizeVideoResolution(l.width, l.height) ?? l.height : 0,
      rate: l.averageBitrate || l.maxBitrate,
    }));
    const make = () => (start >= 0 ? createLadder(rungs, start, MIN_HD_QUALITY) : null);
    ladder = a.ladder = { make, auto: make() };
    if (ladder.auto && !warm) {
      hls.startLevel = start;
      hls.loadLevel = start;
    }
    lastLevel = start;
    setTimeout(() => {
      if (!pc.started && isLive()) ladder?.auto?.allowSmall();
    }, HD_START_PATIENCE_MS);
    // The server answered: a slow line gets the full time for its first segment too.
    pc.watchdog.arrived();
    const pinned = levelForHeight(
      d.levels.map((l) => ({ height: decodesHere(l.videoCodec, l.height) ? l.height : 0 })),
      pc.pinnedHeight,
      target.probe?.worksUpTo,
    );
    if (pinned >= 0) {
      if (!warm) {
        hls.startLevel = pinned;
        hls.loadLevel = pinned;
      }
      ladder.auto = null;
      lastLevel = pinned;
    }
    pc.store.set({
      manifestReady: true,
      levels: d.levels.map((l) => ({ height: l.height, width: l.width || undefined })),
      ...(pinned >= 0 ? { level: pinned } : {}),
    });
    if (!warm) a.seekAndPlay();
  };
  hls.on(H.Events.MANIFEST_PARSED, (_, d) => onManifest(d));
  hls.on(H.Events.FRAG_LOADED, (_, d) => {
    if (!isLive()) return;
    const main = d.frag.type === "main" && d.frag.sn !== "initSegment";
    if (main) {
      loading = null;
      askedAt = 0;
    }
    // A version that wouldn't load made hls.js move to another by itself, and back to its own rules:
    // carry on from there with ours, also when the viewer had picked the one that failed.
    const given = hls.autoLevelEnabled;
    if (given && ladder && !ladder.auto && (ladder.auto = ladder.make())) pc.store.set({ level: -1 });
    const auto = ladder?.auto;
    if (auto && main) {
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
    failingSince = 0;
    // Repairs are for a burst of trouble: after 15 s of healthy playback the budget is restored,
    // so three isolated hiccups across a long film don't add up to a failover.
    if (recoveries && performance.now() - lastRecoveryAt > 15_000) recoveries = 0;
    pc.watchdog.arrived();
  });
  hls.on(H.Events.LEVEL_SWITCHED, (_, d) => {
    if (isLive()) pc.store.set({ activeLevel: d.level });
  });

  /* ------------------------------------------------------------- tracks */

  const onAudioTracks = (d: { audioTracks?: MediaPlaylist[] }) => {
    // A converted file carries one track; the list comes from the file itself.
    if (!isLive() || pc.audio.fromFile) return;
    pc.store.set({
      audioTracks: (d.audioTracks ?? []).map((t, i) => ({ id: i, label: t.name || t.lang || `Track ${i + 1}`, lang: t.lang ?? "und" })),
      audioTrack: hls.audioTrack,
    });
    pc.audio.pick(a);
  };
  hls.on(H.Events.AUDIO_TRACKS_UPDATED, (_, d) => onAudioTracks(d));
  hls.on(H.Events.AUDIO_TRACK_SWITCHED, (_, d) => {
    // The one track of a converted file is number 0, whichever of the file's own tracks it is.
    if (isLive() && !pc.audio.fromFile) pc.store.set({ audioTrack: d.id });
  });
  const onTextTracks = (d: { subtitleTracks?: MediaPlaylist[] }) => {
    if (!isLive()) return;
    pc.store.set({
      streamSubs: (d.subtitleTracks ?? []).map((t, i) => ({
        id: `hls-${i}`,
        label: t.name || t.lang || `Track ${i + 1}`,
        lang: t.lang ?? "und",
        origin: "hls" as const,
        isDefault: Boolean(t.default),
        isForced: Boolean(t.forced),
        hlsIndex: i,
      })),
    });
  };
  hls.on(H.Events.SUBTITLE_TRACKS_UPDATED, (_, d) => onTextTracks(d));
  hls.on(H.Events.SUBTITLE_FRAG_PROCESSED, () => {
    if (isLive()) pc.text.loaded();
  });

  /* ------------------------------------------------------------- errors */

  let recoveries = 0;
  let netRecoveries = 0;
  let lastRecoveryAt = 0;
  let parseRetries = 0;
  let lastParseErrorAt = 0;
  let loadRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let renewing = false;
  let lastNetErrCode: number | undefined;
  /** When loading broke off for good, 0 while it works. */
  let failingSince = 0;
  const loadAgainIn = (ms: number) =>
    setTimeout(() => {
      if (isLive()) hls.startLoad();
    }, ms);

  hls.on(H.Events.ERROR, (_, d) => {
    if (!isLive()) return;
    const isNetwork = d.type === H.ErrorTypes.NETWORK_ERROR;
    const code = d.response?.code ?? statusOf(d.networkDetails);
    if (isNetwork && code) lastNetErrCode = code;
    if (d.details === H.ErrorDetails.BUFFER_STALLED_ERROR) ladder?.auto?.allowSmall();
    if (!d.fatal) return;

    // No version of this stream is in a format this PC can decode: repairing can't change that.
    if (d.details === H.ErrorDetails.MANIFEST_INCOMPATIBLE_CODECS_ERROR || d.details === H.ErrorDetails.BUFFER_INCOMPATIBLE_CODECS_ERROR) {
      return a.fail("video format not supported", d.reason ?? d.details);
    }

    // One garbled segment is usually a bad download: fetch it again before touching the decoder.
    if (d.details === H.ErrorDetails.FRAG_PARSING_ERROR) {
      if (performance.now() - lastParseErrorAt > 60_000) parseRetries = 0;
      lastParseErrorAt = performance.now();
      if (parseRetries < 2) {
        parseRetries += 1;
        loadAgainIn(1500);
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

    const httpCode = code ?? (isNetwork ? lastNetErrCode : undefined);
    const expired =
      httpCode === 401 || httpCode === 403 || httpCode === 410 || isUrlTokenExpired(target.url) || (typeof d.url === "string" && isUrlTokenExpired(d.url));
    const targetId = candKey(target);

    // The loopback gateway failed (blocked by security software, a closed socket): use `abxs:` instead, once.
    if (isNetwork && !isLocal && streamGatewayActive() && !httpCode && pc.gatewayFailedFor !== targetId && unwrapProxyUrl(target.url).proxied) {
      pc.gatewayFailedFor = targetId;
      void reportGatewayFailure();
      a.beginAgain();
      a.dropHls();
      openHls(a, H, target.url, target, pc.resumeAt > 0 ? { startPosition: pc.resumeAt } : {});
      pc.watchdog.restart();
      return;
    }

    // Another audio track of the same stream beats another server.
    if (d.details === H.ErrorDetails.AUDIO_TRACK_LOAD_ERROR || d.details === H.ErrorDetails.AUDIO_TRACK_LOAD_TIMEOUT) {
      a.deadAudio.add(hls.audioTrack);
      const others = hls.audioTracks.map((t, i) => (a.deadAudio.has(i) ? {} : { lang: t.lang, name: t.name }));
      const wanted = pc.audio.wanted(others);
      const next = wanted >= 0 ? wanted : others.findIndex((_, i) => !a.deadAudio.has(i));
      if (next >= 0) {
        hls.audioTrack = next;
        pc.store.set({ audioTrack: next });
        hls.startLoad();
        pc.notify(`That audio track won't load · playing ${hls.audioTracks[next].name || hls.audioTracks[next].lang || "another one"}`);
        return;
      }
    }

    if (isNetwork && !expired) {
      // Plenty left to watch: keep asking until it runs low. Most outages are over by then.
      if (pc.started && bufferedAhead(v) - v.currentTime > KEEP_TRYING_ABOVE_SEC) {
        clearTimeout(loadRetryTimer);
        loadRetryTimer = loadAgainIn(5000);
        const since = (failingSince ||= performance.now());
        // Paused all the while, with another server ready: move now, while nobody is watching.
        if (v.paused && performance.now() - since > PAUSED_PATIENCE_MS && pc.backupReady()) {
          void checkReachable().then((up) => {
            if (up && v.paused && failingSince === since) a.fail(httpCode ? `${d.details} (${httpCode})` : d.details);
          });
        }
        return;
      }
      // One transient network recovery before moving to another server. Without the first playlist
      // there is nothing to go on loading: hls.js would sit there until the start timer ran out.
      const noPlaylist = d.details === H.ErrorDetails.MANIFEST_LOAD_ERROR || d.details === H.ErrorDetails.MANIFEST_LOAD_TIMEOUT;
      if (!noPlaylist && netRecoveries < 1 && (!httpCode || httpCode >= 500 || httpCode === 429)) {
        netRecoveries += 1;
        hls.startLoad();
        return;
      }
    }

    if (isNetwork && expired && target.pageUrl && !renewing && !a.refreshedLately(target)) {
      renewing = true;
      return a.renewMidStream(target, d.details, httpCode, () => a.dropHls());
    }

    a.fail(httpCode ? `${d.details} (${httpCode})` : d.details);
  });

  if (warm) {
    // All of this was announced while nobody was listening yet.
    a.initPts = warm.initPts;
    shownCodec = (hls.levels[hls.currentLevel]?.videoCodec ?? "").split(".")[0];
    onManifest(hls);
    onAudioTracks(hls);
    onTextTracks(hls);
    pc.store.set({ activeLevel: hls.currentLevel });
    return;
  }
  hls.loadSource(streamUrl);
  hls.attachMedia(v);
}
