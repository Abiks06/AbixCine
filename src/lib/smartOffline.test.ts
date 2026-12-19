import { describe, expect, it } from "vitest";
import type { DownloadedEntry, DownloadJob } from "./downloads";
import type { MediaDetail } from "./types";
import {
  claimDownload,
  committedBytes,
  episodeId,
  episodesThatFit,
  episodesUnderCap,
  episodeWatched,
  jobsToResume,
  placeSignature,
  planCleanup,
  planWindow,
  queuedRecently,
  smartOfflineBytes,
  windowStart,
  DISK_RESERVE_BYTES,
  RESTART_PAUSE_STAGE,
} from "./smartOffline";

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
  const rule = { canonicalKey: "tmdb:tv:1", mediaKey: "tmdb:tv:1", cleanup: "watched" as const, own: { "f1-1": 1, "f1-2": 1, "f1-3": 1 } };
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
    expect(planCleanup({ ...rule, own: { "f1-2": 1 } }, items, window, watchedAt, now.getTime()).map((it) => it.id)).toEqual(["f1-2"]);
  });

  it("keeps a watched episode that is still inside the window (rewatching)", () => {
    expect(planCleanup(rule, items, [{ s: 1, e: 1 }], watchedAt, now.getTime()).map((it) => it.id)).toEqual(["f1-2"]);
  });
});

describe("episodesThatFit", () => {
  it("queues nothing when free space is not a number", () => {
    expect(episodesThatFit(NaN, [], 3)).toBe(0);
  });

  it("counts what running downloads will still write", () => {
    const free = DISK_RESERVE_BYTES + 5 * GB;
    expect(episodesThatFit(free, [], 5, 3 * GB)).toBe(2);
    expect(episodesThatFit(free, [], 5, NaN)).toBe(5);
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
  const rule = { canonicalKey: "tmdb:tv:1", mediaKey: "tmdb:tv:1", own: { j2: 1, j3: 1, j9: 1 } };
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
    expect(jobsToResume({ ...rule, own: {} }, [job(2)], window)).toEqual([]);
  });
});

describe("queuedRecently", () => {
  const now = 10 * DAY;
  it("holds an episode queued within six hours, then lets it retry", () => {
    expect(queuedRecently({ auto: { "1:1": now - 3600_000 }, updatedAt: 0 }, "1:1", now)).toBe(true);
    expect(queuedRecently({ auto: { "1:1": now - 7 * 3600_000 }, updatedAt: 0 }, "1:1", now)).toBe(false);
    expect(queuedRecently({ auto: {}, updatedAt: 0 }, "1:1", now)).toBe(false);
  });

  it("retries at once after the viewer changes the rule", () => {
    expect(queuedRecently({ auto: { "1:1": now - 3600_000 }, updatedAt: now - 60_000 }, "1:1", now)).toBe(false);
  });
});

describe("review fixes: where the window starts", () => {
  const ep = (s: number, e: number, completed = true) => ({ season: s, episode: e, position: 0, duration: 2400, updatedAt: s * 100 + e, completed });

  it("a caught-up ongoing show (position 0 after the last aired episode) has nothing ahead", () => {
    expect(windowStart(show, { season: 2, episode: 4, position: 0, duration: 2400, caughtUp: true }, undefined, now)).toBeNull();
  });

  it("a caught-up show moves on once a new episode airs", () => {
    expect(windowStart(show, { season: 1, episode: 3, position: 0, duration: 2400, caughtUp: true }, undefined, now)).toEqual({ s: 2, e: 1 });
  });

  it("walks past episodes marked watched (marking a season leaves the cursor at its first)", () => {
    const episodes = { "s1:e1": ep(1, 1), "s1:e2": ep(1, 2), "s1:e3": ep(1, 3) };
    expect(windowStart(show, { season: 1, episode: 1, position: 0, duration: 2400, episodes }, undefined, now)).toEqual({ s: 2, e: 1 });
  });

  it("a Special doesn't hijack the window: it follows the latest main-season episode", () => {
    const episodes = { "s1:e2": { ...ep(1, 2), updatedAt: 5 }, "s0:e1": { ...ep(0, 1), updatedAt: 9 } };
    expect(windowStart(show, { season: 0, episode: 1, position: 0, duration: 2400, episodes }, undefined, now)).toEqual({ s: 1, e: 3 });
    expect(windowStart(show, { season: 0, episode: 1, position: 0, duration: 2400, episodes: {} }, undefined, now)).toEqual({ s: 1, e: 1 });
  });

  it("planWindow passes over episodes marked watched out of order", () => {
    const watched = (r: { s: number; e: number }) => r.s === 1 && r.e === 3;
    expect(ids(planWindow(show, { s: 1, e: 2 }, 3, undefined, now, watched))).toEqual(["1:2", "2:1", "2:2"]);
  });
});

describe("review fixes: ownership and space", () => {
  const anime = { canonicalKey: "anilist:1", mediaKey: "anilist:1", cleanup: "watched" as const, own: { sub: 1, dual: 1, cour: 1, d: 1 }, audio: "sub" };
  const copy = (id: string, audio: string, extra: Partial<DownloadedEntry> = {}) =>
    file(1, 1, { id, canonicalKey: "anilist:1", mediaKey: "anilist:1", audio: audio as DownloadedEntry["audio"], ...extra });

  it("cleanup never deletes the viewer's copy in the other audio track", () => {
    const items = [copy("sub", "sub"), copy("dub", "dub")];
    expect(planCleanup(anime, items, [], () => 0, 10 * DAY).map((x) => x.id)).toEqual(["sub"]);
  });

  it("cleans up a dual-audio copy it downloaded, but not the viewer's", () => {
    expect(planCleanup(anime, [copy("dual", "dual")], [], () => 0, 10 * DAY).map((x) => x.id)).toEqual(["dual"]);
    expect(planCleanup(anime, [copy("sub", "sub"), copy("mine", "dual")], [], () => 0, 10 * DAY).map((x) => x.id)).toEqual(["sub"]);
  });

  it("keeps the viewer's own copy of an episode it had downloaded, in the same audio track", () => {
    // The viewer's 4K download takes the place of the rule's 1080p one, under its own id.
    expect(planCleanup(anime, [copy("mine-4k", "sub", { quality: 2160 })], [], () => 0, 10 * DAY)).toEqual([]);
    expect(planCleanup({ ...anime, own: undefined }, [copy("sub", "sub")], [], () => 0, 10 * DAY)).toEqual([]);
  });

  it("owns the downloads it starts, until the viewer starts one again by hand", () => {
    const rule = { canonicalKey: "a", mediaKey: "a", title: "A", keepNext: 2, cleanup: "watched" as const, auto: {}, updatedAt: 0 };
    const all = { a: rule, b: { ...rule, canonicalKey: "b" } };
    const mine = claimDownload(all, { id: "j1", isNew: true, owner: "a" }, 5);
    expect(mine.a.own).toEqual({ j1: 5 });
    expect(mine.b.own).toBeUndefined();
    // Its own failed job, restarted by the rule, stays its own; restarted by the viewer, it's theirs.
    expect(claimDownload(mine, { id: "j1", isNew: false, owner: "a" })).toBe(mine);
    expect(claimDownload(mine, { id: "j1", isNew: false }).a.own).toEqual({});
    // A failed job of the viewer's that the rule restarts is still the viewer's.
    expect(claimDownload(all, { id: "theirs", isNew: false, owner: "a" })).toBe(all);
    expect(claimDownload(mine, { id: "other", isNew: true })).toBe(mine);
    expect(claimDownload(all, { id: "j2", isNew: true, owner: "turned-off" })).toBe(all);
  });

  it("a download under a cour's own key still belongs to the show", () => {
    const items = [copy("cour", "sub", { canonicalKey: "anilist:2", mediaKey: "anilist:2" })];
    expect(planCleanup({ ...anime, keys: ["anilist:2"] }, items, [], () => 0, 10 * DAY).map((x) => x.id)).toEqual(["cour"]);
    expect(planCleanup(anime, items, [], () => 0, 10 * DAY)).toEqual([]);
  });

  it("committedBytes counts what unfinished downloads will still write", () => {
    const j = (status: DownloadJob["status"], total?: number, done = 0) => ({ status, totalBytes: total, bytesDownloaded: done }) as DownloadJob;
    expect(committedBytes([j("downloading", 3 * GB, GB), j("completed", 9 * GB), j("paused"), j("failed", GB)], GB, 2)).toBe(2 * GB + GB + 2 * GB);
  });

  it("restart-paused jobs in the other audio track aren't the rule's to resume", () => {
    const job = { id: "d", canonicalKey: "anilist:1", mediaKey: "anilist:1", isFilm: false, season: 1, episode: 1, audio: "dub", status: "paused", stage: RESTART_PAUSE_STAGE } as DownloadJob;
    expect(jobsToResume(anime, [job], [{ s: 1, e: 1 }])).toEqual([]);
    expect(jobsToResume({ ...anime, audio: "dub" }, [job], [{ s: 1, e: 1 }]).map((x) => x.id)).toEqual(["d"]);
  });
});

describe("placeSignature", () => {
  const base = { season: 1, episode: 3, position: 0, duration: 2400 };
  it("changes when the viewer catches up, marks episodes watched, or flips sub/dub", () => {
    const sig = placeSignature(base, "sub");
    expect(placeSignature({ ...base, caughtUp: true }, "sub")).not.toBe(sig);
    expect(placeSignature({ ...base, episodes: { "s1:e5": { episode: 5, position: 0, duration: 1, updatedAt: 1, completed: true } } }, "sub")).not.toBe(sig);
    expect(placeSignature(base, "dub")).not.toBe(sig);
    expect(placeSignature(base, "sub")).toBe(sig);
  });
});

describe("episodeWatched", () => {
  it("reads seasonless anime progress (s0) as season 1, but never for a real Special", () => {
    const entry = { episodes: { "s0:e1": { episode: 1, position: 0, duration: 1, updatedAt: 1, completed: true } } };
    expect(episodeWatched(entry, 1, 1, true)).toBe(true);
    expect(episodeWatched(entry, 1, 1, false)).toBe(false);
    expect(episodeWatched(entry, 0, 1, true)).toBe(false);
  });

  it("a watched anime Special isn't episode 1 of the show", () => {
    const entry = { episodes: { "s0:e1": { season: 0, episode: 1, position: 0, duration: 1, updatedAt: 1, completed: true } } };
    expect(episodeWatched(entry, 1, 1, true)).toBe(false);
    expect(episodeWatched(entry, 0, 1, true)).toBe(true);
  });
});

describe("storage limit", () => {
  const job = (id: string, extra: Partial<DownloadJob> = {}) => ({ id, status: "downloading", totalBytes: null, bytesDownloaded: 0, ...extra }) as unknown as DownloadJob;

  it("counts only what its rules downloaded, each once", () => {
    const rules: { own: Record<string, number> }[] = [{ own: { "f1-1": 1, j1: 1, j2: 1 } }, { own: { "f1-3": 1 } }];
    const items = [file(1, 1), file(1, 2), file(1, 3)];
    const jobs = [job("j1", { totalBytes: 3 * GB }), job("j2"), job("mine", { totalBytes: 9 * GB }), job("f1-1", { totalBytes: 2 * GB })];
    expect(smartOfflineBytes(rules, items, jobs, GB)).toBe(8 * GB);
    expect(smartOfflineBytes(rules, items, jobs, GB, 2)).toBe(10 * GB);
  });

  it("leaves room for whole episodes only, and no limit means no limit", () => {
    expect(episodesUnderCap(10, 5 * GB, 2 * GB, 4)).toBe(2);
    expect(episodesUnderCap(10, 12 * GB, 2 * GB, 4)).toBe(0);
    expect(episodesUnderCap(0, 999 * GB, GB, 4)).toBe(4);
    expect(episodesUnderCap(undefined, 999 * GB, GB, 4)).toBe(4);
  });
});
