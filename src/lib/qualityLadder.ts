/**
 * Which version of an adaptive stream to load next, when the viewer leaves the quality on Auto.
 *
 * hls.js's own choice can't be used for 4K. It drops the quality when a single segment is slow while
 * the buffer is still short, which at 10 MB a segment happens right after the start, and it never
 * crosses from one video format to another. The usual 4K stream has its 4K version in HEVC and the
 * rest in H.264, so one slow segment meant 1080p for the rest of the film.
 *
 * This looks at what matters to the viewer instead: is the buffer running out? While there is plenty,
 * a slow patch costs nothing and nothing changes. All versions are one ladder, whatever their format.
 */

export interface LadderRung {
  /** The version's place in the player's own list. */
  index: number;
  /** Normalized height. */
  quality: number;
  /** Bits per second, as the playlist says. */
  rate: number;
}

export interface LoadedSegment {
  bits: number;
  /** From asking for it to its last byte. */
  tookMs: number;
  /** How much film it holds. */
  durationSec: number;
}

export interface LoadingSegment {
  elapsedMs: number;
  loadedBytes: number;
  /** 0 when the server didn't say. */
  totalBytes: number;
}

/** With less than this ahead, a line that can't keep up means a smaller picture. */
const LOW_SEC = 10;
/** With less than this ahead, one slow segment is reason enough. */
const URGENT_SEC = 3;
/**
 * With less than this ahead, the segment being loaded may be given up for a smaller one. Early enough
 * for the smaller one to arrive before the picture stops: starting again after that takes far longer.
 */
const RESCUE_SEC = 5;
/** How long a segment loads before its speed says anything. */
const RESCUE_AFTER_MS = 2500;
/** This much ahead, there is room to try a bigger one. */
const COMFORT_SEC = 18;
/** A bigger version must fit the line this many times over. */
const UP_MARGIN = 1.35;
/** A smaller one, this many times. */
const DOWN_MARGIN = 1.2;
/** Loading takes this share of playing time: the buffer has stopped growing. */
const DRAINING = 0.95;
/** How long it stays down after the first time; twice as long after each one that follows. */
const UP_HOLD_MS = 10_000;
const MAX_UP_HOLD_MS = 180_000;
const FAILED_HOLD_MS = 60_000;
/** Segments the speed is judged by. */
const RECENT = 4;

export interface Ladder {
  readonly current: number;
  /** A segment of the current version arrived. */
  loaded: (s: LoadedSegment) => void;
  /** The version to load next; the current one when nothing should change. */
  next: (at: number, aheadSec: number) => number;
  /** Nothing is left to play and the segment on its way won't make it: the version to load instead. */
  rescue: (at: number, aheadSec: number, s: LoadingSegment) => number;
  /** The line carries a bigger version than this one: it is only a matter of time. */
  readonly climbing: boolean;
  /** Playing smoothly matters more than HD now: it stalled, or didn't start. */
  allowSmall: () => void;
  /** This version wouldn't load and the player went to `movedTo`: tried again later once, then never. */
  failed: (index: number, movedTo: number, at: number) => void;
}

/**
 * `start` is the version to begin with and the biggest one that is used: what the viewer asked for.
 * `minQuality` is kept to unless the line can't carry it.
 */
export function createLadder(all: readonly LadderRung[], start: number, minQuality: number): Ladder {
  const top = all.find((r) => r.index === start)?.quality ?? 0;
  let rungs = all.filter((r) => r.quality > 0 && r.quality <= top).sort((a, b) => a.quality - b.quality || a.rate - b.rate);
  let floor = rungs.some((r) => r.quality >= minQuality) ? minQuality : 0;
  let current = start;
  let recent: LoadedSegment[] = [];
  let changedAt = -Infinity;
  let hold = UP_HOLD_MS / 2;
  const failedOnce = new Set<number>();

  const rung = () => rungs.find((r) => r.index === current);
  const sum = (pick: (s: LoadedSegment) => number) => recent.reduce((n, s) => n + pick(s), 0);
  /** Bits per second including the wait for each answer, which is what keeps a buffer filled. */
  const speed = () => sum((s) => s.bits) / Math.max(sum((s) => s.tookMs) / 1000, 0.001);
  const bigger = () => {
    const [here, bps] = [rung(), speed()];
    return recent.length ? [...rungs].reverse().find((r) => r.quality > (here?.quality ?? 0) && r.rate * UP_MARGIN <= bps) : undefined;
  };
  const move = (to: number, at: number) => {
    if (to === current) return current;
    current = to;
    changedAt = at;
    recent = [];
    return current;
  };
  /** The biggest smaller version the line carries, else the smallest allowed. */
  const smaller = (bps: number) => {
    const here = rung();
    const below = rungs.filter((r) => r.quality >= floor && (!here || r.quality < here.quality || (r.quality === here.quality && r.rate < here.rate)));
    return [...below].reverse().find((r) => r.rate * DOWN_MARGIN <= bps) ?? below[0];
  };
  const stepDown = (bps: number, at: number) => {
    const to = smaller(bps);
    if (!to) return current;
    // Each time a bigger picture didn't last, it is tried again later than the time before.
    hold = Math.min(hold * 2, MAX_UP_HOLD_MS);
    return move(to.index, at);
  };

  return {
    get current() {
      return current;
    },
    get climbing() {
      return !!bigger();
    },
    loaded(s) {
      if (s.bits <= 0 || s.tookMs <= 0 || s.durationSec <= 0) return;
      recent = [...recent, s].slice(-RECENT);
    },
    next(at, ahead) {
      // One slow answer says little about a line, unless there is nothing left to wait with.
      if (!recent.length || (recent.length < 2 && ahead > URGENT_SEC)) return current;
      const share = sum((s) => s.tookMs) / 1000 / sum((s) => s.durationSec);
      // Another one like the last would come too late (which itself is not in `ahead` yet).
      const last = recent[recent.length - 1];
      if (last.tookMs / 1000 > ahead + last.durationSec) return stepDown(Math.min(speed(), (last.bits * 1000) / last.tookMs), at);
      if (ahead < LOW_SEC && share > DRAINING) return stepDown(speed(), at);
      if (ahead < COMFORT_SEC || at - changedAt < hold) return current;
      const up = bigger();
      return up ? move(up.index, at) : current;
    },
    rescue(at, ahead, s) {
      if (ahead > RESCUE_SEC || s.elapsedMs < RESCUE_AFTER_MS) return current;
      const bps = (s.loadedBytes * 8000) / s.elapsedMs;
      // Nearly there: a new request would take longer than the rest of this one.
      const leftMs = s.totalBytes > 0 && s.loadedBytes > 0 ? ((s.totalBytes - s.loadedBytes) * 8000) / bps : Infinity;
      if (leftMs < Math.max(ahead * 1000, 1500)) return current;
      // Nothing at all says the server hung, not how fast the line is: just one step.
      return stepDown(s.loadedBytes > 0 ? bps : (rung()?.rate ?? 0), at);
    },
    allowSmall() {
      floor = 0;
    },
    failed(index, movedTo, at) {
      if (failedOnce.has(index)) rungs = rungs.filter((r) => r.index !== index);
      failedOnce.add(index);
      hold = Math.max(hold, FAILED_HOLD_MS);
      move(movedTo, at);
      changedAt = at;
    },
  };
}

/** How far ahead to load, by how long the stream has been playing. */
const FIRST_BUFFER_SEC = 10;
export const FULL_BUFFER_SEC = 60;
const BUFFER_GROWTH = 1.5;
/** While a bigger picture is on its way: every second buffered now is watched in the smaller one first. */
const CLIMBING_BUFFER_SEC = 24;
/** The browser holds about 150 MB of video, what was just watched included, and refuses more. */
const BUFFER_BITS = 100e6 * 8;

/**
 * Loading even 20 seconds of 4K at once is 50 MB in a second or two, just when the picture starts:
 * enough to make it stutter. The buffer grows while it plays instead. `rate` is the version's bits per second.
 */
export function bufferGoal(playedSec: number, rate = 0, climbing = false): number {
  const most = Math.min(climbing ? CLIMBING_BUFFER_SEC : FULL_BUFFER_SEC, rate > 0 ? Math.max(CLIMBING_BUFFER_SEC, BUFFER_BITS / rate) : Infinity);
  return Math.min(most, FIRST_BUFFER_SEC + Math.max(0, playedSec) * BUFFER_GROWTH);
}
