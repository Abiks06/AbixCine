import { describe, expect, it } from "vitest";
import type { DownloadedEntry, DownloadJob } from "./downloads";
import type { MediaDetail } from "./types";
import { episodeId, episodesThatFit, jobsToResume, planCleanup, planWindow, queuedRecently, windowStart, DISK_RESERVE_BYTES, RESTART_PAUSE_STAGE } from "./smartOffline";

const now = new Date("2026-06-01T12:00:00Z");
const DAY = 24 * 3600_000;
const GB = 1024 ** 3;

const show: MediaDetail = {
  key: "tmdb:tv:1",
  kind: "tv",
  title: "Show",
  overview: "",
  genres: [],
  status: "Returning Series",
  seasons: [
    { number: 1, name: "Season 1", episodeCount: 3, status: "aired" },
    { number: 2, name: "Season 2", episodeCount: 4, plannedEpisodeCount: 8, status: "airing" },
  ],
  nextEpisode: { season: 2, episode: 5, airDate: "2026-06-08" },
  cast: [],
  crew: [],
  related: [],
};

const file = (season: number, episode: number, extra: Partial<DownloadedEntry> = {}): DownloadedEntry => ({
  id: `f${season}-${episode}`,
  mediaKey: "tmdb:tv:1",
  canonicalKey: "tmdb:tv:1",
  title: "Show",
  mediaKind: "tv",
  isFilm: false,
  season,
  episode,
  providerId: "p",
  providerName: "P",
  filePath: `C:/dl/s${season}e${episode}.mp4`,
  fileSize: 2 * GB,
  subtitlePaths: [],
  downloadedAt: 0,
  ...extra,
});

const ids = (refs: { s: number; e: number }[]) => refs.map((r) => episodeId(r.s, r.e));

describe("windowStart", () => {
  it("starts a show nobody has watched at its first episode", () => {
    expect(windowStart(show, undefined, undefined, now)).toEqual({ s: 1, e: 1 });
  });

  it("keeps the episode in progress in the window", () => {
    expect(windowStart(show, { season: 1, episode: 2, position: 600, duration: 2400 }, undefined, now)).toEqual({ s: 1, e: 2 });
  });

  it("an upNext pointer is the next episode, not one to skip", () => {
    expect(windowStart(show, { season: 2, episode: 1, position: 0, duration: 0, upNext: true }, undefined, now)).toEqual({ s: 2, e: 1 });
  });

  it("moves past a finished episode, across the season break", () => {
    expect(windowStart(show, { season: 1, episode: 3, position: 2390, duration: 2400 }, undefined, now)).toEqual({ s: 2, e: 1 });
  });

  it("has nothing ahead once the show is finished or caught up", () => {
    expect(windowStart(show, { season: 2, episode: 4, position: 0, duration: 0, finished: true }, undefined, now)).toBeNull();
    expect(windowStart(show, { season: 2, episode: 4, position: 2390, duration: 2400 }, undefined, now)).toBeNull();
  });

  it("never applies to films", () => {
    expect(windowStart({ ...show, kind: "movie", seasons: undefined }, undefined, undefined, now)).toBeNull();
  });
});

describe("planWindow", () => {
  it("takes N episodes, crossing into the next season", () => {
    expect(ids(planWindow(show, { s: 1, e: 2 }, 3, undefined, now))).toEqual(["1:2", "1:3", "2:1"]);
  });

  it("stops at the last aired episode", () => {
    expect(ids(planWindow(show, { s: 2, e: 3 }, 5, undefined, now))).toEqual(["2:3", "2:4"]);
  });

  it("is empty with nothing to start from", () => {
    expect(planWindow(show, null, 3, undefined, now)).toEqual([]);
  });
});

describe("planCleanup", () => {
  const rule = { canonicalKey: "tmdb:tv:1", mediaKey: "tmdb:tv:1", cleanup: "watched" as const, auto: { "1:1": 1, "1:2": 1, "1:3": 1 } };
  const items = [file(1, 1), file(1, 2), file(1, 3), file(1, 4, { canonicalKey: "other", mediaKey: "other" })];
  const watched = new Map([
    ["1:1", now.getTime() - 2 * DAY],
    ["1:2", now.getTime() - 3 * 3600_000],
  ]);
  const watchedAt = (s: number | undefined, e: number) => watched.get(episodeId(s, e)) ?? null;
  const window = [{ s: 1, e: 3 }];

  it("removes watched auto downloads outside the window", () => {
    expect(planCleanup(rule, items, window, watchedAt, now.getTime()).map((it) => it.id)).toEqual(["f1-1", "f1-2"]);
  });

  it("leaves an episode alone just after it finishes (credits, rewatch)", () => {
    const justNow = (s: number | undefined, e: number) => (e === 2 ? now.getTime() - 10 * 60_000 : watchedAt(s, e));
    expect(planCleanup(rule, items, window, justNow, now.getTime()).map((it) => it.id)).toEqual(["f1-1"]);
  });

  it("waits a day under the day policy", () => {
    expect(planCleanup({ ...rule, cleanup: "day" }, items, window, watchedAt, now.getTime()).map((it) => it.id)).toEqual(["f1-1"]);
  });

  it("removes nothing under never", () => {
    expect(planCleanup({ ...rule, cleanup: "never" }, items, window, watchedAt, now.getTime())).toEqual([]);
  });

  it("never touches files the viewer downloaded themselves", () => {
    expect(planCleanup({ ...rule, auto: { "1:2": 1 } }, items, window, watchedAt, now.getTime()).map((it) => it.id)).toEqual(["f1-2"]);
  });

  it("keeps a watched episode that is still inside the window (rewatching)", () => {
    expect(planCleanup(rule, items, [{ s: 1, e: 1 }], watchedAt, now.getTime()).map((it) => it.id)).toEqual(["f1-2"]);
  });
});

describe("episodesThatFit", () => {
  it("queues everything when free space is unknown", () => {
    expect(episodesThatFit(null, [], 3)).toBe(3);
  });

  it("keeps the reserve free, sizing by the show's own files", () => {
    const free = DISK_RESERVE_BYTES + 5 * GB;
    expect(episodesThatFit(free, [file(1, 1), file(1, 2)], 5)).toBe(2);
    expect(episodesThatFit(free, [], 5)).toBe(5);
  });

  it("queues nothing below the reserve", () => {
    expect(episodesThatFit(DISK_RESERVE_BYTES - GB, [], 3)).toBe(0);
  });
});

describe("jobsToResume", () => {
  const rule = { canonicalKey: "tmdb:tv:1", mediaKey: "tmdb:tv:1", auto: { "1:2": 1, "1:3": 1, "1:9": 1 } };
  const job = (e: number, over: Partial<DownloadJob> = {}) =>
    ({ id: `j${e}`, canonicalKey: "tmdb:tv:1", mediaKey: "tmdb:tv:1", isFilm: false, season: 1, episode: e, status: "paused", stage: RESTART_PAUSE_STAGE, ...over }) as DownloadJob;
  const window = [{ s: 1, e: 2 }, { s: 1, e: 3 }];

  it("resumes its own restart-paused jobs inside the window", () => {
    expect(jobsToResume(rule, [job(2), job(3)], window).map((j) => j.id)).toEqual(["j2", "j3"]);
  });

  it("leaves the user's own pauses, manual jobs, other shows and jobs outside the window", () => {
    const jobs = [
      job(2, { stage: "Paused" }),
      job(3, { canonicalKey: "other", mediaKey: "other" }),
      job(9),
      job(3, { id: "running", status: "downloading", stage: "Downloading segments (1/9)" }),
    ];
    expect(jobsToResume(rule, jobs, window)).toEqual([]);
    expect(jobsToResume({ ...rule, auto: {} }, [job(2)], window)).toEqual([]);
  });
});

describe("queuedRecently", () => {
  const now = 10 * DAY;
  it("holds an episode queued within six hours, then lets it retry", () => {
    expect(queuedRecently({ auto: { "1:1": now - 3600_000 } }, "1:1", now)).toBe(true);
    expect(queuedRecently({ auto: { "1:1": now - 7 * 3600_000 } }, "1:1", now)).toBe(false);
    expect(queuedRecently({ auto: {} }, "1:1", now)).toBe(false);
  });
});
