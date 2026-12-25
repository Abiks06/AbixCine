import { beforeEach, expect, it, vi } from "vitest";
import type { Media } from "../lib/types";

const film = (n: number, over: Partial<Media> = {}): Media => ({ key: `tmdb:movie:${n}`, kind: "movie", title: `Film ${n}`, overview: "", genres: [], year: 2000, poster: `/${n}.jpg`, ...over });
const calls: string[] = [];
let down = false;
const list = (id: string, from: number) => {
  calls.push(id);
  if (down) throw new Error("offline");
  return [film(from), film(from + 1), film(from + 1000, { poster: undefined })];
};
vi.mock("../lib/tmdb", async (real) => ({
  ...(await real<typeof import("../lib/tmdb")>()),
  hasTmdb: () => true,
  loadFeed: async (f: { id: string }) => list(f.id, calls.length * 10),
  genrePage: async (kind: string, id: number) => list(`${kind}:${id}`, calls.length * 10),
}));
vi.mock("../lib/anilist", async (real) => ({ ...(await real<typeof import("../lib/anilist")>()), loadAnimeFeed: async (f: { id: string }) => list(f.id, calls.length * 10) }));

beforeEach(() => {
  calls.length = 0;
  down = false;
  vi.resetModules();
  vi.stubGlobal("requestIdleCallback", (fn: () => void) => setTimeout(fn));
});

it("puts their own titles first, each once, without what they turned away", async () => {
  const { everything } = await import("./everything");
  const anime = film(9, { key: "anilist:9", kind: "movie", title: "Film 2" });
  const got = everything([film(1), film(2), film(1)], [anime, film(3), film(4)], new Set(["tmdb:movie:3"]));
  expect(got.map((m) => m.key)).toEqual(["tmdb:movie:1", "tmdb:movie:2", "tmdb:movie:4"]);
});

it("fetches lists one by one, only until there is enough, and only once", async () => {
  const { gatherMore, moreTitles } = await import("./everything");
  await gatherMore((extra) => extra.length >= 6);
  expect(calls).toHaveLength(3);
  expect(moreTitles()).toHaveLength(6);
  expect(moreTitles().every((m) => m.poster)).toBe(true);
  await gatherMore(() => false);
  expect(calls).toHaveLength(3);
});

it("tries again later when nothing answered", async () => {
  const { gatherMore, moreTitles } = await import("./everything");
  down = true;
  await gatherMore(() => false);
  expect(moreTitles()).toEqual([]);
  down = false;
  await gatherMore((extra) => extra.length >= 2);
  expect(moreTitles()).toHaveLength(2);
});
