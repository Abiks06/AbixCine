import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProgressEntry } from "./progress";
import { buildRecommendationRows, buildRecommendations, extractGenreProfile, selectRecommendationSeeds } from "./recommend";
import type { Media, MediaDetail } from "./types";

const NOW = Date.UTC(2026, 10, 20);
const DAY = 86_400_000;
const film = (key: string, extra: Partial<Media> = {}): Media => ({ key, kind: "movie", title: key, overview: "", genres: ["Drama"], poster: "/p.jpg", backdrop: "/b.jpg", rating: 7.8, year: 2024, ...extra });
const seen = (m: Media, daysAgo: number): ProgressEntry => ({ media: m, position: 0, duration: 6000, finished: true, updatedAt: NOW - daysAgo * DAY });
const love = (m: Media, daysAgo = 0) => ({ media: m, at: NOW - daysAgo * DAY });

describe("the ratings store", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it("keeps one verdict per title, whichever key it was rated under, and takes it back", async () => {
    const r = await import("./ratings");
    r.setRating(film("tmdb:tv:1"), "love");
    r.setRating(film("anilist:9"), "no", ["tmdb:tv:1"]);
    expect(r.getRating("tmdb:tv:1")).toBeUndefined();
    expect(r.getRating("other", "anilist:9")).toBe("no");
    r.setRating(film("anilist:9"), null);
    expect(r.getRating("anilist:9")).toBeUndefined();
  });

  it("survives a restart and drops damaged records", async () => {
    const a = await import("./ratings");
    a.setRating(film("tmdb:movie:1"), "love");
    const raw = JSON.parse(localStorage.getItem("abx.ratings.v1")!);
    localStorage.setItem("abx.ratings.v1", JSON.stringify([...raw, null, { rating: "love" }, { media: { key: "x" }, rating: "love", at: 1 }]));
    vi.resetModules();
    const b = await import("./ratings");
    expect(b.getRating("tmdb:movie:1")).toBe("love");
    expect(b.getRating("x")).toBeUndefined();
    localStorage.setItem("abx.ratings.v1", "not json");
    vi.resetModules();
    expect((await import("./ratings")).getRating("tmdb:movie:1")).toBeUndefined();
  });
});

describe("ratings in recommendations", () => {
  const arrival = film("Arrival", { genres: ["Sci-Fi"] });
  const saw = film("Saw", { genres: ["Horror"] });

  it("a loved title leads the seeds long after it was watched", () => {
    const progress = [seen(arrival, 150), seen(film("Recent"), 1)];
    expect(selectRecommendationSeeds(progress, [], "all", NOW).map((m) => m.key)[0]).toBe("Recent");
    expect(selectRecommendationSeeds(progress, [], "all", NOW, 5, { loved: [love(arrival)], disliked: [] })[0].key).toBe("Arrival");
  });

  it("a disliked title never seeds anything, watched or saved", () => {
    const signals = { loved: [], disliked: [saw] };
    expect(selectRecommendationSeeds([seen(saw, 1)], [], "all", NOW, 5, signals)).toEqual([]);
    expect(selectRecommendationSeeds([], [{ media: saw, addedAt: NOW }], "all", NOW, 5, signals)).toEqual([]);
  });

  it("love raises a title's genres and dislike stops a finished one counting for its own", () => {
    const weight = (signals: Parameters<typeof extractGenreProfile>[4]) => new Map(extractGenreProfile([seen(saw, 1), seen(arrival, 100)], [], new Map(), NOW, signals).map((g) => [g.genre, g.weight]));
    const plain = weight(undefined);
    const rated = weight({ signals: { loved: [love(arrival)], disliked: [saw] } });
    expect(plain.get("Horror")!).toBeGreaterThan(plain.get("Sci-Fi")!);
    expect(rated.get("Sci-Fi")!).toBeGreaterThan(plain.get("Sci-Fi")!);
    expect(rated.get("Horror") ?? 0).toBeLessThan(0.1);
  });

  it("never suggests a rated title, and says so when a pick comes from one you loved", () => {
    const { picks } = buildRecommendations({
      progress: [],
      watchlist: [],
      seedRelated: [{ source: arrival, items: [film("Contact", { genres: ["Sci-Fi"], rating: 8.2 }), saw, arrival] }],
      catalogPools: [{ label: "popular", items: [saw, arrival] }],
      lens: "all",
      mode: "for-you",
      signals: { loved: [love(arrival)], disliked: [saw] },
      now: NOW,
    });
    expect(picks.map((p) => p.media.key)).toEqual(["Contact"]);
    expect(picks[0].reason).toBe("Because you loved Arrival");
  });

  it("titles a loved row as loved", () => {
    const related = Array.from({ length: 8 }, (_, i) => film(`r${i}`, { genres: ["Sci-Fi"], rating: 8 }));
    const rows = buildRecommendationRows({
      progress: [seen(arrival, 2)],
      watchlist: [],
      lens: "all",
      seedDetails: [{ ...arrival, cast: [], crew: [], related } as MediaDetail],
      personPools: [],
      discoverPools: [],
      signals: { loved: [love(arrival)], disliked: [] },
      now: NOW,
    });
    expect(rows.find((r) => r.kind === "because")?.eyebrow).toBe("Because you loved");
  });
});
