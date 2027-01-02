import { describe, expect, it } from "vitest";
import { fillRow, genreWords, isGood, nextReason, type Reason, type ReasonsInput, reasonsFor, type Shown, subjectName } from "./moreRows";
import type { ProgressEntry } from "./progress";
import { buildTasteProfile } from "./recommend";
import { type Lane, tasteFrom } from "./taste";
import type { Media, MediaDetail } from "./types";

const NOW = Date.UTC(2027, 0, 1);
const DAY = 86_400_000;
const film = (id: number, x: Partial<Media> = {}): Media => ({ key: `tmdb:movie:${id}`, kind: "movie", title: `Film ${id}`, overview: "", genres: ["Drama"], poster: "/p.jpg", year: 2020, releaseDate: "2020-01-01", rating: 7.5, ...x });
const show = (id: number, x: Partial<Media> = {}) => film(id, { key: `tmdb:tv:${id}`, kind: "tv", title: `Show ${id}`, ...x });
const anime = (id: number, x: Partial<Media> = {}) => film(id, { key: `anilist:${id}`, kind: "anime", title: `Anime ${id}`, ...x });
const many = (n: number, make = film, from = 1000) => Array.from({ length: n }, (_, i) => make(from + i));
const watched = (media: Media, days = 2, x: Partial<ProgressEntry> = {}): ProgressEntry => ({ media, position: 0, duration: 6000, updatedAt: NOW - days * DAY, finished: true, ...x });
const detail = (media: Media, x: Partial<MediaDetail> = {}): MediaDetail => ({ ...media, cast: [], crew: [], related: [], ...x }) as MediaDetail;
const director = (id: number, name: string) => ({ id, source: "tmdb" as const, name, job: "Director", jobs: ["Director"] });

/** Someone who watched, saved and loved these. */
function viewer(x: { progress?: ProgressEntry[]; saved?: Media[]; loved?: Media[]; disliked?: Media[]; details?: MediaDetail[] } & Partial<ReasonsInput> = {}): ReasonsInput {
  const { progress = [], saved = [], loved = [], disliked = [], details = [], ...over } = x;
  const watchlist = saved.map((media, i) => ({ media, addedAt: NOW - i * DAY }));
  const signals = { loved: loved.map((media) => ({ media, at: NOW - DAY })), disliked };
  return { progress, watchlist, signals, details, profile: buildTasteProfile(progress, watchlist, details, new Map(), { now: NOW, signals }), taste: tasteFrom(progress, watchlist, NOW), tmdb: true, now: NOW, ...over };
}

/** Goes down Home with every reason giving a full row, as far as it goes. */
function goDown(x: ReasonsInput, above: Shown[] = []): Reason[] {
  let left = reasonsFor(x);
  const out: Reason[] = [];
  const shown = [...above];
  for (let r; (r = nextReason(left, shown, x.taste)); ) {
    const next = r;
    out.push(next);
    shown.push({ sort: next.sort, lanes: next.lane ? [next.lane] : ["film", "series"] });
    left = left.filter((y) => y !== next);
  }
  return out;
}

const dune = film(1, { title: "Dune", genres: ["Sci-Fi", "Adventure"] });
const dark = show(2, { title: "Dark", genres: ["Crime", "Mystery"] });
const bebop = anime(3, { title: "Cowboy Bebop", genres: ["Action", "Sci-Fi"] });
const arrival = film(4, { title: "Arrival", genres: ["Sci-Fi", "Drama"] });
const fan = () =>
  viewer({
    progress: [watched(dune), watched(dark, 3), watched(bebop, 4)],
    loved: [arrival],
    saved: [film(5, { title: "Heat", genres: ["Crime"] })],
    details: [
      detail(dune, { crew: [director(9, "Denis Villeneuve")], collectionId: 77, collection: "Dune Collection", keywords: [{ id: 1, name: "desert" }] }),
      detail(arrival, { crew: [director(9, "Denis Villeneuve")], cast: [{ id: 8, name: "Amy Adams" }] }),
      detail(dark, { keywords: [{ id: 2, name: "time travel" }], originalLanguage: "de" }),
      detail(bebop, { studioIds: [{ id: 14, name: "Sunrise" }] }),
    ],
  });

describe("the reasons there are", () => {
  it("say plainly where each row comes from", () => {
    const titles = reasonsFor(fan()).map((r) => r.title);
    expect(titles).toEqual(
      expect.arrayContaining([
        "Because you loved Arrival", "Because you finished Dune", "Because you finished Dark", "Because you saved Heat",
        "More from Denis Villeneuve, who made Dune", "From Sunrise, the studio behind Cowboy Bebop", "Dune films you haven't seen",
        "Time travel stories, like Dark", "Films and series in German", "Well-rated films from the 2010s",
      ]),
    );
    expect(titles.some((t) => /undefined|NaN|\[object/.test(t))).toBe(false);
    expect(Math.max(...titles.map((t) => t.length))).toBeLessThan(75);
  });

  it("say they are only started while someone is still watching", () => {
    expect(reasonsFor(viewer({ progress: [watched(dune, 1, { finished: false, position: 3000 })] }))[0].title).toBe("Because you started Dune");
  });

  it("put what they loved and finished before what suits everyone", () => {
    const all = reasonsFor(fan());
    const at = (id: string) => all.findIndex((r) => r.id === id);
    expect(at("because-tmdb:movie:4")).toBeLessThan(5);
    expect(at("director-Denis Villeneuve")).toBeLessThan(at("popular-films"));
    expect(at("popular-film-Sci-Fi")).toBeLessThan(at("popular-film-Western"));
  });

  it("change with what someone watches, saves and rates", () => {
    const first = (x: ReasonsInput) => goDown(x).slice(0, 12).map((r) => r.id);
    const before = first(viewer({ progress: [watched(dune)] }));
    expect(first(viewer({ progress: [watched(dune), watched(dark, 0)] }))).not.toEqual(before);
    expect(first(viewer({ progress: [watched(dune)], loved: [arrival] }))).toContain("because-tmdb:movie:4");
    expect(first(viewer({ progress: [watched(dune)], saved: [dark] }))).toContain("because-tmdb:tv:2");
  });

  it("never build on a title they didn't like, nor ask for films and series without a catalogue for them", () => {
    expect(reasonsFor(viewer({ progress: [watched(dune)], disliked: [dune] })).some((r) => r.id.startsWith("because"))).toBe(false);
    const only = reasonsFor({ ...fan(), tmdb: false });
    expect(only.length).toBeGreaterThan(20);
    expect(only.flatMap((r) => r.asks).filter((a) => a.from === "list" || a.from === "saga" || a.from === "service" || (a.from === "like" && a.key.startsWith("tmdb")) || (a.from === "person" && a.source === "tmdb"))).toEqual([]);
  });

  it("name the services and the country there are", () => {
    const x = viewer({ services: [{ id: 8, name: "Netflix" }, { id: 9, name: "Showmax" }], service: 9, country: { code: "GB", name: "United Kingdom" } });
    const all = reasonsFor(x);
    expect(all.filter((r) => r.sort === "service").map((r) => r.title)).toEqual(["Popular on Showmax", "Popular on Netflix"]);
    expect(all.find((r) => r.id === "local")?.title).toBe("Films and series from the United Kingdom");
  });
});

describe("the order of the rows", () => {
  it("never puts two of the same sort under each other, also not under Home's own", () => {
    for (const x of [viewer(), fan(), viewer({ progress: many(40).map((m, i) => watched(m, i)) })]) {
      const rows = goDown(x, [{ sort: "chart", lanes: ["film"] }]);
      expect(rows[0].sort).not.toBe("chart");
      rows.forEach((r, i) => expect(r.sort).not.toBe(rows[i - 1]?.sort));
    }
  });

  it("goes on for long for someone new, ends, and uses no reason twice", () => {
    const rows = goDown(viewer({ services: [{ id: 8, name: "Netflix" }] }));
    expect(rows.length).toBeGreaterThan(50);
    expect(rows.length).toBeLessThan(200);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    // Popular, new and well rated come first, not the niches.
    expect(rows.slice(0, 8).some((r) => r.sort === "language")).toBe(false);
  });

  it("mixes films, series and anime the way they are watched", () => {
    const share = (x: ReasonsInput, lane: Lane) => goDown(x).slice(0, 24).filter((r) => r.lane === lane).length;
    const anyone = viewer();
    const animeFan = viewer({ progress: many(8, anime).map((m, i) => watched(m, i)) });
    const filmFan = viewer({ progress: many(8).map((m, i) => watched(m, i)) });
    expect(share(animeFan, "anime")).toBeGreaterThan(share(anyone, "anime"));
    expect(share(filmFan, "film")).toBeGreaterThan(share(anyone, "film"));
    for (const lane of ["film", "series", "anime"] as const) expect(share(anyone, lane)).toBeGreaterThan(3);
  });

  it("stops when only one sort is left", () => {
    const left = reasonsFor(viewer()).filter((r) => r.sort === "genre");
    expect(nextReason(left, [{ sort: "genre", lanes: ["film"] }], viewer().taste)).toBeUndefined();
  });
});

describe("what a row holds", () => {
  const reason = (x: Partial<Reason> = {}): Reason => ({ id: "x", sort: "genre", title: "x", strength: 1, asks: [], floor: 6, min: 6, ...x });
  const x = { taken: () => false, fit: (m: Media) => (m.rating ?? 0) / 10, taste: viewer().taste, now: NOW };

  it("is left out when too little of it is good", () => {
    const pool = [...many(5), ...many(9, (id) => film(id, { rating: 4.9 }), 2000)];
    expect(fillRow(reason(), [pool], x)).toEqual([]);
    expect(fillRow(reason(), [[...pool, film(1)]], x)).toHaveLength(6);
  });

  it("leaves out what is taken, comes twice, is not out, has no picture or no rating, or is only there to have on", () => {
    const good = many(6);
    const bad = [film(1), { ...good[0] }, film(2, { releaseDate: "2027-09-01", year: 2027 }), film(3, { poster: undefined }), film(4, { rating: undefined }), show(5, { genres: ["Talk"] }), film(6, { title: good[1].title })];
    expect(fillRow(reason(), [[...bad, ...good]], { ...x, taken: (m) => m.key === "tmdb:movie:1" }).map((m) => m.title).sort()).toEqual(good.map((m) => m.title).sort());
    expect(isGood(film(1, { rating: 5.9 }), 6, NOW)).toBe(false);
  });

  it("keeps to its kind, and mixes several lists by what they watch", () => {
    expect(fillRow(reason({ lane: "film" }), [[...many(7), ...many(7, show)]], x).every((m) => m.kind === "movie")).toBe(true);
    const mixed = fillRow(reason(), [many(20), many(20, show)], x);
    expect(mixed).toHaveLength(14);
    expect(mixed.slice(0, 4).map((m) => m.kind)).toEqual(["movie", "tv", "movie", "tv"]);
  });

  it("starts with what suits them best, and otherwise keeps the order of the list", () => {
    const pool = many(8);
    pool[3] = film(99, { rating: 9.9 });
    const keys = fillRow(reason(), [pool], x).map((m) => m.key);
    expect(keys[0]).toBe("tmdb:movie:99");
    expect(keys.slice(1)).toEqual(pool.filter((m) => m.key !== "tmdb:movie:99").map((m) => m.key));
  });
});

describe("the words", () => {
  it("call several titles what people call them", () => {
    expect([genreWords(["Comedy"], "film"), genreWords(["Sci-Fi"], "film"), genreWords(["Crime", "Mystery"], "series"), genreWords(["Sci-Fi & Fantasy"], "series"), genreWords(["Action"], "anime")]).toEqual([
      "comedies", "sci-fi films", "crime and mystery series", "sci-fi and fantasy series", "action anime",
    ]);
  });
  it("leave out subjects that make no row", () => {
    expect(["time travel", "artificial intelligence (a.i.)", "los angeles, california", "new york city", "based on novel or book", "Male Protagonist", "1970s"].map(subjectName)).toEqual([
      "Time travel stories", "Artificial intelligence stories", undefined, undefined, undefined, undefined, undefined,
    ]);
  });
});
