import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { edgeAt, FOLDS, foldPath } from "./curtain";

/** Where a fold's edge is at this height. */
function xAt(fold: number, open: number, y: number) {
  const [x, x1, y1, x2, y2, x3, y3] = edgeAt(fold, open);
  const at = (t: number, a: number, b: number, c: number, d: number) => (1 - t) ** 3 * a + 3 * (1 - t) ** 2 * t * b + 3 * (1 - t) * t * t * c + t ** 3 * d;
  let [lo, hi] = [0, 1];
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (at(mid, -1, y1, y2, y3) < y) lo = mid;
    else hi = mid;
  }
  return at(lo, x, x1, x2, x3);
}

describe("the curtain", () => {
  it("covers the whole window when closed, in straight folds", () => {
    for (const y of [0, 25, 50, 75, 100]) {
      expect(xAt(0, 0, y)).toBeGreaterThanOrEqual(50);
      for (let f = 0; f < FOLDS; f++) expect(xAt(f, 0, y)).toBeCloseTo(edgeAt(f, 0)[0], 3);
    }
  });

  it("opens from the floor up, and wider all the time", () => {
    let before = 51;
    for (const open of [0.2, 0.5, 0.8, 1]) {
      const floor = xAt(0, open, 98);
      expect(floor).toBeLessThan(before);
      expect(floor).toBeLessThan(xAt(0, open, 40));
      before = floor;
    }
    expect(xAt(0, 1, 0)).toBeGreaterThan(49.5); // still shut at the rail: that is the tip of the A
  });

  it("is what the app's icon is drawn from", () => {
    const icon = readFileSync("src-tauri/icons/icon.svg", "utf8");
    for (let f = 0; f < FOLDS; f++) expect(icon).toContain(`d="${foldPath(f)}"`);
  });
});
