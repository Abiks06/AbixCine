import { beforeEach, describe, expect, it, vi } from "vitest";
import { watchedFrom } from "./scrobble";
import type { MediaDetail } from "./types";

const base = { overview: "", genres: [], cast: [], crew: [], related: [] } as unknown as MediaDetail;

describe("watchedFrom", () => {
  it("films carry their TMDB id", () => {
    const w = watchedFrom({ ...base, key: "tmdb:movie:603", kind: "movie", title: "The Matrix" } as MediaDetail, "tmdb:movie:603");
    expect(w.film).toBe(true);
    expect(w.tmdb).toEqual({ kind: "movie", id: 603 });
    expect(w.episode).toBeUndefined();
  });

  it("series episodes carry season and episode", () => {
    const w = watchedFrom({ ...base, key: "tmdb:tv:1399", kind: "tv", title: "GoT" } as MediaDetail, "tmdb:tv:1399", 2, 5);
    expect(w.tmdb).toEqual({ kind: "tv", id: 1399 });
    expect([w.season, w.episode]).toEqual([2, 5]);
    expect(w.anilistId).toBeUndefined();
  });

  it("a multi-cour anime season maps to the cour's own AniList entry and episode", () => {
    const d = {
      ...base,
      key: "anilist:100",
      kind: "anime",
      title: "Show",
      seasons: [
        {
          number: 2,
          name: "Season 2",
          episodeCount: 24,
          anilistId: 200,
          cours: [
            { key: "anilist:200", anilistId: 200, malId: 2000, title: "Part 1", startEpisode: 1, endEpisode: 12, episodeCount: 12 },
            { key: "anilist:201", malId: 2001, title: "Part 2", startEpisode: 13, endEpisode: 24, episodeCount: 12 },
          ],
        },
      ],
    } as unknown as MediaDetail;
    const w = watchedFrom(d, "anilist:100", 2, 15);
    expect(w.anilistId).toBe(201);
    expect(w.malId).toBe(2001);
    expect(w.entryEpisode).toBe(3);
    expect(w.entryEpisodes).toBe(12);
  });

  it("an anime with no season data uses its own entry", () => {
    const w = watchedFrom({ ...base, key: "anilist:21", kind: "anime", title: "One Piece", malId: 21 } as unknown as MediaDetail, "anilist:21", undefined, 7);
    expect(w.anilistId).toBe(21);
    expect(w.entryEpisode).toBe(7);
  });
});

describe("sending to trackers", () => {
  const sent: { url: string; body: Record<string, any> | null }[] = [];
  let answer: (url: string) => { status: number; body: string };

  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    sent.length = 0;
    vi.doMock("../sources/native", () => ({
      native: false,
      httpFetch: async (url: string, _h: unknown, o?: { body?: string }) => {
        sent.push({ url, body: o?.body ? JSON.parse(o.body) : null });
        return answer(url);
      },
    }));
    vi.doMock("./animeMapping", () => ({
      resolveTmdbEpisode: async () => ({ tmdbId: 95479, season: 1, episode: 27 }),
      resolveAnimeIds: async () => ({}),
    }));
    localStorage.setItem(
      "abx.scrobble.v1",
      JSON.stringify({ conns: { trakt: { clientId: "c", token: "old" }, simkl: { clientId: "c", token: "t" } }, sent: [], queue: [] }),
    );
  });

  const film = (id: number) => ({ title: `Film ${id}`, film: true, tmdb: { kind: "movie" as const, id }, at: 1 });
  const queue = () => JSON.parse(localStorage.getItem("abx.scrobble.v1")!).queue.map((w: { title: string }) => w.title);
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  };

  it("keeps what was watched while a sign-in had run out", async () => {
    let signedIn = false;
    answer = (url) => (url.includes("trakt") && !signedIn ? { status: 401, body: "" } : { status: 201, body: "{}" });
    const s = await import("./scrobble");
    s.scrobble(film(1));
    s.scrobble(film(2));
    await settle();
    expect(queue()).toEqual(["Film 1", "Film 2"]);
    expect(sent.filter((x) => x.url.includes("simkl"))).toHaveLength(2);
    signedIn = true;
    s.kick();
    await settle();
    expect(queue()).toEqual([]);
    const toTrakt = sent.filter((x) => x.url.includes("trakt")).map((x) => x.body!.movies[0].title);
    expect(toTrakt.slice(-2)).toEqual(["Film 1", "Film 2"]);
    // And nothing twice to the one that had them.
    expect(sent.filter((x) => x.url.includes("simkl"))).toHaveLength(2);
  });

  const connect = (conns: object) => localStorage.setItem("abx.scrobble.v1", JSON.stringify({ conns, sent: [], queue: [] }));
  const anime = { title: "Show", film: false, anilistId: 201, episode: 3, entryEpisode: 3, at: 1 };
  const last = () => JSON.parse(localStorage.getItem("abx.scrobble.v1")!).last?.anilist;

  it("doesn't take AniList's 200 with an error in it for an answer", async () => {
    connect({ anilist: { clientId: "c", token: "t" } });
    let error: object = { message: "Internal Server Error", status: 500 };
    answer = () => ({ status: 200, body: JSON.stringify({ data: null, errors: [error] }) });
    const s = await import("./scrobble");
    s.scrobble(anime);
    await settle();
    expect(queue()).toEqual(["Show"]); // for next time
    expect(sent).toHaveLength(1); // nothing written to a list it couldn't read
    error = { message: "Not Found.", status: 404 };
    s.kick();
    await settle();
    expect(queue()).toEqual([]);
    expect(sent).toHaveLength(2);
    expect(last()).toMatchObject({ ok: false, note: "AniList: Not Found." });
  });

  it.each([200, 503])("leaves Trakt disconnected when that happens while its sign-in is being renewed (%i)", async (status) => {
    connect({ trakt: { clientId: "c", clientSecret: "s", token: "old", refreshToken: "r", expiresAt: Date.now() + 1000 }, simkl: { clientId: "c", token: "t" } });
    const s = await import("./scrobble");
    answer = (url) => {
      if (url.includes("/oauth/token")) s.disconnect("trakt");
      return { status: url.includes("/oauth/token") ? status : 200, body: JSON.stringify({ access_token: "new" }) };
    };
    s.scrobble(film(1));
    await settle();
    expect(s.connection("trakt")).toBeUndefined();
    // The other tracker has it, so nothing is left waiting.
    expect(sent.some((x) => x.url.includes("simkl"))).toBe(true);
    expect(JSON.parse(localStorage.getItem("abx.scrobble.v1")!).queue).toEqual([]);
    expect(sent.some((x) => x.url.includes("trakt") && x.url.includes("history"))).toBe(false);
  });

  it("asks Trakt less often when it says it is asked too often", async () => {
    vi.useFakeTimers();
    try {
      answer = (url) => (url.includes("device/code") ? { status: 200, body: JSON.stringify({ device_code: "d", user_code: "u", interval: 5, expires_in: 600 }) } : { status: 429, body: "" });
      const s = await import("./scrobble");
      const stop = new AbortController();
      const code = await s.connectTrakt("c", "s", stop.signal);
      code.done.catch(() => {});
      const asked = () => sent.filter((x) => x.url.includes("device/token")).length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(asked()).toBe(1);
      await vi.advanceTimersByTimeAsync(5500);
      expect(asked()).toBe(1);
      await vi.advanceTimersByTimeAsync(600);
      expect(asked()).toBe(2);
      stop.abort();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells Trakt about anime found through AniList, in TMDB's numbering", async () => {
    answer = () => ({ status: 201, body: "{}" });
    const s = await import("./scrobble");
    s.scrobble({ title: "Show", film: false, anilistId: 201, malId: 2001, episode: 15, season: 2, entryEpisode: 3, at: 1 });
    await settle();
    const show = sent.find((x) => x.url.includes("trakt"))!.body!.shows[0];
    expect(show.ids).toEqual({ tmdb: 95479 });
    expect(show.seasons[0]).toMatchObject({ number: 1, episodes: [{ number: 27 }] });
  });
});
