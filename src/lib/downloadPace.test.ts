import { describe, expect, it } from "vitest";
import { EMBED_RATE, paceFor } from "./downloadPace";

describe("paceFor", () => {
  const p = { embed: false, waiting: false, ahead: 60, left: 3000 };
  it("gives downloads more room the fuller the film's buffer is", () => {
    expect(paceFor(p)).toBe(0);
    const thin = paceFor({ ...p, ahead: 15 });
    const starved = paceFor({ ...p, ahead: 3 });
    expect(thin).toBeGreaterThan(starved);
    expect(starved).toBeGreaterThan(0);
    expect(paceFor({ ...p, waiting: true })).toBe(starved);
  });
  it("lifts the limit once the rest of the film is buffered", () => {
    expect(paceFor({ ...p, ahead: 5, left: 5 })).toBe(0);
  });
  it("lifts the limit while playback is paused", () => {
    expect(paceFor({ ...p, ahead: 3, paused: true })).toBe(0);
  });
  it("keeps a steady rate beside a web player", () => {
    expect(paceFor({ ...p, embed: true })).toBe(EMBED_RATE);
  });
});
