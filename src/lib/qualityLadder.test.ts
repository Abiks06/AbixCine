import { describe, expect, it } from "vitest";
import { bufferGoal, createLadder, FULL_BUFFER_SEC, type Ladder } from "./qualityLadder";

/** The film this was written for: 4K in HEVC, everything below in H.264. */
const DUNKIRK = [
  { index: 0, quality: 360, rate: 853_000 },
  { index: 1, quality: 720, rate: 3_028_000 },
  { index: 2, quality: 1080, rate: 8_128_000 },
  { index: 3, quality: 2160, rate: 23_328_000 },
];
const MBIT = 1_000_000;

/** Plays the ladder over a line of `lineAt(second)` bits per second and tells what was watched. */
function watch(ladder: Ladder, lineAt: (sec: number) => number, forSec: number, answerMs = 200) {
  let at = 0;
  let ahead = 0;
  let goal: number;
  let stalled = 0;
  let started = false;
  const seen: number[] = [];
  while (at < forSec * 1000) {
    goal = bufferGoal(at / 1000);
    if (ahead > goal) {
      const idle = (ahead - goal) * 1000 + 50;
      at += idle;
      ahead -= idle / 1000;
      continue;
    }
    const rung = DUNKIRK.find((r) => r.index === ladder.current)!;
    const bits = rung.rate * 4;
    const tookMs = answerMs + (bits / lineAt(at / 1000)) * 1000;
    at += tookMs;
    if (started) {
      stalled += Math.max(0, tookMs / 1000 - ahead);
      ahead = Math.max(0, ahead - tookMs / 1000);
    }
    started = true;
    ahead += 4;
    seen.push(rung.quality);
    ladder.loaded({ bits, tookMs, durationSec: 4 });
    ladder.next(at, ahead);
  }
  return { seen, stalled, changes: seen.filter((q, i) => i > 0 && q !== seen[i - 1]).length };
}

describe("quality ladder", () => {
  it("stays in 4K on a line that carries it", () => {
    expect(watch(createLadder(DUNKIRK, 3, 720), () => 100 * MBIT, 600)).toMatchObject({ changes: 0, stalled: 0 });
  });

  it("doesn't give 4K up for one slow segment right after the start", () => {
    const l = createLadder(DUNKIRK, 3, 720);
    l.loaded({ bits: 80 * MBIT, tookMs: 3500, durationSec: 4 });
    expect(l.next(3500, 4)).toBe(3);
    l.loaded({ bits: 80 * MBIT, tookMs: 500, durationSec: 4 });
    expect(l.next(4000, 7.5)).toBe(3);
  });

  it("sits out a slow patch the buffer covers", () => {
    const line = (s: number) => (s > 120 && s < 150 ? 12 * MBIT : 100 * MBIT);
    expect(watch(createLadder(DUNKIRK, 3, 720), line, 400)).toMatchObject({ changes: 0, stalled: 0 });
  });

  it("goes to the best version a slower line carries, without stalling, and back up to 4K", () => {
    const line = (s: number) => (s > 60 && s < 400 ? 12 * MBIT : 100 * MBIT);
    const { seen, stalled, changes } = watch(createLadder(DUNKIRK, 3, 720), line, 900);
    expect(stalled).toBe(0);
    expect(seen).toContain(1080);
    expect(seen).not.toContain(720);
    expect(seen.at(-1)).toBe(2160);
    expect(changes).toBe(2);
  });

  it("doesn't keep swapping on a line just too slow for 4K", () => {
    const { changes, stalled } = watch(createLadder(DUNKIRK, 3, 720), () => 20 * MBIT, 1800);
    expect(changes).toBeLessThanOrEqual(1);
    expect(stalled).toBeLessThan(3);
  });

  it("stays in HD, until the picture stopped for it", () => {
    const l = createLadder(DUNKIRK, 2, 720);
    const slow = () => {
      l.loaded({ bits: 4 * MBIT, tookMs: 4000, durationSec: 4 });
      l.loaded({ bits: 4 * MBIT, tookMs: 4000, durationSec: 4 });
    };
    slow();
    expect(l.next(8000, 2)).toBe(1);
    slow();
    expect(l.next(16_000, 1)).toBe(1);
    l.allowSmall();
    expect(l.next(16_000, 1)).toBe(0);
  });

  it("never goes above what the viewer asked for, nor to a version this PC can't show", () => {
    expect(watch(createLadder(DUNKIRK, 2, 720), () => 300 * MBIT, 300).seen).not.toContain(2160);
    const noHevc = DUNKIRK.map((r) => (r.index === 2 ? { ...r, quality: 0 } : r));
    const l = createLadder(noHevc, 3, 720);
    l.loaded({ bits: 40 * MBIT, tookMs: 4000, durationSec: 4 });
    l.loaded({ bits: 40 * MBIT, tookMs: 4000, durationSec: 4 });
    expect(l.next(8000, 4)).toBe(1);
  });

  it("gives a segment up only when it can't arrive in time", () => {
    const l = createLadder(DUNKIRK, 3, 720);
    expect(l.rescue(4000, 20, { elapsedMs: 4000, loadedBytes: 100_000, totalBytes: 10e6 })).toBe(3);
    expect(l.rescue(2000, 0, { elapsedMs: 2000, loadedBytes: 100_000, totalBytes: 10e6 })).toBe(3);
    expect(l.rescue(4000, 0, { elapsedMs: 4000, loadedBytes: 9e6, totalBytes: 10e6 })).toBe(3);
    // 1.25 MB/s: 10 Mbit/s carries 1080p.
    expect(l.rescue(4000, 1, { elapsedMs: 4000, loadedBytes: 5e6, totalBytes: 12e6 })).toBe(2);
  });

  it("changes down while there is still something to play, not after", () => {
    const l = createLadder(DUNKIRK, 3, 720);
    expect(l.rescue(3000, 4, { elapsedMs: 3000, loadedBytes: 3e6, totalBytes: 12e6 })).toBe(1);
  });

  it("knows when the line carries more than it plays", () => {
    const l = createLadder(DUNKIRK, 3, 720);
    expect(l.climbing).toBe(false);
    l.failed(3, 2, 0);
    expect(l.climbing).toBe(false);
    l.loaded({ bits: 32 * MBIT, tookMs: 300, durationSec: 4 });
    expect(l.climbing).toBe(true);
    l.loaded({ bits: 32 * MBIT, tookMs: 9000, durationSec: 4 });
    expect(l.climbing).toBe(false);
  });

  it("doesn't wait for the average when the next segment would come too late", () => {
    const l = createLadder(DUNKIRK, 3, 720);
    const seg = (tookMs: number) => l.loaded({ bits: 76 * MBIT, tookMs, durationSec: 4 });
    [400, 400, 400, 6300].forEach(seg);
    expect(l.next(20_000, 6)).toBe(3);
    expect(l.next(20_000, 1)).toBe(2);
  });

  it("goes one step down, not to the bottom, when a server goes silent", () => {
    const l = createLadder(DUNKIRK, 3, 720);
    expect(l.rescue(4000, 0, { elapsedMs: 4000, loadedBytes: 0, totalBytes: 0 })).toBe(2);
  });

  it("tries a version that failed once more, much later, and then leaves it", () => {
    const l = createLadder(DUNKIRK, 3, 720);
    const fast = () => l.loaded({ bits: 32 * MBIT, tookMs: 300, durationSec: 4 });
    l.failed(3, 2, 0);
    fast();
    fast();
    expect(l.next(30_000, 30)).toBe(2);
    expect(l.next(61_000, 30)).toBe(3);
    l.failed(3, 2, 62_000);
    fast();
    fast();
    expect(l.next(900_000, 30)).toBe(2);
  });
});

describe("buffer goal", () => {
  it("grows to a full minute while the film plays", () => {
    expect(bufferGoal(0)).toBe(10);
    expect(bufferGoal(10)).toBe(25);
    expect(bufferGoal(600)).toBe(FULL_BUFFER_SEC);
  });

  it("stays within what the browser holds, and short while a bigger picture is on its way", () => {
    expect(bufferGoal(600, 8 * MBIT)).toBe(FULL_BUFFER_SEC);
    expect(bufferGoal(600, 20 * MBIT)).toBe(40);
    expect(bufferGoal(600, 100 * MBIT)).toBe(24);
    expect(bufferGoal(600, 3 * MBIT, true)).toBe(24);
  });
});
