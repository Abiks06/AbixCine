import { invoke, isTauri } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { queueEpisodeDownload, selectMissingEpisodes } from "./batchDownload";
import { getDetail, getSeasonEpisodes } from "./catalog";
import { getDownloadedEntries, getDownloadJobs, removeDownloadedItem, resumeDownload, downloadsReady, type DownloadedEntry, type DownloadJob } from "./downloads";
import { resolveNextEpisode } from "./normalizer";
import { getEntry, getEpisodeProgress, isDone, subscribeProgress, type ProgressEntry } from "./progress";
import { audioFor, getDownloadQuality, getSettings, normalizeDownloadFormat, normalizeDownloadQualityPolicy, type Audio } from "./settings";
import { isFilm, type MediaDetail } from "./types";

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
  /** Episodes this rule queued (`season:episode`) and when: the only files its cleanup may delete. */
  auto: Record<string, number>;
  updatedAt: number;
}

export const KEEP_NEXT_OPTIONS = [2, 3, 5, 10] as const;
export const SMART_OFFLINE_DEFAULTS = { keepNext: 3, cleanup: "day" as CleanupPolicy };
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
  const keepNext = Math.min(10, Math.max(1, Math.round(patch.keepNext ?? prev?.keepNext ?? SMART_OFFLINE_DEFAULTS.keepNext)));
  save({
    ...rules,
    [show.canonicalKey]: {
      canonicalKey: show.canonicalKey,
      mediaKey: show.mediaKey,
      title: show.title,
      keepNext,
      cleanup: patch.cleanup ?? prev?.cleanup ?? SMART_OFFLINE_DEFAULTS.cleanup,
      auto: prev?.auto ?? {},
      updatedAt: Date.now(),
    },
  });
}

/** Turn the rule off. Files it downloaded stay, as ordinary downloads. */
export function clearSmartOfflineRule(canonicalKey: string): void {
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

// ---------- status (for the title page control) ----------

export type SmartOfflineStatus =
  | { state: "ok"; queued: number; kept: number; at: number }
  | { state: "lowDisk"; freeBytes: number; at: number }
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

/**
 * The first episode the window starts at: the one in progress, the one after a finished one
 * (progress keeps an `upNext` pointer), or the first episode for a show not started yet.
 * Null when there's nothing unwatched ahead.
 */
export function windowStart(
  detail: MediaDetail,
  entry: Pick<ProgressEntry, "season" | "episode" | "position" | "duration" | "upNext" | "finished"> | undefined,
  audio?: Audio,
  now = new Date(),
): EpisodeRef | null {
  if (isFilm(detail)) return null;
  if (!entry || entry.episode == null) {
    const first = [...(detail.seasons ?? [])]
      .filter((s) => s.number > 0 && s.episodeCount > 0 && s.status !== "upcoming")
      .sort((a, b) => a.number - b.number)[0];
    if (first) return { s: first.number, e: 1 };
    return detail.episodeCount && detail.episodeCount > 0 ? { s: 1, e: 1 } : null;
  }
  if (entry.finished) return null;
  const s = entry.season ?? 1;
  const watched = !entry.upNext && entry.duration > 0 && isDone(entry.position, entry.duration);
  if (!watched) return { s, e: entry.episode };
  const next = resolveNextEpisode(detail, s, entry.episode, audio, now);
  return next ? { s: next.s ?? s, e: next.e } : null;
}

/** `start` and the episodes after it, up to `n` in all, stopping at the end of what has aired. */
export function planWindow(detail: MediaDetail, start: EpisodeRef | null, n: number, audio?: Audio, now = new Date()): EpisodeRef[] {
  const out: EpisodeRef[] = [];
  let cur = start;
  while (cur && out.length < n) {
    out.push(cur);
    const next = resolveNextEpisode(detail, cur.s, cur.e, audio, now);
    cur = next ? { s: next.s ?? cur.s, e: next.e } : null;
  }
  return out;
}

/** Downloaded files of this show. */
export function showEntries(rule: Pick<SmartOfflineRule, "canonicalKey" | "mediaKey">, items: DownloadedEntry[]): DownloadedEntry[] {
  return items.filter(
    (it) =>
      !it.isFilm &&
      it.episode != null &&
      (it.canonicalKey === rule.canonicalKey || it.mediaKey === rule.canonicalKey || it.mediaKey === rule.mediaKey),
  );
}

/**
 * Files the cleanup policy removes: downloaded by this rule, outside the window, and watched
 * (`watchedAt` gives when, or null if not watched) long enough ago for the policy.
 */
export function planCleanup(
  rule: Pick<SmartOfflineRule, "canonicalKey" | "mediaKey" | "cleanup" | "auto">,
  items: DownloadedEntry[],
  window: EpisodeRef[],
  watchedAt: (season: number | undefined, episode: number) => number | null,
  now = Date.now(),
): DownloadedEntry[] {
  if (rule.cleanup === "never") return [];
  const keep = new Set(window.map((w) => episodeId(w.s, w.e)));
  return showEntries(rule, items).filter((it) => {
    const id = episodeId(it.season, it.episode!);
    if (!(id in rule.auto) || keep.has(id)) return false;
    const at = watchedAt(it.season, it.episode!);
    if (at == null) return false;
    return now - at >= (rule.cleanup === "watched" ? WATCHED_GRACE_MS : DAY_MS);
  });
}

/** How many more episodes fit on the drive, keeping DISK_RESERVE_BYTES free. */
export function episodesThatFit(freeBytes: number | null, showItems: DownloadedEntry[], wanted: number): number {
  if (freeBytes == null) return wanted;
  const sizes = showItems.map((it) => it.fileSize).filter((n) => n > 0);
  const per = sizes.length ? sizes.reduce((a, b) => a + b, 0) / sizes.length : DEFAULT_EPISODE_BYTES;
  return Math.max(0, Math.min(wanted, Math.floor((freeBytes - DISK_RESERVE_BYTES) / per)));
}

/** The rule's own episode jobs (by either key), whatever their state. */
function isShowJob(rule: Pick<SmartOfflineRule, "canonicalKey" | "mediaKey">, j: DownloadJob): boolean {
  return (
    !j.isFilm &&
    j.episode != null &&
    (j.canonicalKey === rule.canonicalKey || j.mediaKey === rule.canonicalKey || j.mediaKey === rule.mediaKey)
  );
}

/** The engine pauses every unfinished job when the app starts; the user's own pauses read just "Paused". */
export const RESTART_PAUSE_STAGE = "Paused (app restarted)";

/**
 * Jobs this rule queued, still inside the window, that are paused only because the app restarted.
 * Nobody else resumes them, and while paused they count as live, so they would sit there forever.
 */
export function jobsToResume(rule: Pick<SmartOfflineRule, "canonicalKey" | "mediaKey" | "auto">, jobs: DownloadJob[], window: EpisodeRef[]): DownloadJob[] {
  const inWindow = new Set(window.map((w) => episodeId(w.s, w.e)));
  return jobs.filter((j) => {
    if (!isShowJob(rule, j) || j.status !== "paused" || !j.stage?.startsWith(RESTART_PAUSE_STAGE)) return false;
    const id = episodeId(j.season, j.episode!);
    return inWindow.has(id) && rule.auto[id] != null;
  });
}

/**
 * An episode this rule queued less than AUTO_KEY_STALE_MS ago is still being looked for, or its
 * attempt failed or was cancelled: don't queue it again until the mark goes stale (one retry per
 * 6h instead of a new attempt, and a "no server found" toast, on every run).
 */
export function queuedRecently(rule: Pick<SmartOfflineRule, "auto">, id: string, now = Date.now()): boolean {
  const at = rule.auto[id];
  return at != null && now - at < AUTO_KEY_STALE_MS;
}

// ---------- running ----------

function watchedAtFor(rule: SmartOfflineRule) {
  return (season: number | undefined, episode: number): number | null => {
    const p = getEpisodeProgress(rule.canonicalKey, season ?? 1, episode, [rule.mediaKey]);
    if (!p) return null;
    return p.completed || isDone(p.position, p.duration) ? p.updatedAt : null;
  };
}

function hasLiveJob(rule: SmartOfflineRule, id: string, jobs: DownloadJob[]): boolean {
  return jobs.some(
    (j) => isShowJob(rule, j) && episodeId(j.season, j.episode!) === id && j.status !== "cancelled" && j.status !== "failed",
  );
}

async function freeBytes(): Promise<number | null> {
  const root = getSettings().downloadsPath;
  if (!root) return null;
  return invoke<number>("disk_free_bytes", { path: root }).catch(() => null);
}

/** Bring one show's downloads in line with its rule. */
export async function runSmartOffline(canonicalKey: string): Promise<void> {
  const rule = rules[canonicalKey];
  if (!rule || !isTauri()) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    statusFor(canonicalKey, { state: "offline", at: Date.now() });
    return;
  }
  try {
    const detail = await getDetail(rule.mediaKey);
    if (!rules[canonicalKey]) return;
    const audio = detail.kind === "anime" || detail.key.startsWith("anilist:") ? audioFor(canonicalKey, [rule.mediaKey, detail.key]) : undefined;
    const entry = getEntry(canonicalKey, [rule.mediaKey, detail.key]);
    const window = planWindow(detail, windowStart(detail, entry, audio), rule.keepNext, audio);

    // Cleanup first: it frees room for what's next.
    const removals = planCleanup(rule, getDownloadedEntries(), window, watchedAtFor(rule));
    for (const it of removals) {
      await removeDownloadedItem(it.id, true);
      // A failed delete (file in use) keeps its auto mark, so the next run tries again.
      if (getDownloadedEntries().some((x) => x.id === it.id)) continue;
      patchAuto(canonicalKey, (auto) => {
        delete auto[episodeId(it.season, it.episode!)];
        return auto;
      });
    }

    // Forget auto keys whose file and job are both gone (removed by hand, or the job failed).
    const items = getDownloadedEntries();
    const jobs = getDownloadJobs();
    const have = new Set(showEntries(rule, items).map((it) => episodeId(it.season, it.episode!)));
    patchAuto(canonicalKey, (auto) => {
      for (const [id, at] of Object.entries(auto)) {
        if (!have.has(id) && !hasLiveJob(rule, id, jobs) && Date.now() - at > AUTO_KEY_STALE_MS) delete auto[id];
      }
      return auto;
    });

    // Pick up its own downloads the last app restart paused.
    for (const j of jobsToResume(rules[canonicalKey] ?? rule, jobs, window)) await resumeDownload(j.id);

    // Queue what's missing from the window, as far as the disk allows. Without a downloads
    // folder, queueing would open the folder dialog from the background: the pill asks instead.
    const s = getSettings();
    if (!s.downloadsPath) {
      statusFor(canonicalKey, { state: "error", message: "noFolder", at: Date.now() });
      return;
    }
    const quality = getDownloadQuality(s);
    const format = normalizeDownloadFormat(s.downloadFormat);
    // Nobody is there to answer a quality question for a background download: take the best.
    const policy = normalizeDownloadQualityPolicy(s.downloadQualityPolicy);
    const unattended = policy === "ask" ? "best" : policy;
    const bySeason = new Map<number, number[]>();
    for (const w of window) bySeason.set(w.s, [...(bySeason.get(w.s) ?? []), w.e]);
    const missing: { season: number; ep: Awaited<ReturnType<typeof getSeasonEpisodes>>[number] }[] = [];
    for (const [season, numbers] of bySeason) {
      const eps = (await getSeasonEpisodes(detail, season)).filter((ep) => numbers.includes(ep.number));
      for (const ep of selectMissingEpisodes(eps, { canonicalKey, season, audio, items, jobs })) {
        if (!queuedRecently(rules[canonicalKey] ?? rule, episodeId(season, ep.number))) missing.push({ season, ep });
      }
    }
    const fit = episodesThatFit(missing.length ? await freeBytes() : null, showEntries(rule, items), missing.length);
    for (const { season, ep } of missing.slice(0, fit)) {
      patchAuto(canonicalKey, (auto) => ({ ...auto, [episodeId(season, ep.number)]: Date.now() }));
      await queueEpisodeDownload(detail, season, ep, audio, quality, format, unattended);
    }
    if (fit < missing.length) {
      statusFor(canonicalKey, { state: "lowDisk", freeBytes: (await freeBytes()) ?? 0, at: Date.now() });
    } else {
      statusFor(canonicalKey, { state: "ok", queued: fit, kept: window.length, at: Date.now() });
    }
  } catch (e) {
    statusFor(canonicalKey, { state: "error", message: e instanceof Error ? e.message : String(e), at: Date.now() });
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

/** Where the viewer is in a show: when it changes, the window moves. */
function placeSignature(rule: SmartOfflineRule): string {
  const e = getEntry(rule.canonicalKey, [rule.mediaKey]);
  if (!e) return "-";
  const done = e.duration > 0 && isDone(e.position, e.duration);
  return `${e.season ?? ""}:${e.episode ?? ""}:${e.upNext ? 1 : 0}:${done ? 1 : 0}:${e.finished ? 1 : 0}`;
}

/** Keep every show's rule applied: on progress changes, rule changes, reconnecting, and hourly. */
export function installSmartOffline(): () => void {
  if (!isTauri()) return () => {};
  const places = new Map<string, string>();
  const versions = new Map<string, number>();
  const runAll = () => getSmartOfflineRules().forEach((r) => scheduleSmartOffline(r.canonicalKey));
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const onProgress = () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      for (const r of getSmartOfflineRules()) {
        const sig = placeSignature(r);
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
        places.set(r.canonicalKey, placeSignature(r));
        scheduleSmartOffline(r.canonicalKey);
      }
    }
  };
  for (const r of getSmartOfflineRules()) {
    places.set(r.canonicalKey, placeSignature(r));
    versions.set(r.canonicalKey, r.keepNext * 10 + ["watched", "day", "never"].indexOf(r.cleanup));
  }
  const unsubProgress = subscribeProgress(onProgress);
  const unsubRules = subscribeRules(onRules);
  window.addEventListener("online", runAll);
  // After startup settles, then hourly: new episodes air, and "a day after" cleanups come due.
  let started = false;
  const startTimer = setTimeout(() => {
    started = true;
    void downloadsReady().then(runAll, runAll);
  }, 20_000);
  const hourly = setInterval(() => started && runAll(), 3600_000);
  return () => {
    clearTimeout(debounce);
    clearTimeout(startTimer);
    clearInterval(hourly);
    unsubProgress();
    unsubRules();
    window.removeEventListener("online", runAll);
  };
}

/** For tests: replace the rules in memory. */
export function __setSmartOfflineRulesForTest(next: Record<string, SmartOfflineRule>) {
  rules = next;
}
