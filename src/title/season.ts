import { batchEpisodeKey, getBatchForSeason, selectMissingEpisodes, type BatchDownloadState, type BatchSeasonSummary } from "../lib/batchDownload";
import { isUnairedEpisode } from "../lib/catalog";
import { computeSeasonDownloadProgress, findDownloadedEpisode, type DownloadedEntry, type DownloadJob, type SeasonDownloadProgress } from "../lib/downloads";
import { fmtLocal } from "../lib/format";
import { epKey, getEpisodesMap, isDone, RESUME_MIN_SEC, type EpisodeProgress, type ProgressEntry } from "../lib/progress";
import type { Episode, MediaDetail } from "../lib/types";

/** One season as its page shows it. Plain functions: `useTitle` gives them what is known now. */

export const PAGE = 50;

/** All that decides how a season looks. */
export interface SeasonFacts {
  d: MediaDetail;
  canonicalKey: string;
  season: number;
  episodes: Episode[];
  audio?: "sub" | "dub";
  /** How many are out, and whether that comes from someone who knows for certain. */
  airedCount?: number;
  airedCountAuthoritative: boolean;
  progress?: ProgressEntry;
  progressKeys: readonly string[];
}
/** What this PC has and is fetching. */
export interface Vault {
  items: DownloadedEntry[];
  jobs: DownloadJob[];
  batch: BatchDownloadState;
}

export const hasAired = (f: SeasonFacts, ep: Episode) =>
  !isUnairedEpisode(ep, { airedCount: f.airedCount, airedCountAuthoritative: f.airedCountAuthoritative, seriesStatus: f.d.status });

const seen = (p?: EpisodeProgress) => Boolean(p && (p.completed || isDone(p.position, p.duration)));

export interface Pages {
  /** Null when they all fit on one. */
  labels: string[] | null;
  current: number;
  shown: Episode[];
}
export function pagesOf(episodes: Episode[], page: number): Pages {
  if (episodes.length <= PAGE) return { labels: null, current: 0, shown: episodes };
  const count = Math.ceil(episodes.length / PAGE);
  const current = Math.max(0, Math.min(page, count - 1));
  return {
    labels: Array.from({ length: count }, (_, p) => `${p * PAGE + 1}–${Math.min(episodes.length, (p + 1) * PAGE)}`),
    current,
    shown: episodes.slice(current * PAGE, current * PAGE + PAGE),
  };
}

/** What is out in this season, and whether they have seen all of it. */
export function watchedState(f: SeasonFacts): { aired: Episode[]; all: boolean } {
  const aired = f.episodes.filter((ep) => hasAired(f, ep));
  const map = getEpisodesMap(f.canonicalKey, [f.d.key, ...f.progressKeys]);
  return {
    aired,
    all: aired.length > 0 && aired.every((ep) => seen(map[epKey(f.season, ep.number)] ?? (f.season === 1 ? map[`s0:e${ep.number}`] : undefined))),
  };
}

/** One season at a glance, for Details. */
export interface SeasonStrip {
  number: number;
  name: string;
  total: number;
  seen: number;
  /** One for each episode, or null when there are too many to tell apart. */
  blocks: ("seen" | "here" | "")[] | null;
  /** The one they are in. */
  now: boolean;
}

const MOST_BLOCKS = 30;

/** Every season that is out, and which of its episodes they have seen. It needs no episode lists. */
export function seasonStrips({ d, canonicalKey, progress, progressKeys }: Pick<SeasonFacts, "d" | "canonicalKey" | "progress" | "progressKeys">): SeasonStrip[] {
  const map = getEpisodesMap(canonicalKey, [d.key, ...progressKeys]);
  const done = Object.entries(map).flatMap(([key, p]) => {
    const [, s, e] = key.match(/^s(\d+):e(\d+)$/) ?? [];
    return e && seen(p) ? [{ season: Number(s) || 1, episode: Number(e) }] : [];
  });
  let before = 0;
  return (d.seasons ?? []).map((s) => {
    const total = s.episodeCount;
    const here = progress?.episode != null && (progress.season || 1) === s.number ? progress.episode : null;
    const numbers = done.filter((x) => x.season === s.number).map((x) => x.episode);
    // Some long shows count on from the season before.
    const from = [...numbers, here ?? 0].some((n) => n > total) ? before : 0;
    before += total;
    const inIt = new Set(numbers.map((n) => n - from).filter((n) => n >= 1 && n <= total));
    return {
      number: s.number,
      name: s.name || `Season ${s.number}`,
      total,
      seen: inIt.size,
      blocks: total > MOST_BLOCKS ? null : Array.from({ length: total }, (_, i) => (inIt.has(i + 1) ? "seen" : here === i + 1 + from ? "here" : "")),
      now: here !== null,
    };
  });
}

export type SeasonAction =
  /** Some are on their way. */
  | { kind: "stop"; done: number; total: number }
  /** None is, but some wait: paused, failed, or for a choice. */
  | { kind: "clear"; held: number }
  | { kind: "saved" }
  | { kind: "get"; missing: number; whole: boolean };

export interface SeasonDownloads {
  progress: SeasonDownloadProgress;
  batch?: BatchSeasonSummary;
  action: SeasonAction;
  /** There is something to show a progress bar for. */
  bar: boolean;
  canStop: boolean;
  /** Stopping would end more than one download. */
  stopAsks: boolean;
}

export function seasonDownloads(f: SeasonFacts, { items, jobs, batch: queue }: Vault): SeasonDownloads {
  const { canonicalKey, season, audio, airedCount, airedCountAuthoritative, episodes } = f;
  const opts = { canonicalKey, season, audio, items, jobs, airedCount, airedCountAuthoritative, seriesStatus: f.d.status };
  const progress = computeSeasonDownloadProgress(episodes, opts);
  const missing = selectMissingEpisodes(episodes, opts).length;
  const batch = getBatchForSeason(queue, canonicalKey, season);
  const held = progress.paused + progress.awaitingQuality + progress.failed;
  const live = progress.active + held;
  const action: SeasonAction = batch
    ? { kind: "stop", done: batch.queued, total: batch.total }
    : progress.active > 0
      ? { kind: "stop", done: progress.completed, total: progress.total }
      : missing > 0
        ? { kind: "get", missing, whole: missing >= episodes.length }
        : live > 0
          ? { kind: "clear", held }
          : { kind: "saved" };
  return {
    progress,
    batch,
    action,
    bar: progress.total > 0 && (progress.completed > 0 || live > 0 || Boolean(batch)),
    canStop: Boolean(batch) || live > 0,
    stopAsks: Boolean(batch) || live > 1,
  };
}

export interface EpisodeDownload {
  entry?: DownloadedEntry;
  job?: DownloadJob;
  /** Its server is still being looked for. */
  resolving: boolean;
  /** How far along, 0–100, while it is running or paused. */
  percent: number | null;
}

export function episodeDownload(f: SeasonFacts, episode: number, { items, jobs, batch }: Vault): EpisodeDownload {
  const { canonicalKey, season, audio } = f;
  const job = jobs.find(
    (j) =>
      !j.isFilm &&
      j.status !== "cancelled" &&
      j.status !== "completed" &&
      (j.canonicalKey === canonicalKey || j.mediaKey === canonicalKey) &&
      (j.season == null || j.season === season) &&
      j.episode === episode &&
      (!audio || !j.audio || j.audio === "dual" || j.audio === audio),
  );
  return {
    entry: findDownloadedEpisode(canonicalKey, season, episode, audio, items),
    job,
    resolving: batch.pendingKeys.has(batchEpisodeKey(canonicalKey, season, episode, audio)),
    percent: job && ["queued", "downloading", "remuxing", "paused"].includes(job.status) ? job.percent || 0 : null,
  };
}

export interface EpisodeRow {
  ep: Episode;
  aired: boolean;
  /** "Airs 28 Dec" or "TBA", before it has. */
  airs: string;
  /** What it is about, or when it aired when nothing better is known. */
  note: string;
  watched: boolean;
  /** The one they are on. */
  current: boolean;
  ribbon: "Caught up" | "Resume" | "Up next" | null;
  minutesLeft: number | null;
  /** 0–1 of the way through, when they stopped part-way. */
  part: number | null;
  /** How long marking it watched should say it is. */
  seconds: number;
  download?: EpisodeDownload;
}

export interface EpisodeRows {
  rows: EpisodeRow[];
  /**
   * Episodes already watched before the one they're on fold into a single row, so the list opens
   * where they are instead of making them scroll past everything they've seen.
   */
  watchedRun: number;
}

const day = (iso: string, opts: Intl.DateTimeFormatOptions) => fmtLocal(new Date(`${iso}T12:00:00`), opts);

export function episodeRows(f: SeasonFacts, shown: Episode[], vault?: Vault): EpisodeRows {
  const { d, season, progress, audio } = f;
  // One merged map for the whole page of episodes: building it per card costs hundreds of copies.
  const sources = new Set(shown.flatMap((ep) => (ep.sourceKey ? [ep.sourceKey] : [])));
  const map = getEpisodesMap(f.canonicalKey, [d.key, ...sources, ...f.progressKeys]);
  const recordOf = (ep: Episode) => {
    const part = ep.courEpisode ?? ep.number;
    return map[epKey(season, ep.number)] ?? (season === 1 ? map[`s0:e${ep.number}`] : undefined) ?? map[epKey(undefined, part)] ?? map[`s1:e${part}`];
  };
  const here = progress?.episode != null && (progress.season ?? season) === season ? progress.episode : undefined;

  let watchedRun = 0;
  if (here != null) while (watchedRun < shown.length && shown[watchedRun].number < here && seen(recordOf(shown[watchedRun]))) watchedRun++;
  if (watchedRun < 3) watchedRun = 0;

  const rows = shown.map((ep): EpisodeRow => {
    const record = recordOf(ep);
    const watched = seen(record);
    const stopped = record && !watched && record.position > RESUME_MIN_SEC ? record : undefined;
    const current = here === ep.number;
    // Matches the Play button: a rewatch paused part-way is "Resume", not "Up next".
    const partWay = stopped || (current && !progress?.upNext && (progress?.position ?? 0) > RESUME_MIN_SEC);
    return {
      ep,
      aired: hasAired(f, ep),
      airs: ep.airDate ? `Airs ${day(ep.airDate, { month: "short", day: "numeric" })}` : "TBA",
      note:
        ep.overview ||
        (ep.airDate
          ? day(ep.airDate, { month: "short", day: "numeric", year: "numeric" })
          : audio ? (audio === "dub" ? "English dub" : "Japanese audio · English subtitles") : ""),
      watched,
      current,
      ribbon: current && progress?.caughtUp ? "Caught up" : partWay ? "Resume" : current ? "Up next" : null,
      minutesLeft: stopped && stopped.duration > 0 ? Math.max(1, Math.round((stopped.duration - stopped.position) / 60)) : null,
      part: stopped && stopped.duration > 0 ? Math.min(1, stopped.position / stopped.duration) : null,
      seconds: record?.duration || (ep.runtime ?? d.runtime ?? 24) * 60,
      download: vault && episodeDownload(f, ep.number, vault),
    };
  });
  return { rows, watchedRun };
}
