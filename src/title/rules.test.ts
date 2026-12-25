import { describe, expect, it } from "vitest";
import type { TrackingState } from "../lib/airing";
import type { BatchDownloadState } from "../lib/batchDownload";
import type { DownloadedEntry, DownloadJob } from "../lib/downloads";
import type { ProgressEntry } from "../lib/progress";
import type { Episode, MediaDetail } from "../lib/types";
import { airingNote, boxOffice, castPerson, crewPerson, factsOf, leads, lengthOf, nameOf, placeInSeasons, playLabel, titleKeys } from "./rules";
import { episodeRows, pagesOf, seasonDownloads, type SeasonFacts, type Vault } from "./season";

const show = (over: Partial<MediaDetail> = {}): MediaDetail => ({
  key: "tmdb:tv:9", kind: "tv", title: "The Long Signal", overview: "", genres: [], cast: [], crew: [], related: [],
  seasons: [{ number: 1, name: "Season 1", episodeCount: 8, status: "aired" }], ...over,
});
const film = (over: Partial<MediaDetail> = {}) => show({ key: "tmdb:movie:7", kind: "movie", seasons: undefined, ...over });
const at = (over: Partial<ProgressEntry>): ProgressEntry => ({ media: show(), position: 600, duration: 1440, updatedAt: 1, ...over });
const now = (kind: string, over: Partial<TrackingState> = {}) => ({ kind, watchedCount: 0, caughtUp: false, ongoing: true, ...over }) as TrackingState;

describe("what a title page says", () => {
  it("knows every key a title goes by", () => {
    const cours = [{ key: "anilist:1", startEpisode: 1, episodeCount: 12 }, { key: "anilist:2", startEpisode: 13, episodeCount: 12 }];
    expect(titleKeys(show({ canonicalKey: "anilist:1", seasons: [{ number: 1, name: "S1", episodeCount: 24, status: "aired", key: "anilist:1", cours } as never] }))).toEqual(["tmdb:tv:9", "anilist:1", "anilist:2"]);
  });

  it("counts an older part's episodes in the whole season", () => {
    const cours = [{ key: "anilist:1", startEpisode: 1, episodeCount: 12 }, { key: "anilist:2", startEpisode: 13, episodeCount: 12 }];
    const d = show({ seasons: [{ number: 1, name: "S1", episodeCount: 24, status: "aired", cours } as never] });
    expect(placeInSeasons(d, at({ media: { ...show(), key: "anilist:2" }, episode: 3 }))).toMatchObject({ season: 1, episode: 15 });
    expect(placeInSeasons(d, at({ season: 1, episode: 3 }))).toMatchObject({ season: 1, episode: 3 });
    expect(placeInSeasons(d, undefined)).toBeUndefined();
  });

  it("measures a title in hours, seasons or episodes", () => {
    const s = show().seasons![0];
    expect([lengthOf(film({ runtime: 121 })), lengthOf(show()), lengthOf(show({ seasons: [s, { ...s, number: 2 }] })), lengthOf(show({ seasons: undefined, episodeCount: 1 })), lengthOf(show({ seasons: undefined }))]).toEqual(["2h 1m", "8 episodes", "2 seasons", "1 episode", ""]);
  });

  it("names what Play plays", () => {
    expect([nameOf(true, {}), nameOf(false, {}), nameOf(false, { season: 2, episode: 3 }), nameOf(false, { season: 0, episode: 1 }), nameOf(false, { episode: 4 })]).toEqual(["this film", "this film", "S2 E3", "Specials E1", "E4"]);
  });

  it("labels Play by where they are", () => {
    const s = show().seasons![0];
    const two = show({ seasons: [s, { ...s, number: 2 }] });
    const say = (d: MediaDetail, over: object) => playLabel(d, { start: { season: 2, episode: 3 }, hasEpisodes: true, ...over });
    expect(say(two, {})).toBe("Play E1");
    expect(say(two, { progress: at({}) })).toBe("Resume S2 · E3");
    expect(say(show(), { progress: at({ upNext: true }) })).toBe("Play E3");
    expect(say(show(), { progress: at({}), start: { season: 0, episode: 1 } })).toBe("Resume Specials · E1");
    expect(say(two, { tracking: now("new-episode", { nextPlay: { episode: 9 } }) })).toBe("Play new E9");
    expect(say(two, { tracking: now("caught-up") })).toBe("Caught up · Rewatch latest");
    expect(playLabel(film(), { start: {}, hasEpisodes: false, progress: at({ position: 5 }) })).toBe("Play");
    expect(playLabel(film(), { start: {}, hasEpisodes: false, progress: at({}) })).toBe("Resume");
  });

  it("says what airs next only when there is something to say", () => {
    const nextAiring = { episode: 9, season: 1, at: 86_400_000 * 3 };
    expect(airingNote(show(), undefined, 0)).toBeNull();
    expect(airingNote(show({ nextAiring }), undefined, 0)).toMatchObject({ tone: "next", text: expect.stringMatching(/^Next /) });
    expect(airingNote(show({ nextAiring }), now("caught-up"), 0)?.text).toMatch(/^Caught up · Next /);
    expect(airingNote(show(), now("new-episode", { badge: "New", detail: "E9 is out now" }), 0)).toEqual({ tone: "new", text: "E9 is out now" });
  });

  it("opens the voice actor without the character's picture", () => {
    expect(castPerson({ id: 1, name: "Rin", actor: "Mika", photo: "/rin.jpg", character: "Lead" } as never, true)).toEqual({ id: 1, source: "anilist", name: "Mika", photo: undefined, role: "as Lead" });
    expect(crewPerson({ id: 2, name: "Ada", job: "Director", photo: "/a.jpg" }, false)).toEqual({ id: 2, source: "tmdb", name: "Ada", photo: "/a.jpg", role: "Director" });
  });

  it("leaves out facts it doesn't have", () => {
    const d = film({ crew: [{ name: "Ada", job: "Director" }, { name: "Bo", job: "Writer" }], budget: 10, revenue: 25 });
    expect(leads(d).map((l) => [l.role, l.person.name])).toEqual([["Director", "Ada"], ["Written by", "Bo"]]);
    expect([boxOffice(d)?.ratio, boxOffice(film({ budget: 10 })), boxOffice(show({ budget: 1, revenue: 2 }))]).toEqual([2.5, null, null]);
    expect(factsOf(d, false).map(([label]) => label)).toEqual(["Budget", "Box office", "Director", "Written by"]);
  });
});

describe("a season", () => {
  const eps = (n: number, over: Partial<Episode> = {}): Episode[] => Array.from({ length: n }, (_, i) => ({ season: 1, number: i + 1, title: `Part ${i + 1}`, airDate: "2020-01-01", ...over }));
  const facts = (over: Partial<SeasonFacts> = {}): SeasonFacts => ({ d: show(), canonicalKey: "tmdb:tv:9", season: 1, episodes: eps(4), airedCount: 4, airedCountAuthoritative: false, progressKeys: [], ...over });
  const quiet: BatchDownloadState = { active: false, total: 0, queued: 0, failed: 0, pendingKeys: new Set(), seasons: {} };
  const job = (episode: number, status: string) => ({ canonicalKey: "tmdb:tv:9", mediaKey: "tmdb:tv:9", isFilm: false, season: 1, episode, status, percent: 40, speedBps: 0 }) as DownloadJob;
  const file = (episode: number) => ({ canonicalKey: "tmdb:tv:9", mediaKey: "tmdb:tv:9", isFilm: false, season: 1, episode }) as DownloadedEntry;
  const vault = (jobs: DownloadJob[], items: DownloadedEntry[] = []): Vault => ({ jobs, items, batch: quiet });

  it("is cut into pages of fifty, and never past the last", () => {
    expect(pagesOf(eps(50), 3)).toMatchObject({ labels: null, current: 0 });
    const { labels, current, shown } = pagesOf(eps(101), 9);
    expect([labels, current, shown.length]).toEqual([["1–50", "51–100", "101–101"], 2, 1]);
  });

  it("offers the one download action that fits", () => {
    const action = (v: Vault) => seasonDownloads(facts(), v).action;
    expect(action(vault([]))).toEqual({ kind: "get", missing: 4, whole: true });
    expect(action(vault([], [file(1)]))).toEqual({ kind: "get", missing: 3, whole: false });
    expect(action(vault([job(1, "downloading")]))).toEqual({ kind: "stop", done: 0, total: 4 });
    expect(action(vault([job(3, "paused"), job(4, "awaitingQuality")], [file(1), file(2)]))).toEqual({ kind: "clear", held: 2 });
    expect(action(vault([], [1, 2, 3, 4].map(file)))).toEqual({ kind: "saved" });
  });

  it("asks before stopping more than one", () => {
    expect(seasonDownloads(facts(), vault([job(1, "downloading")]))).toMatchObject({ canStop: true, stopAsks: false });
    expect(seasonDownloads(facts(), vault([job(1, "downloading"), job(2, "failed")]))).toMatchObject({ canStop: true, stopAsks: true });
    expect(seasonDownloads(facts(), vault([]))).toMatchObject({ canStop: false, bar: false });
  });

  it("marks the episode they are on, and leaves downloads out when there are none to know of", () => {
    const { rows, watchedRun } = episodeRows(facts({ progress: at({ season: 1, episode: 2, position: 0, upNext: true }) }), eps(4));
    expect(rows.map((r) => r.ribbon)).toEqual([null, "Up next", null, null]);
    expect([watchedRun, rows[0].download, rows[0].seconds]).toEqual([0, undefined, 1440]);
    expect(episodeRows(facts(), eps(4), vault([job(2, "paused")])).rows.map((r) => r.download!.percent)).toEqual([null, 40, null, null]);
  });
});
