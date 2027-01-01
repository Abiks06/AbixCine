import type { StreamCandidate } from "../sources/types";

/**
 * The judgement calls behind the player's watchdogs, kept free of the DOM and React so each one
 * can be unit tested: is a starting stream getting anywhere, and is a playing one showing a picture?
 */

/** A stream that is still arriving may take this long to start, however slowly it comes. */
export const START_CAP_MS = 45_000;
/** Downloads that count as progress on their own, before anything could be buffered (playlist, init, audio, video). */
const UNBUFFERED_LOADS = 4;
/** Buffered time has to grow by this much to count. */
const BUFFER_STEP_SEC = 0.1;

/**
 * The deadline for a stream that hasn't started yet, and what moves it. Downloading used to be
 * enough, so segments that arrived but could never be decoded kept the start timer from running
 * out. Now only playable, buffered time counts, plus the first few downloads (a slow connection's
 * first segment can take most of the timer by itself), and there is a ceiling on the whole wait.
 */
export function createStartGuard() {
  let since = 0;
  let base = 0;
  let deadline = 0;
  let loads = 0;
  let best = 0;
  const extend = (at: number) => {
    deadline = Math.min(at + base, since + Math.max(base, START_CAP_MS));
    return true;
  };
  return {
    /** A fresh attach: `ms` to start from `at`. */
    reset(at: number, ms: number) {
      since = at;
      base = ms;
      loads = 0;
      best = 0;
      extend(at);
    },
    /** The playlist or a segment finished downloading. True: the deadline moved. */
    loaded(at: number): boolean {
      loads += 1;
      return best === 0 && loads <= UNBUFFERED_LOADS && extend(at);
    },
    /** `sec` of playable media is buffered in total. True: that grew, so the deadline moved. */
    buffered(at: number, sec: number): boolean {
      if (!(sec >= best + BUFFER_STEP_SEC)) return false;
      best = sec;
      return extend(at);
    },
    /** Time left (never quite zero). Asking doesn't move the deadline, however often the player re-arms. */
    left(at: number): number {
      return Math.max(1_000, deadline - at);
    },
  };
}

/**
 * When the start or stall timer runs out: is the stream stuck? A stream that never started is, even
 * with video ready to show: a start the browser refused leaves the video paused over a black screen.
 * (The timer doesn't run while the viewer holds it paused.) One that has played is stuck only when
 * it wants to play and has nothing to show.
 */
export const isStuck = (s: { started: boolean; paused: boolean; readyState: number }) =>
  !s.started || (!s.paused && s.readyState < 3);

/**
 * Paused on a spot the server never sent. Not when film is there, or starts a moment later: then the
 * server did its part, and the player steps over the gap when it plays.
 */
export function isStarvedWhilePaused(v: Pick<HTMLVideoElement, "paused" | "ended" | "readyState" | "currentTime" | "buffered">): boolean {
  if (!v.paused || v.ended || v.readyState >= 3) return false;
  const t = v.currentTime;
  for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= t + 2 && v.buffered.end(i) > t + 0.5) return false;
  return true;
}

/** How often a start that was cut short is tried again. */
const START_RETRIES = 2;

/**
 * The browser refused to start playback. "hold": it wants a click first, and would refuse every
 * other server too, so wait for the viewer. "retry": a reload or a pause cut it short. "wait": the
 * stream can't be read, which the error event deals with (there may be another way to open it).
 * "switch": it keeps being cut short, so another server is the way on.
 */
export function afterRefusedStart(errorName: string | undefined, tries: number): "hold" | "retry" | "wait" | "switch" {
  if (errorName === "NotAllowedError") return "hold";
  if (errorName === "NotSupportedError") return "wait";
  return tries < START_RETRIES ? "retry" : "switch";
}

/** Seconds of media buffered, over every range. */
export function bufferedTotal(ranges: Pick<TimeRanges, "length" | "start" | "end">): number {
  let sum = 0;
  for (let i = 0; i < ranges.length; i++) sum += Math.max(0, ranges.end(i) - ranges.start(i));
  return sum;
}

/** Sound has to play this long with no video track before the stream is given up on. */
export const NO_TRACK_SEC = 3;
/** ...and this long when there is a video track but not one frame of it has been decoded. */
export const NO_FRAMES_SEC = 6;

export interface PictureSample {
  currentTime: number;
  videoWidth: number;
  /** Frames decoded so far; undefined when the browser can't say. */
  frames?: number;
  readyState: number;
  paused: boolean;
  seeking: boolean;
  /** The window is hidden: browsers stop decoding video there, so no frames means nothing. */
  hidden: boolean;
}

export type PictureVerdict = "waiting" | "seen" | "missing";

/**
 * Watches for a stream that plays its sound with no picture (a video track this PC can't decode).
 * Counts only media time that really played: a resumed stream reports its resume position long
 * before its video track is known, so the position alone says nothing.
 */
export function createPictureWatch() {
  let last: number | null = null;
  let played = 0;
  let verdict: PictureVerdict = "waiting";
  return {
    sample(s: PictureSample): PictureVerdict {
      if (verdict !== "waiting") return verdict;
      const hasTrack = s.videoWidth > 0;
      if (hasTrack && (s.frames == null || s.frames > 0)) return (verdict = "seen");
      if (s.paused || s.seeking || s.readyState < 2 || s.hidden) {
        last = null;
        return verdict;
      }
      const step = last == null ? 0 : s.currentTime - last;
      last = s.currentTime;
      // A jump is a seek or a skipped gap, not playback.
      if (step > 0 && step < 2) played += step;
      if (played >= (hasTrack ? NO_FRAMES_SEC : NO_TRACK_SEC)) verdict = "missing";
      return verdict;
    },
  };
}

/** The clock may stand still this long before it is nudged, and this long before the player is rebuilt. */
export const FROZEN_NUDGE_MS = 2_500;
export const FROZEN_REBUILD_MS = 6_000;
/** This much real playback afterwards means the rescue worked. */
const RESCUED_SEC = 10;
/** Samples further apart than this were interrupted (the PC slept, the app was suspended). */
const SAMPLE_GAP_MS = 2_000;

export interface ClockSample {
  at: number;
  currentTime: number;
  readyState: number;
  paused: boolean;
  seeking: boolean;
  ended: boolean;
  /** 0 is a player library holding playback back while it buffers. */
  rate: number;
  hidden: boolean;
}

/**
 * Watches for a still picture: the video is playing as far as the browser is concerned, with media
 * ready to show, and its clock doesn't move. No event reports that, and the stall timer looks for
 * missing data, which this isn't. "nudge": try to get it going where it is. "rebuild": start over
 * with a new video element at the same spot. "switch": a rebuild didn't help, try another server.
 * One watch lasts across rebuilds, which is how it knows.
 */
export function createFreezeWatch() {
  let last: { at: number; time: number } | null = null;
  let still = 0;
  let nudged = false;
  let rebuilt = false;
  let played = 0;
  return {
    sample(s: ClockSample): "ok" | "nudge" | "rebuild" | "switch" {
      const prev = last;
      // Starved (readyState under 3) is the stall timer's case; hidden windows may stop decoding.
      if (s.paused || s.seeking || s.ended || s.hidden || s.rate === 0 || s.readyState < 3) {
        // A nudge is a seek: the time spent still goes on counting from before it.
        if (!s.seeking) {
          still = 0;
          nudged = false;
        }
        last = null;
        return "ok";
      }
      last = { at: s.at, time: s.currentTime };
      if (!prev || s.at - prev.at > SAMPLE_GAP_MS) return "ok";
      const step = s.currentTime - prev.time;
      if (Math.abs(step) > 0.01) {
        still = 0;
        nudged = false;
        if (step > 0 && step < 10) played += step;
        if (played >= RESCUED_SEC) rebuilt = false;
        return "ok";
      }
      played = 0;
      still += s.at - prev.at;
      if (still >= FROZEN_REBUILD_MS) {
        still = 0;
        nudged = false;
        last = null;
        if (rebuilt) return "switch";
        rebuilt = true;
        return "rebuild";
      }
      if (still >= FROZEN_NUDGE_MS && !nudged) {
        nudged = true;
        return "nudge";
      }
      return "ok";
    },
  };
}

/** Links and file paths carry titles and tokens: neither belongs in a shared log. */
const redactAddresses = (text: string) =>
  text.replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|magnet:)\S+/gi, "<url>").replace(/\b[a-z]:[\\/].*/gi, "<path>");

/**
 * One line for startup.log about how a stream did. That file is what people attach to a bug
 * report, so it names the server and the format, never the title, the address or its tokens.
 */
export function playbackLogLine(
  /** "tried": another stream beside the film, which plays on. alive.rs takes "failed" for the film's end. */
  event: "playing" | "failed" | "froze" | "tried",
  c: Pick<StreamCandidate, "providerId" | "kind" | "via" | "quality" | "probe" | "notWebReady"> | undefined,
  info: { why?: string; detail?: string; afterMs?: number; started?: boolean; width?: number; height?: number; readyState?: number; codec?: string },
): string {
  const q = c?.probe?.quality ?? c?.quality;
  return [
    `playback ${event}`,
    `server=${c?.providerId ?? "?"}`,
    `kind=${c?.kind ?? "?"}`,
    c?.via && `via=${c.via}`,
    q && `listed=${q}p`,
    c?.notWebReady && "notWebReady",
    info.width != null && `picture=${info.width}x${info.height ?? 0}`,
    info.codec && `codec=${info.codec}`,
    info.started != null && `started=${info.started}`,
    info.readyState != null && `readyState=${info.readyState}`,
    info.afterMs != null && `after=${(info.afterMs / 1000).toFixed(1)}s`,
    info.why && `why="${redactAddresses(info.why).replace(/["\r\n]+/g, " ").slice(0, 160)}"`,
    info.detail && `detail="${redactAddresses(info.detail).replace(/["\r\n]+/g, " ").slice(0, 200)}"`,
  ]
    .filter(Boolean)
    .join(" ");
}
