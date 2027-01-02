import { invoke, isTauri } from "@tauri-apps/api/core";
import { useMemo, useSyncExternalStore } from "react";
import { cancelOwnedBatchTasks, isEpisodeBatchPending, pendingBatchCount, pendingOwnedBatchCount, queueEpisodeDownload, selectMissingEpisodes } from "./batchDownload";
import { getDetail, getSeasonEpisodes } from "./catalog";
import {
  asksAboutServer,
  downloadsFolderSettled,
  downloadsInitialized,
  downloadsReady,
  getDownloadedEntries,
  getDownloadJobs,
  onDownloadStarted,
  removeDownloadedItem,
  resumeInterruptedDownloads,
  type DownloadedEntry,
  type DownloadJob,
  type DownloadStarted,
} from "./downloads";
import { resolveNextEpisode } from "./normalizer";
import { getRawEntry, hasProgress, isDone, subscribeProgress, type EpisodeProgress, type ProgressEntry } from "./progress";
import {
  audioFor,
  getDownloadQuality,
  getSettings,
  normalizeDownloadFormat,
  normalizeDownloadQualityPolicy,
  subscribeSettings,
  type Audio,
} from "./settings";
import { isFilm, type Episode, type MediaDetail } from "./types";
import { plainReason } from "./errorText";

/*
 * Smart Offline: "keep the next N unwatched episodes of this show downloaded".
 *
 * Per show, on this PC (downloads are per device, so the rules are too). Whenever the viewer's
 * place in a show moves (an episode finishes), the window of the next N episodes is recomputed
 * with the same next-episode logic the player uses (seasons, cours, unaired episodes), missing
 * ones are queued through the normal episode queue, and episodes this rule downloaded that have
 * been watched are removed per the rule's cleanup policy. Files the viewer downloaded themselves
 * are never removed.
 */

export type CleanupPolicy = "watched" | "day" | "never";

export interface SmartOfflineRule {
  canonicalKey: string;
  /** Catalog key to load details with (the title page's key). */
  mediaKey: string;
  title: string;
  keepNext: number;
  cleanup: CleanupPolicy;
  /** Episodes this rule queued (`season:episode`) and when, so a failed one isn't retried every run. */
  auto: Record<string, number>;
  /**
   * Downloads this rule started (a file keeps its job's id) and when: the only files its cleanup
   * may delete. An episode's mark isn't enough, as the viewer's own copy can replace the rule's.
   */
  own?: Record<string, number>;
  updatedAt: number;
}

export const KEEP_NEXT_OPTIONS = [2, 3, 5, 10] as const;
export const SMART_OFFLINE_DEFAULTS = { keepNext: 3, cleanup: "day" as CleanupPolicy };
/** What a show starts with: the choices in Settings, or the defaults above. */
export function smartOfflineDefaults(s = getSettings()): { keepNext: number; cleanup: CleanupPolicy } {
  return {
    keepNext: s.smartOfflineKeepNext ?? SMART_OFFLINE_DEFAULTS.keepNext,
    cleanup: s.smartOfflineCleanup ?? SMART_OFFLINE_DEFAULTS.cleanup,
  };
}
/** Never queue past this much free space on the downloads drive. */
export const DISK_RESERVE_BYTES = 5 * 1024 ** 3;
/** Size assumed per episode before any of the show is downloaded. */
const DEFAULT_EPISODE_BYTES = 1024 ** 3;
const DAY_MS = 24 * 3600_000;
/** "After watching" still waits this long: the file may be playing its credits, or be rewatched. */
export const WATCHED_GRACE_MS = 2 * 3600_000;
/** An auto key with neither a file nor a job this long after queueing was dropped somewhere. */
const AUTO_KEY_STALE_MS = 6 * 3600_000;
const STORE_KEY = "abx.smartOffline.v1";

// ---------- rules store ----------

type Rules = Record<string, SmartOfflineRule>;
let rules: Rules = load();
const ruleListeners = new Set<() => void>();

function load(): Rules {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(STORE_KEY) : null;
    const parsed = raw ? (JSON.parse(raw) as Rules) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function save(next: Rules) {
  rules = next;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(next));
  } catch {
    /* storage full or unavailable: the rule still applies for this session */
  }
  ruleListeners.forEach((l) => l());
}

const subscribeRules = (cb: () => void) => {
  ruleListeners.add(cb);
  return () => {
    ruleListeners.delete(cb);
  };
};

export function getSmartOfflineRules(): SmartOfflineRule[] {
  return Object.values(rules);
}

/** Every show's rule, newest first (the Settings list). */
export function useSmartOfflineRules(): SmartOfflineRule[] {
  const all = useSyncExternalStore(subscribeRules, () => rules);
  return useMemo(() => Object.values(all).sort((a, b) => b.updatedAt - a.updatedAt), [all]);
}

export function getSmartOfflineRule(canonicalKey: string): SmartOfflineRule | undefined {
  return rules[canonicalKey];
}

export function useSmartOfflineRule(canonicalKey: string): SmartOfflineRule | undefined {
  return useSyncExternalStore(subscribeRules, () => rules[canonicalKey]);
}

/** Turn the rule on (or change it). Unchanged fields keep their values. */
export function setSmartOfflineRule(
  show: { canonicalKey: string; mediaKey: string; title: string },
  patch: Partial<Pick<SmartOfflineRule, "keepNext" | "cleanup">> = {},
): void {
  const prev = rules[show.canonicalKey];
  const keepNext = Math.min(10, Math.max(1, Math.round(patch.keepNext ?? prev?.keepNext ?? smartOfflineDefaults().keepNext)));
  save({
    ...rules,
    [show.canonicalKey]: {
      canonicalKey: show.canonicalKey,
      mediaKey: show.mediaKey,
      title: show.title,
      keepNext,
      cleanup: patch.cleanup ?? prev?.cleanup ?? smartOfflineDefaults().cleanup,
      auto: prev?.auto ?? {},
      own: prev?.own ?? {},
      updatedAt: Date.now(),
    },
  });
}

/** Turn the rule off. Files it downloaded stay, as ordinary downloads. */
export function clearSmartOfflineRule(canonicalKey: string): void {
  cancelOwnedBatchTasks(canonicalKey);
  if (!rules[canonicalKey]) return;
  const next = { ...rules };
  delete next[canonicalKey];
  save(next);
  statusFor(canonicalKey, null);
}

function patchAuto(canonicalKey: string, fn: (auto: Record<string, number>) => Record<string, number>) {
  const rule = rules[canonicalKey];
  if (!rule) return;
  save({ ...rules, [canonicalKey]: { ...rule, auto: fn({ ...rule.auto }) } });
}

/**
 * The rules after a download started. A rule owns the downloads it started itself, but not a job of
 * the viewer's it merely restarted; and one the viewer starts again by hand becomes theirs.
 */
export function claimDownload(all: Rules, e: DownloadStarted, now = Date.now()): Rules {
  if (e.owner) {
    const rule = all[e.owner];
    if (!rule || !e.isNew) return all;
    return { ...all, [e.owner]: { ...rule, own: { ...rule.own, [e.id]: now } } };
  }
  let next = all;
  for (const [key, rule] of Object.entries(all)) {
    if (!rule.own || !(e.id in rule.own)) continue;
    const own = { ...rule.own };
    delete own[e.id];
    next = { ...next, [key]: { ...rule, own } };
  }
  return next;
}

onDownloadStarted((e) => {
  const next = claimDownload(rules, e);
  if (next !== rules) save(next);
});

function patchOwn(canonicalKey: string, fn: (own: Record<string, number>) => void) {
  const rule = rules[canonicalKey];
  if (!rule) return;
  const own = { ...rule.own };
  fn(own);
  save({ ...rules, [canonicalKey]: { ...rule, own } });
}

// ---------- status (for the title page control) ----------

export type SmartOfflineStatus =
  | { state: "ok"; queued: number; kept: number; at: number }
  | { state: "lowDisk"; freeBytes: number; queued: number; at: number }
  | { state: "overCap"; maxGb: number; queued: number; at: number }
  | { state: "offline" | "error"; message?: string; at: number };

let statuses: Record<string, SmartOfflineStatus> = {};
const statusListeners = new Set<() => void>();
function statusFor(canonicalKey: string, s: SmartOfflineStatus | null) {
  const next = { ...statuses };
  if (s) next[canonicalKey] = s;
  else delete next[canonicalKey];
  statuses = next;
  statusListeners.forEach((l) => l());
}
export function useSmartOfflineStatus(canonicalKey: string): SmartOfflineStatus | undefined {
  return useSyncExternalStore(
    (cb) => {
      statusListeners.add(cb);
      return () => {
        statusListeners.delete(cb);
      };
    },
    () => statuses[canonicalKey],
  );
}

// ---------- planning (pure) ----------

export type EpisodeRef = { s: number; e: number };
export const episodeId = (season: number | undefined | null, episode: number) => `${season ?? 1}:${episode}`;

type PlaceEntry = Pick<ProgressEntry, "season" | "episode" | "position" | "duration" | "upNext" | "finished" | "caughtUp" | "episodes">;

/** Anime progress keeps seasonless episodes as `s0:eN`; elsewhere season 0 means Specials. */
export const isSeasonlessKind = (detail: Pick<MediaDetail, "kind" | "key">) => detail.kind === "anime" || detail.key.startsWith("anilist:");

/**
 * This episode's own progress record in the entry. Anime saved without a season and real Specials
 * share the `s0:eN` keys; only a Special's record carries `season: 0`.
 */
export function episodeRecord(entry: Pick<ProgressEntry, "episodes"> | undefined, s: number, e: number, seasonless: boolean): EpisodeProgress | undefined {
  const map = entry?.episodes;
  if (!map) return undefined;
  const own = map[`s${s}:e${e}`];
  if (!seasonless) return own;
  if (s === 0) return own?.season === 0 ? own : undefined;
  if (own || s !== 1) return own;
  const zero = map[`s0:e${e}`];
  return zero && zero.season == null ? zero : undefined;
}

const recordWatched = (p: EpisodeProgress | undefined) => !!p && (p.completed === true || (p.duration > 0 && isDone(p.position, p.duration)));

/** Watched by playing to the end or by marking it watched. */
export function episodeWatched(entry: Pick<ProgressEntry, "episodes"> | undefined, s: number, e: number, seasonless: boolean): boolean {
  return recordWatched(episodeRecord(entry, s, e, seasonless));
}

/** A Special is no place in the main story: the window follows the latest main-season episode. */
function mainlineCursor(entry: PlaceEntry): PlaceEntry | undefined {
  let best: EpisodeProgress | undefined;
  for (const [k, p] of Object.entries(entry.episodes ?? {})) {
    const m = /^s(\d+):e(\d+)$/.exec(k);
    if (!m || Number(m[1]) <= 0 || !hasProgress(p)) continue;
    if (!best || p.updatedAt > best.updatedAt) best = { ...p, season: Number(m[1]), episode: Number(m[2]) };
  }
  if (!best) return undefined;
  return { season: best.season, episode: best.episode, position: best.position, duration: best.duration, episodes: entry.episodes };
}

const MAX_WALK = 2000;

/**
 * The first episode the window starts at: the one in progress, the one after a finished one
 * (progress keeps an `upNext` pointer), or the first episode for a show not started yet; past
 * any episodes already marked watched (marking a whole season leaves the cursor at its first).
 * Null when there's nothing unwatched ahead.
 */
export function windowStart(detail: MediaDetail, entry: PlaceEntry | undefined, audio?: Audio, now = new Date()): EpisodeRef | null {
  if (isFilm(detail)) return null;
  const seasonless = isSeasonlessKind(detail);
  const next = (r: EpisodeRef): EpisodeRef | null => {
    const n = resolveNextEpisode(detail, r.s, r.e, audio, now);
    return n ? { s: n.s ?? r.s, e: n.e } : null;
  };
  const cur = entry && entry.season === 0 ? mainlineCursor(entry) : entry;
  let start: EpisodeRef | null;
  if (!cur || cur.episode == null) {
    const first = [...(detail.seasons ?? [])]
      .filter((s) => s.number > 0 && s.episodeCount > 0 && s.status !== "upcoming")
      .sort((a, b) => a.number - b.number)[0];
    start = first ? { s: first.number, e: 1 } : detail.episodeCount && detail.episodeCount > 0 ? { s: 1, e: 1 } : null;
  } else {
    if (cur.finished) return null;
    const here = { s: cur.season ?? 1, e: cur.episode };
    // Finishing the latest aired episode of an ongoing show leaves position 0 with `caughtUp`.
    const watched =
      !cur.upNext &&
      (Boolean(cur.caughtUp) || (cur.duration > 0 && isDone(cur.position, cur.duration)) || episodeWatched(entry, here.s, here.e, seasonless));
    start = watched ? next(here) : here;
  }
  for (let i = 0; start && i < MAX_WALK && episodeWatched(entry, start.s, start.e, seasonless); i++) start = next(start);
  return start;
}

/**
 * `start` and the unwatched episodes after it, up to `n` in all, stopping at the end of what has
 * aired. Episodes marked watched out of order are passed over.
 */
export function planWindow(
  detail: MediaDetail,
  start: EpisodeRef | null,
  n: number,
  audio?: Audio,
  now = new Date(),
  watched: (r: EpisodeRef) => boolean = () => false,
): EpisodeRef[] {
  const out: EpisodeRef[] = [];
  let cur = start;
  for (let i = 0; cur && out.length < n && i < MAX_WALK; i++) {
    if (out.length === 0 || !watched(cur)) out.push(cur);
    const next = resolveNextEpisode(detail, cur.s, cur.e, audio, now);
    cur = next ? { s: next.s ?? cur.s, e: next.e } : null;
  }
  return out;
}

/** Which downloads belong to the show: any of its keys, and its audio track when it has one. */
export type ShowRef = Pick<SmartOfflineRule, "canonicalKey" | "mediaKey"> & { keys?: (string | undefined)[]; audio?: string };

function ownsKey(show: ShowRef, x: { canonicalKey?: string; mediaKey?: string }): boolean {
  const keys = new Set([show.canonicalKey, show.mediaKey, ...(show.keys ?? [])].filter(Boolean));
  return (!!x.canonicalKey && keys.has(x.canonicalKey)) || (!!x.mediaKey && keys.has(x.mediaKey));
}
/** A dual-audio file serves either track, as everywhere else downloads are matched. */
const sameAudio = (show: ShowRef, a?: string | null) => !show.audio || !a || a === "dual" || a === show.audio;

/** Downloaded files of this show (of its audio track, when it has one). */
export function showEntries(show: ShowRef, items: DownloadedEntry[]): DownloadedEntry[] {
  return items.filter((it) => !it.isFilm && it.episode != null && ownsKey(show, it) && sameAudio(show, it.audio));
}

/**
 * Files the cleanup policy removes: downloaded by this rule, outside the window, and watched
 * (`watchedAt` gives when, or null if not watched) long enough ago for the policy. Any other copy
 * of those episodes is the viewer's.
 */
export function planCleanup(
  rule: ShowRef & Pick<SmartOfflineRule, "cleanup" | "own">,
  items: DownloadedEntry[],
  window: EpisodeRef[],
  watchedAt: (season: number | undefined, episode: number) => number | null,
  now = Date.now(),
): DownloadedEntry[] {
  if (rule.cleanup === "never") return [];
  const keep = new Set(window.map((w) => episodeId(w.s, w.e)));
  return showEntries(rule, items).filter((it) => {
    if (rule.own?.[it.id] == null || keep.has(episodeId(it.season, it.episode!))) return false;
    const at = watchedAt(it.season, it.episode!);
    if (at == null) return false;
    return now - at >= (rule.cleanup === "watched" ? WATCHED_GRACE_MS : DAY_MS);
  });
}

/** Average size of the show's downloaded episodes (1 GB before there are any). */
export function averageEpisodeBytes(showItems: DownloadedEntry[]): number {
  const sizes = showItems.map((it) => it.fileSize).filter((n) => Number.isFinite(n) && n > 0);
  return sizes.length ? sizes.reduce((a, b) => a + b, 0) / sizes.length : DEFAULT_EPISODE_BYTES;
}

/**
 * How many more episodes fit on the drive, keeping DISK_RESERVE_BYTES free. `committedBytes` is
 * what downloads already under way (any show) will still write.
 */
export function episodesThatFit(freeBytes: number, showItems: DownloadedEntry[], wanted: number, committedBytes = 0): number {
  if (!Number.isFinite(freeBytes)) return 0;
  const room = freeBytes - DISK_RESERVE_BYTES - (Number.isFinite(committedBytes) ? Math.max(0, committedBytes) : 0);
  return Math.max(0, Math.min(wanted, Math.floor(room / averageEpisodeBytes(showItems))));
}

const LIVE: ReadonlySet<DownloadJob["status"]> = new Set(["queued", "downloading", "remuxing", "paused", "awaitingQuality"]);

/** What unfinished downloads (all shows) will still write, estimating unknown sizes at `per`. */
export function committedBytes(jobs: DownloadJob[], per: number, pendingTasks = 0): number {
  let sum = pendingTasks * per;
  for (const j of jobs) {
    if (!LIVE.has(j.status)) continue;
    const total = j.totalBytes && j.totalBytes > 0 ? j.totalBytes : per;
    sum += Math.max(0, total - (j.bytesDownloaded || 0));
  }
  return sum;
}

/**
 * Space Smart Offline's downloads take up, all shows together: its files, and what its unfinished
 * jobs will come to. Copies the viewer downloaded don't count against its limit.
 */
export function smartOfflineBytes(
  all: Pick<SmartOfflineRule, "own">[],
  items: DownloadedEntry[],
  jobs: DownloadJob[],
  per = DEFAULT_EPISODE_BYTES,
  pendingOwned = 0,
): number {
  const own = new Set(all.flatMap((r) => Object.keys(r.own ?? {})));
  let sum = Math.max(0, pendingOwned) * per;
  const filed = new Set<string>();
  for (const it of items) {
    if (!own.has(it.id)) continue;
    filed.add(it.id);
    sum += it.fileSize > 0 ? it.fileSize : 0;
  }
  for (const j of jobs) {
    if (own.has(j.id) && !filed.has(j.id) && LIVE.has(j.status)) sum += j.totalBytes && j.totalBytes > 0 ? j.totalBytes : per;
  }
  return sum;
}

/** How many more episodes the storage limit leaves room for. */
export function episodesUnderCap(maxGb: number | undefined, usedBytes: number, per: number, wanted: number): number {
  if (!maxGb || maxGb <= 0) return wanted;
  return Math.max(0, Math.min(wanted, Math.floor((maxGb * 1024 ** 3 - usedBytes) / per)));
}

/** The show's own episode jobs, whatever their state. */
function isShowJob(show: ShowRef, j: DownloadJob): boolean {
  return !j.isFilm && j.episode != null && ownsKey(show, j) && sameAudio(show, j.audio);
}

/**
 * Closing the app (or a crash) pauses every unfinished job with this stage; the viewer's own
 * pauses read just "Paused".
 */
export const RESTART_PAUSE_STAGE = "Paused (app restarted)";

/**
 * Jobs this rule started, still inside the window, that are paused only because the app closed.
 * Downloads resumes all such jobs itself shortly after start-up; this catches any left over (while
 * paused they count as live, so they would sit there forever). Asking twice resumes nothing twice.
 */
export function jobsToResume(rule: ShowRef & Pick<SmartOfflineRule, "own">, jobs: DownloadJob[], window: EpisodeRef[]): DownloadJob[] {
  const inWindow = new Set(window.map((w) => episodeId(w.s, w.e)));
  return jobs.filter((j) => {
    if (!isShowJob(rule, j) || j.status !== "paused" || !j.stage?.startsWith(RESTART_PAUSE_STAGE)) return false;
    return rule.own?.[j.id] != null && inWindow.has(episodeId(j.season, j.episode!));
  });
}

/**
 * An episode this rule queued less than AUTO_KEY_STALE_MS ago, and since the viewer last changed
 * the rule, is still being looked for, or its attempt failed or was cancelled: don't queue it again
 * until the mark goes stale (one retry per 6h instead of a new attempt, and a toast, on every run).
 */
export function queuedRecently(rule: Pick<SmartOfflineRule, "auto" | "updatedAt">, id: string, now = Date.now()): boolean {
  const at = rule.auto[id];
  return at != null && at >= (rule.updatedAt ?? 0) && now - at < AUTO_KEY_STALE_MS;
}

/** Where the viewer is in a show: when it changes, the window moves. */
export function placeSignature(entry: PlaceEntry | undefined, audio?: string): string {
  if (!entry) return `-:${audio ?? ""}`;
  const done = entry.duration > 0 && isDone(entry.position, entry.duration);
  const watchedCount = Object.values(entry.episodes ?? {}).filter(recordWatched).length;
  return [
    entry.season ?? "",
    entry.episode ?? "",
    entry.upNext ? 1 : 0,
    done ? 1 : 0,
    entry.finished ? 1 : 0,
    entry.caughtUp ? 1 : 0,
    watchedCount,
    audio ?? "",
  ].join(":");
}

// ---------- running ----------

function hasLiveJob(show: ShowRef, id: string, jobs: DownloadJob[]): boolean {
  return jobs.some((j) => isShowJob(show, j) && episodeId(j.season, j.episode!) === id && j.status !== "cancelled" && (j.status !== "failed" || asksAboutServer(j)));
}

/** Room left on the drive holding the downloads folder, or null when it can't be told. */
export async function freeBytes(): Promise<number | null> {
  const root = getSettings().downloadsPath;
  if (!root) return null;
  const n = await invoke<number>("disk_free_bytes", { path: root }).catch(() => null);
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

const audioOf = (detail: MediaDetail, rule: SmartOfflineRule) =>
  isSeasonlessKind(detail) ? audioFor(rule.canonicalKey, [rule.mediaKey, detail.key]) : undefined;

/** Bring one show's downloads in line with its rule. */
export async function runSmartOffline(canonicalKey: string): Promise<void> {
  const rule = rules[canonicalKey];
  if (!rule || !isTauri()) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    statusFor(canonicalKey, { state: "offline", at: Date.now() });
    return;
  }
  // Without a downloads folder, queueing would open the folder dialog from the background: the
  // pill asks instead. And until the folder's files and jobs are loaded, every episode looks
  // missing and every mark looks orphaned, so nothing is decided before then.
  if (!getSettings().downloadsPath) {
    statusFor(canonicalKey, { state: "error", message: "noFolder", at: Date.now() });
    return;
  }
  await downloadsReady(20_000);
  await downloadsFolderSettled();
  if (!downloadsInitialized()) {
    statusFor(canonicalKey, { state: "error", message: "notReady", at: Date.now() });
    return;
  }
  /** Gone once the viewer turns the rule off or changes it: then this run stops, and the change has its own. */
  const live = () => {
    const now = rules[canonicalKey];
    return now?.keepNext === rule.keepNext && now.cleanup === rule.cleanup ? now : undefined;
  };
  try {
    const detail = await getDetail(rule.mediaKey);
    if (!live()) return;
    const audio = audioOf(detail, rule);
    const seasonless = isSeasonlessKind(detail);
    // Multi-cour anime: downloads may carry a cour's own key.
    const courKeys = [...(detail.seasons ?? []), ...(detail.specials ?? [])].flatMap((x) => [x.key, ...(x.cours?.map((c) => c.key) ?? [])]);
    const show: ShowRef = { ...rule, keys: [detail.canonicalKey, detail.key, ...courKeys], audio };
    const entry = getRawEntry(canonicalKey, [rule.mediaKey, detail.key, detail.canonicalKey, ...courKeys]);
    const window = planWindow(detail, windowStart(detail, entry, audio), rule.keepNext, audio, new Date(), (r) =>
      episodeWatched(entry, r.s, r.e, seasonless),
    );
    const watchedAt = (season: number | undefined, episode: number) => {
      const p = episodeRecord(entry, season ?? 1, episode, seasonless);
      return recordWatched(p) ? p!.updatedAt : null;
    };

    // Cleanup first: it frees room for what's next. A failed delete (the file is open somewhere)
    // keeps the entry and the rule's claim on it, so the next run tries again.
    for (const it of planCleanup({ ...show, cleanup: rule.cleanup, own: live()?.own }, getDownloadedEntries(), window, watchedAt)) {
      await downloadsFolderSettled();
      if (!live()) return;
      if (!(await removeDownloadedItem(it.id, true, { silent: true }))) continue;
      if (getDownloadedEntries().some((x) => x.id === it.id)) continue;
      patchOwn(canonicalKey, (own) => delete own[it.id]);
      patchAuto(canonicalKey, (auto) => {
        delete auto[episodeId(it.season, it.episode!)];
        return auto;
      });
    }

    // Forget auto keys whose file and job are both gone (removed by hand, or the job failed).
    const items = getDownloadedEntries();
    const jobs = getDownloadJobs();
    const have = new Set(showEntries(show, items).map((it) => episodeId(it.season, it.episode!)));
    patchAuto(canonicalKey, (auto) => {
      for (const [id, at] of Object.entries(auto)) {
        if (!have.has(id) && !hasLiveJob(show, id, jobs) && Date.now() - at > AUTO_KEY_STALE_MS) delete auto[id];
      }
      return auto;
    });

    // Likewise its claims on downloads that are gone (ignoring completed jobs superseded by a newer copy).
    const known = new Set([...items, ...jobs.filter((j) => j.status !== "completed")].map((x) => x.id));
    patchOwn(canonicalKey, (own) => {
      for (const [id, at] of Object.entries(own)) if (!known.has(id) && Date.now() - at > AUTO_KEY_STALE_MS) delete own[id];
    });

    // Pick up its own downloads that closing the app paused.
    const interrupted = jobsToResume({ ...show, own: live()?.own }, jobs, window).map((j) => j.id);
    if (interrupted.length) await resumeInterruptedDownloads(interrupted);

    // Queue what's missing from the window, as far as the disk allows.
    const s = getSettings();
    const quality = getDownloadQuality(s);
    const format = normalizeDownloadFormat(s.downloadFormat);
    // Nobody is there to answer a quality question for a background download: take the best.
    const policy = normalizeDownloadQualityPolicy(s.downloadQualityPolicy);
    const unattended = policy === "ask" ? "best" : policy;
    const cKey = detail.canonicalKey ?? detail.key;
    const bySeason = new Map<number, number[]>();
    for (const w of window) bySeason.set(w.s, [...(bySeason.get(w.s) ?? []), w.e]);
    const missing: { season: number; ep: Episode }[] = [];
    let listFailed = false;
    for (const [season, numbers] of bySeason) {
      const all = await getSeasonEpisodes(detail, season);
      if (!live()) return;
      const eps = all.filter((ep) => numbers.includes(ep.number));
      if (eps.length === 0) listFailed = true;
      const seasonObj = detail.seasons?.find((x) => x.number === season);
      const verified = Boolean(seasonObj?.airedCountVerified || detail.key.startsWith("anilist:"));
      const notHere = selectMissingEpisodes(eps, {
        canonicalKey: cKey,
        season,
        audio,
        items,
        jobs,
        ...(verified && seasonObj ? { airedCount: seasonObj.episodeCount, airedCountAuthoritative: true } : {}),
        seriesStatus: detail.status,
      });
      for (const ep of notHere) {
        const id = episodeId(season, ep.number);
        if (have.has(id) || hasLiveJob(show, id, jobs)) continue;
        // Already waiting in the batch queue (a season download the viewer started, say).
        if (isEpisodeBatchPending(cKey, season, ep.number, audio)) continue;
        if (queuedRecently(live() ?? rule, id)) continue;
        missing.push({ season, ep });
      }
    }

    let fit = missing.length;
    let capped = false;
    let free: number | null = null;
    if (missing.length) {
      free = await freeBytes();
      if (free == null) {
        statusFor(canonicalKey, { state: "error", message: "noSpaceInfo", at: Date.now() });
        return;
      }
      const ownItems = showEntries(show, items);
      const per = averageEpisodeBytes(ownItems);
      fit = episodesThatFit(free, ownItems, missing.length, committedBytes(jobs, per, pendingBatchCount()));
      const used = smartOfflineBytes(getSmartOfflineRules(), items, jobs, per, pendingOwnedBatchCount());
      const underCap = episodesUnderCap(s.smartOfflineMaxGb, used, per, missing.length);
      capped = underCap < fit;
      fit = Math.min(fit, underCap);
    }
    let queued = 0;
    for (const { season, ep } of missing.slice(0, fit)) {
      if (!live()) return;
      if (await queueEpisodeDownload(detail, season, ep, audio, quality, format, unattended, { silent: true, owner: canonicalKey })) {
        queued++;
        patchAuto(canonicalKey, (auto) => ({ ...auto, [episodeId(season, ep.number)]: Date.now() }));
      }
    }
    if (capped) {
      statusFor(canonicalKey, { state: "overCap", maxGb: s.smartOfflineMaxGb ?? 0, queued, at: Date.now() });
    } else if (fit < missing.length) {
      statusFor(canonicalKey, { state: "lowDisk", freeBytes: free ?? 0, queued, at: Date.now() });
    } else if (listFailed && window.length > 0 && queued === 0 && have.size === 0) {
      statusFor(canonicalKey, { state: "error", message: "noEpisodes", at: Date.now() });
    } else {
      statusFor(canonicalKey, { state: "ok", queued, kept: window.length, at: Date.now() });
    }
  } catch (e) {
    statusFor(canonicalKey, { state: "error", message: plainReason(e) || "something went wrong", at: Date.now() });
  }
}

let chain: Promise<void> = Promise.resolve();
const queuedRuns = new Set<string>();
/** Runs one at a time; asking again for a show that's already waiting is a no-op. */
export function scheduleSmartOffline(canonicalKey: string): void {
  if (queuedRuns.has(canonicalKey)) return;
  queuedRuns.add(canonicalKey);
  chain = chain.then(() => {
    queuedRuns.delete(canonicalKey);
    return runSmartOffline(canonicalKey);
  });
}

function rulePlace(rule: SmartOfflineRule): string {
  return placeSignature(getRawEntry(rule.canonicalKey, [rule.mediaKey]), audioFor(rule.canonicalKey, [rule.mediaKey]));
}

/** Keep every show's rule applied: on progress changes, rule changes, reconnecting, and hourly. */
export function installSmartOffline(): () => void {
  if (!isTauri()) return () => {};
  const places = new Map<string, string>();
  const versions = new Map<string, number>();
  const runAll = () => getSmartOfflineRules().forEach((r) => scheduleSmartOffline(r.canonicalKey));
  let debounce: ReturnType<typeof setTimeout> | undefined;
  // Progress and the sub/dub choice both move the window.
  const onPlace = () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      for (const r of getSmartOfflineRules()) {
        const sig = rulePlace(r);
        if (places.get(r.canonicalKey) !== sig) {
          places.set(r.canonicalKey, sig);
          scheduleSmartOffline(r.canonicalKey);
        }
      }
    }, 3000);
  };
  const onRules = () => {
    // Forget rules that were turned off, so turning one back on runs it again.
    for (const k of [...versions.keys()]) if (!rules[k]) versions.delete(k);
    for (const r of getSmartOfflineRules()) {
      // Only a change the viewer made (keep count, cleanup), not the rule's own bookkeeping.
      const v = r.keepNext * 10 + ["watched", "day", "never"].indexOf(r.cleanup);
      if (versions.get(r.canonicalKey) !== v) {
        versions.set(r.canonicalKey, v);
        places.set(r.canonicalKey, rulePlace(r));
        scheduleSmartOffline(r.canonicalKey);
      }
    }
  };
  for (const r of getSmartOfflineRules()) {
    places.set(r.canonicalKey, rulePlace(r));
    versions.set(r.canonicalKey, r.keepNext * 10 + ["watched", "day", "never"].indexOf(r.cleanup));
  }
  const unsubProgress = subscribeProgress(onPlace);
  let cap = getSettings().smartOfflineMaxGb ?? 0;
  const unsubSettings = subscribeSettings(() => {
    const next = getSettings().smartOfflineMaxGb ?? 0;
    if (next !== cap) {
      cap = next;
      runAll();
    }
    onPlace();
  });
  const unsubRules = subscribeRules(onRules);
  window.addEventListener("online", runAll);
  // After startup settles, then hourly: new episodes air, and "a day after" cleanups come due.
  // (Each run also waits for the downloads folder to load before deciding anything.)
  let started = false;
  const startTimer = setTimeout(() => {
    started = true;
    runAll();
  }, 20_000);
  const hourly = setInterval(() => started && runAll(), 3600_000);
  return () => {
    clearTimeout(debounce);
    clearTimeout(startTimer);
    clearInterval(hourly);
    unsubProgress();
    unsubSettings();
    unsubRules();
    window.removeEventListener("online", runAll);
  };
}

/** For tests: replace the rules in memory. */
export function __setSmartOfflineRulesForTest(next: Record<string, SmartOfflineRule>) {
  rules = next;
}
