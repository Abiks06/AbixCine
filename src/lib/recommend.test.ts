import { describe, expect, it } from "vitest";
import type { ProgressEntry } from "./progress";
import {
  buildRecommendationRows,
  buildRecommendations,
  buildTasteProfile,
  buildTasteShelves,
  engagementWeight,
  normalizeGenres,
  selectRecommendationSeeds,
} from "./recommend";
import type { Media, MediaDetail } from "./types";

const NOW = Date.UTC(2026, 10, 20);
const DAY = 86_400_000;

function media(
  key: string,
  kind: Media["kind"],
  opts: Partial<Media> = {},
): Media {
  return {
    key,
    kind,
    title: opts.title ?? key,
    overview: "Overview",
    genres: opts.genres ?? ["Drama"],
    poster: "/poster.jpg",
    backdrop: "/back.jpg",
    rating: opts.rating ?? 7.8,
    year: opts.year ?? 2024,
    ...opts,
  };
}

function progressEntry(m: Media, daysAgo: number, extra: Partial<ProgressEntry> = {}): ProgressEntry {
  return {
    media: m,
    position: extra.finished ? 0 : 400,
    duration: 2400,
    updatedAt: NOW - daysAgo * DAY,
    ...extra,
  };
}

describe("buildRecommendations", () => {
  it("curates picks during cold start with zero watch history", () => {
    const f1 = media("f1", "movie", { genres: ["Sci-Fi"], rating: 8.6 });
    const s1 = media("s1", "tv", { genres: ["Thriller"], rating: 8.4 });
    const a1 = media("a1", "anime", { genres: ["Action"], rating: 8.3 });
    const res = buildRecommendations({
      progress: [],
      watchlist: [],
      seedRelated: [],
      catalogPools: [
        { label: "popular", items: [f1, s1] },
        { label: "airing", items: [a1] },
      ],
      lens: "all",
      mode: "for-you",
      now: NOW,
    });
    expect(res.hasSignals).toBe(false);
    expect(res.picks).toHaveLength(3);
    expect(res.picks.map((p) => p.media.key)).toEqual(expect.arrayContaining(["f1", "s1", "a1"]));
  });

  it("excludes finished and active Continue Watching titles and promotes My List + similar seeds", () => {
    const watched = media("watched", "movie", { genres: ["Sci-Fi", "Thriller"] });
    const active = media("active", "tv", { genres: ["Drama"] });
    const saved = media("saved", "movie", { genres: ["Sci-Fi"], rating: 8.1 });
    const related = media("rel", "movie", { genres: ["Sci-Fi", "Action"], rating: 8.4 });
    const unrelated = media("unrel", "movie", { genres: ["Comedy"], rating: 6.5 });

    const res = buildRecommendations({
      progress: [
        progressEntry(watched, 2, { finished: true }),
        progressEntry(active, 1, { position: 600 }),
      ],
      watchlist: [{ media: saved, addedAt: NOW - DAY }],
      seedRelated: [{ source: watched, items: [related, watched, active] }],
      catalogPools: [{ label: "popular", items: [unrelated, watched, active] }],
      lens: "all",
      mode: "for-you",
      now: NOW,
    });

    const keys = res.picks.map((p) => p.media.key);
    expect(keys).not.toContain("watched");
    expect(keys).not.toContain("active");
    expect(keys[0]).toBe("saved");
    expect(keys).toContain("rel");
    expect(res.topGenres[0]).toBe("Sci-Fi");
    expect(res.picks.find((p) => p.media.key === "rel")?.reason).toContain("Because you watched");
  });

  it("supports queue, surprise, lens filters, dismissed items, and shuffleOffset", () => {
    const scifi1 = media("sf1", "movie", { genres: ["Sci-Fi"], rating: 8.5 });
    const scifi2 = media("sf2", "movie", { genres: ["Sci-Fi"], rating: 8.2 });
    const mystery = media("mys", "tv", { genres: ["Mystery"], rating: 8.3 });
    const animeSaved = media("an1", "anime", { genres: ["Fantasy"], rating: 8.0 });

    const baseOpts = {
      progress: [progressEntry(media("seed", "movie", { genres: ["Sci-Fi"] }), 1, { finished: true })],
      watchlist: [{ media: animeSaved, addedAt: NOW }],
      seedRelated: [],
      catalogPools: [
        { label: "popular" as const, items: [scifi1, scifi2, mystery] },
        { label: "acclaimed" as const, items: [mystery, scifi1] },
      ],
      now: NOW,
    };

    const queueRes = buildRecommendations({ ...baseOpts, lens: "all", mode: "queue" });
    expect(queueRes.picks.map((p) => p.media.key)).toEqual(["an1"]);

    const surpriseRes = buildRecommendations({ ...baseOpts, lens: "all", mode: "surprise" });
    expect(surpriseRes.picks[0]?.media.key).toBe("mys");

    const tvOnly = buildRecommendations({ ...baseOpts, lens: "series", mode: "for-you" });
    expect(tvOnly.picks.every((p) => p.media.kind === "tv")).toBe(true);

    const skipped = buildRecommendations({
      ...baseOpts,
      lens: "all",
      mode: "for-you",
      dismissed: new Set(["an1"]),
    });
    expect(skipped.picks.map((p) => p.media.key)).not.toContain("an1");
  });

  it("normalizes compound genres, hides fake match % on cold start, and caps My List share in for-you", () => {
    expect(normalizeGenres(["Sci-Fi & Fantasy", "Science Fiction", "Action & Adventure"])).toEqual([
      "Sci-Fi",
      "Fantasy",
      "Action",
      "Adventure",
    ]);

    const cold = buildRecommendations({
      progress: [],
      watchlist: [],
      seedRelated: [],
      catalogPools: [
        {
          label: "popular",
          items: [
            media("c1", "movie", { genres: ["Sci-Fi & Fantasy"], rating: 8.4 }),
            media("c2", "tv", { genres: ["Action & Adventure"], rating: 8.2 }),
          ],
        },
      ],
      lens: "all",
      mode: "for-you",
      now: NOW,
    });
    expect(cold.hasSignals).toBe(false);
    expect(cold.picks.every((p) => p.showMatchPct === false)).toBe(true);

    const wl1 = media("wl1", "movie", { genres: ["Sci-Fi"], rating: 8.8 });
    const wl2 = media("wl2", "movie", { genres: ["Sci-Fi"], rating: 8.7 });
    const cat1 = media("cat1", "tv", { genres: ["Sci-Fi & Fantasy"], rating: 8.1 });
    const cat2 = media("cat2", "anime", { genres: ["Sci-Fi"], rating: 8.0 });
    const caught = media("caught", "anime", { genres: ["Action"], status: "RELEASING" });

    const warm = buildRecommendations({
      progress: [
        progressEntry(media("seed", "movie", { genres: ["Science Fiction"] }), 1, { finished: true }),
        progressEntry(caught, 1, { caughtUp: true, position: 0 }),
      ],
      watchlist: [
        { media: wl1, addedAt: NOW - DAY },
        { media: wl2, addedAt: NOW - DAY },
      ],
      seedRelated: [],
      catalogPools: [{ label: "popular", items: [cat1, cat2, caught] }],
      lens: "all",
      mode: "for-you",
      limit: 3,
      now: NOW,
    });
    const keys = warm.picks.map((p) => p.media.key);
    expect(keys).not.toContain("caught");
    expect(warm.picks.filter((p) => p.media.key === "wl1" || p.media.key === "wl2").length).toBeLessThanOrEqual(1);
    expect(warm.picks.every((p) => p.showMatchPct === true)).toBe(true);
  });

  it("supports cold-start seedGenres and builds tuned below-the-fold taste shelves", () => {
    const items = [
      media("m1", "movie", { genres: ["Cyberpunk", "Sci-Fi & Fantasy"], rating: 8.5 }),
      media("m2", "movie", { genres: ["Sci-Fi"], rating: 8.2 }),
      media("m3", "tv", { genres: ["Sci-Fi"], rating: 8.1 }),
      media("m4", "anime", { genres: ["Science Fiction"], rating: 8.0 }),
      media("m5", "movie", { genres: ["Mystery"], rating: 8.4 }),
      media("m6", "tv", { genres: ["Mystery"], rating: 8.1 }),
      media("m7", "anime", { genres: ["Mystery"], rating: 7.9 }),
      media("m8", "movie", { genres: ["Mystery"], rating: 7.8 }),
    ];
    const seeded = buildRecommendations({
      progress: [],
      watchlist: [],
      seedRelated: [],
      catalogPools: [{ label: "popular", items }],
      lens: "all",
      mode: "for-you",
      seedGenres: ["Sci-Fi", "Mystery"],
      now: NOW,
    });
    expect(seeded.hasSignals).toBe(true);
    expect(seeded.topGenres).toContain("Sci-Fi");

    const shelves = buildTasteShelves({
      topGenres: seeded.topGenres,
      hasSignals: seeded.hasSignals,
      progress: [],
      candidates: items,
      lens: "all",
    });
    expect(shelves.length).toBeGreaterThanOrEqual(1);
    expect(shelves[0].items.length).toBeGreaterThanOrEqual(4);
  });
});

function detail(m: Media, extra: Partial<MediaDetail> = {}): MediaDetail {
  return { ...m, cast: [], crew: [], related: [], ...extra };
}

describe("engagement and seeds", () => {
  it("ignores a film abandoned after a few minutes and weighs finished watches and binges highest", () => {
    const f = media("f", "movie");
    const abandoned = engagementWeight(progressEntry(f, 0, { position: 240, duration: 7200 }), NOW);
    const halfway = engagementWeight(progressEntry(f, 0, { position: 3800, duration: 7200 }), NOW);
    const finished = engagementWeight(progressEntry(f, 0, { finished: true }), NOW);
    const binge = engagementWeight(
      progressEntry(media("s", "tv"), 0, {
        position: 100,
        episodes: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`s1:e${i + 1}`, { position: 0, duration: 1500, updatedAt: NOW, completed: true }])),
      }),
      NOW,
    );
    expect(abandoned).toBe(0);
    expect(halfway).toBeGreaterThan(0);
    expect(finished).toBeGreaterThan(halfway);
    expect(binge).toBeGreaterThan(halfway);
    expect(engagementWeight(progressEntry(f, 70, { finished: true }), NOW)).toBeCloseTo(finished / 4, 5);
  });

  it("picks the most engaged watches, keeps lanes balanced, and tops up from My List", () => {
    const films = Array.from({ length: 4 }, (_, i) => media(`film${i}`, "movie"));
    const anime = media("an", "anime");
    const progress = [
      ...films.map((m, i) => progressEntry(m, i, { finished: true })),
      progressEntry(anime, 10, { finished: true }),
      progressEntry(media("quit", "movie"), 0, { position: 200, duration: 6000 }),
    ];
    const seeds = selectRecommendationSeeds(progress, [], "all", NOW, 5);
    expect(seeds.map((m) => m.key)).not.toContain("quit");
    // Two films first, then the anime before the remaining films.
    expect(seeds.slice(0, 3).map((m) => m.key)).toEqual(["film0", "film1", "an"]);

    const few = selectRecommendationSeeds([progressEntry(films[0], 1, { finished: true })], [
      { media: media("saved1", "tv"), addedAt: NOW - DAY },
      { media: media("saved2", "tv"), addedAt: NOW },
      { media: media("saved3", "tv"), addedAt: NOW - 2 * DAY },
    ], "all", NOW, 5);
    expect(few.map((m) => m.key)).toEqual(["film0", "saved2", "saved1"]);
  });
});

describe("taste profile", () => {
  it("finds directors from multi-job crew entries and boosts actors who recur across seeds", () => {
    const a = media("tmdb:movie:1", "movie", { title: "A" });
    const b = media("tmdb:movie:2", "movie", { title: "B" });
    const nolan = { id: 525, source: "tmdb" as const, name: "Christopher Nolan", job: "Director, Screenplay", jobs: ["Director", "Screenplay"] };
    const actor = { id: 9, source: "tmdb" as const, name: "Michael Caine" };
    const profile = buildTasteProfile(
      [progressEntry(a, 1, { finished: true }), progressEntry(b, 2, { finished: true })],
      [],
      [
        detail(a, { crew: [nolan], cast: [actor, { id: 10, name: "One-off" }], keywords: [{ id: 1, name: "duringcreditsstinger" }, { id: 2, name: "time travel" }] }),
        detail(b, { crew: [nolan], cast: [actor] }),
      ],
      new Map(),
      { now: NOW },
    );
    expect(profile.directors[0]).toMatchObject({ name: "Christopher Nolan", seedCount: 2, role: "Director" });
    expect(profile.actors[0]).toMatchObject({ name: "Michael Caine", seedCount: 2 });
    expect(profile.keywords.map((k) => k.name)).toEqual(["time travel"]);
  });
});

describe("multi-signal recommendations", () => {
  it("ranks a title two watched titles agree on above a single-seed match and says why", () => {
    const a = media("a", "movie", { title: "Arrival" });
    const b = media("b", "movie", { title: "Blade Runner" });
    const both = media("both", "movie", { rating: 7.4 });
    const one = media("one", "movie", { rating: 7.4 });
    const res = buildRecommendations({
      progress: [progressEntry(a, 1, { finished: true }), progressEntry(b, 1, { finished: true })],
      watchlist: [],
      seedRelated: [
        { source: a, items: [one, both] },
        { source: b, items: [both] },
      ],
      catalogPools: [],
      lens: "all",
      mode: "for-you",
      now: NOW,
    });
    expect(res.picks[0].media.key).toBe("both");
    expect(res.picks[0].reason).toBe("Because you watched Arrival & Blade Runner");
    expect(res.picks[0].matchPct).toBeGreaterThan(res.picks[1].matchPct);
  });

  it("credits a favourite director and leaves out sequels of anime already watched", () => {
    const watchedAnime = media("anilist:1", "anime", { title: "Jujutsu Kaisen" });
    const sequel = media("anilist:2", "anime", { title: "Jujutsu Kaisen Season 2" });
    const byDirector = media("tmdb:movie:9", "movie", { title: "Tenet", rating: 7.3 });
    const res = buildRecommendations({
      progress: [progressEntry(watchedAnime, 1, { finished: true })],
      watchlist: [],
      seedRelated: [{ source: watchedAnime, items: [sequel] }],
      catalogPools: [],
      personPools: [{ kind: "director", name: "Christopher Nolan", weight: 1, items: [byDirector] }],
      lens: "all",
      mode: "for-you",
      now: NOW,
    });
    const keys = res.picks.map((p) => p.media.key);
    expect(keys).not.toContain("anilist:2");
    expect(res.picks.find((p) => p.media.key === "tmdb:movie:9")?.reason).toBe("More from Christopher Nolan");
  });
});

describe("recommendation rows", () => {
  const many = (prefix: string, n: number, kind: Media["kind"] = "movie") =>
    Array.from({ length: n }, (_, i) => media(`${prefix}${i}`, kind, { title: `${prefix} ${i}` }));

  it("builds because, director and collection rows without repeating a title", () => {
    const seed1 = media("s1", "movie", { title: "Inception" });
    const seed2 = media("s2", "tv", { title: "Dark" });
    const shared = many("shared", 4);
    const rows = buildRecommendationRows({
      progress: [progressEntry(seed1, 1, { finished: true }), progressEntry(seed2, 2, { finished: true })],
      watchlist: [],
      lens: "all",
      seedDetails: [
        detail(seed1, { related: [...shared, ...many("r1-", 3)] }),
        detail(seed2, { related: [...shared, ...many("r2-", 5, "tv")] }),
      ],
      personPools: [{ kind: "director", name: "Christopher Nolan", role: "Director", weight: 1, items: [...shared, ...many("nolan", 2)] }],
      collection: { name: "The Dark Knight Collection", parts: [seed1, ...many("tdk", 2)] },
      now: NOW,
    });
    expect(rows.map((r) => r.kind)).toEqual(["because", "because", "collection"]);
    expect(rows[0].accentWord).toBe("Inception");
    const all = rows.flatMap((r) => r.items.map((m) => m.key));
    expect(new Set(all).size).toBe(all.length);
    // The director row only had two titles left after the first row took the shared ones.
    expect(rows.some((r) => r.kind === "director")).toBe(false);
    expect(rows.find((r) => r.kind === "collection")?.items.map((m) => m.key)).toEqual(["tdk0", "tdk1"]);
  });

  it("limits rows to the lane and skips titles already on screen", () => {
    const seed = media("s", "anime", { title: "Frieren" });
    const related = [...many("an", 5, "anime"), ...many("mv", 5)];
    const rows = buildRecommendationRows({
      progress: [progressEntry(seed, 1, { finished: true })],
      watchlist: [],
      lens: "anime",
      seedDetails: [detail(seed, { related })],
      excludeKeys: new Set(["an0"]),
      now: NOW,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].items.map((m) => m.key).sort()).toEqual(["an1", "an2", "an3", "an4"]);
  });
});
