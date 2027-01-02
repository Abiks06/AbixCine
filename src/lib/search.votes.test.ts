import { afterEach, beforeEach, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({ tmdbKey: "test", region: "US" }));
vi.mock("./settings", async (original) => ({ ...(await original<typeof import("./settings")>()), getSettings: () => settings }));

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});
afterEach(() => vi.unstubAllGlobals());

it("hands on how many people voted, or have it on their list, with every search result", async () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  vi.stubGlobal("fetch", async (url: string | URL, o?: RequestInit) => {
    if (!String(url).includes("anilist")) {
      return json({ results: [
        { id: 1, media_type: "tv", name: "Dark", first_air_date: "2017-12-01", vote_average: 8.4, vote_count: 7000, poster_path: "/a.jpg" },
        { id: 2, media_type: "tv", name: "Dark", first_air_date: "2024-01-01", vote_average: 0, vote_count: 0, poster_path: "/b.jpg" },
      ] });
    }
    // AniList only sends what the query names.
    const asked = /\bpopularity\b/.test(JSON.parse(String(o?.body)).query);
    return json({ data: { Page: { media: [{ id: 3, title: { romaji: "Dark Gathering" }, format: "TV", averageScore: 75, ...(asked ? { popularity: 90_000 } : {}) }] } } });
  });
  const { searchTmdb } = await import("./tmdb");
  const { searchAnime } = await import("./anilist");
  expect((await searchTmdb("dark")).map((m) => m.voteCount)).toEqual([7000, 0]);
  expect((await searchAnime("dark")).map((m) => m.voteCount)).toEqual([90_000]);
});
