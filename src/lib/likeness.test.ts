import { describe, expect, it } from "vitest";
import { measureLikeness, mostAlike, type Likable } from "./likeness";

const t = (title: string, genres: string[], year: number, extra: Partial<Likable> = {}): Likable => ({
  key: `tmdb:movie:${title}`, kind: "movie", title, overview: "", genres, year, rating: 7.5, ...extra,
});
const by = (id: number, name = `Director ${id}`) => [{ id, source: "tmdb" as const, name, job: "Director", jobs: ["Director"] }];
const cast = (...ids: number[]) => ids.map((id) => ({ id, source: "tmdb" as const, name: `Actor ${id}` }));

const arrival = t("Arrival", ["Drama", "Sci-Fi"], 2016);
const close = t("Contact", ["Drama", "Sci-Fi"], 1997);
const half = t("Moonlight", ["Drama"], 2016);
const far = t("The Hangover", ["Comedy"], 2009);
const all = [arrival, close, half, far, ...["A", "B", "C", "D"].map((n) => t(n, ["Drama"], 2010))];

describe("how alike two titles are", () => {
  const like = measureLikeness(all);

  it("follows their genres, and reads the same from either side", () => {
    expect(like(arrival, close)).toBeGreaterThan(like(arrival, half));
    expect(like(arrival, half)).toBeGreaterThan(like(arrival, far));
    for (const a of all) for (const b of all) expect(like(a, b)).toBeCloseTo(like(b, a), 10);
  });

  it("counts a rare genre for more than a common one", () => {
    const both = t("Both", ["Drama", "Western"], 2010);
    const drama = t("Drama only", ["Drama"], 2010);
    const western = t("Western only", ["Western"], 2010);
    const l = measureLikeness([both, drama, western, ...all]);
    expect(l(both, western)).toBeGreaterThan(l(both, drama));
  });

  it("treats the catalogues' names for a genre as one", () => {
    const show = t("Severance", ["Sci-Fi & Fantasy"], 2022, { kind: "tv" });
    const plain = t("Dark", ["Sci-Fi", "Fantasy"], 2022, { kind: "tv" });
    const other = t("Friends", ["Comedy"], 2022, { kind: "tv" });
    const l = measureLikeness([show, plain, other]);
    expect(l(show, plain)).toBeGreaterThan(l(show, other) + 1);
  });

  it("ties a series of films together by name or by collection, and a short name to nothing", () => {
    const dune = t("Dune", ["Sci-Fi"], 2021);
    const two = t("Dune: Part Two", ["Sci-Fi"], 2024);
    const other = t("Interstellar", ["Sci-Fi"], 2024);
    const l = measureLikeness([dune, two, other]);
    expect(l(dune, two) - l(dune, other)).toBeCloseTo(4, 5);
    const x = t("Skyfall", ["Action"], 2012, { collectionId: 645 });
    const y = t("Spectre", ["Action"], 2012, { collectionId: 645 });
    const z = t("Salt", ["Action"], 2012, { collectionId: 9 });
    const m = measureLikeness([x, y, z]);
    expect(m(x, y) - m(x, z)).toBeCloseTo(4, 5);
    const it1 = t("It", ["Horror"], 2017);
    const it2 = t("It: Something Else Entirely", ["Horror"], 2017);
    const horror = t("Smile", ["Horror"], 2017);
    const n = measureLikeness([it1, it2, horror]);
    expect(n(it1, it2)).toBeCloseTo(n(it1, horror), 5);
  });

  it("knows seasons of one anime by name", () => {
    const one = t("Mob Psycho 100", ["Action"], 2016, { key: "anilist:1", kind: "anime" });
    const two = t("Mob Psycho 100 Season 2", ["Action"], 2016, { key: "anilist:2", kind: "anime" });
    const other = t("One Punch Man", ["Action"], 2016, { key: "anilist:3", kind: "anime" });
    const l = measureLikeness([one, two, other]);
    expect(l(one, two) - l(one, other)).toBeCloseTo(4, 5);
  });

  it("adds shared makers and cast once their details are known, and does without them", () => {
    const a = t("Sicario", ["Crime"], 2015, { crew: by(1), cast: cast(10, 11) });
    const same = t("Prisoners", ["Crime"], 2015, { crew: by(1), cast: cast(11, 12) });
    const namesake = t("Other", ["Crime"], 2015, { crew: by(2, "Director 1"), cast: cast(20) });
    const bare = t("Heat", ["Crime"], 2015);
    const l = measureLikeness([a, same, namesake, bare]);
    expect(l(a, same) - l(a, bare)).toBeCloseTo(3.1, 5);
    expect(l(a, namesake)).toBeCloseTo(l(a, bare), 5);
  });

  it("keeps anime apart from live action", () => {
    const l = measureLikeness([arrival, close]);
    expect(l(arrival, close)).toBeGreaterThan(l(arrival, { ...close, key: "anilist:9", kind: "anime" }) + 2);
  });

  it("gives a plain number for a title with no genres or year", () => {
    const blank = t("Unknown", [], 0, { year: undefined });
    expect(measureLikeness([blank, arrival])(blank, arrival)).toBe(0.5);
  });

  it("compares every pair of a full wall quickly", () => {
    const wall = Array.from({ length: 240 }, (_, i) => t(`Film number ${i}`, [["Drama", "Crime", "Comedy", "Action"][i % 4], "Thriller"], 1980 + (i % 45), { crew: by(i % 30), cast: cast(i, i + 1, i + 2) }));
    const l = measureLikeness(wall);
    const from = performance.now();
    for (const a of wall) for (const b of wall) l(a, b);
    expect(performance.now() - from).toBeLessThan(1000);
  });
});

describe("more like this", () => {
  it("lists the closest first, once each and never the title itself", () => {
    expect(mostAlike(arrival, [far, half, arrival, close, close]).map((m) => m.title)).toEqual(["Contact", "Moonlight", "The Hangover"]);
    expect(mostAlike(arrival, all, 2)).toHaveLength(2);
  });

  it("leads with the better rated of two as close", () => {
    const good = t("Good", ["Comedy"], 2009, { rating: 9 });
    const poor = t("Poor", ["Comedy"], 2009, { rating: 5 });
    expect(mostAlike(far, [poor, good]).map((m) => m.title)).toEqual(["Good", "Poor"]);
  });
});
