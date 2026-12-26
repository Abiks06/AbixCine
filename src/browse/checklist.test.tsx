import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PersonHit } from "../lib/tmdb";
import type { Media } from "../lib/types";
import list from "./CHECKLIST.md?raw";

/** Nothing of the old Films, Series, Anime and Search is lost: one test for each numbered line of `CHECKLIST.md`. */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const world = vi.hoisted(() => ({
  online: true,
  tmdb: true,
  down: false,
  /** Pages of a list after this one don't answer. */
  lastPage: 99,
  region: "NG",
  search: new Map<string, unknown[]>(),
  people: [] as unknown[],
  downloads: [] as unknown[],
  hot: true,
  /** Until then nothing answers. */
  wait: undefined as Promise<void> | undefined,
}));
const did = vi.hoisted(() => ({ stage: vi.fn(), toast: vi.fn(), person: vi.fn(), page: vi.fn(), search: vi.fn(), leave: vi.fn(), list: vi.fn() }));

const title = (n: number, name: string, over: Partial<Media> = {}): Media => ({ key: `tmdb:movie:${n}`, kind: "movie", title: name, overview: `About ${name}.`, genres: ["Drama"], poster: "/p.jpg", backdrop: "/b.jpg", year: 2020, releaseDate: "2020-01-01", rating: 7.9, ...over });
const some = (from: number, n: number, name: string, over: Partial<Media> = {}) => Array.from({ length: n }, (_, i) => title(from + i, `${name} ${i + 1}x`, over));
const show = { kind: "tv" as const };
const anime = { kind: "anime" as const };
const answer = async <T,>(value: T): Promise<T> => {
  await world.wait;
  if (world.down) throw new Error("no answer");
  return value;
};

vi.mock("../lib/online", () => ({ useOnlineStatus: () => world.online }));
vi.mock("../lib/region", async (real) => ({ ...(await real<object>()), userRegion: () => world.region }));
vi.mock("../lib/toast", () => ({ toast: did.toast }));
vi.mock("../lib/person", () => ({ useOpenPerson: () => did.person }));
vi.mock("../lib/downloads", async (real) => ({ ...(await real<object>()), useDownloadedItems: () => world.downloads }));
vi.mock("../lib/watchlist", async (real) => ({ ...(await real<object>()), toggleList: did.list }));
vi.mock("../lib/account", async (real) => ({ ...(await real<object>()), leaveGuest: did.leave }));
vi.mock("../lib/catalog", async (real) => ({ ...(await real<object>()), getDetail: async (key: string) => ({ ...title(0, "Arrival"), key, cast: [], crew: [], related: some(400, 9, "Alike") }) }));
vi.mock("../lib/tmdb", async (real) => ({
  ...(await real<object>()),
  hasTmdb: () => world.tmdb,
  peekFeed: () => undefined,
  peekHotTmdb: () => undefined,
  peekWatchProviders: () => undefined,
  loadHotTmdb: (kind: string) => answer(world.hot ? some(kind === "tv" ? 200 : 100, 6, "Hot", kind === "tv" ? show : {}).map((media, i) => ({ media, heat: 1 - i / 10, tag: i ? undefined : "In cinemas" })) : []),
  loadFeed: (f: { id: string }) => answer(some(f.id === "top" ? 300 : 500, 8, f.id === "top" ? "Acclaimed" : "Current")),
  loadWatchProviders: () => answer([{ id: 8, name: "Netflix" }, { id: 9, name: "Showmax" }, { id: 10, name: "Emptyflix" }]),
  providerTitles: (_: string, id: number) => answer(id === 10 ? [] : some(id * 100, 6, id === 8 ? "Stream" : "Max")),
  localTitles: () => answer(some(700, 6, "Lagos")),
  tmdbDiscover: async () => [],
  tmdbPerson: async () => null,
  genrePage: (kind: string, genre: number | undefined, sort: string, page: number) => {
    did.page(kind, genre, sort, page);
    if (page > world.lastPage) return Promise.reject(new Error("no answer"));
    return answer(page > 3 ? [] : some((genre ?? 1) * 1000 + { featured: 0, rating: 200, year: 400, title: 600 }[sort]! + page * 30, 20, `${genre ?? "Any"} ${sort} p${page}`));
  },
}));
vi.mock("../lib/anilist", async (real) => ({
  ...(await real<object>()),
  peekAnimeFeed: () => undefined,
  peekHotAnime: () => undefined,
  loadHotAnime: () => answer(world.hot ? some(1100, 6, "Sakuga", anime).map((media, i) => ({ media, heat: 1 - i / 10 })) : []),
  loadAnimeFeed: (f: { id: string }) => answer(some({ season: 1200, popular: 1300, top: 1400, trending: 1500 }[f.id]!, 8, f.id, anime)),
  animeGenrePage: (genre: string | undefined, sort: string, page: number) => answer(page > 2 ? [] : some(1600 + page * 30, 20, `${genre} ${sort} p${page}`, anime)),
  discoverAnime: async () => [],
}));
vi.mock("../lib/search", async (real) => ({
  ...(await real<object>()),
  peekSearch: () => undefined,
  searchAll: (q: string) => {
    did.search(q);
    return answer(world.search.get(q) ?? []);
  },
  searchPeople: async () => world.people,
}));
vi.mock("../stage/StageHost", async (real) => ({ ...(await real<object>()), useStagePage: () => {}, showOnStage: did.stage, prepareForStage: () => {} }));
vi.mock("../home/Preview", async (real) => ({ ...(await real<object>()), Preview: () => null }));
vi.mock("../home/details", async (real) => ({ ...(await real<object>()), wantDetails: () => {} }));

const { NewFilms, NewSeries, NewAnime } = await import("./Section");
const { NewSearch } = await import("./SearchPage");
const { PASSING_MS } = await import("../home/PictureRows");
const { TopBar } = await import("../home/TopBar");
const { clearHistory, rememberQuery, rememberTitle } = await import("../lib/history");
const { getAllProgress, removeProgress, restoreProgress } = await import("../lib/progress");
const { clearDismissed, dismissRecommendation, undismissRecommendation } = await import("../lib/dismissed");
const { genreHref } = await import("../lib/genre");

let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
/** The window shows a title only once they have stopped on it: looking sooner sees the one before. */
const settle = (ms = PASSING_MS + 35) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
function Where() {
  return <p>{useLocation().pathname}</p>;
}
const withBar = (page: JSX.Element) => <><TopBar onOpenPalette={() => {}} />{page}</>;
async function open(address: string) {
  router = createMemoryRouter(
    [
      { path: "/movies", element: withBar(<NewFilms />) },
      { path: "/series", element: withBar(<NewSeries />) },
      { path: "/anime", element: withBar(<NewAnime />) },
      { path: "/search", element: withBar(<NewSearch />) },
      { path: "*", element: <Where /> },
    ],
    { initialEntries: ["/start"] },
  );
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<RouterProvider router={router} />));
  // As a link leads there: a page someone returns to picks up where they were.
  await act(async () => void router.navigate(address));
  await settle();
}
const where = () => decodeURIComponent(router.state.location.pathname) + decodeURIComponent(router.state.location.search);
const tidy = (s: string | null) => (s ?? "").replace(/\s+/g, " ").trim();
const text = (sel: string) => [...document.querySelectorAll(sel)].map((e) => tidy(e.textContent));
const rows = () => [...document.querySelectorAll(".nh-row")].map((r) => r.getAttribute("aria-label")!);
const rowOf = (name: string | RegExp) => [...document.querySelectorAll<HTMLElement>(".nh-row")].find((r) => (typeof name === "string" ? r.getAttribute("aria-label") === name : name.test(r.getAttribute("aria-label")!)));
const cards = (within: ParentNode | undefined = document) => [...within!.querySelectorAll<HTMLElement>(".nh-card")].map((c) => tidy(c.querySelector("b")?.textContent ?? c.textContent));
const button = (name: string | RegExp, within: ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>("button, a")].find((b) => [tidy(b.textContent), b.getAttribute("aria-label") ?? ""].some((t) => (typeof name === "string" ? t === name : name.test(t))));
async function press(name: string | RegExp, within?: ParentNode) {
  const b = button(name, within);
  if (!b) throw new Error(`no button ${name} among: ${text("button, a").join(" / ")}`);
  await act(async () => b.click());
  await settle();
}
const key = async (k: string, on: Element = document.activeElement ?? document.body) => {
  await act(async () => void on.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })));
  await settle();
};
/** Down the rows until this one: only what is near is drawn. */
async function reach(name: string | RegExp) {
  for (let i = 0; i < 16; i++) {
    const on = document.querySelector<HTMLElement>(".nh-row.on")!;
    if (on === rowOf(name)) return on;
    await key("ArrowDown", document.body);
  }
  throw new Error(`no row ${name} among ${rows().join(" / ")}`);
}
const input = () => document.querySelector<HTMLInputElement>('input[aria-label="Search"]')!;
async function type(words: string, wait = 300) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), words);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle(wait);
}
const inWindow = () => document.querySelector(".nh-info")?.getAttribute("aria-label");
const grid = () => document.querySelector<HTMLElement>(".nh-all");

const lines = new Map([...list.matchAll(/^\| (\d+) \| (.+?) \|/gm)].map((m) => [Number(m[1]), m[2]]));
const tested: number[] = [];
const line = (n: number, test: () => Promise<void>) => {
  tested.push(n);
  it(`${n}. ${lines.get(n)}`, test);
};

const DUNE = title(1, "Dune", { year: 2021 });
const DUNE_SHOW = title(2, "Dune: Prophecy", { key: "tmdb:tv:2", kind: "tv" });
const DUNE_ANIME = title(3, "Dune Runner", { key: "anilist:3", kind: "anime", seasonCount: 3 });
const DENIS: PersonHit = { id: 9, name: "Denis Villeneuve", photo: "/d.jpg", department: "Directing", knownFor: ["Dune", "Arrival"], popularity: 9 };
let looked: (entries: { isIntersecting: boolean }[]) => void = () => {};

beforeEach(async () => {
  Object.assign(world, { online: true, tmdb: true, down: false, lastPage: 99, region: "NG", people: [], downloads: [], hot: true, wait: undefined });
  world.search = new Map([["dune", [DUNE, DUNE_SHOW, DUNE_ANIME]]]);
  Object.values(did).forEach((f) => f.mockReset());
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: typeof looked) {
      looked = cb;
    }
    observe() {}
    disconnect() {
      looked = () => {};
    }
  });
  await act(async () => {
    localStorage.clear();
    clearHistory();
    getAllProgress().forEach((e) => removeProgress(e.media.key));
    clearDismissed();
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const watchedArrival = () => act(async () => restoreProgress({ media: title(50, "Arrival"), position: 6000, duration: 6000, finished: true, updatedAt: Date.now() }));

describe("Films, Series and Anime", () => {
  line(1, async () => {
    await open("/movies");
    expect(inWindow()).toBe("Hot 1x");
    expect(did.stage).toHaveBeenCalledWith(expect.objectContaining({ title: "Hot 1x", backdrop: "/b.jpg" }), expect.anything());
    await key("ArrowRight");
    await settle(80);
    expect(inWindow()).toBe("Hot 2x");
  });
  line(2, async () => {
    await open("/movies");
    expect(rows()[0]).toBe("Hot right now");
    expect(text(".nh-row.on .nh-note").slice(0, 2)).toEqual(["Number 1, in cinemas", "Number 2 this week"]);
    await act(async () => root.unmount());
    await open("/anime");
    expect(cards(rowOf("Hot right now"))[0]).toBe("Sakuga 1x");
  });
  line(3, async () => {
    await watchedArrival();
    await open("/movies");
    expect(rows()).toContain("Because you watched Arrival");
    expect(cards(rowOf("Because you watched Arrival"))).toContain("Alike 1x");
    expect(rows()).toContain("Hidden gems");
  });
  line(4, async () => {
    for (const [address, name] of [["/movies", "In cinemas now"], ["/series", "On the air"], ["/anime", "Airing this season"]]) {
      await open(address);
      expect(rows()).toContain(name);
      if (address !== "/anime") await act(async () => root.unmount());
    }
  });
  line(5, async () => {
    await open("/movies");
    expect(cards(await reach("Top rated"))[0]).toBe("Acclaimed 1x");
    await act(async () => root.unmount());
    await open("/anime");
    expect(cards(await reach("Top rated"))[0]).toBe("top 1x");
  });
  line(6, async () => {
    await open("/movies?all");
    expect(button("Order: Popular first")).toBeTruthy();
    expect(did.page).toHaveBeenCalledWith("movie", undefined, "featured", 1);
    await act(async () => root.unmount());
    await open("/anime");
    expect(cards(await reach("All-time popular"))[0]).toBe("popular 1x");
  });
  line(7, async () => {
    await watchedArrival(); // a drama
    await open("/movies");
    expect(rows()).toContain("Drama films");
    await press("Genre: All genres");
    for (const g of ["Sci-Fi", "Thriller", "Crime", "Drama"]) expect(button(new RegExp(`^${g}`), document.querySelector(".nt-list")!)).toBeTruthy();
  });
  line(8, async () => {
    await open("/series");
    await press("Genre: All genres");
    await press("Crime");
    expect(where()).toBe("/series?genre=Crime");
    expect(document.querySelector("h1")!.textContent).toBe("Crime series");
    await press("Genre: Crime");
    await press("All genres");
    expect(where()).toBe("/series");
    expect(rows()).toContain("On the air");
  });
  line(9, async () => {
    await open(genreHref("tmdb:movie:1", "Science Fiction")!);
    expect(where()).toBe("/movies?genre=Sci-Fi");
    expect(rows()).toEqual(["Popular", "New", "Top rated"]);
    expect(cards()[0]).toBe("878 featured p1 1x");
    await act(async () => root.unmount());
    await open("/movies?genre=Nonsense");
    expect(rows()[0]).toBe("Hot right now");
  });
  line(10, async () => {
    await open("/movies");
    await reach("Popular on Netflix");
    await press("Streaming service: Popular on Netflix");
    await press("Showmax");
    expect(cards(rowOf("Popular on Showmax"))[0]).toBe("Max 1x");
    expect(document.querySelector(".nh-row.on")).toBe(rowOf("Popular on Showmax"));
    // One with nothing in it says so, and the first that has something takes its place.
    await press("Streaming service: Popular on Showmax");
    await press("Emptyflix");
    expect(did.toast).toHaveBeenCalledWith("Couldn't find anything on Emptyflix", expect.anything());
    expect(rows()).toContain("Popular on Netflix");
    await press("Streaming service: Popular on Netflix");
    await press("Showmax");
    await act(async () => root.unmount());
    await open("/series");
    expect(rows()).toContain("Popular on Showmax");
  });
  line(11, async () => {
    await open("/movies");
    expect(rows()).toContain("Popular in Nigeria");
    await act(async () => root.unmount());
    world.region = "US";
    await open("/movies");
    expect(rows().filter((r) => r.startsWith("Popular in"))).toEqual([]);
  });
  line(12, async () => {
    await open("/movies");
    await press("All films", document.querySelector(".topbar")!);
    expect(where()).toBe("/movies?all");
    expect(cards(grid()!)).toHaveLength(20);
    await key("Escape");
    expect(where()).toBe("/movies");
    expect(grid()).toBeNull();
    await press("All films", document.querySelector(".nh-end")!);
    expect(grid()).toBeTruthy();
    await press("Close all films");
    await act(async () => void document.querySelector(".nh")!.dispatchEvent(Object.defineProperty(new WheelEvent("wheel", { deltaY: 100, bubbles: true, cancelable: true }), "ctrlKey", { value: true })));
    await settle();
    expect(grid()).toBeTruthy();
  });
  line(13, async () => {
    await open("/movies?all");
    await press("Order: Popular first");
    expect(text(".nt-list button span")).toEqual(["Popular first", "Top rated first", "Newest first", "A to Z"]);
    await press("A to Z");
    expect(cards(grid()!)[0]).toBe("Any title p1 1x");
  });
  line(14, async () => {
    await open("/movies?genre=Horror&sort=rating");
    expect(grid()!.getAttribute("aria-label")).toBe("Horror films");
    expect(cards(grid()!)[0]).toBe("27 rating p1 1x");
    // Back to the first order: still looking at everything.
    await press("Order: Top rated first");
    await press("Popular first");
    expect(cards(grid()!)[0]).toBe("27 featured p1 1x");
    await press("Close all films");
    expect(where()).toBe("/movies?genre=Horror");
  });
  line(15, async () => {
    await open("/movies?all&genre=Horror");
    for (const n of [40, 60]) {
      await act(async () => looked([{ isIntersecting: true }]));
      await settle();
      expect(cards(grid()!)).toHaveLength(n);
    }
    await act(async () => looked([{ isIntersecting: true }]));
    await settle();
    expect(text(".nb-end")).toHaveLength(1);
    await act(async () => root.unmount());
    await open("/anime?all");
    await act(async () => looked([{ isIntersecting: true }]));
    await settle();
    expect(cards(grid()!)).toHaveLength(40);
  });
  line(16, async () => {
    await open("/movies");
    await reach("Top rated");
    await key("ArrowRight");
    const on = inWindow();
    expect(on).toBe("Acclaimed 2x");
    await act(async () => void router.navigate("/title/x"));
    await act(async () => void router.navigate(-1));
    await settle();
    expect(inWindow()).toBe(on);
    await act(async () => root.unmount());

    await open("/movies?all");
    await act(async () => looked([{ isIntersecting: true }]));
    await settle();
    await act(async () => document.querySelectorAll<HTMLElement>(".nh-all .nh-card")[33].click());
    await settle();
    await act(async () => void router.navigate(-1));
    await settle();
    expect(tidy(document.activeElement!.querySelector("b")!.textContent)).toBe("Any featured p2 14x");
  });
  line(17, async () => {
    world.lastPage = 1;
    await open("/movies?all");
    await act(async () => looked([{ isIntersecting: true }]));
    await settle();
    expect(text(".nb-failed p")[0]).toMatch(/^Couldn't load any more/);
    expect(cards(grid()!)).toHaveLength(20);
    world.lastPage = 99;
    await press("Try again");
    expect(cards(grid()!)).toHaveLength(40);
  });
  line(18, async () => {
    world.tmdb = false;
    await open("/movies");
    expect(text(".nh-none h2")[0]).toBe("Sign in for films and series");
    await press("Sign in");
    expect(did.leave).toHaveBeenCalled();
    expect(button("Use a TMDB key")!.getAttribute("href")).toBe("/settings#catalog");
    await press("Browse anime");
    expect(rows()[0]).toBe("Hot right now");
  });
  line(19, async () => {
    world.down = true;
    await open("/movies");
    expect(text(".nh-none h2")[0]).toBe("Couldn't reach the catalog");
    world.down = false;
    await press("Try again");
    expect(rows()[0]).toBe("Hot right now");
    await act(async () => root.unmount());
    world.online = false;
    world.downloads = [{ id: "a", mediaKey: "tmdb:movie:50", canonicalKey: "tmdb:movie:50", title: "Arrival", mediaKind: "movie", isFilm: true, filePath: "C:\\a.mp4", downloadedAt: 1, subtitlePaths: [] }];
    await open("/movies");
    expect(cards()).toEqual(["Arrival"]);
    await act(async () => root.unmount());
    await open("/series");
    expect(text(".nh-none h2")[0]).toBe("You're offline");
  });
  line(20, async () => {
    let answers = () => {};
    world.wait = new Promise((r) => (answers = r));
    await open("/movies");
    expect(document.querySelector('.nh-wait[role="status"]')).toBeTruthy();
    answers();
    await settle();
    expect(document.querySelector(".nh-wait")).toBeNull();
  });
  line(21, async () => {
    const turned = title(300, "Acclaimed 1x");
    dismissRecommendation(turned);
    await open("/movies");
    expect(cards(await reach("Top rated"))[0]).toBe("Acclaimed 2x");
    await settle(80);
    await press("Not interested");
    expect(cards(rowOf("Top rated"))[0]).toBe("Acclaimed 3x");
    const undo = did.toast.mock.calls[0][1].action;
    expect(undo.label).toBe("Undo");
    await act(async () => undo.run());
    expect(cards(rowOf("Top rated"))[0]).toBe("Acclaimed 2x");
    act(() => undismissRecommendation(turned.key));
  });
  line(22, async () => {
    await watchedArrival();
    await open("/movies");
    await press("Genre: All genres");
    expect(text(".nt-list button").slice(0, 3)).toEqual(["All genres", "DramaYour genre", "Action"]);
  });
});

describe("Search", () => {
  line(23, async () => {
    await open("/search");
    expect(document.activeElement).toBe(input());
  });
  line(24, async () => {
    await open("/search");
    await type("dune");
    expect(cards(rowOf("Results for “dune”"))).toEqual(["Dune", "Dune: Prophecy", "Dune Runner"]);
    expect(inWindow()).toBe("Dune");
    expect(did.stage).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Dune" }), expect.anything());
    // Still in the box: what arrives doesn't take the keys away.
    expect(document.activeElement).toBe(input());
  });
  line(25, async () => {
    await open("/search?q=dune");
    expect(input().value).toBe("dune");
    await settle(300);
    expect(inWindow()).toBe("Dune");
    await type("dune 2021");
    expect(where()).toBe("/search?q=dune+2021");
    await act(async () => void router.navigate("/search?q=dune"));
    await settle(300);
    expect(input().value).toBe("dune");
    expect(where()).toBe("/search?q=dune");
  });
  line(26, async () => {
    await open("/search");
    await type("dune");
    await key("Enter", input());
    expect(where()).toBe("/title/tmdb:movie:1");
    await act(async () => root.unmount());
    await open("/search");
    await type("dune", 0);
    await key("Enter", input());
    expect(where()).toBe("/search?q=dune");
    await settle(300);
    expect(where()).toBe("/title/tmdb:movie:1");
  });
  line(27, async () => {
    await open("/search");
    await type("dune");
    await key("ArrowRight", rowOf(/^Results/)!);
    await press("Add to My List");
    expect(did.list).toHaveBeenCalledWith(expect.objectContaining({ title: "Dune" }));
    await press("Play");
    expect(where()).toMatch(/^\/watch\/tmdb:movie:1/);
  });
  line(28, async () => {
    await open("/search");
    await type("dune");
    await key("Escape", input());
    expect(input().value).toBe("");
    expect(where()).toBe("/search");
    await type("dune");
    await press("Clear search");
    expect(input().value).toBe("");
    expect(document.activeElement).toBe(input());
  });
  line(29, async () => {
    world.search.set("arrival", [title(50, "Arrival")]);
    await open("/search");
    await type("dune");
    expect(text(".nb-tab").slice(0, 4)).toEqual(["All 3", "Films 1", "Series 1", "Anime 1"]);
    await press("Series 1");
    expect(cards()).toEqual(["Dune: Prophecy"]);
    await type("arrival");
    expect(button("Series 0")!.hasAttribute("disabled")).toBe(true);
    expect(button("All 1")!.getAttribute("aria-pressed")).toBe("true");
    expect(cards()).toEqual(["Arrival"]);
  });
  line(30, async () => {
    world.people = [DENIS];
    await open("/search");
    await type("dune");
    expect(rows()).toEqual(["Results for “dune”", "People"]);
    await reach("People");
    await settle(80);
    expect(inWindow()).toBe("Denis Villeneuve");
    expect(text(".nh-info p")).toEqual(["Director", "Known for Dune and Arrival"]);
    await press("See their work");
    expect(did.person).toHaveBeenCalledWith(expect.objectContaining({ id: 9, name: "Denis Villeneuve", role: "Director" }));
  });
  line(31, async () => {
    world.people = [DENIS];
    world.search.set("denis villeneuve", [title(60, "Denis: A Portrait")]);
    await open("/search");
    await type("denis villeneuve");
    expect(rows()).toEqual(["People", "Results for “denis villeneuve”"]);
    expect(inWindow()).toBe("Denis Villeneuve");
    await key("Enter", input());
    expect(did.person).toHaveBeenCalledWith(expect.objectContaining({ id: 9 }));
  });
  line(32, async () => {
    world.people = [DENIS];
    await open("/search");
    await type("villeneuve");
    expect(rows()).toEqual(["People"]);
    expect(document.querySelector(".nh-none")).toBeNull();
  });
  line(33, async () => {
    act(() => ["heat", "ran"].forEach(rememberQuery));
    await open("/search");
    expect(text(".nb-chip")).toEqual(["ran", "heat"]);
    await press("Forget ran");
    expect(text(".nb-chip")).toEqual(["heat"]);
    await press("heat");
    expect(input().value).toBe("heat");
    await press("Clear search");
    await press("Clear history");
    expect(text(".nb-chip")).toEqual([]);
  });
  line(34, async () => {
    act(() => rememberTitle(DUNE));
    await open("/search");
    expect(cards(rowOf("Recently opened"))).toEqual(["Dune"]);
  });
  line(35, async () => {
    await open("/search");
    expect(cards(rowOf("Hot right now")).length).toBeGreaterThan(8);
  });
  line(36, async () => {
    world.hot = false;
    await open("/search");
    expect(text(".nb-chip")).toContain("Severance");
    await press("Dune", document.querySelector(".nh-none")!);
    expect(input().value).toBe("Dune");
  });
  line(37, async () => {
    await open("/search");
    await type("zzzz");
    expect(text(".nh-none h2, .nh-none p")).toEqual(["No results for “zzzz”", "Check the spelling, try fewer words, or search the original title."]);
  });
  line(38, async () => {
    await open("/search");
    world.down = true;
    await type("dune");
    expect(text(".nh-none h2")).toEqual(["Couldn't search right now"]);
    world.down = false;
    await press("Try again");
    expect(inWindow()).toBe("Dune");
  });
  line(39, async () => {
    await open("/search");
    await type("dune");
    await act(async () => rowOf(/^Results/)!.querySelectorAll<HTMLElement>(".nh-card")[1].click());
    await act(async () => root.unmount());
    await open("/search");
    expect(text(".nb-chip")).toEqual(["dune"]);
    expect(cards(rowOf("Recently opened"))).toEqual(["Dune: Prophecy"]);
  });
  line(40, async () => {
    await open("/search");
    await type("dune");
    expect(text(".nh-card .nh-note").at(-1)).toBe("All seasons");
  });
});

it("every line of the list has a test", () => {
  expect(lines.size).toBeGreaterThan(30);
  expect(tested).toEqual([...lines.keys()]);
});

describe("Beyond the old pages", () => {
  it("puts all results side by side, and Escape leads back to the same row", async () => {
    await open("/search");
    await type("dune");
    await press("All results", document.querySelector(".nb-tabs")!);
    expect(cards(grid()!)).toEqual(["Dune", "Dune: Prophecy", "Dune Runner"]);
    await key("Escape");
    expect(grid()).toBeNull();
    expect(input().value).toBe("dune");
  });
  it("moves with the arrow keys between the search, the words and the row", async () => {
    await open("/search");
    await type("dune");
    await key("ArrowDown", input());
    expect(tidy(document.activeElement!.textContent)).toBe("Play");
    await key("ArrowDown");
    expect(document.activeElement!.classList.contains("nh-card")).toBe(true);
    await key("ArrowUp");
    await key("ArrowUp");
    expect(document.activeElement).toBe(input());
  });
  it("looks through what is on this PC when there is no internet", async () => {
    world.online = false;
    world.downloads = ["Arrival", "Sicario"].map((t, i) => ({ id: t, mediaKey: `tmdb:movie:${50 + i}`, canonicalKey: `tmdb:movie:${50 + i}`, title: t, mediaKind: "movie", isFilm: true, filePath: `C:\\${t}.mp4`, downloadedAt: 1, subtitlePaths: [] }));
    await open("/search");
    expect(cards()).toHaveLength(2);
    await type("sic");
    expect(cards()).toEqual(["Sicario"]);
    expect(did.search).not.toHaveBeenCalled();
    await type("dune");
    expect(text(".nh-none h2")).toEqual(["“dune” isn't on this PC"]);
  });
  it("keeps no title that was turned away on another page, and none after signing out", async () => {
    await open("/movies");
    await reach("Top rated");
    await key("ArrowRight");
    await act(async () => void router.navigate("/elsewhere"));
    act(() => dismissRecommendation(title(300, "Acclaimed 1x")));
    await act(async () => void router.navigate(-1));
    await settle();
    expect(inWindow()).toBe("Acclaimed 2x");
    expect(cards(rowOf("Top rated"))[0]).toBe("Acclaimed 2x");
    act(() => undismissRecommendation("tmdb:movie:300"));
    expect(cards(rowOf("Top rated"))[0]).toBe("Acclaimed 1x");

    await act(async () => void router.navigate("/elsewhere"));
    world.tmdb = false;
    await act(async () => void router.navigate(-1));
    await settle();
    expect(text(".nh-none h2")).toEqual(["Sign in for films and series"]);
  });
  it("undoes no step because of where the rows were a moment before, and still follows a finger", async () => {
    await open("/movies");
    const box = document.querySelector<HTMLElement>(".nh-rows")!;
    // In here every row is one pixel high.
    const slid = (to: number) => act(async () => {
      box.scrollTop = to;
      box.dispatchEvent(new Event("scroll"));
    });
    await key("ArrowDown", document.body);
    await slid(0);
    await settle(130);
    expect(document.querySelector(".nh-row.on")!.getAttribute("data-r")).toBe("1");

    await act(async () => void box.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true })));
    await slid(2);
    await settle(130);
    expect(document.querySelector(".nh-row.on")!.getAttribute("data-r")).toBe("2");
    // The keys again, straight after the finger.
    await act(async () => void box.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true })));
    await slid(2);
    await key("ArrowDown", document.body);
    await settle(130);
    expect(document.querySelector(".nh-row.on")!.getAttribute("data-r")).toBe("3");
  });
  it("replaces nothing on screen when more arrives, and shows the top rows together", async () => {
    let answers = () => {};
    world.wait = new Promise((ok) => (answers = ok));
    await open("/movies");
    expect(cards()).toEqual([]);
    expect(document.querySelector(".nh-wait")).toBeTruthy();
    await act(async () => answers());
    await settle();
    const first = rows().slice(0, 2);
    const shown = first.map((n) => cards(rowOf(n)));
    expect(first[0]).toBe("Hot right now");
    // Their history changes what is suggested; what they are looking at stays.
    await watchedArrival();
    await settle(80);
    expect(rows().slice(0, 2)).toEqual(first);
    first.forEach((n, i) => expect(cards(rowOf(n)).slice(0, shown[i].length)).toEqual(shown[i]));
  });
  it("keeps the title they chose while the mouse is on its way to Play", async () => {
    await open("/movies");
    await key("ArrowRight");
    await key("ArrowRight");
    const card = (i: number) => document.querySelector(`.nh-row.on [data-i="${i}"]`)!;
    document.querySelector(".nh-info .nh-acts")!.getBoundingClientRect = () => new DOMRect(50, 400, 300, 56);
    let n = 0;
    const move = (i: number, x: number, y: number) => act(async () => void card(i).dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse", bubbles: true, clientX: x, clientY: y, screenX: x, screenY: ++n })));
    await move(2, 700, 700);
    // Up and to the left, over the title before it, and a stop there.
    await move(1, 540, 610);
    await settle(330);
    await settle();
    expect(inWindow()).toBe("Hot 3x");
    // Straight along the row, it is that title they want.
    await move(2, 700, 700);
    await move(1, 500, 705);
    await settle(330);
    await settle();
    expect(inWindow()).toBe("Hot 2x");
  });
  it("can be left with the keys when nothing could be loaded", async () => {
    world.down = true;
    await open("/movies");
    await key("ArrowDown", document.body);
    expect(tidy(document.activeElement!.textContent)).toBe("Try again");
  });
});
