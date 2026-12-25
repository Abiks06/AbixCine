import { describe, expect, it } from "vitest";
import { Pace, type PaceVerdict } from "./pace";

const run = (p: Pace, ms: number, n = 45): PaceVerdict => {
  let last: PaceVerdict = "keep";
  for (let i = 0; i < n; i++) last = p.add(ms);
  return last;
};

describe("deciding whether drawing is too much for this PC", () => {
  it("leaves 60 frames a second alone, and the 30 a laptop saving its battery allows", () => {
    expect(run(new Pace(), 16.7)).toBe("keep");
    expect(run(new Pace(), 33.4)).toBe("keep");
  });
  it("draws fewer pixels when it is slow, and keeps to that when it helps", () => {
    const p = new Pace();
    expect(run(p, 60)).toBe("fewer-pixels");
    expect(run(p, 24)).toBe("keep");
    expect(run(p, 24)).toBe("keep");
  });
  it("goes back to full size when fewer pixels made no difference", () => {
    const p = new Pace();
    run(p, 60);
    expect(run(p, 58)).toBe("full-size");
    expect(run(p, 60)).toBe("keep");
  });
  it("stops drawing when it helps but is still slow", () => {
    const p = new Pace();
    run(p, 140);
    expect(run(p, 70)).toBe("stop-drawing");
  });
  it("ignores the gap after the window was hidden", () => {
    const p = new Pace();
    for (let i = 0; i < 100; i++) expect(p.add(5000)).toBe("keep");
  });
});
