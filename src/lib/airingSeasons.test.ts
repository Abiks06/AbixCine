import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RawAnilistNode } from "./normalizer";
import type { ProgressEntry } from "./progress";
import type { Media } from "./types";

/** An anime is one AniList entry per season; the app's page for it is the first one's. */

const NOW = Date.UTC(2026, 10, 20, 12);
const DAY = 86_400_000;
const sec = (ms: number) => Math.floor(ms / 1000);

type Season = { id: number; status: string; episodes: number | null; format?: string; next?: { episode: number; airingAt: number } };
let seasons: Season[];
let asked: number[][];
let timers: ReturnType<typeof setTimeout>[];
let hydrated: () => void;
/** Titles say which season it is (else only the id tables can tell). */
let numbered: boolean;

const facts = (s: Season) => ({ id: s.id, status: s.status, format: s.format ?? "TV", episodes: s.episodes, nextAiringEpisode: s.next ?? null });
/** What AniList answers: an entry, and the seasons after it `depth` further. */
const chain = (i: number, depth: number): unknown => ({
  ...facts(seasons[i]),
  ...(depth > 0 ? { relations: { edges: seasons[i + 1] ? [{ relationType: "SEQUEL", node: chain(i + 1, depth - 1) }] : [] } } : {}),
});
const franchise = (): RawAnilistNode[] =>
  seasons.map((s, i) => ({
    ...facts(s),
    idMal: s.id + 1000,
    duration: 24,
    seasonYear: 2020 + i,
    startDate: { year: 2020 + i, month: 4, day: 1 },
    title: { romaji: `Show ${"!".repeat(i)}`, english: i && numbered ? `Show Season ${i + 1}` : `Show ${"!".repeat(i)}` },
  })) as RawAnilistNode[];

vi.mock("./animeMapping", async (orig) => ({
  ...(await orig<typeof import("./animeMapping")>()),
  whenAnimeMappingsHydrated: vi.fn(async () => hydrated()),
}));

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  timers = [];
  const real = setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
    const t = real(fn, ms);
    timers.push(t);
    return t;
  }) as typeof setTimeout);
  asked = [];
  hydrated = () => {};
  numbered = true;
  seasons = [1, 2, 3, 4].map((id) => ({ id, status: "FINISHED", episodes: 12 }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: { ids?: number[]; id?: number } };
      const ids = variables.ids ?? [variables.id!];
      const at = ids.map((id) => seasons.findIndex((s) => s.id === id)).filter((i) => i >= 0);
      let media: unknown[];
      if (/idMal format status/.test(query)) media = franchise().filter((n) => ids.includes(n.id));
      else if (/media\(id_in:\$ids,type:ANIME\)\{ id status/.test(query)) {
        asked.push(ids);
        media = at.map((i) => chain(i, 2));
      } else media = at.map((i) => chain(i, 4));
      const one = { ...franchise()[at[0]], genres: [], description: "" };
      return new Response(JSON.stringify({ data: variables.ids ? { Page: { media } } : { Media: one } }), { status: 200 });
    }),
  );
});
afterEach(() => {
  // Snapshots are saved a moment later: the save of one test must not land in the next.
  timers.forEach((t) => clearTimeout(t));
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const show: Media = { key: "anilist:1", kind: "anime", format: "TV", title: "Show", overview: "", genres: [], status: "FINISHED" };
/** Seen everything up to the end of this season. */
const seen = (season: number): ProgressEntry => ({
  media: show,
  season,
  episode: 12,
  position: 1440,
  duration: 1440,
  updatedAt: NOW - 30 * DAY,
  caughtUp: true,
  episodes: { [`s${season}:e12`]: { season, episode: 12, position: 1440, duration: 1440, completed: true, updatedAt: NOW - 30 * DAY } },
  schemaVersion: 2,
});

describe("new seasons of an anime", () => {
  it("are followed past the third", async () => {
    seasons.push({ id: 5, status: "FINISHED", episodes: 12 }, { id: 6, status: "RELEASING", episodes: 12, next: { episode: 4, airingAt: sec(NOW + 2 * DAY) } });
    const { airingSnapshot, refreshTrackedAiring } = await import("./airing");
    await refreshTrackedAiring([show]);
    expect(asked).toEqual([[1], [3], [5]]);
    expect(airingSnapshot(show.key)).toMatchObject({
      ongoing: true,
      airedCount: 3,
      lastEpisode: { season: 6, episode: 3 },
      nextAiring: { season: 6, episode: 4 },
    });
  });

  it("don't loop on entries that list each other", async () => {
    const { fetchAnilistAiringChains } = await import("./anilist");
    const node = (id: number, next: number) => ({ id, status: "FINISHED", relations: { edges: [{ relationType: "SEQUEL", node: { id: next, status: "FINISHED" } }] } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: { Page: { media: [node(1, 2), node(2, 1)] } } }), { status: 200 })));
    expect((await fetchAnilistAiringChains([1, 2])).map((n) => n.id)).toEqual([1, 2]);
  });

  it("show as new once their first episode is out, for someone who finished the season before", async () => {
    seasons[1] = { id: 2, status: "NOT_YET_RELEASED", episodes: 12, next: { episode: 1, airingAt: sec(NOW + DAY) } };
    seasons.length = 2;
    const { airingSnapshot, getTrackingState, refreshTrackedAiring } = await import("./airing");
    await refreshTrackedAiring([show]);
    const snap = airingSnapshot(show.key);
    expect(snap?.nextAiring).toMatchObject({ season: 2, episode: 1 });
    expect(getTrackingState(show, seen(1), snap, NOW).kind).toBe("caught-up");
    const later = getTrackingState(show, seen(1), snap, NOW + DAY + 60_000);
    expect(later).toMatchObject({ kind: "new-episode", nextPlay: { season: 2, episode: 1 } });
  });

  it("start at their first episode when several came out unseen", async () => {
    seasons[1] = { id: 2, status: "RELEASING", episodes: 24, next: { episode: 15, airingAt: sec(NOW + DAY) } };
    seasons.length = 2;
    const { airingSnapshot, getTrackingState, refreshTrackedAiring } = await import("./airing");
    await refreshTrackedAiring([show]);
    // 14 are out, more than the 12 of season 1: that isn't "season 1, episode 13".
    expect(getTrackingState(show, seen(1), airingSnapshot(show.key), NOW)).toMatchObject({ kind: "new-episode", nextPlay: { season: 2, episode: 1 } });
  });
});

describe("an anime's page", () => {
  it("waits for the id tables before it splits seasons, and names the season that is coming", async () => {
    seasons[3] = { id: 4, status: "NOT_YET_RELEASED", episodes: 12, next: { episode: 1, airingAt: sec(NOW + DAY) } };
    const { seedAnimeMappings } = await import("./animeMapping");
    // The tables say the second entry is the second half of season 1. They arrive only when waited for.
    const row = (id: number, season: number, offset = 0) => ({
      type: "TV", anilist_id: id, mal_id: id + 1000, themoviedb_id: { tv: 9 }, season: { tmdb: season }, ...(offset ? { episode_offset: { tmdb: offset } } : {}),
    });
    hydrated = () => seedAnimeMappings({ fribb: [row(1, 1), row(2, 1, 12), row(3, 2), row(4, 3)] });
    numbered = false;
    const { getDetail, resolveNextEpisode } = await import("./catalog");
    const detail = await getDetail("anilist:1");
    expect(detail.seasons?.map((s) => s.episodeCount)).toEqual([24, 12]);
    expect(detail.nextAiring).toMatchObject({ season: 3, episode: 1 });
    // A first episode still to come belongs to season 3: the ones before it can be watched.
    expect(resolveNextEpisode(detail, 1, 3)).toMatchObject({ s: 1, e: 4 });
  });

  it("doesn't take a special that is airing for the season itself", async () => {
    seasons[3] = { id: 4, status: "RELEASING", format: "OVA", episodes: 6, next: { episode: 2, airingAt: sec(NOW + DAY) } };
    const { getDetail, resolveNextEpisode } = await import("./catalog");
    const detail = await getDetail("anilist:1");
    expect(detail.seasons).toHaveLength(3);
    expect(detail.nextAiring).toBeUndefined();
    expect(resolveNextEpisode(detail, 1, 3)).toMatchObject({ s: 1, e: 4 });
  });
});
