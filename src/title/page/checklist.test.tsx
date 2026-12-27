import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadedEntry, DownloadJob } from "../../lib/downloads";
import type { ProgressEntry } from "../../lib/progress";
import type { Episode, Media, MediaDetail } from "../../lib/types";
import list from "../CHECKLIST.md?raw";

/** Nothing of the old title page is lost: one test for each numbered line of `../CHECKLIST.md`. */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const NOW = new Date("2026-12-25T12:00:00Z");

const world = vi.hoisted(() => ({
  desktop: true,
  tmdb: true,
  detail: null as unknown,
  fails: null as Error | null,
  episodes: {} as Record<number, unknown[]>,
  airing: {} as Record<string, unknown>,
  batch: null as unknown,
  saga: null as unknown,
}));
const did = vi.hoisted(() => ({
  queue: vi.fn(), cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(), refresh: vi.fn(), review: vi.fn(), toast: vi.fn(), person: vi.fn(), detail: vi.fn(), list: vi.fn(), stage: vi.fn(), light: vi.fn(), servers: vi.fn(), external: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", async (real) => ({ ...(await real<object>()), isTauri: () => world.desktop }));
vi.mock("../../lib/catalog", async (real) => ({
  ...(await real<typeof import("../../lib/catalog")>()),
  getDetail: async (key: string) => {
    did.detail(key);
    if (world.fails) throw world.fails;
    return world.detail instanceof Function ? world.detail() : world.detail;
  },
  getSeasonEpisodes: async (_: unknown, season?: number) => world.episodes[season ?? 1] ?? [],
}));
vi.mock("../../lib/downloads", async (real) => ({ ...(await real<typeof import("../../lib/downloads")>()), refreshDownloads: did.refresh, cancelAllDownloads: did.cancel, pauseAllDownloads: did.pause, resumeAllDownloads: did.resume }));
vi.mock("../../lib/batchDownload", async (real) => ({ ...(await real<typeof import("../../lib/batchDownload")>()), useBatchDownloads: () => world.batch, queueSeasonDownloads: did.queue }));
vi.mock("../../lib/airing", async (real) => ({ ...(await real<typeof import("../../lib/airing")>()), useAiringRadar: () => ({ airingMap: world.airing, nowMs: NOW.getTime() }) }));
vi.mock("../../lib/tmdb", async (real) => ({ ...(await real<typeof import("../../lib/tmdb")>()), hasTmdb: () => world.tmdb, tmdbCollection: async () => world.saga }));
vi.mock("../../lib/useHotRank", () => ({ useHotRank: () => ({ rank: 3, label: "#3 in Films this week" }) }));
vi.mock("../../lib/toast", () => ({ toast: did.toast }));
vi.mock("../../lib/person", () => ({ useOpenPerson: () => did.person }));
vi.mock("../../lib/external", () => ({ openExternal: did.external }));
vi.mock("../../lib/watchlist", async (real) => ({ ...(await real<typeof import("../../lib/watchlist")>()), toggleList: did.list }));
vi.mock("../../lib/light", async (real) => ({ ...(await real<typeof import("../../lib/light")>()), setStageLight: did.light }));
vi.mock("../../stage/StageHost", async (real) => ({ ...(await real<typeof import("../../stage/StageHost")>()), useStagePage: () => {}, useCloser: () => {}, useClearPicture: () => {}, showOnStage: did.stage, prepareForStage: () => {} }));
vi.mock("../../home/details", async (real) => ({ ...(await real<typeof import("../../home/details")>()), wantDetails: () => {} }));
vi.mock("../../components/DownloadQualityModal", () => ({ openQualityReviewModal: did.review }));
// Parts with a life of their own say only what they were given.
vi.mock("../../home/Preview", async (real) => ({ ...(await real<typeof import("../../home/Preview")>()), Preview: ({ id }: { id?: string }) => <i data-part="preview">{id}</i> }));
vi.mock("../../components/CollectionPicker", () => ({ CollectionPicker: ({ media }: { media: Media }) => <i data-part="collect">{media.key}</i> }));
vi.mock("../../components/RateButtons", () => ({ RateButtons: ({ media }: { media: Media }) => <i data-part="rate">{media.key}</i> }));
vi.mock("../../components/TrailerModal", () => ({ TrailerModal: ({ id }: { id: string }) => <i data-part="trailer">{id}</i> }));
vi.mock("../../components/SmartOfflinePill", () => ({ SmartOfflinePill: ({ canonicalKey }: { canonicalKey: string }) => <i data-part="smart-offline">{canonicalKey}</i> }));
vi.mock("../../components/DownloadMenu", () => ({ DownloadMenu: ({ req }: { req: { media: Media; season?: number; episode?: number; audio?: string } }) => <i data-part="download">{[req.media.key, req.season, req.episode, req.audio].join("|")}</i> }));
vi.mock("../../components/SmartSource", () => ({
  SmartSource: ({ onPlay }: { onPlay: (s?: string) => void }) => {
    did.servers();
    return <button onClick={() => onPlay("vix")}>Vix</button>;
  },
}));
vi.mock("../../components/DownloadControl", () => ({
  DownloadPrefsPill: () => <i data-part="prefs" />,
  EpisodeDownloadControl: (p: { ep: Episode; entry?: DownloadedEntry; job?: DownloadJob; onPlayOffline: () => void }) => (
    <button data-part="ep-dl" onClick={p.onPlayOffline}>{[p.ep.number, p.entry && "saved", p.job?.status].filter(Boolean).join(" ")}</button>
  ),
}));

const { NewTitle } = await import("./TitlePage");
const { Back } = await import("../../home/TopBar");
const { __setDownloadsStateForTest } = await import("../../lib/downloads");
const { getAllProgress, removeProgress, restoreProgress } = await import("../../lib/progress");

const FILM = "tmdb:movie:7";
const SHOW = "tmdb:tv:9";
const ANIME = "anilist:21";
const YT = "abcdefghijk";
const base = { overview: "What it is about.", genres: ["Drama"], poster: "/p.jpg", backdrop: "/b.jpg", cast: [], crew: [], related: [] };
const film = (over: Partial<MediaDetail> = {}): MediaDetail => ({ ...base, key: FILM, kind: "movie", title: "Glass Orchard", year: 2020, releaseDate: "2020-01-01", digitalReleaseDate: "2020-02-01", runtime: 120, status: "Released", rating: 7.94, voteCount: 1840, ...over });
const season = (number: number, episodeCount: number) => ({ number, name: number ? `Season ${number}` : "Specials", episodeCount, status: (number ? "aired" : "special") as "aired" | "special" });
const show = (over: Partial<MediaDetail> = {}): MediaDetail => ({ ...base, key: SHOW, kind: "tv", title: "The Long Signal", year: 2020, releaseDate: "2020-01-01", status: "Ended", runtime: 48, seasons: [season(1, 8), season(2, 6)], initialSeason: 1, ...over });
const eps = (s: number, n: number, over: (i: number) => Partial<Episode> = () => ({})): Episode[] => Array.from({ length: n }, (_, i) => ({ season: s, number: i + 1, title: `S${s} Part ${i + 1}`, overview: `About ${i + 1}.`, airDate: "2020-01-01", still: `/s${i}.jpg`, runtime: 48, ...over(i + 1) }));
const other = (n: number, over: Partial<Media> = {}): Media => ({ key: `tmdb:movie:${n}`, kind: "movie", title: `Orchard ${n}`, overview: "", genres: [], year: 2000 + n, ...over });
const job = (episode: number, status: string, over: Partial<DownloadJob> = {}) => ({ id: `j${episode}`, root: "C:\\Films", mediaKey: SHOW, canonicalKey: SHOW, title: "The Long Signal", mediaKind: "tv", isFilm: false, season: 1, episode, providerId: "x", providerName: "X", url: "", kind: "hls", status, bytesDownloaded: 1, speedBps: 0, percent: 40, createdAt: 1, updatedAt: 1, ...over }) as DownloadJob;
const file = (episode: number) => ({ id: `f${episode}`, mediaKey: SHOW, canonicalKey: SHOW, title: "The Long Signal", mediaKind: "tv", isFilm: false, season: 1, episode, providerId: "x", providerName: "X", filePath: `C:\\Films\\${episode}.mp4`, fileSize: 1, subtitlePaths: [], quality: 1080, qualityVerified: true, downloadedAt: 1 }) as DownloadedEntry;
const downloads = (jobs: DownloadJob[], items: DownloadedEntry[] = []) => act(async () => __setDownloadsStateForTest({ root: "C:\\Films", jobs, items }));

let root: Root;
let where = "";
let sent: unknown;
function Where() {
  const l = useLocation();
  where = l.pathname + l.search;
  sent = l.state;
  return null;
}
const settle = (ms = 20) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
async function open(key: string, detail: unknown = world.detail, query = "", state?: unknown) {
  world.detail = detail;
  const router = createMemoryRouter([{ path: "/title/:key", element: <><Back /><NewTitle /></> }, { path: "*", element: <Where /> }], { initialEntries: [{ pathname: `/title/${encodeURIComponent(key)}`, search: query, state }] });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(<RouterProvider router={router} />));
  await settle();
}
const watched = (entry: Partial<ProgressEntry>, media: Media = show()) => act(async () => restoreProgress({ media, position: 0, duration: 2880, updatedAt: 1, ...entry }));
const text = (sel: string) => [...document.querySelectorAll(sel)].map((e) => e.textContent!.replace(/\s+/g, " ").trim());
const one = (sel: string) => text(sel)[0];
const button = (name: string | RegExp, within: ParentNode = document) => [...within.querySelectorAll<HTMLElement>("button, a")].find((b) => [b.textContent!.replace(/\s+/g, " ").trim(), b.getAttribute("aria-label") ?? ""].some((t) => (typeof name === "string" ? t === name : name.test(t))));
const press = async (name: string | RegExp, within?: ParentNode) => {
  const b = button(name, within);
  if (!b) throw new Error(`no button ${name} among: ${text("button, a").join(" / ")}`);
  await act(async () => b.click());
};
const more = () => press("Details");
const sheet = () => one(".nd");
const facts = () => text(".nh-facts > *");
const row = (name: string) => document.querySelector<HTMLElement>(`.nh-row[aria-label^="${name}"]`)!;
const watch = (key: string, query = "") => `/watch/${encodeURIComponent(key)}${query}`;

/** The numbered lines of the list, and the ones that have a test here. */
const lines = new Map([...list.matchAll(/^\| (\d+) \| (.+?) \|/gm)].map((m) => [Number(m[1]), m[2]]));
const tested: number[] = [];
const line = (n: number, test: () => Promise<void>) => {
  tested.push(n);
  it(`${n}. ${lines.get(n)}`, test);
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  Object.assign(world, { desktop: true, tmdb: true, detail: film(), fails: null, episodes: { 1: eps(1, 8), 2: eps(2, 6) }, airing: {}, batch: { active: false, total: 0, queued: 0, failed: 0, pendingKeys: new Set(), seasons: {} }, saga: null });
  Object.values(did).forEach((f) => f.mockReset());
  await act(async () => {
    localStorage.clear();
    getAllProgress().forEach((e) => removeProgress(e.media.key));
  });
  await downloads([]);
  where = "";
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("What it is", () => {
  line(1, async () => {
    await open(FILM);
    expect(did.stage).toHaveBeenCalledWith(expect.objectContaining({ key: FILM, backdrop: "/b.jpg" }));
    await settle(850);
    expect(did.light).toHaveBeenCalledWith(expect.objectContaining({ key: FILM }));
  });
  line(2, async () => {
    await open(FILM);
    expect(one("h1.nh-name")).toBe("Glass Orchard");
    await act(async () => root.unmount());
    await open(FILM, film({ logo: "data:image/gif;base64,R0lGODlhAQABAAAAACw=" }));
    expect(one("h1.sr")).toBe("Glass Orchard");
    expect(document.querySelector(".nh-title > .nh-name")).toBeNull();
  });
  line(3, async () => {
    await open(FILM, film({ certification: "15" }));
    expect(facts().slice(0, 4)).toEqual(["2020", "2h 0m", "★ 7.9", "15"]);
    await act(async () => root.unmount());
    await open(SHOW, show());
    expect(facts()).toEqual(expect.arrayContaining(["2020", "2 seasons", "48 min episodes"]));
  });
  line(4, async () => {
    await open(FILM);
    expect(facts().find((f) => f.startsWith("Ends"))).toMatch(/^Ends at \d\d:\d\d$/);
  });
  line(5, async () => {
    await open(FILM);
    expect(facts()).toContain("#3 in Films this week");
    await more();
    expect(text(".nd header span")).toContain("#3 in Films this week"); // for windows too short to show it all at once
    expect(one(".nd-figures")).toMatch(/^2h 0mEnds at \d\d:\d\d/);
  });
  line(6, async () => {
    const overview = "A long story. ".repeat(40).trim();
    await open(FILM, film({ overview }));
    expect(one(".nh-plot")).toBe(overview); // cut to three lines by its style
    await more();
    expect(text(".nd p")).toContain(overview);
  });
  line(7, async () => {
    await open(FILM, film({ tagline: "Look closer.", originalTitle: "Obstgarten", seasonLabel: "Winter 2020" }));
    await more();
    expect(text(".nd-plot p")).toEqual(["Look closer.", "What it is about."]);
    expect(text(".nd header span")).toContain("Film, 2020");
    expect(text(".nd-figures p")).toContain("7.9out of 10, 1,840 votes");
    expect(text(".nd-facts > div")).toEqual(expect.arrayContaining(["Original titleObstgarten", "SeasonWinter 2020", "StatusReleased"]));
    expect(text(".nd-from")[0]).toMatch(/^Data from TMDB/);
  });
  line(8, async () => {
    await open(FILM);
    await more();
    expect(button("Drama")!.getAttribute("href")).toMatch(/genre=/);
  });
  line(9, async () => {
    await open(FILM, film({ releaseDate: "2027-03-01", digitalReleaseDate: undefined, status: "Planned" }));
    expect(facts()[0]).toMatch(/^Out .*2027/);
    expect(button("Play")).toBeUndefined();
  });
  line(10, async () => {
    await open(FILM, film({ releaseDate: "2026-12-10", theatricalReleaseDate: "2026-12-10", digitalReleaseDate: undefined }));
    expect(facts()[0]).toBe("In cinemas now, no streaming date yet");
    await act(async () => root.unmount());
    await open(FILM, film({ releaseDate: "2026-12-10", theatricalReleaseDate: "2026-12-10", digitalReleaseDate: "2027-02-01" }));
    expect(facts()[0]).toMatch(/^In cinemas now, streaming from .*2027/);
  });
  line(11, async () => {
    const running = show({ status: "Returning Series", seasons: [season(1, 7)], nextAiring: { episode: 8, season: 1, at: Date.parse("2026-12-28T20:00:00Z") / 1000 } as never });
    await open(SHOW, running);
    expect(facts()[0]).toBe("Episode 8 on Monday");
    await act(async () => root.unmount());
    await watched({ season: 1, episode: 7, position: 2880, caughtUp: true, episodes: { "s1:e7": { season: 1, episode: 7, position: 2880, duration: 2880, updatedAt: 1, completed: true } } });
    await open(SHOW, running);
    expect(facts()[0]).toBe("You're up to date. Episode 8 on Monday");
    await act(async () => root.unmount());
    world.airing = { [SHOW]: { lastEpisode: { season: 1, episode: 8 }, ongoing: true, fetchedAt: 1 } };
    await open(SHOW, show({ status: "Returning Series", seasons: [season(1, 8)] }));
    expect(facts()[0]).toBe("New episode");
  });
  line(12, async () => {
    // Without a backdrop the picture has only the poster to fill the window with.
    await open(FILM, film({ backdrop: undefined }));
    expect(did.stage).toHaveBeenCalledWith(expect.objectContaining({ poster: "/p.jpg", backdrop: undefined }));
  });
});

describe("What can be done with it", () => {
  const seen = (e: number, over: Partial<ProgressEntry>) => watched({ season: 1, episode: e, position: 2880, episodes: { [`s1:e${e}`]: { season: 1, episode: e, position: 2880, duration: 2880, updatedAt: 1, completed: true } }, ...over });

  line(13, async () => {
    await open(FILM);
    await press("Play");
    expect([where, sent]).toEqual([watch(FILM), { from: "app" }]);
    await act(async () => root.unmount());
    await watched({ season: 1, episode: 4, position: 900 });
    await open(SHOW, show());
    await press("Resume episode 4");
    expect(where).toBe(watch(SHOW, "?s=1&e=4"));
    await act(async () => root.unmount());
    await seen(7, { caughtUp: true });
    await open(SHOW, show({ status: "Returning Series", seasons: [season(1, 7)] }));
    expect(button("Watch the latest again")).toBeTruthy();
    await act(async () => root.unmount());
    world.airing = { [SHOW]: { lastEpisode: { season: 1, episode: 8 }, ongoing: true, fetchedAt: 1 } };
    await open(SHOW, show({ status: "Returning Series", seasons: [season(1, 8)] }));
    expect(button("Play new episode 8")).toBeTruthy();
  });
  line(14, async () => {
    await watched({ position: 1800, duration: 7200 }, film());
    await open(FILM);
    expect(facts()[0]).toBe("1h 30m left");
    expect(document.querySelector<HTMLElement>(".nh-play .nt-part > i")!.style.transform).toBe("scaleX(0.25)");
  });
  line(15, async () => {
    await open(FILM);
    await press("Add to My List");
    expect(did.list).toHaveBeenCalledWith(expect.objectContaining({ key: FILM }));
  });
  line(16, async () => {
    await open(SHOW, show());
    expect(document.querySelector(".nh-acts .sd")).toBeNull();
    await act(async () => root.unmount());
    await open(ANIME, show({ key: ANIME, kind: "anime", seasons: [season(1, 8)] }));
    await press(/dub/i, document.querySelector(".nh-acts")!);
    await settle(230);
    await press("Play episode 1");
    expect(where).toBe(watch(ANIME, "?s=1&e=1&a=dub"));
  });
  line(17, async () => {
    await open(FILM);
    await press("Back");
    expect(where).toBe("/");
  });
  line(18, async () => {
    await open(FILM);
    await more();
    expect(one("[data-part=download]")).toBe(`${FILM}|||`);
  });
  line(19, async () => {
    await open(FILM);
    await more();
    expect(did.servers).not.toHaveBeenCalled();
    await press("Quality and servers");
    await press("Vix");
    expect(where).toBe(watch(FILM, "?srv=vix"));
  });
  line(20, async () => {
    await open(FILM, film({ releaseDate: "2027-03-01", digitalReleaseDate: undefined, status: "Planned" }));
    await more();
    await press("Quality and servers");
    expect(sheet()).toMatch(/It comes out on .*2027\. Servers appear once it does\./);
    await act(async () => root.unmount());
    await open(FILM, film({ releaseDate: "2026-12-10", theatricalReleaseDate: "2026-12-10", digitalReleaseDate: undefined }));
    await more();
    await press("Quality and servers");
    expect(sheet()).toContain("It is still in cinemas.");
    await press("Look anyway");
    expect(button("Vix")).toBeTruthy();
  });
  line(21, async () => {
    await open(FILM, film({ trailerYouTubeId: YT }));
    expect(one("[data-part=preview]")).toBe(YT);
    await more();
    expect(one("[data-part=preview]")).toBe(""); // nothing plays behind it
    await press("Trailer");
    expect(one("[data-part=trailer]")).toBe(YT);
  });
  line(22, async () => {
    await open(FILM);
    await more();
    expect(one("[data-part=rate]")).toBe(FILM);
    await act(async () => root.unmount());
    await open(FILM, film({ releaseDate: "2027-03-01", digitalReleaseDate: undefined, status: "Planned" }));
    await more();
    expect(document.querySelector("[data-part=rate]")).toBeNull();
  });
  line(23, async () => {
    await open(FILM);
    await more();
    expect(one("[data-part=collect]")).toBe(FILM);
  });
});

describe("Episodes", () => {
  const cards = (sel = "") => text(`.ne-card ${sel}`);
  const seen = (...n: number[]) => Object.fromEntries(n.map((e) => [`s1:e${e}`, { season: 1, episode: e, position: 2880, duration: 2880, updatedAt: 1, completed: true }]));
  beforeEach(() => void (world.detail = show()));

  line(24, async () => {
    const parts = [{ key: SHOW, startEpisode: 1, episodeCount: 4 }, { key: "x", startEpisode: 5, episodeCount: 4 }] as never;
    await open(SHOW, show({ seasons: [{ ...season(1, 8), year: 2020, cours: parts }, season(2, 6)], specials: [season(0, 2)], upcomingSeasons: [{ ...season(3, 0), status: "upcoming" }] }));
    await press("Season: Season 1");
    expect(text(".nt-list button")).toEqual(["Season 12020, 8 episodes, 2 parts", "Season 26 episodes", "Specials2 specials", "Season 3not out yet"]);
    expect((button(/^Season 3/) as HTMLButtonElement).disabled).toBe(true);
    await press(/^Season 26/);
    await settle();
    expect(document.querySelector(".nt-list")).toBeNull();
    expect(cards("b")[0]).toBe("1. S2 Part 1");
  });
  line(25, async () => {
    await open(SHOW);
    expect([cards("b")[1], cards(".nh-note")[1], cards(".ne-about")[1]]).toEqual(["2. S1 Part 2", "48 min", "About 2."]);
    expect(document.querySelectorAll(".ne-card img")[1].getAttribute("src")).toBe("/s1.jpg");
    await press("Play episode 2, S1 Part 2, 48 min");
    expect(where).toBe(watch(SHOW, "?s=1&e=2"));
  });
  line(26, async () => {
    await watched({ season: 1, episode: 3, position: 720, episodes: { ...seen(1, 2), "s1:e3": { season: 1, episode: 3, position: 720, duration: 2880, updatedAt: 2 } } });
    await open(SHOW);
    expect(cards(".nh-note").slice(0, 3)).toEqual(["Watched, 48 min", "Watched, 48 min", "36 min left"]);
    expect(document.querySelector<HTMLElement>(".ne-card.current .nh-bar i")!.style.transform).toBe("scaleX(0.25)");
    await act(async () => root.unmount());
    await watched({ season: 1, episode: 4, position: 0, upNext: true, episodes: seen(1, 2, 3) });
    await open(SHOW);
    expect(one(".ne-card.current .nh-note")).toBe("Up next, 48 min");
  });
  line(27, async () => {
    await watched({ season: 1, episode: 1, position: 60 });
    await open(SHOW);
    await press("Mark episode 2 watched");
    expect(cards(".nh-note")[1]).toBe("Watched, 48 min");
    expect(did.toast).toHaveBeenLastCalledWith("S1·E2 marked watched", expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }));
    await press("Mark episode 2 unwatched");
    expect(cards(".nh-note")[1]).toBe("48 min");
  });
  it("undoes the first mark on a show that was never started", async () => {
    await open(SHOW);
    await press("Mark episode 2 watched");
    expect(cards(".nh-note")[1]).toBe("Watched, 48 min");
    await act(async () => did.toast.mock.lastCall![1].action.run());
    expect(cards(".nh-note")[1]).toBe("48 min");
    expect(localStorage.getItem("abx.progress.v1") ?? "{}").not.toContain("s1:e2");
  });
  line(28, async () => {
    await downloads([job(2, "downloading")], [file(1)]);
    await open(SHOW);
    expect(text("[data-part=ep-dl]").slice(0, 3)).toEqual(["1 saved", "2 downloading", "3"]);
    expect(button(/^Play episode 1, .*on this PC$/)).toBeTruthy();
    expect(one(".ne-card[data-i='1'] .nh-marks")).toBe("40%");
    await press("1 saved");
    expect([where, sent]).toEqual([watch(SHOW, "?s=1&e=1&srv=downloads"), { from: "app", offline: true, quick: true }]);
  });
  line(29, async () => {
    world.episodes = { 1: eps(1, 4, (i) => (i === 4 ? { airDate: "2026-12-28" } : {})) };
    await open(SHOW, show({ status: "Returning Series", seasons: [season(1, 3)] }));
    expect(cards(".nh-note")[3]).toMatch(/^Airs .*28/);
    expect(document.querySelector(".ne-card[data-i='3'] .ne-acts")).toBeNull();
    await press(/^Look for episode 4/);
    expect(where).toBe(watch(SHOW, "?s=1&e=4"));
  });
  line(30, async () => {
    world.episodes = { 1: eps(1, 3) };
    await open(SHOW, show({ status: "Returning Series", seasons: [season(1, 3)], nextAiring: { episode: 4, season: 1, at: Date.parse("2026-12-26T20:00:00Z") / 1000 } as never }));
    expect(cards().at(-1)).toBe("Episode 4Coming nextOut tomorrow");
  });
  line(31, async () => {
    world.episodes = { 1: eps(1, 120) };
    await open(SHOW, show({ seasons: [season(1, 120)] }));
    const input = document.querySelector<HTMLInputElement>(".nt-jump input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "77");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button(/^Play episode 77/)).toBeTruthy();
    await act(async () => void input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(where).toBe(watch(SHOW, "?s=1&e=77"));
  });
  line(32, async () => {
    world.episodes = { 1: eps(1, 120) };
    await watched({ season: 1, episode: 60, position: 600 });
    await open(SHOW, show({ seasons: [season(1, 120)] }));
    const all = row("Episodes").querySelector(".nh-line")!.children;
    expect(all).toHaveLength(52);
    expect(cards("b").length).toBeLessThan(20);
    expect([all[0].textContent, button(/^Play episode 60/) && "60"]).toEqual(["Episodes 1–50", "60"]);
    await press("Episodes 1–50");
    expect(button(/^Play episode 1,/)).toBeTruthy();
    expect(row("Episodes").querySelector(".nh-line")!.lastElementChild!.getAttribute("data-i")).toBe("50");
  });
  line(33, async () => {
    await watched({ season: 1, episode: 6, position: 600, episodes: seen(1, 2, 3, 4, 5) });
    await open(SHOW);
    expect(document.querySelector(".ne-card [data-hit][tabindex='0']")!.getAttribute("aria-label")).toMatch(/^Play episode 6/);
    expect(cards("b")).toContain("5. S1 Part 5");
  });
  line(34, async () => {
    await watched({ season: 1, episode: 1, position: 60 });
    await open(SHOW);
    await press("Mark season watched");
    expect(did.toast).toHaveBeenLastCalledWith("Season 1 marked watched", expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }));
    await act(async () => did.toast.mock.lastCall![1].action.run());
    expect(button("Mark season watched")).toBeTruthy();
  });
  line(35, async () => {
    await open(SHOW);
    await press("Download season");
    expect(did.queue).toHaveBeenCalledTimes(1);
    await downloads([], [file(1), file(2)]);
    expect(button("Download 6 more")).toBeTruthy();
    await act(async () => root.unmount());
    world.desktop = false;
    await open(SHOW);
    expect(button(/^Download|^Season downloads/)).toBeUndefined();
  });
  line(36, async () => {
    world.episodes = { 1: eps(1, 5) };
    await downloads([job(1, "downloading", { speedBps: 2e6 }), job(2, "paused"), job(3, "awaitingQuality"), job(4, "failed")], [file(5)]);
    await open(SHOW, show({ seasons: [season(1, 5)] }));
    await press(/^Season downloads: 1 of 5 saved/);
    expect(one(".nt-big")).toBe("1 of 5 episodes on this PC");
    expect(one(".nt-sheet [role=status]")).toMatch(/^\d+%, 1 downloading, 1 waiting for you to choose, 1 paused, 1 failed, .*MB\/s$/);
    expect(one(".nt-sheet")).toContain("Saved in 1080p");
    const scope = { canonicalKey: SHOW, season: 1 };
    await press("Pause");
    await press("Resume", document.querySelector(".nt-sheet")!);
    await press("Choose quality");
    expect([did.pause.mock.lastCall, did.resume.mock.lastCall]).toEqual([[scope], [scope]]);
    expect(did.review).toHaveBeenCalled();
    await press("Stop");
    await press("Keep going");
    await press("Stop");
    expect(did.cancel).not.toHaveBeenCalled();
    await press("Stop them all");
    expect(did.cancel).toHaveBeenCalledWith(scope);
  });
  line(37, async () => {
    await open(SHOW);
    await press("Season downloads");
    expect(document.querySelector(".nt-sheet [data-part=prefs]")).toBeTruthy();
  });
  line(38, async () => {
    await open(SHOW);
    await press("Season downloads");
    expect(one(".nt-sheet [data-part=smart-offline]")).toBe(SHOW);
  });
  line(39, async () => {
    world.episodes = { 1: eps(1, 8) };
    await open(SHOW, show(), "?s=2");
    expect(one(".nt-none p")).toBe("No episodes of this season are out yet.");
    await press("Go to season 1");
    await settle();
    expect(cards("b")[0]).toBe("1. S1 Part 1");
  });
  line(40, async () => {
    // What the grid was for, seeing every number at once, is the jump box's: it is there from thirteen on.
    await open(SHOW);
    expect(document.querySelector(".nt-jump")).toBeNull();
    await act(async () => root.unmount());
    world.episodes = { 1: eps(1, 26) };
    await open(SHOW, show({ seasons: [season(1, 26)] }));
    expect(document.querySelector(".nt-jump")).toBeTruthy();
  });
});

describe("Around it", () => {
  line(41, async () => {
    world.saga = { name: "Orchard Saga", parts: [other(6), other(7), other(8)] };
    await watched({ finished: true, position: 7000, duration: 7200 }, other(6));
    await open(FILM, film({ collectionId: 5 }));
    expect(one(".for-saga h2")).toBe("Orchard Saga, 1 of 3 watched");
    expect(text(".for-saga .nh-note")).toEqual(["2006, watched", "2007, you're here", "2008"]);
    await press(/Orchard 7/);
    expect(did.detail).toHaveBeenLastCalledWith(FILM);
    await press(/Orchard 8/);
    expect(did.detail).toHaveBeenLastCalledWith("tmdb:movie:8");
  });
  line(42, async () => {
    await open(FILM, film({ related: [other(3)] }));
    expect(one(".for-alike h2")).toBe("More like this");
    await press(/Orchard 3/);
    expect(did.detail).toHaveBeenLastCalledWith("tmdb:movie:3");
  });
  const people = { cast: [{ id: 1, name: "Mara Finch", character: "Ines" }], crew: [{ id: 2, name: "Ada Stone", job: "Director" }] };
  line(43, async () => {
    await open(FILM, film(people));
    expect(text(".nh-row h2")).toEqual([]); // the rows are for what there is to watch
    await press("Mara Finch");
    expect(did.person).not.toHaveBeenCalled();
    expect(document.activeElement!.textContent).toBe("MFMara FinchInes");
    await press(/Ines$/, document.querySelector(".nd")!);
    expect(did.person).toHaveBeenCalledWith(expect.objectContaining({ id: 1, name: "Mara Finch", role: "as Ines" }));
    await act(async () => root.unmount());
    await open(ANIME, show({ key: ANIME, kind: "anime", cast: [{ id: 3, name: "Rin", character: "Lead", actor: "Aya Mori" }] }));
    await press("Rin");
    expect(text(".nd-names button")).toEqual(["RRinVoiced by Aya Mori"]);
  });
  line(44, async () => {
    await open(FILM, film(people));
    await more();
    expect(text(".nd-people h3")).toEqual(["Cast", "Behind the camera"]);
    expect(text(".nd-names button")).toEqual(["MFMara FinchInes", "ASAda StoneDirector"]);
    await press(/Director$/, document.querySelector(".nd")!);
    expect(did.person).toHaveBeenCalledWith(expect.objectContaining({ id: 2, name: "Ada Stone" }));
  });
  line(45, async () => {
    await open(FILM, film({ crew: [{ id: 2, name: "Ada Stone", job: "Director" }, { id: 4, name: "Bo Reed", job: "Screenplay" }] }));
    expect(one(".nt-who")).toBe("Directed by Ada Stone");
    await more();
    expect(text(".nd-names button")).toEqual(["ASAda StoneDirector", "BRBo ReedScreenplay"]);
    await press(/Bo Reed/, document.querySelector(".nd")!);
    expect(did.person).toHaveBeenCalledWith(expect.objectContaining({ id: 4 }));
  });
  line(46, async () => {
    await open(FILM, film({ budget: 1e7, revenue: 5e7 }));
    await more();
    expect(text(".nd-figures p")).toContain("$50Mmade, cost $10M");
    expect(text(".nd-facts > div")).toContain("Box office$50M · 5.0× budget");
  });
  line(47, async () => {
    await open(FILM, film({ director: "Ada Stone" } as Partial<MediaDetail>));
    await more();
    const { factsOf } = await import("../rules");
    expect(text(".nd-facts > div")).toEqual(factsOf(world.detail as MediaDetail, false).map(([k, v]) => k + v));
    expect(text(".nd-facts > div").length).toBeGreaterThan(2);
  });
  line(48, async () => {
    await open(FILM, film({ imdbId: "tt1", homepage: "https://example.com", fetchedAt: NOW.getTime() - 3_600_000 }));
    await more();
    await press("IMDb");
    await press("Official site");
    expect(did.external.mock.calls).toEqual([["https://www.imdb.com/title/tt1/"], ["https://example.com"]]);
    expect(text(".nd p").at(-1)).toMatch(/^Data from TMDB, updated 1/);
  });
});

describe("When something is missing", () => {
  line(49, async () => {
    await open(FILM, () => new Promise(() => {}));
    expect(document.querySelector("[role=status][aria-label=Loading], [aria-busy] .nh-wait")).toBeTruthy();
    expect(button("Play")).toBeUndefined();
  });
  line(50, async () => {
    world.fails = new Error("The server is busy.");
    await open("tmdb:movie:404");
    expect(text(".nh-none :is(h1, p)")).toEqual(["Couldn't load this title", "The server is busy."]);
    did.detail.mockClear();
    await press("Try again");
    expect(did.detail).toHaveBeenCalled();
    await press("Back to Home");
    expect(where).toBe("/");
    await act(async () => root.unmount());
    world.tmdb = false;
    await open("tmdb:movie:404");
    expect(button("Try again")).toBeUndefined();
    expect(text(".nh-none button, .nh-none a").length).toBeGreaterThan(1);
  });
  line(51, async () => {
    const seed = other(51, { title: "Half Known", overview: "From its card." });
    world.fails = new Error("The server is busy.");
    await open(seed.key, null, "", { seed });
    expect(one("h1")).toBe("Half Known");
    expect(one(".nt-fail")).toBe("The server is busy.");
    expect(button("Play")).toBeUndefined();
    world.fails = null;
    world.detail = film({ key: "tmdb:movie:51" });
    await press("Try again");
    await settle();
    expect(button("Play")).toBeTruthy();
  });
});

describe("Details", () => {
  const names = () => text(".nd-names button");
  const people = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `Person ${i + 1}`, character: `Part ${i + 1}` }));
  const at = () => document.querySelector(".nd:not(.leaving)");

  it("opens with its address, and closing it then stays on the title", async () => {
    await open(FILM, film(), "?details=1");
    expect(at()).toBeTruthy();
    await press("Close");
    await settle(300);
    expect(document.querySelector(".nd")).toBeNull();
    expect(one("h1")).toBe("Glass Orchard");
  });
  it("closes once, however often Close is pressed", async () => {
    await open(FILM);
    await more();
    const close = button("Close")!;
    await act(async () => {
      close.click();
      close.click();
    });
    await settle(300);
    expect(one("h1")).toBe("Glass Orchard");
  });
  it("opens at the person whose name was pressed, and at nobody from its button", async () => {
    await open(FILM, film({ cast: people(3), crew: [{ id: 9, name: "Ada Stone", job: "Director" }] }));
    expect(one(".nt-who")).toBe("Directed by Ada Stone, with Person 1 and Person 2");
    button("Ada Stone")!.focus();
    await press("Ada Stone");
    expect(document.activeElement!.closest(".nd-names button")?.textContent).toBe("ASAda StoneDirector");
    await settle(150);
    expect(names().filter((_, i) => document.querySelectorAll(".nd-names button")[i].className === "on")).toEqual(["ASAda StoneDirector"]);
    await press("Close");
    await settle(300);
    expect(document.activeElement!.textContent).toBe("Ada Stone");
    await more();
    await settle(150);
    expect(document.querySelector(".nd-names .on")).toBeNull();
  });
  it("shows twelve of a long list, and the rest when asked", async () => {
    await open(FILM, film({ cast: people(20) }));
    await more();
    expect(names()).toHaveLength(13);
    await press("Show all 20");
    expect(names()).toHaveLength(20);
  });
  it("says who gives each character their voice, and opens that person", async () => {
    await open(ANIME, show({ key: ANIME, kind: "anime", cast: [{ id: 30, name: "Rin", character: "Main", actor: "Aya Mori" }] }));
    await more();
    expect(names()).toEqual(["RRinVoiced by Aya Mori"]);
    await press(/Voiced by Aya Mori/, at()!);
    expect(did.person).toHaveBeenCalledWith(expect.objectContaining({ name: "Aya Mori", role: "Voice of Rin" }));
  });
  it("shows which episodes of each season are watched", async () => {
    world.detail = show({ seasons: [season(1, 4), season(2, 40)] });
    await watched({ season: 1, episode: 3, position: 100, episodes: Object.fromEntries([1, 2].map((e) => [`s1:e${e}`, { season: 1, episode: e, position: 2880, duration: 2880, updatedAt: 1, completed: true }])) });
    await open(SHOW);
    await more();
    expect(text(".nd-seasons li")).toEqual(["Season 1 2 of 4 watched", "Season 2 40 episodes"]);
    expect([...document.querySelectorAll(".nd-blocks i")].map((i) => i.className)).toEqual(["seen", "seen", "here", ""]);
    expect(document.querySelectorAll(".nd-bar")).toHaveLength(1);
  });
});

it("undoes no step because of where the rows were a moment before", async () => {
  world.saga = { name: "Orchard Saga", parts: [other(6), other(7)] };
  await open(FILM, film({ related: [other(1), other(2)], collectionId: 5 }));
  const box = document.querySelector<HTMLElement>(".nh-rows")!;
  expect(document.querySelectorAll(".nh-row").length).toBeGreaterThan(1);
  await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  expect(document.querySelector(".nh-row.on")!.getAttribute("data-r")).toBe("1");
  await act(async () => void box.dispatchEvent(new Event("scroll")));
  await settle(130);
  expect(document.querySelector(".nh-row.on")!.getAttribute("data-r")).toBe("1");
});

describe("the list", () => {
  it("has a test for each of its lines", () => {
    expect(tested).toEqual([...lines.keys()]);
    expect(lines.size).toBe(51);
  });
});
