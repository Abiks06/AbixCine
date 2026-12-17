import { describe, expect, it } from "vitest";
import { hotTags, mergeHot, rankHotAnime, rankHotTmdb } from "./hot";
import type { Media } from "./types";

const NOW = new Date("2026-12-17T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString().slice(0, 10);

const m = (key: string, kind: Media["kind"], extra: Partial<Media> = {}): Media => ({
  key,
  kind,
  title: key,
  overview: "",
  genres: ["Drama"],
  poster: "/p.jpg",
  ...extra,
});

describe("rankHotTmdb", () => {
  it("rewards staying power across today and this week and favours new releases over old ones trending", () => {
    const fresh = m("new", "movie", { releaseDate: daysAgo(20) });
    const old = m("old", "movie", { releaseDate: "1994-09-23" });
    const blip = m("blip", "movie", { releaseDate: daysAgo(90) });
    const ranked = rankHotTmdb(
      "movie",
      [
        { media: old, dayRank: 0 },
        { media: blip, dayRank: 1 },
        { media: fresh, dayRank: 3 },
        { media: fresh, weekRank: 0, current: true },
      ],
      NOW,
    );
    expect(ranked.map((e) => e.media.key)).toEqual(["new", "blip", "old"]);
    expect(ranked[0].tag).toBe("In cinemas");
  });

  it("drops unreleased titles, titles only in now-playing lists, and talk / news / reality series", () => {
    const ranked = rankHotTmdb(
      "tv",
      [
        { media: m("talk", "tv", { genres: ["Talk"], releaseDate: daysAgo(4000) }), dayRank: 0 },
        { media: m("future", "tv", { releaseDate: daysAgo(-10) }), dayRank: 1 },
        { media: m("onair", "tv", { releaseDate: daysAgo(30) }), current: true },
        { media: m("show", "tv", { releaseDate: daysAgo(1200) }), dayRank: 4, current: true },
        { media: m("premiere", "tv", { releaseDate: daysAgo(10) }), weekRank: 2 },
      ],
      NOW,
    );
    expect(ranked.map((e) => e.media.key)).toEqual(["show", "premiere"]);
    expect(hotTags(ranked)).toEqual({ show: "New episodes", premiere: "New series" });
  });
});

describe("rankHotAnime", () => {
  it("puts this season's shows ahead of finished shows still collecting activity", () => {
    const ranked = rankHotAnime(
      [
        { media: m("bleach", "anime", { status: "FINISHED", releaseDate: "2004-10-05" }), trending: 100, popularity: 900_000, endDate: "2012-03-27" },
        { media: m("new", "anime", { status: "RELEASING", releaseDate: daysAgo(60) }), trending: 80, popularity: 120_000 },
        { media: m("onepiece", "anime", { status: "RELEASING", releaseDate: "1999-10-20" }), trending: 90, popularity: 600_000 },
        { media: m("ended", "anime", { status: "FINISHED", releaseDate: daysAgo(100) }), trending: 70, popularity: 90_000, endDate: daysAgo(4) },
      ],
      NOW,
    );
    expect(ranked.map((e) => e.media.key)).toEqual(["new", "onepiece", "ended", "bleach"]);
    expect(ranked[0].tag).toBe("New this season");
    expect(ranked[2].tag).toBe("Just finished");
  });
});

describe("mergeHot", () => {
  it("interleaves lanes by relative heat and caps any lane at half the chart", () => {
    const lane = (p: string, kind: Media["kind"]) => Array.from({ length: 8 }, (_, i) => ({ media: m(`${p}${i}`, kind), heat: 1 - i * 0.1 }));
    const all = mergeHot([lane("f", "movie"), lane("s", "tv"), []], 10);
    expect(all).toHaveLength(10);
    expect(all.slice(0, 2).map((e) => e.media.key).sort()).toEqual(["f0", "s0"]);
    expect(all.filter((e) => e.media.kind === "movie").length).toBe(5);
  });
});

describe("findHotRank", () => {
  it("finds a title in the top 10 by key or by catalog id and labels it", async () => {
    const { findHotRank } = await import("./useHotRank");
    const chart = Array.from({ length: 12 }, (_, i) => ({ media: m(`tmdb:tv:${i}`, "tv", { tmdbId: i }), heat: 1 - i / 20 }));
    expect(findHotRank({ key: "tmdb:tv:2", kind: "tv" }, chart, "Series")).toEqual({ rank: 3, label: "#3 in Series this week" });
    expect(findHotRank({ key: "other", kind: "tv", tmdbId: 4 }, chart, "Series")?.rank).toBe(5);
    expect(findHotRank({ key: "tmdb:tv:11", kind: "tv" }, chart, "Series")).toBeNull();
  });
});
