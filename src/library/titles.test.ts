// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadedEntry } from "../lib/downloads";
import type { DriveTitle } from "../lib/library";
import type { Media } from "../lib/types";

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, convertFileSrc: (p: string) => p, invoke: () => Promise.resolve(null) }));

import { groupDownloadedTitles } from "../lib/downloads";
import { localTitles, matches, nextFile, playUrl, seasonsOf, sortTitles, watchStates, type FileState } from "./titles";

const entry = (id: string, more: Partial<DownloadedEntry>): DownloadedEntry => ({
  id, mediaKey: "tmdb:tv:1", canonicalKey: "tmdb:tv:1", title: "Silo", mediaKind: "tv", isFilm: false, providerId: "p", providerName: "P",
  filePath: `C:\\V\\${id}.mkv`, fileSize: 100, subtitlePaths: [], downloadedAt: 1, ...more,
});
const film = (id: string, title: string, year: number, more: Partial<DownloadedEntry> = {}) =>
  entry(id, { mediaKey: `tmdb:movie:${id}`, canonicalKey: `tmdb:movie:${id}`, title, year, mediaKind: "movie", isFilm: true, ...more });
const media = (key: string, title: string, kind: Media["kind"], more: Partial<Media> = {}) => ({ key, title, kind, genres: [], overview: "", ...more }) as Media;
const folder = (id: string, isShow: boolean, files: string[], m?: Media): DriveTitle => ({
  id, title: id, isShow, dual: false, size: files.length * 50, media: m,
  files: files.map((name) => ({ name, path: `D:\\Media\\${id}\\${name}.mkv`, size: 50, addedAt: 9 })),
});
const titles = (items: DownloadedEntry[], drive: DriveTitle[] = []) => localTitles(groupDownloadedTitles(items), drive);

beforeEach(() => localStorage.clear());

describe("what is on this PC", () => {
  it("lists a film as a film and a show once, with its episodes by season and specials last", () => {
    const list = titles([
      entry("a", { season: 2, episode: 1 }), entry("b", { season: 1, episode: 10 }), entry("c", { season: 1, episode: 2 }),
      entry("d", { season: 0, episode: 1 }), entry("e", {}), film("9", "Dune", 2021),
      entry("f", { mediaKey: "anilist:5", canonicalKey: "anilist:5", title: "Frieren", mediaKind: "anime", episode: 3 }),
    ]);
    expect(list.map((t) => [t.media.title, t.kind, t.files.length]).sort()).toEqual([["Dune", "movie", 1], ["Frieren", "anime", 1], ["Silo", "tv", 5]]);
    const silo = list.find((t) => t.media.title === "Silo")!;
    expect(seasonsOf(silo).map((s) => [s.label, s.files.map((x) => x.file.id)])).toEqual([
      ["Season 1", ["c", "b"]], ["Season 2", ["a"]], ["Specials", ["d"]], ["Other files", ["e"]],
    ]);
  });

  it("shows a title that is a download and in a folder of theirs once", () => {
    const list = titles([entry("a", { season: 1, episode: 1 })], [folder("silo", true, ["Silo S01E02"], media("tmdb:tv:1", "Silo", "tv"))]);
    expect(list).toHaveLength(1);
    expect(list[0].files.map((f) => [f.episode, !!f.entry])).toEqual([[1, true], [2, false]]);
    expect(list[0].files.map((f) => playUrl(list[0], f))).toEqual([
      "/watch/tmdb%3Atv%3A1?s=1&e=1&srv=downloads", "/watch/tmdb%3Atv%3A1?s=1&e=2&srv=local",
    ]);
  });

  it("doesn't take a film for a show of the same name, and keeps what nobody knows apart", () => {
    const list = titles([], [folder("fargo", true, ["Fargo S01E01"], media("tmdb:movie:275", "Fargo", "movie")), folder("holiday", false, ["Holiday"])]);
    expect(list.map((t) => [t.key, t.kind])).toEqual([[undefined, "tv"], [undefined, "movie"]]);
    const own = titles([entry("x", { canonicalKey: "local:movie:thing", mediaKey: "local:movie:thing", providerId: "local-vault", isFilm: true, mediaKind: "movie", title: "Thing" })]);
    expect(own[0].key).toBeUndefined();
  });

  it("counts two copies of an episode as one of the season", () => {
    const [t] = titles([entry("a", { season: 1, episode: 1, quality: 720 }), entry("b", { season: 1, episode: 1, quality: 2160 })]);
    expect(seasonsOf(t)[0].have).toBe(1);
    expect(t.quality).toBe(2160);
  });

  it("sorts by date added, name, year and size, numbers as numbers", () => {
    const list = titles([film("1", "Rocky 10", 1990, { downloadedAt: 3, fileSize: 1 }), film("2", "Rocky 2", 1979, { downloadedAt: 9, fileSize: 5 }), film("3", "Alien", 1986, { downloadedAt: 5, fileSize: 3 })]);
    const by = (s: Parameters<typeof sortTitles>[1]) => sortTitles(list, s).map((t) => t.media.title);
    expect(by("recent")).toEqual(["Rocky 2", "Alien", "Rocky 10"]);
    expect(by("title")).toEqual(["Alien", "Rocky 2", "Rocky 10"]);
    expect(by("year")).toEqual(["Rocky 10", "Alien", "Rocky 2"]);
    expect(by("size")).toEqual(["Rocky 2", "Alien", "Rocky 10"]);
  });

  it("puts what is being watched first, then what is new, then what is finished", () => {
    const list = titles([film("1", "Done", 2000), film("2", "New", 2000, { downloadedAt: 5 }), film("3", "Newer", 2000, { downloadedAt: 6 }), film("4", "Half", 2000)]);
    const at: Record<string, FileState> = { Done: { watched: true, part: 0, at: 90 }, Half: { watched: false, part: 0.4, at: 10 } };
    expect(sortTitles(list, "watching", (t) => [at[t.media.title] ?? { watched: false, part: 0 }]).map((t) => t.media.title)).toEqual(["Half", "Newer", "New", "Done"]);
  });

  it("finds by title, episode name and year, without accents", () => {
    const [t] = titles([entry("a", { season: 1, episode: 1, title: "Élite", year: 2018, episodeTitle: "Bienvenidos" })]);
    for (const q of ["elite", "bienv", "elite 2018", ""]) expect(matches(t, q), q).toBe(true);
    expect(matches(t, "silo")).toBe(false);
  });
});

describe("what Play plays", () => {
  const s = (watched: boolean, part = 0, at = 0): FileState => ({ watched, part, at });
  it("goes on where they were, or with the one after the last they saw", () => {
    expect(nextFile([s(true), s(false, 0.3, 5), s(false, 0.6, 9), s(false)])).toBe(2);
    expect(nextFile([s(false), s(true), s(false), s(false)])).toBe(2);
    expect(nextFile([s(false), s(false), s(true)])).toBe(0);
    expect(nextFile([s(true), s(true)])).toBe(0);
  });

  it("reads how far they are from what was watched", async () => {
    const { markEpisodeWatched } = await import("../lib/progress");
    const [t] = titles([entry("a", { season: 1, episode: 1 }), entry("b", { season: 1, episode: 2 }), entry("c", {})]);
    markEpisodeWatched(t.media, 1, 1, true);
    expect(watchStates(t).map((x) => x.watched)).toEqual([true, false, false]);
  });
});
