import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaDetail, PlaybackRequest, SeasonCour } from "../lib/types";

const { names, mapping } = vi.hoisted(() => ({ names: vi.fn(), mapping: vi.fn() }));
vi.mock("../lib/anilist", () => ({ anilistEntryNames: names }));
vi.mock("../lib/animeMapping", () => ({ resolveCourEpisodeMapping: mapping }));

import { animeEntryFor, entryQueries, findEntryCard, parseEntryLabel, pickEntryCard, type EntryCard } from "./animeEntry";

type Part = [title: string, year: number, eps: number];
/** A show as our catalog lists it: seasons, each made of one or more AniList entries. */
function show(title: string, original: string, seasons: Part[][], extra: Partial<MediaDetail> = {}): MediaDetail {
  let id = 100;
  return {
    key: "anilist:100", kind: "anime", title, originalTitle: original, year: seasons[0][0][1], genres: [], cast: [], crew: [], related: [], initialSeason: 1,
    seasons: seasons.map((parts, i) => {
      let at = 0;
      const cours = parts.map(([name, year, eps]): SeasonCour => {
        const c = { key: `anilist:${id}`, anilistId: id++, title: name, year, startEpisode: at + 1, endEpisode: at + eps, episodeCount: eps };
        at += eps;
        return c;
      });
      return { number: i + 1, name: `Season ${i + 1}`, episodeCount: at, year: parts[0][1], key: cours[0].key, anilistId: cours[0].anilistId, cours };
    }),
    ...extra,
  } as MediaDetail;
}
const ask = (media: MediaDetail, season: number, episode: number): PlaybackRequest => {
  const cour = media.seasons?.find((s) => s.number === season)?.cours?.find((c) => episode >= c.startEpisode && episode <= c.endEpisode);
  return { media, season, episode, ...(cour ? { courEpisode: episode - cour.startEpisode + 1 } : {}) };
};
const card = (titles: string | string[], year: number, eps = 12, type = "tv"): EntryCard & { titles: string[] } => ({ titles: [titles].flat(), year, eps, type });
const pick = async (cards: EntryCard[], req: PlaybackRequest) => {
  const hit = pickEntryCard(cards, await animeEntryFor(req));
  return hit ? [hit.card.titles[0], hit.episode] : null;
};

beforeEach(() => {
  names.mockReset().mockResolvedValue(null);
  mapping.mockReset().mockResolvedValue({});
});

describe("parseEntryLabel", () => {
  it("reads the ways sites write a season", () => {
    expect(parseEntryLabel("Black Clover 2nd Season")).toMatchObject({ base: "black clover", season: 2 });
    expect(parseEntryLabel("Attack on Titan Season 3 Part 2")).toMatchObject({ base: "attack on titan", season: 3, part: 2 });
    expect(parseEntryLabel("Attack on Titan: Final Season Part 2")).toMatchObject({ base: "attack on titan", final: true, part: 2 });
    expect(parseEntryLabel("SPY×FAMILY 第2クール").season).toBeUndefined();
    expect(parseEntryLabel("Overlord III").bare).toEqual({ base: "overlord", season: 3 });
    expect(parseEntryLabel("Black Clover (TV)").base).toBe("black clover");
  });
});

describe("pickEntryCard", () => {
  const clover = show("Black Clover", "Black Clover", [[["Black Clover", 2017, 170]], [["Black Clover Season 2", 2026, 12]]]);
  const kaaClover = [
    card("Black Clover: Jump Festa 2016 Special", 2016, 1, "ova"),
    card("Black Clover", 2017, 170),
    card(["Mugyutto! Black Clover", "Squishy! Black Clover"], 2019, 8, "ona"),
    card(["Black Clover: Mahou Tei no Ken", "Black Clover: Sword of the Wizard King"], 2023, 1, "movie"),
    card(["Black Clover 2nd Season", "Black Clover Season 2"], 2026, 0),
  ];

  it("plays season 2 as season 2", async () => {
    expect(await pick(kaaClover, ask(clover, 2, 6))).toEqual(["Black Clover 2nd Season", 6]);
    expect(await pick(kaaClover, ask(clover, 1, 6))).toEqual(["Black Clover", 6]);
  });

  it("finds nothing, not season 1, when the season isn't there", async () => {
    expect(await pick(kaaClover.slice(0, 4), ask(clover, 2, 6))).toBeNull();
  });

  const titan = show("Attack on Titan", "Shingeki no Kyojin", [
    [["Attack on Titan", 2013, 25]],
    [["Attack on Titan Season 2", 2017, 12]],
    [["Attack on Titan Season 3", 2018, 12], ["Attack on Titan Season 3 Part 2", 2019, 10]],
    [["Attack on Titan Final Season", 2021, 16], ["Attack on Titan Final Season Part 2", 2022, 12]],
  ]);

  it("tells the halves of a season apart, with the episode counted inside the half", async () => {
    const cards = [card("Attack on Titan", 2013, 25), card("Attack on Titan Season 3", 2018), card("Attack on Titan Season 3 Part 2", 2019, 10), card("Attack on Titan: Final Season", 2021, 16), card("Attack on Titan: Final Season Part 2", 2022)];
    expect(await pick(cards, ask(titan, 3, 4))).toEqual(["Attack on Titan Season 3", 4]);
    expect(await pick(cards, ask(titan, 3, 15))).toEqual(["Attack on Titan Season 3 Part 2", 3]);
    expect(await pick(cards, ask(titan, 4, 2))).toEqual(["Attack on Titan: Final Season", 2]);
    expect(await pick(cards, ask(titan, 4, 20))).toEqual(["Attack on Titan: Final Season Part 2", 4]);
  });

  it("counts through the season when a site keeps both halves on one card", async () => {
    expect(await pick([card("Attack on Titan Season 3", 2018, 22)], ask(titan, 3, 15))).toEqual(["Attack on Titan Season 3", 15]);
    // Only the first half is up: episode 3 of it is not episode 15.
    expect(await pick([card("Attack on Titan Season 3", 2018, 12)], ask(titan, 3, 15))).toBeNull();
  });

  it("reads continuations that differ only by year (AniZone)", async () => {
    const frieren = show("Frieren: Beyond Journey’s End", "Sousou no Frieren", [[["Frieren: Beyond Journey’s End", 2023, 28]], [["Frieren: Beyond Journey’s End Season 2", 2026, 10]]]);
    const cards = [card(["Sousou no Frieren", "Frieren: Beyond Journey`s End"], 2023, 28, "TV Series"), card(["Sousou no Frieren (2026)", "Frieren: Beyond Journey`s End (2026)"], 2026, 10, "TV Series")];
    expect(await pick(cards, ask(frieren, 2, 3))).toEqual(["Sousou no Frieren (2026)", 3]);
    expect(await pick(cards, ask(frieren, 1, 3))).toEqual(["Sousou no Frieren", 3]);

    const spy = show("Spy x Family", "SPY×FAMILY", [[["SPY x FAMILY", 2022, 12], ["SPY x FAMILY Cour 2", 2022, 13]], [["SPY x FAMILY Season 2", 2023, 12]]]);
    const spies = [card("Spy x Family (2022)", 2022, 13, "TV Series"), card("Spy x Family", 2022, 12, "TV Series"), card("Spy x Family (2023)", 2023, 12, "TV Series")];
    expect(await pick(spies, ask(spy, 1, 3))).toEqual(["Spy x Family", 3]);
    expect(await pick(spies, ask(spy, 1, 15))).toEqual(["Spy x Family (2022)", 3]);
    expect(await pick(spies, ask(spy, 2, 1))).toEqual(["Spy x Family (2023)", 1]);
  });

  it("follows seasons that have a name instead of a number, whichever page was opened", async () => {
    const stone = show("Dr. Stone: Stone Wars", "Dr. Stone: Stone Wars", [[["Dr. STONE", 2019, 24]], [["Dr. Stone: Stone Wars", 2021, 11]]], { initialSeason: 2, year: 2021 });
    const cards = [card("Dr. Stone", 2019, 24), card("Dr. Stone: Stone Wars", 2021, 11), card("Dr. Stone: Ryuusui", 2022, 1, "special")];
    expect(await pick(cards, ask(stone, 1, 3))).toEqual(["Dr. Stone", 3]);
    expect(await pick(cards, ask(stone, 2, 3))).toEqual(["Dr. Stone: Stone Wars", 3]);
    expect(await pick(cards.slice(1), ask(stone, 1, 3))).toBeNull();
  });

  it("asks AniList for the name when a TMDB page only says Season 2", async () => {
    const media = { key: "tmdb:tv:73223", kind: "anime", title: "Black Clover", year: 2017, genres: [], cast: [], crew: [], related: [], anilistId: 97940, seasons: [{ number: 1, name: "Season 1", episodeCount: 170, year: 2017 }, { number: 2, name: "Season 2", episodeCount: 12, year: 2026 }] } as unknown as MediaDetail;
    mapping.mockResolvedValue({ anilistId: 195604, courEpisode: 6 });
    names.mockResolvedValue({ names: ["Black Clover 2nd Season"], year: 2026 });
    expect(await pick(kaaClover, { media, season: 2, episode: 6 })).toEqual(["Black Clover 2nd Season", 6]);
    expect(names).toHaveBeenCalledWith(195604);
    // AniList down: the season number and the year still find it.
    names.mockRejectedValue(new Error("429"));
    expect(await pick(kaaClover, { media, season: 2, episode: 6 })).toEqual(["Black Clover 2nd Season", 6]);
  });

  it("keeps films to their own year and never gives a series for one", async () => {
    const film = { key: "anilist:1", kind: "anime", format: "MOVIE", title: "Your Name.", originalTitle: "Kimi no Na wa.", year: 2016 } as unknown as MediaDetail;
    expect(await pick([card("Kimi no Na wa", 2016, 12, "TV Series"), card("Kimi no Na wa.", 2016, 1, "movie")], { media: film })).toEqual(["Kimi no Na wa.", 1]);
    expect(await pick([card("Kimi no Na wa.", 2010, 1, "movie")], { media: film })).toBeNull();
  });

  it("won't guess between a show and its remake", async () => {
    const media = { key: "anilist:1", kind: "anime", title: "Fruits Basket" } as unknown as MediaDetail;
    expect(await pick([card("Fruits Basket", 2001, 26), card("Fruits Basket", 2019, 25)], { media, episode: 1 })).toBeNull();
    expect(await pick([card("Fruits Basket", 2001, 26), card("Fruits Basket", 2019, 25)], { media: { ...media, year: 2019 }, episode: 1 })).not.toBeNull();
  });

  it("asks for Season 2 by number when the season's name can't be had", async () => {
    const media = { key: "tmdb:tv:73223", kind: "anime", title: "Black Clover", originalTitle: "ブラッククローバー", year: 2017, seasons: [{ number: 1, name: "Season 1", episodeCount: 170 }, { number: 2, name: "Season 2", episodeCount: 12 }] } as unknown as MediaDetail;
    const req = { media, season: 2, episode: 6 };
    expect(entryQueries(await animeEntryFor(req), req)).toEqual(["Black Clover Season 2", "Black Clover", "ブラッククローバー"]);
    expect(names).not.toHaveBeenCalled(); // no id to ask about
    mapping.mockResolvedValue({ anilistId: 195604 });
    names.mockRejectedValue(new Error("timeout"));
    expect(entryQueries(await animeEntryFor(req), req)[0]).toBe("Black Clover Season 2");
    const first = { media, season: 1, episode: 6 };
    expect(entryQueries(await animeEntryFor(first), first)[0]).toBe("Black Clover");
  });

  it("searches the season's own name first and Latin titles before others", async () => {
    const req = ask(show("Black Clover", "ブラッククローバー", [[["Black Clover", 2017, 170]], [["Black Clover Season 2", 2026, 12]]]), 2, 1);
    expect(entryQueries(await animeEntryFor(req), req)).toEqual(["Black Clover Season 2", "Black Clover", "ブラッククローバー"]);
  });
});

describe("findEntryCard", () => {
  const media = show("Black Clover", "Black Clover", [[["Black Clover", 2017, 170]], [["Black Clover Season 2", 2026, 12]]]);
  const s1 = { ...card("Black Clover", 2017, 170), sid: "s1" };
  const s2 = { ...card("Black Clover 2nd Season", 2026), sid: "s2" };
  const never = new Promise<never>(() => {});

  it("searches side by side and doesn't wait once it is sure", async () => {
    const asked: string[] = [];
    const hit = await findEntryCard(await animeEntryFor(ask(media, 2, 6)), ["slow", "quick"], (q) => {
      asked.push(q);
      return q === "slow" ? never : Promise.resolve([s1, s2]);
    });
    expect(asked).toEqual(["slow", "quick"]);
    expect(hit?.card.sid).toBe("s2");
  });

  it("waits for the other searches while it isn't sure", async () => {
    const entry = await animeEntryFor(ask(media, 2, 6));
    const undated = { ...s2, sid: "undated", year: 0 };
    const hit = await findEntryCard(entry, ["a", "b"], (q) => (q === "a" ? Promise.resolve([undated]) : new Promise<(typeof s2)[]>((r) => setTimeout(() => r([s2]), 5))));
    expect(hit?.card.sid).toBe("s2");
  });

  it("reports a failed search only when nothing was found", async () => {
    const entry = await animeEntryFor(ask(media, 2, 6));
    const half = (cards: (typeof s1)[]) => (q: string) => (q === "bad" ? Promise.reject(new Error("503")) : Promise.resolve(cards));
    await expect(findEntryCard(entry, ["bad", "ok"], half([s1]))).rejects.toThrow("503");
    expect((await findEntryCard(entry, ["bad", "ok"], half([s1, s2])))?.card.sid).toBe("s2");
    expect(await findEntryCard(entry, ["ok"], half([s1]))).toBeNull();
  });
});
