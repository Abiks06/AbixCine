import { describe, expect, it } from "vitest";
import { isColdStart } from "../components/HomeWelcome";
import type { RecommendedPick } from "./recommend";
import { fitPicks, fitWindows } from "./runtimeFit";
import type { Media } from "./types";

const media = (key: string, extra: Partial<Media> = {}) =>
  ({ key, title: key, kind: "movie", year: 2020, genres: [], ...extra }) as Media;
const pick = (m: Media): RecommendedPick => ({ media: m, score: 1, matchPct: 90, showMatchPct: true, reason: "Matches your taste", badge: "taste" });

describe("fitWindows", () => {
  it("offers Before 00:00 in the evening, shortest first after Any", () => {
    const w = fitWindows(new Date(2026, 11, 18, 21, 0));
    expect(w.map((x) => x.id)).toEqual(["any", "30", "90", "midnight"]);
    expect(w.find((x) => x.id === "midnight")?.max).toBe(180);
  });

  it("drops Before 00:00 when midnight is too close or too far", () => {
    expect(fitWindows(new Date(2026, 11, 18, 23, 40)).map((x) => x.id)).toEqual(["any", "30", "90"]);
    expect(fitWindows(new Date(2026, 11, 18, 6, 0)).map((x) => x.id)).toEqual(["any", "30", "90"]);
  });
});

describe("fitPicks", () => {
  const now = new Date(2026, 11, 18, 21, 0);
  const a = media("a");
  const b = media("b");
  const c = media("c", { rating: 8 });
  const d = media("d", { rating: 9, kind: "tv" });
  const runtimes = { a: 120, b: 85, c: 80, d: 24 };

  it("returns the picks unchanged with no limit", () => {
    const picks = [pick(a), pick(b)];
    expect(fitPicks(picks, [c], runtimes, Number.POSITIVE_INFINITY, now)).toEqual(picks);
  });

  it("keeps fitting picks first, then fills from the pool by rating", () => {
    const out = fitPicks([pick(a), pick(b)], [c, d, a], runtimes, 90, now);
    expect(out.map((p) => p.media.key)).toEqual(["b", "d", "c"]);
    expect(out[0].reason).toBe("Ends 22:25 · Matches your taste");
    expect(out[1].reason).toBe("Episode ends 21:24");
    expect(out[1].showMatchPct).toBe(false);
  });

  it("skips titles with no known runtime and respects the limit", () => {
    const out = fitPicks([], [media("x"), c, d], runtimes, 90, now, 1);
    expect(out.map((p) => p.media.key)).toEqual(["d"]);
  });
});

describe("isColdStart", () => {
  it("is only a first visit with nothing watched or saved", () => {
    expect(isColdStart(0, 0)).toBe(true);
    expect(isColdStart(1, 0)).toBe(false);
    expect(isColdStart(0, 2)).toBe(false);
  });
});
