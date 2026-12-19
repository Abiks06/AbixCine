import { beforeEach, describe, expect, it, vi } from "vitest";

const files = [
  { path: "D:\\Media\\xyz_final_cut.mkv", name: "xyz_final_cut.mkv", size: 1 },
  { path: "D:\\Media\\Dune.1984.mkv", name: "Dune.1984.mkv", size: 1 },
  { path: "D:\\Media\\wrngnm\\wrngnm.S01E02.mkv", name: "wrngnm.S01E02.mkv", size: 1 },
];
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  convertFileSrc: (p: string) => p,
  invoke: vi.fn(async (cmd: string) => (cmd === "scan_library" ? { files, errors: [] } : [])),
}));

const { driveGroupOf, localProvider } = await import("../sources/local");
const { clearDriveMatch, isMatchFor, setDriveMatch } = await import("./driveMatch");
const media = (key: string, title: string, kind = "movie", year?: number) => ({ key, title, kind, year, genres: [], overview: "" }) as any;
const find = (m: any, extra = {}) =>
  localProvider.find({ media: m, ...extra } as any, { libraryPaths: ["D:\\Media"] } as any, undefined as any).then((r) => r.map((c) => c.localPath));
const group = (i: number) => driveGroupOf(files[i])!.id;

describe("titles chosen for files on this PC", () => {
  beforeEach(() => files.forEach((_, i) => clearDriveMatch(group(i))));

  it("plays a file under the title chosen for it, whatever its name", async () => {
    const arrival = media("tmdb:movie:1", "Arrival", "movie", 2016);
    expect(await find(arrival)).toEqual([]);
    setDriveMatch(group(0), arrival);
    expect(await find(arrival)).toEqual([files[0].path]);
  });

  it("stops offering a file to the title its name suggests once another was chosen", async () => {
    const old = media("tmdb:movie:2", "Dune", "movie", 1984);
    expect(await find(old)).toEqual([files[1].path]);
    setDriveMatch(group(1), media("tmdb:movie:3", "Jodorowsky's Dune", "movie", 2013));
    expect(await find(old)).toEqual([]);
  });

  it("still asks for the right episode of a chosen show", async () => {
    const show = media("tmdb:tv:4", "Severance", "tv", 2022);
    setDriveMatch(group(2), show);
    expect(await find(show, { season: 1, episode: 2 })).toEqual([files[2].path]);
    expect(await find(show, { season: 1, episode: 3 })).toEqual([]);
  });

  it("tells same-named films apart but follows an anime across its seasons' keys", () => {
    expect(isMatchFor(media("tmdb:movie:1", "Dune"), media("tmdb:movie:2", "Dune"))).toBe(false);
    expect(isMatchFor(media("anilist:1", "Oshi no Ko", "anime"), media("anilist:2", "Oshi no Ko", "anime"))).toBe(true);
  });
});
