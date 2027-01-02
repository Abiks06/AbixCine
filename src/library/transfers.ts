import type { BatchDownloadState, BatchSeasonSummary, UnavailableEpisode } from "../lib/batchDownload";
import { asksAboutServer, fmtEta, fmtSpeed, type DownloadedEntry, type DownloadJob } from "../lib/downloads";
import { fmtSize } from "../lib/library";

/** Downloads by what they need: an answer, time, a decision to go on, or another try. */

/** One film, or one season of a show. */
export interface Transfer {
  id: string;
  key: string;
  title: string;
  isFilm: boolean;
  season?: number;
  poster?: string;
  jobs: DownloadJob[];
  /** Episodes of the season already on this PC, and how many it will be. */
  saved: number;
  total: number;
  /** Episodes a server is still being looked for. */
  finding: number;
}

export interface Arranged {
  answer: Transfer[];
  active: Transfer[];
  paused: Transfer[];
  failed: Transfer[];
}

type Part = keyof Arranged;
const PART: Partial<Record<DownloadJob["status"], Part>> = {
  awaitingQuality: "answer",
  queued: "active",
  downloading: "active",
  remuxing: "active",
  paused: "paused",
  failed: "failed",
};

const keyOf = (x: { canonicalKey?: string; mediaKey: string }) => x.canonicalKey || x.mediaKey;
const groupOf = (j: DownloadJob) => (j.isFilm ? keyOf(j) : `${keyOf(j)}|${j.season ?? 1}`);
const left = (b: BatchSeasonSummary) => Math.max(0, b.total - b.queued - b.failed);
/** What is moving first, then in the order it was asked for, episodes by number. */
const rank = (j: DownloadJob) => (j.status === "remuxing" ? 0 : j.status === "downloading" ? 1 : 2);

export function arrange(jobs: readonly DownloadJob[], batch: Pick<BatchDownloadState, "seasons">, items: readonly DownloadedEntry[]): Arranged {
  const out: Arranged = { answer: [], active: [], paused: [], failed: [] };
  const at = new Map<string, Transfer>();
  const all = new Map<string, number>();
  const saved = new Map<string, Set<number>>();
  for (const it of items) {
    if (it.isFilm || it.episode == null) continue;
    for (const k of new Set([it.canonicalKey, it.mediaKey])) {
      const id = `${k}|${it.season ?? 1}`;
      (saved.get(id) ?? saved.set(id, new Set()).get(id)!).add(it.episode);
    }
  }
  const put = (part: Part, id: string, make: () => Pick<Transfer, "key" | "title" | "isFilm" | "season" | "poster">) => {
    const k = `${part}:${id}`;
    let t = at.get(k);
    if (!t) {
      t = { ...make(), id, jobs: [], saved: saved.get(id)?.size ?? 0, total: 0, finding: 0 };
      at.set(k, t);
      out[part].push(t);
    }
    return t;
  };
  for (const j of [...jobs].sort((a, b) => a.createdAt - b.createdAt)) {
    const asks = asksAboutServer(j);
    const part = asks ? "answer" : PART[j.status];
    if (!part) continue;
    const id = groupOf(j);
    // Each server is a question of its own, apart from the one about a season's resolution.
    const t = put(part, asks ? j.id : id, () => ({ key: keyOf(j), title: j.title, isFilm: j.isFilm, season: j.isFilm ? undefined : j.season ?? 1, poster: j.posterUrl }));
    t.poster ??= j.posterUrl;
    t.jobs.push(j);
    all.set(id, (all.get(id) ?? 0) + 1);
  }
  for (const b of Object.values(batch.seasons)) {
    const n = left(b);
    if (!n || b.silent) continue;
    put("active", `${b.canonicalKey}|${b.season}`, () => ({ key: b.canonicalKey, title: b.title, isFilm: false, season: b.season })).finding = n;
  }
  for (const part of Object.values(out)) {
    for (const t of part as Transfer[]) {
      t.jobs.sort((a, b) => rank(a) - rank(b) || (a.episode ?? 0) - (b.episode ?? 0));
      t.total = t.isFilm ? 1 : t.saved + (all.get(t.id) ?? 0) + t.finding;
    }
  }
  return out;
}

/** 0 to 100, of the film or the whole season. */
export function percentOf(t: Transfer): number {
  const done = t.jobs.reduce((n, j) => n + (j.percent || 0) / 100, 0);
  return Math.min(100, Math.round((t.isFilm ? done / Math.max(1, t.jobs.length) : (t.saved + done) / Math.max(1, t.total)) * 100));
}

const speedOf = (jobs: readonly DownloadJob[]) => jobs.reduce((n, j) => n + (j.status === "downloading" ? j.speedBps || 0 : 0), 0);

/** Seconds until all of them are done, or nothing while one of them hasn't said how large it is. */
export function secondsLeft(jobs: readonly DownloadJob[]): number | undefined {
  const speed = speedOf(jobs);
  if (!speed || jobs.some((j) => !j.totalBytes && j.status !== "remuxing")) {
    return jobs.length === 1 ? jobs[0].etaSec : undefined;
  }
  return jobs.reduce((n, j) => n + Math.max(0, (j.totalBytes ?? 0) - j.bytesDownloaded), 0) / speed;
}

/** "about 14 min", so the words don't change every second. */
export function aboutLeft(sec?: number): string {
  if (!sec || !Number.isFinite(sec)) return "";
  if (sec < 60) return "less than a minute left";
  const m = Math.round(sec / 60);
  return m < 60 ? `about ${m} min left` : `about ${fmtEta(Math.round(m / 5) * 300)} left`;
}

const dot = (xs: (string | false | undefined | null)[]) => xs.filter(Boolean).join(" · ");

/** What one download is doing, in words. */
export function statusLine(j: DownloadJob): string {
  switch (j.status) {
    case "queued":
      return "Waiting its turn";
    case "remuxing":
      return "Finishing the file";
    case "paused":
      return j.percent >= 1 ? `Paused at ${Math.round(j.percent)}%` : "Paused";
    case "failed":
      return j.error || "It stopped, and the server didn't say why.";
    case "downloading":
      return dot([
        j.bytesDownloaded > 0 && (j.totalBytes ? `${fmtSize(j.bytesDownloaded)} of ${fmtSize(j.totalBytes)}` : fmtSize(j.bytesDownloaded)),
        fmtSpeed(j.speedBps),
        aboutLeft(j.etaSec),
      ]) || "Starting";
    default:
      return "";
  }
}

export function groupLine(t: Transfer): string {
  if (t.isFilm && t.jobs.length === 1) return statusLine(t.jobs[0]);
  const running = t.jobs.filter((j) => j.status === "downloading" || j.status === "remuxing");
  return dot([
    `${t.saved} of ${t.total} saved`,
    t.finding > 0 && `finding a server for ${t.finding}`,
    fmtSpeed(speedOf(running)),
    aboutLeft(t.finding ? undefined : secondsLeft(t.jobs)),
  ]);
}

export function overall(a: Arranged): string {
  const jobs = a.active.flatMap((t) => t.jobs);
  const running = jobs.filter((j) => j.status !== "queued").length;
  const waiting = jobs.length - running;
  return dot([
    running > 0 && `${running} downloading`,
    waiting > 0 && `${waiting} waiting`,
    fmtSpeed(speedOf(jobs)),
    a.active.some((t) => t.finding) ? undefined : aboutLeft(secondsLeft(jobs)),
  ]);
}

/* ------------------------------------------------------------------------ afterwards */

export interface Finished {
  id: string;
  key: string;
  title: string;
  season?: number;
  episodes: number;
  size: number;
  quality?: number;
  at: number;
  entry: DownloadedEntry;
}

/** What was downloaded lately: a season is one line. Files the viewer put there themself aren't downloads. */
export function finished(items: readonly DownloadedEntry[], max = 20): Finished[] {
  const out = new Map<string, Finished>();
  for (const e of items) {
    if (e.providerId === "local-vault" || !e.downloadedAt) continue;
    const id = e.isFilm ? keyOf(e) : `${keyOf(e)}|${e.season ?? 1}`;
    const f = out.get(id);
    if (!f) {
      out.set(id, { id, key: keyOf(e), title: e.title, season: e.isFilm ? undefined : e.season ?? 1, episodes: 1, size: e.fileSize || 0, quality: e.quality, at: e.downloadedAt, entry: e });
      continue;
    }
    f.episodes++;
    f.size += e.fileSize || 0;
    f.quality = Math.max(f.quality ?? 0, e.quality ?? 0) || undefined;
    if (e.downloadedAt > f.at) Object.assign(f, { at: e.downloadedAt, entry: e });
  }
  return [...out.values()].sort((a, b) => b.at - a.at).slice(0, max);
}

/** "Episodes 3, 5 to 8". */
export function episodeList(numbers: readonly number[]): string {
  const xs = [...new Set(numbers)].sort((a, b) => a - b);
  const runs: [number, number][] = [];
  for (const n of xs) {
    const last = runs.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else runs.push([n, n]);
  }
  return `Episode${xs.length === 1 ? "" : "s"} ${runs.map(([a, b]) => (a === b ? a : b === a + 1 ? `${a}, ${b}` : `${a} to ${b}`)).join(", ")}`;
}

export interface Unfound {
  id: string;
  key: string;
  title: string;
  season: number;
  quality: number;
  list: UnavailableEpisode[];
}

export function unfound(list: readonly UnavailableEpisode[]): Unfound[] {
  const out = new Map<string, Unfound>();
  for (const u of list) {
    const id = `${u.canonicalKey}|${u.season}|${u.preferredQuality}|${u.audio ?? ""}`;
    (out.get(id) ?? out.set(id, { id, key: u.canonicalKey, title: u.title, season: u.season, quality: u.preferredQuality, list: [] }).get(id)!).list.push(u);
  }
  return [...out.values()];
}
