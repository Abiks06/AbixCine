import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Media } from "./types";

const anime = vi.fn<(q: string) => Promise<Media[]>>();
const tmdb = vi.fn<(q: string) => Promise<Media[]>>();
vi.mock("./anilist", () => ({ searchAnime: (q: string) => anime(q) }));
vi.mock("./tmdb", () => ({ searchTmdb: (q: string) => tmdb(q) }));

const { searchAll, SearchUnavailableError } = await import("./search");

const frieren = { key: "anilist:154587", kind: "anime", title: "Frieren: Beyond Journey's End", genres: [] } as unknown as Media;
let n = 0;
// searchAll remembers answers per query, so each test asks something new.
const q = (base: string) => `${base} ${String.fromCharCode(97 + n++)}${String.fromCharCode(97 + n++)}`;

describe("searchAll when a catalog fails", () => {
  beforeEach(() => {
    anime.mockReset();
    tmdb.mockReset();
  });

  it("reports the catalogs as unreachable instead of 'no results' when every one fails", async () => {
    anime.mockRejectedValue(new Error("429 Too Many Requests"));
    tmdb.mockRejectedValue(new Error("offline"));
    await expect(searchAll(q("frieren"))).rejects.toBeInstanceOf(SearchUnavailableError);
  });

  it("an empty answer from one catalog can't stand for 'no results' while the other failed", async () => {
    anime.mockRejectedValue(new Error("429 Too Many Requests"));
    tmdb.mockResolvedValue([]); // no TMDB key: answers nothing, by design
    await expect(searchAll(q("frieren"))).rejects.toBeInstanceOf(SearchUnavailableError);
  });

  it("shows what did come back when only one catalog failed", async () => {
    anime.mockResolvedValue([frieren]);
    tmdb.mockRejectedValue(new Error("offline"));
    await expect(searchAll(q("frieren"))).resolves.toEqual([frieren]);
  });

  it("is a genuine 'no results' when every catalog answered with nothing", async () => {
    anime.mockResolvedValue([]);
    tmdb.mockResolvedValue([]);
    await expect(searchAll(q("zzqxv"))).resolves.toEqual([]);
  });
});
