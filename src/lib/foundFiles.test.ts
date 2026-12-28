// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadedEntry } from "./downloads";
import type { Media, MediaDetail } from "./types";

const h = vi.hoisted(() => ({ calls: [] as { cmd: string; args: Record<string, unknown> }[], items: [] as unknown[], search: vi.fn(), detail: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  convertFileSrc: (p: string) => p,
  invoke: (cmd: string, args: Record<string, unknown>) => {
    h.calls.push({ cmd, args });
    return Promise.resolve({ jobs: [], items: h.items });
  },
}));
vi.mock("./search", () => ({ searchAll: h.search }));
vi.mock("./catalog", () => ({ getDetail: h.detail }));

import { __setDownloadsStateForTest, findDownloadedEntries, findDownloadedEpisode, hasDownloadedMatchForWatch } from "./downloads";
import { __resetFoundFilesForTest, foundTitles, identifyFoundFiles, identityFrom, sureMatch, unnameFiles } from "./foundFiles";

const media = (key: string, title: string, year: number | undefined, kind: Media["kind"], extra: Partial<Media> = {}) =>
  ({ key, title, year, kind, overview: "", genres: [], ...extra }) as Media;
const file = (id: string, extra: Partial<DownloadedEntry>) =>
  ({ id, providerId: "local-vault", providerName: "Local Vault", canonicalKey: "local:tv:silo", mediaKey: "local:tv:silo", title: "Silo", mediaKind: "tv", isFilm: false, filePath: `C:\\V\\${id}.mkv`, fileSize: 1, subtitlePaths: [], downloadedAt: 1, ...extra }) as DownloadedEntry;

beforeEach(() => {
  h.calls.length = 0;
  h.items = [];
  h.search.mockReset();
  h.detail.mockReset();
  localStorage.clear();
  __resetFoundFilesForTest();
});

describe("which title a file is", () => {
  const dune84 = media("tmdb:movie:841", "Dune", 1984, "movie");
  const dune21 = media("tmdb:movie:438631", "Dune", 2021, "movie");
  const show = media("tmdb:tv:90228", "Dune: Prophecy", 2024, "tv");
  const f = { title: "Dune", isFilm: true, anime: false };

  it("takes the year's film, and asks when it can't tell", () => {
    expect(sureMatch([show, dune84, dune21], { ...f, year: 2021 })?.key).toBe("tmdb:movie:438631");
    expect(sureMatch([dune84, dune21], { ...f, year: 1983 })?.key).toBe("tmdb:movie:841"); // released a year apart
    expect(sureMatch([dune84, dune21], f)).toBeUndefined();
    expect(sureMatch([dune84, dune21], { ...f, year: 2000 })).toBeUndefined();
  });

  it("never takes a show for a film, or a title that is only alike", () => {
    expect(sureMatch([media("tmdb:tv:1", "Fargo", 2014, "tv")], { title: "Fargo", isFilm: true, anime: false })).toBeUndefined();
    expect(sureMatch([show], { title: "Dune", isFilm: false, anime: false })).toBeUndefined();
  });

  it("finds anime by either name, and prefers it when the file is named like anime", () => {
    const frieren = media("anilist:154587", "Frieren: Beyond Journey's End", 2023, "anime", { originalTitle: "Sousou no Frieren" });
    expect(sureMatch([frieren], { title: "Sousou no Frieren", isFilm: false, anime: true })?.key).toBe("anilist:154587");
    const live = media("tmdb:tv:111110", "One Piece", 2023, "tv");
    const anime = media("anilist:21", "One Piece", 1999, "anime");
    expect(sureMatch([live, anime], { title: "One Piece", isFilm: false, anime: true })?.key).toBe("anilist:21");
    expect(sureMatch([live, anime], { title: "One Piece", isFilm: false, anime: false })).toBeUndefined();
  });

  it("puts a later season's own entry under its show, with its number", () => {
    const s2 = media("anilist:2", "Show Season 2", 2024, "anime");
    const detail = { ...media("anilist:1", "Show", 2022, "anime"), canonicalKey: "anilist:1", cast: [], crew: [], related: [], seasons: [{ number: 1, key: "anilist:1" }, { number: 2, key: "anilist:2" }] } as unknown as MediaDetail;
    expect(identityFrom(s2, detail)).toMatchObject({ canonicalKey: "anilist:1", mediaKey: "anilist:2", title: "Show", season: 2 });
    expect(identityFrom(media("anilist:1", "Show", 2022, "anime"), detail).season).toBeUndefined();
  });
});

describe("naming the files in the folder", () => {
  it("names all of a show's files together, once, and leaves the unsure ones alone", async () => {
    const silo = media("tmdb:tv:125988", "Silo", 2023, "tv");
    h.search.mockImplementation((q: string) => Promise.resolve(q === "Silo" ? [silo] : []));
    h.detail.mockResolvedValue({ ...silo, canonicalKey: "tmdb:tv:125988", cast: [], crew: [], related: [] });
    __setDownloadsStateForTest({
      items: [
        file("a", { season: 1, episode: 1 }),
        file("b", { season: 1, episode: 2 }),
        file("c", { canonicalKey: "local:movie:holiday-clip", title: "holiday clip", isFilm: true, mediaKind: "movie" }),
        file("d", { canonicalKey: "tmdb:tv:1", title: "Known" }),
      ],
    });
    expect(foundTitles([file("d", { canonicalKey: "tmdb:tv:1" })])).toEqual([]);
    expect(await identifyFoundFiles()).toBe(1);
    const named = h.calls.filter((c) => c.cmd === "download_set_identity");
    expect(named).toHaveLength(1);
    expect(named[0].args).toMatchObject({ ids: ["a", "b"], identity: { canonicalKey: "tmdb:tv:125988", title: "Silo" } });
  });

  it("names an episode that turns up later too", async () => {
    const silo = media("tmdb:tv:125988", "Silo", 2023, "tv");
    h.search.mockResolvedValue([silo]);
    h.detail.mockResolvedValue({ ...silo, canonicalKey: silo.key });
    for (const [id, episode] of [["a", 1], ["b", 2]] as const) {
      __setDownloadsStateForTest({ items: [file(id, { season: 1, episode, year: 2023 })] });
      expect(await identifyFoundFiles()).toBe(1);
    }
  });

  it("asks again after the catalogue was unreachable, and never after the viewer said no", async () => {
    __setDownloadsStateForTest({ items: [file("a", { season: 1, episode: 1 })] });
    h.search.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
    await identifyFoundFiles();
    await identifyFoundFiles();
    expect(h.search).toHaveBeenCalledTimes(2);

    __resetFoundFilesForTest();
    __setDownloadsStateForTest({ items: [file("a", { season: 1, episode: 1, canonicalKey: "tmdb:tv:9" })] });
    h.items = [file("a", { season: 1, episode: 1 })]; // the engine puts the file's own name back
    await unnameFiles(["a"]);
    h.search.mockClear();
    await identifyFoundFiles();
    expect(h.search).not.toHaveBeenCalled();
  });
});

describe("which file is which episode", () => {
  const show = { ...media("tmdb:tv:1", "Show", 2020, "tv"), canonicalKey: "tmdb:tv:1" } as Media;
  const own = (extra: Partial<DownloadedEntry>) => file("x", { canonicalKey: "tmdb:tv:1", mediaKey: "tmdb:tv:1", ...extra });
  const ask = (season: number | undefined, episode: number, absolute?: number) => ({ media: show, season, episode, absolute });

  it("a file with no number is no episode at all", () => {
    const extra = own({ season: 1, episode: undefined });
    expect(findDownloadedEntries(ask(1, 4), [extra])).toEqual([]);
    expect(hasDownloadedMatchForWatch("tmdb:tv:1", "tmdb:tv:1", 1, 4, undefined, [extra])).toBe(false);
  });

  it("a file with no season is season 1, or the number over the whole show", () => {
    const e = own({ season: undefined, episode: 14 });
    expect(findDownloadedEntries(ask(1, 14), [e])).toHaveLength(1);
    expect(findDownloadedEntries(ask(2, 14), [e])).toEqual([]);
    expect(findDownloadedEntries(ask(2, 2, 14), [e])).toHaveLength(1);
    expect(findDownloadedEntries(ask(0, 14), [e])).toEqual([]);
    expect(findDownloadedEpisode("tmdb:tv:1", 2, 14, undefined, [e])).toBeUndefined();
  });

  it("a season saved under its own catalogue entry keeps its own numbers", () => {
    const e = own({ mediaKey: "anilist:2", season: undefined, episode: 3 });
    const req = { media: { ...media("anilist:2", "Show 2", 2021, "anime"), canonicalKey: "tmdb:tv:1" } as Media, season: 2, episode: 3 };
    expect(findDownloadedEntries(req, [e])).toHaveLength(1);
  });
});
