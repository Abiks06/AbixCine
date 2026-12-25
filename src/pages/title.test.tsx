import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BatchDownloadState } from "../lib/batchDownload";
import type { DownloadedEntry, DownloadJob } from "../lib/downloads";
import type { ProgressEntry } from "../lib/progress";
import type { Episode, Media, MediaDetail } from "../lib/types";

/** What the title page shows and does, whatever the code behind it looks like. */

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
  queue: vi.fn(), cancel: vi.fn(), pause: vi.fn(), resume: vi.fn(), refresh: vi.fn(), review: vi.fn(), toast: vi.fn(), person: vi.fn(), detail: vi.fn(), list: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", async (real) => ({ ...(await real<object>()), isTauri: () => world.desktop }));
vi.mock("../lib/catalog", async (real) => ({
  ...(await real<typeof import("../lib/catalog")>()),
  getDetail: async (key: string) => {
    did.detail(key);
    if (world.fails) throw world.fails;
    return (world.detail as (() => Promise<unknown>) | null) instanceof Function ? (world.detail as () => Promise<unknown>)() : world.detail;
  },
  getSeasonEpisodes: async (_: unknown, season?: number) => world.episodes[season ?? 1] ?? [],
}));
vi.mock("../lib/downloads", async (real) => ({ ...(await real<typeof import("../lib/downloads")>()), refreshDownloads: did.refresh, cancelAllDownloads: did.cancel, pauseAllDownloads: did.pause, resumeAllDownloads: did.resume }));
vi.mock("../lib/batchDownload", async (real) => ({ ...(await real<typeof import("../lib/batchDownload")>()), useBatchDownloads: () => world.batch, queueSeasonDownloads: did.queue }));
vi.mock("../lib/airing", async (real) => ({ ...(await real<typeof import("../lib/airing")>()), useAiringRadar: () => ({ airingMap: world.airing, nowMs: NOW.getTime() }) }));
vi.mock("../lib/tmdb", async (real) => ({ ...(await real<typeof import("../lib/tmdb")>()), hasTmdb: () => world.tmdb, tmdbCollection: async () => world.saga }));
vi.mock("../lib/useHotRank", () => ({ useHotRank: () => ({ rank: 3, label: "#3 in Films this week" }) }));
vi.mock("../lib/toast", () => ({ toast: did.toast }));
vi.mock("../lib/person", () => ({ useOpenPerson: () => did.person }));
vi.mock("../lib/watchlist", async (real) => ({ ...(await real<typeof import("../lib/watchlist")>()), toggleList: did.list }));
vi.mock("../components/DownloadQualityModal", () => ({ openQualityReviewModal: did.review }));
// Parts with a life of their own say only what they were given.
vi.mock("../components/Ambient", () => ({ Ambient: () => null }));
vi.mock("../components/TitleArt", () => ({ TitleArt: ({ media }: { media: Media }) => <h1>{media.title}</h1> }));
vi.mock("../components/CollectionPicker", () => ({ CollectionPicker: () => null }));
vi.mock("../components/RateButtons", () => ({ RateButtons: () => <i data-part="rate" /> }));
vi.mock("../components/TrailerModal", () => ({ TrailerModal: ({ id }: { id: string }) => <i data-part="trailer">{id}</i> }));
vi.mock("../components/SmartOfflinePill", () => ({ SmartOfflinePill: ({ canonicalKey }: { canonicalKey: string }) => <i data-part="smart-offline">{canonicalKey}</i> }));
vi.mock("../components/DownloadMenu", () => ({ DownloadMenu: ({ req, what }: { req: { media: Media; season?: number; episode?: number; audio?: string }; what: string }) => <i data-part="download">{[req.media.key, req.season, req.episode, req.audio, what].join("|")}</i> }));
vi.mock("../components/SmartSource", () => ({ SmartSource: ({ what, onPlay }: { what: string; onPlay: (s?: string) => void }) => <button data-part="servers" onClick={() => onPlay("vix")}>{what}</button> }));
vi.mock("../components/DownloadControl", () => ({
  DownloadPrefsPill: () => null,
  EpisodeDownloadControl: (p: { ep: Episode; entry?: DownloadedEntry; job?: DownloadJob; resolving?: boolean; onPlayOffline: () => void }) => (
    <button data-part="ep-dl" onClick={p.onPlayOffline}>{[p.ep.number, p.entry && "saved", p.job?.status, p.resolving && "resolving"].filter(Boolean).join(" ")}</button>
  ),
}));

const { Title } = await import("./Title");
const { __setDownloadsStateForTest } = await import("../lib/downloads");
const { getAllProgress, removeProgress, restoreProgress } = await import("../lib/progress");

const FILM = "tmdb:movie:7";
const SHOW = "tmdb:tv:9";
const base = { overview: "What it is about.", genres: ["Drama"], poster: "/p.jpg", backdrop: "/b.jpg", cast: [], crew: [], related: [] };
const film = (over: Partial<MediaDetail> = {}): MediaDetail => ({ ...base, key: FILM, kind: "movie", title: "Glass Orchard", year: 2020, releaseDate: "2020-01-01", digitalReleaseDate: "2020-02-01", runtime: 120, status: "Released", rating: 7.94, voteCount: 1840, ...over });
const season = (number: number, episodeCount: number) => ({ number, name: number ? `Season ${number}` : "Specials", episodeCount, status: (number ? "aired" : "special") as "aired" | "special" });
const show = (over: Partial<MediaDetail> = {}): MediaDetail => ({ ...base, key: SHOW, kind: "tv", title: "The Long Signal", year: 2020, releaseDate: "2020-01-01", status: "Ended", runtime: 48, seasons: [season(1, 8), season(2, 6)], initialSeason: 1, ...over });
const eps = (s: number, n: number, over: (i: number) => Partial<Episode> = () => ({})): Episode[] => Array.from({ length: n }, (_, i) => ({ season: s, number: i + 1, title: `S${s} Part ${i + 1}`, airDate: "2020-01-01", still: `/s${i}.jpg`, runtime: 48, ...over(i + 1) }));
const quiet = (): BatchDownloadState => ({ active: false, total: 0, queued: 0, failed: 0, pendingKeys: new Set(), seasons: {} });
const job = (episode: number, status: string, over: Partial<DownloadJob> = {}) => ({ id: `j${episode}`, root: "C:\\Films", mediaKey: SHOW, canonicalKey: SHOW, title: "The Long Signal", mediaKind: "tv", isFilm: false, season: 1, episode, providerId: "x", providerName: "X", url: "", kind: "hls", status, bytesDownloaded: 1, speedBps: 0, percent: 40, createdAt: 1, updatedAt: 1, ...over }) as DownloadJob;
const file = (episode: number, over: Partial<DownloadedEntry> = {}) => ({ id: `f${episode}`, mediaKey: SHOW, canonicalKey: SHOW, title: "The Long Signal", mediaKind: "tv", isFilm: false, season: 1, episode, providerId: "x", providerName: "X", filePath: `C:\\Films\\${episode}.mp4`, fileSize: 1, subtitlePaths: [], quality: 1080, qualityVerified: true, downloadedAt: 1, ...over }) as DownloadedEntry;
const downloads = (jobs: DownloadJob[], items: DownloadedEntry[] = []) => __setDownloadsStateForTest({ root: "C:\\Films", jobs, items });

let root: Root;
let host: HTMLElement;
let where = "";
let sent: unknown;
function Where() {
  const l = useLocation();
  where = l.pathname + l.search;
  sent = l.state;
  return <p data-part="elsewhere" />;
}
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 20)));
async function open(key: string, { query = "", state }: { query?: string; state?: unknown } = {}) {
  const router = createMemoryRouter([{ path: "/title/:key", element: <Title /> }, { path: "*", element: <Where /> }], { initialEntries: [{ pathname: `/title/${encodeURIComponent(key)}`, search: query, state }] });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<RouterProvider router={router} />));
  await settle();
  return router;
}
const watched = async (entry: Partial<ProgressEntry>, media: Media = show()) => restoreProgress({ media, position: 0, duration: 2880, updatedAt: 1, ...entry });
const text = (sel: string) => [...host.querySelectorAll(sel)].map((e) => e.textContent!.replace(/\s+/g, " ").trim());
const one = (sel: string) => text(sel)[0];
const button = (name: string | RegExp) => [...host.querySelectorAll("button")].find((b) => [b.textContent!.replace(/\s+/g, " ").trim(), b.getAttribute("aria-label") ?? ""].some((t) => (typeof name === "string" ? t === name : name.test(t))));
const press = async (name: string | RegExp) => {
  const b = button(name);
  if (!b) throw new Error(`no button ${name} among: ${text("button").join(" / ")}`);
  await act(async () => b.click());
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  Object.assign(world, { desktop: true, tmdb: true, detail: null, fails: null, episodes: {}, airing: {}, batch: quiet(), saga: null });
  Object.values(did).forEach((f) => f.mockReset());
  await act(async () => {
    localStorage.clear();
    getAllProgress().forEach((e) => removeProgress(e.media.key));
    downloads([]);
  });
  where = "";
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("a film", () => {
  it("shows its facts and plays", async () => {
    world.detail = film({ certification: "15", tagline: "Look closer.", originalTitle: "Obstgarten", seasonLabel: "Winter" });
    await open(FILM);
    expect(one("h1")).toBe("Glass Orchard");
    expect(text(".specs > span").slice(0, 4)).toEqual(["2020", "15", "2h 0m", "Released"]);
    expect(one(".specs > span:last-child")).toMatch(/^Ends \d\d:\d\d$/);
    expect(one(".tp-rating-chip")).toBe("7.91.8k");
    expect([one(".hot-rank"), one(".tagline"), one(".tp-orig")]).toEqual(["#3 in Films this week", "“Look closer.”", "Obstgarten"]);
    expect(one("[data-part=download]")).toBe(`${FILM}||||this film`);
    expect(host.querySelector(".tp-episodes")).toBeNull();
    expect(text("[role=tab]")).toEqual(["Cast & related", "Full cast & crew", "Technical sheet", "More like this"]);
    await press("Play");
    expect(where).toBe(`/watch/${encodeURIComponent(FILM)}`);
    expect(sent).toEqual({ from: "app" });
  });

  it("goes on where they stopped", async () => {
    world.detail = film();
    await act(() => watched({ position: 1800, duration: 7200 }, film()));
    await open(FILM);
    expect(button("Resume")).toBeTruthy();
    expect(one(".resume span")).toBe("90m left");
  });

  it("can't be played before it is out", async () => {
    world.detail = film({ releaseDate: "2027-03-01", digitalReleaseDate: undefined, status: "Planned", trailerYouTubeId: "abcdefghijk" });
    await open(FILM);
    expect(one(".airing")).toMatch(/^Releases .*2027/);
    expect(button("Play")).toBeUndefined();
    expect(host.querySelector("[data-part=rate], [data-part=download]")).toBeNull();
    await press(/^Servers/);
    expect(one(".smart-note")).toMatch(/^Not out yet — releases/);
    await press("Watch trailer");
    expect(one("[data-part=trailer]")).toBe("abcdefghijk");
  });

  it("in cinemas only, looks for servers when asked to", async () => {
    world.detail = film({ releaseDate: "2026-12-10", theatricalReleaseDate: "2026-12-10", digitalReleaseDate: undefined });
    await open(FILM);
    expect(one(".airing")).toBe("In cinemas now · no digital release announced yet");
    expect(host.querySelector("[data-part=download]")).toBeNull();
    await press(/^Servers/);
    await press("Check servers anyway");
    await press("this film");
    expect(where).toBe(`/watch/${encodeURIComponent(FILM)}?srv=vix`);
  });

  it("shows its saga, the money it made and who made it", async () => {
    const part = (n: number) => ({ key: `tmdb:movie:${n}`, kind: "movie", title: `Orchard ${n}`, overview: "", genres: [], year: 2000 + n });
    world.detail = film({ collectionId: 5, budget: 1e7, revenue: 5e7, crew: [{ id: 1, name: "Ada Stone", job: "Director" }, { id: 2, name: "Bo Reed", job: "Screenplay" }], cast: Array.from({ length: 12 }, (_, i) => ({ id: i, name: `Actor ${i}`, character: `Role ${i}` })) });
    world.saga = { name: "Orchard Saga", parts: [part(6), part(7), part(8)] };
    await act(() => watched({ finished: true, position: 7000, duration: 7200 }, part(6) as Media));
    await open(FILM);
    expect(one(".tp-col-head .shelf-note")).toBe("1/3 watched");
    expect(text(".tp-col-card.current strong")).toEqual(["Orchard 7"]);
    await press(/^View all 12/);
    expect(text(".person")).toHaveLength(14);
    await press(/^AActor 3|^.?Actor 3/);
    expect(did.person).toHaveBeenCalledWith({ id: 3, source: "tmdb", name: "Actor 3", photo: undefined, role: "as Role 3" });
    await press("Technical sheet");
    expect(text(".tp-credit")).toEqual(["ADirectorAda Stone", "BWritten byBo Reed"]);
    expect(one(".tp-roi-head b")).toBe("5.0× budget");
    await press(/Orchard 8/);
    expect(did.detail).toHaveBeenLastCalledWith("tmdb:movie:8");
  });
});

describe("a series", () => {
  beforeEach(() => {
    world.detail = show();
    world.episodes = { 1: eps(1, 8), 2: eps(2, 6) };
  });

  it("starts at the first episode, and its seasons can be changed", async () => {
    await open(SHOW);
    expect(text(".specs > span")).toEqual(["2020", "2 seasons", "48m/ep", "Ended"]);
    expect(text(".season-pick button")).toEqual(["S1", "S2"]);
    expect(text(".ep-slot .ec-t")).toHaveLength(8);
    expect(one("[data-part=download]")).toBe(`${SHOW}|1|1||S1 E1`);
    await press("S2");
    await settle();
    expect(one(".ep-slot .ec-t")).toBe("S2 Part 1");
    await press("Play Episode 4: S2 Part 4");
    expect(where).toBe(`/watch/${encodeURIComponent(SHOW)}?s=2&e=4`);
  });

  it("opens on the season in the address", async () => {
    await open(SHOW, { query: "?s=2&e=3" });
    expect(one(".season-pick .on")).toBe("S2");
    await press("Play E1");
    expect(where).toBe(`/watch/${encodeURIComponent(SHOW)}?s=2&e=3`);
  });

  it("goes on in the season they are in, with what they saw folded away", async () => {
    const seen = Object.fromEntries([1, 2, 3].map((e) => [`s2:e${e}`, { season: 2, episode: e, position: 2880, duration: 2880, updatedAt: 1, completed: true }]));
    await act(() => watched({ season: 2, episode: 4, position: 900, episodes: { ...seen, "s2:e4": { season: 2, episode: 4, position: 900, duration: 2880, updatedAt: 2 } } }));
    await open(SHOW);
    expect(button("Resume S2 · E4")).toBeTruthy();
    expect(one(".resume span")).toBe("33m left in E4");
    expect(one(".ep-fold")).toBe("Episodes 1–3 watchedShow");
    expect(one(".ep-slot.cur .ec-ribbon")).toBe("Resume");
    expect(one(".ep-slot.cur .ec-status")).toBe("33m left");
    await press("Show 3 watched episodes");
    expect(text(".ep-slot.seen .ec-status")).toEqual(["Watched", "Watched", "Watched"]);
    await press("Hide 3 watched episodes");
    expect(text(".ep-slot")).toHaveLength(3);
    await press("Resume S2 · E4");
    expect(where).toBe(`/watch/${encodeURIComponent(SHOW)}?s=2&e=4`);
  });

  it("marks an episode and a season watched, and both can be undone", async () => {
    await act(() => watched({ season: 1, episode: 1, position: 60 }));
    await open(SHOW);
    await press("Mark E2 watched");
    expect(host.querySelectorAll(".ep-slot.seen")).toHaveLength(1);
    expect(did.toast).toHaveBeenLastCalledWith("S1·E2 marked watched", expect.objectContaining({ action: expect.objectContaining({ label: "Undo" }) }));
    await act(async () => did.toast.mock.lastCall![1].action.run());
    expect(host.querySelectorAll(".ep-slot.seen")).toHaveLength(0);
    await press("Mark S1 watched");
    expect(button("S1 watched")).toBeTruthy();
    expect(did.toast).toHaveBeenLastCalledWith("Season 1 marked watched", expect.anything());
    await press("S1 watched");
    expect(did.toast).toHaveBeenLastCalledWith("Season 1 marked unwatched", expect.anything());
    expect(button("Mark S1 watched")).toBeTruthy();
  });

  it("pages long seasons, jumps to an episode and stops at the last one out", async () => {
    world.detail = show({ seasons: [season(1, 120)] });
    world.episodes = { 1: eps(1, 120) };
    await open(SHOW);
    expect(text(".season-strip button")).toEqual(["1–50", "51–100", "101–120"]);
    await press("101–120");
    expect(text(".ep-slot")).toHaveLength(20);
    const input = host.querySelector<HTMLInputElement>(".ep-jump input")!;
    const type = (v: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const submit = () => act(async () => void input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    await type("400");
    await submit();
    expect(did.toast).toHaveBeenLastCalledWith("Only 120 aired episodes available so far", { icon: "info" });
    await type("7x7");
    expect(input.value).toBe("77");
    await submit();
    expect(where).toBe(`/watch/${encodeURIComponent(SHOW)}?s=1&e=77`);
  });

  it("shows what hasn't aired, and lets them look anyway", async () => {
    world.detail = show({ status: "Returning Series", seasons: [season(1, 3)], upcomingSeasons: [{ ...season(2, 0), status: "upcoming" }], nextAiring: { episode: 4, season: 1, airingAt: "2026-12-28T20:00:00Z" } as never });
    world.episodes = { 1: eps(1, 4, (i) => (i === 4 ? { airDate: "2026-12-28" } : {})) };
    await open(SHOW);
    expect(one(".season-pick .chip")).toBe("S2 TBA");
    expect(one(".airing")).toMatch(/^Next /);
    expect(text(".ep-slot.unaired .ec-ribbon")).toEqual([expect.stringMatching(/^Airs .*28/)]);
    await press("Check Episode 4: S1 Part 4");
    expect(where).toBe(`/watch/${encodeURIComponent(SHOW)}?s=1&e=4`);
  });

  it("offers the new episode once it is out, and says when they are caught up", async () => {
    world.detail = show({ status: "Returning Series", seasons: [season(1, 8)] });
    const entry = { season: 1, episode: 7, position: 2880, caughtUp: true, episodes: { "s1:e7": { season: 1, episode: 7, position: 2880, duration: 2880, updatedAt: 1, completed: true } } };
    await act(() => watched(entry));
    await open(SHOW);
    expect(button("Caught up · Rewatch latest")).toBeTruthy();
    expect(one(".airing.caught-up")).toBe("You're caught up on all aired episodes");
    await act(async () => root.unmount());
    world.airing = { [SHOW]: { lastEpisode: { season: 1, episode: 8 }, ongoing: true, fetchedAt: 1 } };
    await open(SHOW);
    expect(one(".airing.new-ep")).toMatch(/is out now$/);
    await press("Play new E8");
    expect(where).toBe(`/watch/${encodeURIComponent(SHOW)}?s=1&e=8`);
  });

  it("remembers how episodes are laid out", async () => {
    await open(SHOW);
    expect(host.querySelector(".ep-grid.list")).toBeTruthy();
    await press("Compact grid");
    expect(host.querySelector(".ep-grid.list")).toBeNull();
    expect(localStorage.getItem("abx.epview")).toBe("grid");
  });

  it("points back to the first season when one is empty", async () => {
    world.episodes = { 1: eps(1, 8) };
    await open(SHOW, { query: "?s=2" });
    expect(one(".tp-episodes .empty p")).toBe("No aired episodes available for this season yet.");
    await press("Go to Season 1");
    await settle();
    expect(text(".ep-slot")).toHaveLength(8);
  });
});

describe("downloads of a season", () => {
  beforeEach(() => {
    world.detail = show();
    world.episodes = { 1: eps(1, 4) };
  });

  it("aren't offered outside the desktop app", async () => {
    world.desktop = false;
    await open(SHOW);
    expect(host.querySelector(".ep-season-dl, [data-part=ep-dl], [data-part=smart-offline]")).toBeNull();
    expect(did.refresh).not.toHaveBeenCalled();
  });

  it("queue what is missing", async () => {
    await act(async () => downloads([], [file(1)]));
    await open(SHOW);
    expect(did.refresh).toHaveBeenCalled();
    expect(one("[data-part=smart-offline]")).toBe(SHOW);
    expect(one(".ep-sp-stat small")).toBe("1 of 4 episodes offline");
    await press("Download S1 (3)");
    const [d, s, list, audio, aired, items, jobs] = did.queue.mock.lastCall!;
    expect([d.key, s, list.length, audio, aired, items.length, jobs.length]).toEqual([SHOW, 1, 4, undefined, 8, 1, 0]);
    expect(did.queue.mock.lastCall).toHaveLength(11);
    await press("1 saved");
    expect(where).toBe(`/watch/${encodeURIComponent(SHOW)}?s=1&e=1&srv=downloads`);
    expect(sent).toEqual({ from: "app", offline: true, quick: true });
  });

  it("can be paused, resumed, reviewed and stopped, and stopping several asks first", async () => {
    await act(async () => downloads([job(1, "downloading", { speedBps: 2e6 }), job(2, "paused"), job(3, "awaitingQuality"), job(4, "failed")]));
    await open(SHOW);
    expect(text("[data-part=ep-dl]")).toEqual(["1 downloading", "2 paused", "3 awaitingQuality", "4 failed"]);
    expect(one(".ep-sp-stat small")).toMatch(/^0 of 4 episodes offline · 1 downloading · 1 awaiting choice · 1 paused · 1 failed · .*MB\/s$/);
    await press("Pause S1");
    await press("Resume S1");
    await press("Review quality (1)");
    const scope = { canonicalKey: SHOW, season: 1 };
    expect([did.pause.mock.lastCall, did.resume.mock.lastCall]).toEqual([[scope], [scope]]);
    expect(did.review).toHaveBeenCalled();
    await press("Stop S1");
    expect(did.cancel).not.toHaveBeenCalled();
    await press("Keep");
    await press("Stop S1 (0/4)");
    await press("Confirm stop S1");
    expect(did.cancel).toHaveBeenCalledWith(scope);
    expect(button("Confirm stop S1")).toBeUndefined();
  });

  it("stop at once when there is only one", async () => {
    await act(async () => downloads([job(1, "downloading")]));
    await open(SHOW);
    await press("Stop S1 (0/4)");
    expect(did.cancel).toHaveBeenCalledTimes(1);
  });

  it("say so when they are held, and when everything is on this PC", async () => {
    await act(async () => downloads([job(3, "paused"), job(4, "awaitingQuality")], [file(1), file(2)]));
    await open(SHOW);
    await press("Stop S1 (2)");
    await press("Confirm clear S1");
    expect(did.cancel).toHaveBeenCalledTimes(1);
    await act(async () => downloads([], [1, 2, 3, 4].map((e) => file(e))));
    expect(one(".ep-season-done")).toBe("S1 offline");
  });

  it("show a season that is still being queued", async () => {
    const one_ = { batchKey: `${SHOW}::s1`, title: "x", canonicalKey: SHOW, season: 1, currentEp: 2, total: 4, queued: 1, failed: 0 };
    const { batchSeasonKey, batchEpisodeKey } = await import("../lib/batchDownload");
    world.batch = { ...quiet(), active: true, pendingKeys: new Set([batchEpisodeKey(SHOW, 1, 2)]), seasons: { [batchSeasonKey(SHOW, 1)]: one_ } };
    await open(SHOW);
    expect(text("[data-part=ep-dl]")[1]).toBe("2 resolving");
    expect(one(".ep-sp-stat small")).toBe("0 of 4 episodes offline · queueing E2 (1/4)");
    await press("Stop S1 (1/4)");
    expect(button("Confirm stop S1")).toBeTruthy();
  });
});

describe("an anime", () => {
  const KEY = "anilist:21";
  const anime = (over: Partial<MediaDetail> = {}) => show({ key: KEY, kind: "anime", title: "Paper Moons", seasons: [season(1, 12)], ...over });

  it("switches between subtitles and dub, and plays what was chosen", async () => {
    world.detail = anime();
    world.episodes = { 1: eps(1, 12) };
    await open(KEY);
    expect(one("[data-part=download]")).toBe(`${KEY}|1|1|sub|S1 E1`);
    await press(/dub/i);
    expect(host.querySelector(".ep-grid.out")).toBeTruthy();
    await act(() => new Promise<void>((r) => setTimeout(r, 230)));
    expect(host.querySelector(".ep-grid.out")).toBeNull();
    expect(one("[data-part=download]")).toBe(`${KEY}|1|1|dub|S1 E1`);
    await press("Play E1");
    expect(where).toBe(`/watch/${encodeURIComponent(KEY)}?s=1&e=1&a=dub`);
  });

  it("finds its place from an older part's own numbering", async () => {
    world.detail = anime({ seasons: [{ ...season(1, 24), cours: [{ key: KEY, startEpisode: 1, episodeCount: 12 }, { key: "anilist:22", startEpisode: 13, episodeCount: 12 }] as never }] });
    world.episodes = { 1: eps(1, 24) };
    await act(() => watched({ episode: 3, position: 600, duration: 1440 }, anime({ key: "anilist:22" })));
    await open(KEY);
    expect(button("Resume E15")).toBeTruthy();
  });

  it("counts what was watched under one part's own key, and unmarks it there too", async () => {
    world.detail = anime();
    world.episodes = { 1: eps(1, 12, () => ({ sourceKey: "anilist:33" })) };
    const media = { ...show(), key: "anilist:33" };
    await act(() => watched({ episode: 1, episodes: { "s0:e1": { episode: 1, position: 1440, duration: 1440, updatedAt: 1, completed: true } } }, media));
    await open(KEY);
    expect(host.querySelectorAll(".ep-slot.seen")).toHaveLength(1);
    await press("Mark E1 unwatched");
    expect(host.querySelectorAll(".ep-slot.seen")).toHaveLength(0);
  });
});

describe("when the details can't be had", () => {
  it("offers to try again, and does", async () => {
    world.fails = new Error("The server is busy.");
    await open(FILM);
    expect(text(".empty h3, .empty p")).toEqual(["Couldn't load this title", "The server is busy."]);
    world.fails = null;
    world.detail = film();
    await press("Try again");
    await settle();
    expect(one("h1")).toBe("Glass Orchard");
  });

  it("says what is missing without a catalogue", async () => {
    world.fails = new Error("401");
    world.tmdb = false;
    await open(FILM);
    expect(one(".empty h3")).toBe("Sign in for films and series");
    expect(button("Try again")).toBeUndefined();
    await press("Back to Home");
    expect(where).toBe("/");
  });

  it("shows what the card knew while loading, and keeps it when loading fails", async () => {
    let fail!: (e: Error) => void;
    world.detail = () => new Promise((_, no) => (fail = no));
    const { cast, crew, related, ...seed } = film();
    void [cast, crew, related];
    await open(FILM, { state: { seed } });
    expect(one("h1")).toBe("Glass Orchard");
    expect(button("Loading")!.disabled).toBe(true);
    await act(async () => fail(new Error("No answer.")));
    expect(one(".tp-load-fail")).toBe("No answer. Try again");
  });

  it("plays what is on this PC", async () => {
    world.fails = new Error("offline");
    await act(async () => downloads([], [file(1), file(2)]));
    world.episodes = { 1: eps(1, 2) };
    await open(SHOW);
    expect(one("h1")).toBe("The Long Signal");
    expect(one("[data-part=download]")).toBe(`${SHOW}|1|1||S1 E1`);
    await press("Play E1");
    expect(where).toBe(`/watch/${encodeURIComponent(SHOW)}?s=1&e=1`);
  });
});

it("another title starts afresh", async () => {
  world.detail = show();
  world.episodes = { 1: eps(1, 8), 2: eps(2, 6) };
  const router = await open(SHOW);
  await press("S2");
  await press("Technical sheet");
  world.detail = show({ key: "tmdb:tv:10", title: "Second" });
  await act(() => router.navigate(`/title/${encodeURIComponent("tmdb:tv:10")}`));
  await settle();
  expect(one("h1")).toBe("Second");
  expect(one(".season-pick .on")).toBe("S1");
  expect(one("[role=tab].on")).toBe("Cast & crew");
});
