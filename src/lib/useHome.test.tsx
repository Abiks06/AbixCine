import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Media } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const film = (id: number, title: string, extra: Partial<Media> = {}): Media => ({
  key: `tmdb:movie:${id}`, kind: "movie", title, overview: "", genres: ["Drama"], poster: "/p.jpg", backdrop: "/b.jpg", year: 2024, releaseDate: "2024-01-01", rating: 7.9, ...extra,
});
const range = (from: number, n: number, name: string) => Array.from({ length: n }, (_, i) => film(from + i, `${name} ${i + 1}x`));

const world = vi.hoisted(() => ({ online: true, down: false, items: [] as unknown[] }));

vi.mock("./online", () => ({ useOnlineStatus: () => world.online }));
vi.mock("./downloads", async (real) => ({ ...(await real<typeof import("./downloads")>()), useDownloadedItems: () => world.items }));
vi.mock("./tmdb", async (real) => ({
  ...(await real<typeof import("./tmdb")>()),
  hasTmdb: () => true,
  peekFeed: () => undefined,
  peekHotTmdb: () => undefined,
  loadFeed: async (f: { id: string }) => {
    if (world.down) throw new Error("no network");
    return f.id === "new-movies" ? range(100, 6, "Fresh") : f.id === "top-movies" ? range(300, 8, "Acclaimed") : [];
  },
  loadHotTmdb: async (kind: string) => {
    if (world.down) throw new Error("no network");
    return kind === "movie" ? range(200, 8, "Hot").map((media, i) => ({ media, heat: 1 - i / 10 })) : [];
  },
  tmdbDiscover: async () => [],
  tmdbPerson: async () => null,
}));
vi.mock("./anilist", async (real) => ({
  ...(await real<typeof import("./anilist")>()),
  peekAnimeFeed: () => undefined,
  peekHotAnime: () => undefined,
  loadAnimeFeed: async () => [],
  loadHotAnime: async () => [],
  discoverAnime: async () => [],
}));
vi.mock("./catalog", async (real) => ({
  ...(await real<typeof import("./catalog")>()),
  getDetail: async (key: string) => ({ ...film(Number(key.split(":")[2]), "Arrival"), cast: [], crew: [], related: range(400, 14, "Alike") }),
}));

let root: Root;
let seen: ReturnType<typeof import("./useHome").useHomeRows>;

async function open() {
  const { useHomeRows } = await import("./useHome");
  let first: typeof seen | undefined;
  function Probe() {
    seen = useHomeRows();
    first ??= seen;
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  await act(() => new Promise((r) => setTimeout(r, 80)));
  return first;
}
const ids = () => seen.rows.map((r) => r.id);

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
  Object.assign(world, { online: true, down: false, items: [] });
});
afterEach(() => act(() => root.unmount()));

const watched = (entry: object) => localStorage.setItem("abx.progress.v1", JSON.stringify({ "tmdb:movie:1": { media: film(1, "Arrival"), updatedAt: Date.now(), ...entry } }));

describe("the new Home's rows, from the shared source", () => {
  it("wait for the lists, then give someone new what is new and hot", async () => {
    const first = await open();
    expect(first).toMatchObject({ rows: [], loading: true });
    expect(ids()).toEqual(["new", "hot"]);
    // "See all" gets everything that was loaded for them, what they show first.
    expect(seen.all.length).toBeGreaterThan(seen.rows.flatMap((r) => r.items).length);
    expect(seen.all[0].key).toBe(seen.rows[0].items[0].media.key);
    expect(seen.loading).toBe(false);
  });

  it("build on what someone has watched", async () => {
    watched({ position: 0, duration: 7000, finished: true });
    await open();
    expect(ids().slice(0, 3)).toEqual(["next", "new", "because"]);
    expect(seen.rows.find((r) => r.id === "because")?.title).toBe("Because you watched Arrival");
    const shown = seen.rows.flatMap((r) => r.items.map((i) => i.media.key));
    expect(new Set(shown).size).toBe(shown.length);
    expect(shown).not.toContain("tmdb:movie:1");
  });

  it("still offer what someone started when the catalogues can't be reached", async () => {
    world.down = true;
    watched({ position: 900, duration: 7000 });
    await open();
    expect(ids()).toContain("next");
    expect(seen.rows[0].items[0]).toMatchObject({ media: { title: "Arrival" }, entry: { position: 900 } });
    expect(seen.loading).toBe(false);
  });

  it("offline, start with what is on this PC, then show what is already known, and never say they are loading", async () => {
    world.online = false;
    world.down = true;
    await open();
    expect(seen).toMatchObject({ rows: [], all: [], loading: false });
    await act(() => root.unmount());
    vi.resetModules();
    world.down = false;
    watched({ position: 900, duration: 7000 });
    await open();
    expect(ids()).toContain("new");
    // What they started can't play.
    expect(ids()).not.toContain("next");
    await act(() => root.unmount());
    vi.resetModules();
    world.items = [{ id: "1", mediaKey: "tmdb:movie:1", canonicalKey: "tmdb:movie:1", title: "Arrival", mediaKind: "movie", isFilm: true, downloadedAt: 1, filePath: "a.mp4", subtitlePaths: [], fileSize: 1 }];
    await open();
    expect(ids()[0]).toBe("next");
    expect(seen.rows[0].items).toMatchObject([{ media: { title: "Arrival" }, entry: { position: 900 } }]);
  });
});
