import { isTauri } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import type { StreamCandidate } from "../sources/types";
import { isUnairedEpisode, resolvePlaybackRequest } from "./catalog";
import { checkReachable, isKnownOffline, waitForReachable } from "./connectivity";
import { bestKnownQuality, candidateMeetsTargetQuality, formatResolution, rankDownloadOptions } from "./downloadRank";
import {
  downloadsInitialized,
  downloadsReady,
  ensureDownloadFolder,
  getDownloadJobs,
  hasDownloadedEpisode,
  registerBatchCancelHook,
  startDownload,
  type DownloadedEntry,
  type DownloadJob,
} from "./downloads";
import {
  getDownloadQuality,
  getSettings,
  normalizeDownloadFormat,
  normalizeDownloadQualityPolicy,
  type Audio,
  type DownloadFormat,
  type DownloadQualityPolicy,
} from "./settings";
import { loadSeasonQueue, saveSeasonQueue, type EpisodeOrder, type UnavailableEpisode } from "./seasonQueueStore";
import { toast } from "./toast";
import type { Episode, MediaDetail, PlaybackRequest } from "./types";

export type { UnavailableEpisode } from "./seasonQueueStore";

interface QueuedEpisodeTask extends EpisodeOrder {
  taskKey: string;
  seasonKey: string;
  detail: MediaDetail;
  episode: Episode;
  /** Queued before the app was last closed: it may have been saved since. */
  carriedOver?: boolean;
  /** The Smart Offline rule that queued it; missing when the viewer did. */
  owner?: string;
}

export interface BatchSeasonSummary {
  batchKey: string;
  title: string;
  canonicalKey: string;
  season: number;
  currentEp?: number;
  total: number;
  queued: number;
  failed: number;
  /** Every episode in it was queued in the background (Smart Offline): no summary toast. */
  silent?: boolean;
}

export interface BatchDownloadState {
  active: boolean;
  title?: string;
  canonicalKey?: string;
  season?: number;
  currentEp?: number;
  total: number;
  queued: number;
  failed: number;
  pendingKeys: ReadonlySet<string>;
  seasons: Readonly<Record<string, BatchSeasonSummary>>;
  /** No connection: the queue goes on by itself when it's back. */
  offline?: boolean;
}

export interface BatchQualityPrompt {
  id: string;
  title: string;
  canonicalKey: string;
  season: number;
  episodeNumber: number;
  episodeTitle: string;
  targetQuality: number;
  bestQuality: number;
  providerName: string;
  totalEpisodes: number;
  remainingEpisodes: number;
  format: DownloadFormat;
}

export type BatchQualityDecision = "switch_season" | "accept_once" | "skip_keep_target" | "cancel";

const RESOLVE_TIMEOUT_MS = 22_000;
const EXTRA_SETTLE_GRACE_MS = 2_000;
const QUALITY_CHECK_ALL_AT_MS = 2_500;
const QUALITY_WAIT_GRACE_MS = 12_000;

let batchQueue: QueuedEpisodeTask[] = [];
const batchSeasons = new Map<string, BatchSeasonSummary>();
const seasonStickyProviders = new Map<string, string>();
const seasonPolicyOverrides = new Map<
  string,
  { preferredQuality?: number; qualityPolicy?: DownloadQualityPolicy }
>();
const seasonFirstChecked = new Set<string>();
let working = false;
let drainGen = 0;
let currentTask: QueuedEpisodeTask | null = null;
let currentTaskAborted = false;
let activeAbort: (() => void) | null = null;

let activePrompt: BatchQualityPrompt | null = null;
let promptResolver: ((d: BatchQualityDecision) => void) | null = null;
const promptListeners = new Set<() => void>();
const emitPrompt = () => promptListeners.forEach((fn) => fn());

let batchState: BatchDownloadState = {
  active: false,
  total: 0,
  queued: 0,
  failed: 0,
  pendingKeys: new Set(),
  seasons: {},
};

const listeners = new Set<() => void>();
const emit = () => {
  persistQueue();
  listeners.forEach((fn) => fn());
};

/** Episodes no server had, until they are tried again or dismissed. */
let unavailable: UnavailableEpisode[] = [];
/** The shows in the queue and in `unavailable`, to write next to them. */
const queueShows = new Map<string, MediaDetail>();
/** Set once the saved queue has been read: writing before that would erase it. */
let queueLoaded = false;
/** Episodes from before the app was closed, until the downloads folder is open and they go on. */
let held: EpisodeOrder[] = [];

function persistQueue(): void {
  if (!queueLoaded) return;
  // Smart Offline looks at its shows again at every start, and knows its own limits.
  const waiting = [...(currentTask && !currentTaskAborted ? [currentTask] : []), ...batchQueue].filter((t) => !t.owner);
  for (const t of waiting) queueShows.set(t.canonicalKey, t.detail);
  saveSeasonQueue([...held, ...waiting], unavailable, queueShows);
}

function loadQueue(): void {
  if (queueLoaded) return;
  const saved = loadSeasonQueue();
  for (const [key, show] of Object.entries(saved.shows)) if (!queueShows.has(key)) queueShows.set(key, show);
  unavailable = [...saved.unavailable, ...unavailable];
  held = saved.waiting;
  queueLoaded = true;
  emit();
}

const orderKey = (o: Pick<EpisodeOrder, "canonicalKey" | "season" | "episode" | "audio">) =>
  batchEpisodeKey(o.canonicalKey, o.season, o.episode.number, o.audio);

/** What to ask for, decided now: a season must not change its resolution halfway through. */
function orderTerms(quality?: number, format?: DownloadFormat, policy?: DownloadQualityPolicy) {
  const s = getSettings();
  return {
    preferredQuality: quality ?? getDownloadQuality(s),
    preferredFormat: normalizeDownloadFormat(format ?? s.downloadFormat),
    qualityPolicy: normalizeDownloadQualityPolicy(policy ?? s.downloadQualityPolicy),
  };
}

/** Episodes no server had a downloadable stream for. */
export function useUnavailableEpisodes(): UnavailableEpisode[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => unavailable,
  );
}

export const getUnavailableEpisodes = () => unavailable;
export const unavailableKey = orderKey;

/** Takes them off the list; `keys` missing: all of them. */
export function dismissUnavailable(keys?: readonly string[]): void {
  unavailable = keys ? unavailable.filter((u) => !keys.includes(orderKey(u))) : [];
  emit();
}

/** Looks for a server again, in the resolution that was asked for then. */
export async function retryUnavailable(keys?: readonly string[]): Promise<number> {
  const again = unavailable.filter((u) => !keys || keys.includes(orderKey(u)));
  if (!again.length || !(await ensureDownloadFolder())) return 0;
  dismissUnavailable(again.map(orderKey));
  return enqueueOrders(again);
}

export function batchEpisodeKey(canonicalKey: string, season: number | undefined, episode: number, audio?: string): string {
  return `${canonicalKey}|${season ?? 1}|${episode}|${audio ?? ""}`;
}

/** An episode already waiting in the batch queue (servers still being looked for). */
export function isEpisodeBatchPending(canonicalKey: string, season: number | undefined, episode: number, audio?: string): boolean {
  return batchState.pendingKeys.has(batchEpisodeKey(canonicalKey, season, episode, audio));
}

/** Episodes waiting in the batch queue, the one being resolved included. */
export function pendingBatchCount(): number {
  return batchQueue.length + (currentTask ? 1 : 0);
}

/** Smart Offline episodes waiting in the batch queue (before a DownloadJob exists). */
export function pendingOwnedBatchCount(): number {
  return batchQueue.filter((t) => t.owner != null).length + (currentTask?.owner != null ? 1 : 0);
}

function ownedTaskAlreadyCovered(task: QueuedEpisodeTask): boolean {
  if (!task.owner && !task.carriedOver) return false;
  if (hasDownloadedEpisode(task.canonicalKey, task.season, task.episode.number, task.audio)) return true;
  return getDownloadJobs().some((j) => {
    if (j.isFilm || j.status === "cancelled" || j.status === "completed" || j.status === "failed") return false;
    if (j.canonicalKey !== task.canonicalKey && j.mediaKey !== task.canonicalKey) return false;
    if (j.season != null && j.season !== task.season) return false;
    if (j.episode !== task.episode.number) return false;
    if (task.audio && j.audio && j.audio !== "dual" && j.audio !== task.audio) return false;
    return true;
  });
}

/** Remove any queued or resolving Smart Offline tasks belonging to `owner` (called when its rule is turned off). */
export function cancelOwnedBatchTasks(owner: string): void {
  const nextPending = new Set(batchState.pendingKeys);
  const affectedSeasons = new Set<string>();
  let changed = false;
  batchQueue = batchQueue.filter((t) => {
    if (t.owner === owner) {
      nextPending.delete(t.taskKey);
      affectedSeasons.add(t.seasonKey);
      changed = true;
      return false;
    }
    return true;
  });
  let abortFn: (() => void) | null = null;
  if (currentTask?.owner === owner) {
    nextPending.delete(currentTask.taskKey);
    affectedSeasons.add(currentTask.seasonKey);
    currentTaskAborted = true;
    abortFn = activeAbort;
    changed = true;
  }
  if (!changed) return;
  for (const sKey of affectedSeasons) {
    const more = batchQueue.some((t) => t.seasonKey === sKey) || (currentTask && !currentTaskAborted && currentTask.seasonKey === sKey);
    if (!more) {
      batchSeasons.delete(sKey);
      seasonFirstChecked.delete(sKey);
      seasonPolicyOverrides.delete(sKey);
      seasonStickyProviders.delete(sKey);
    }
  }
  batchState = buildStateFromSeasons(currentTask && !currentTaskAborted ? currentTask : null, nextPending);
  emit();
  abortFn?.();
}

export function batchSeasonKey(canonicalKey: string, season?: number): string {
  return `${canonicalKey}|${season ?? 1}`;
}

export function getBatchForSeason(
  batch: BatchDownloadState,
  canonicalKey: string,
  season: number,
): BatchSeasonSummary | undefined {
  return batch.seasons[batchSeasonKey(canonicalKey, season)];
}

export function useBatchDownloads(): BatchDownloadState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => batchState,
  );
}

export function useBatchQualityPrompt(): BatchQualityPrompt | null {
  return useSyncExternalStore(
    (cb) => {
      promptListeners.add(cb);
      return () => promptListeners.delete(cb);
    },
    () => activePrompt,
  );
}

/** Synchronize a quality decision from DownloadQualityModal to any remaining queued episodes in the same season. */
export function syncSeasonQualityOverride(
  canonicalKey: string,
  season: number | undefined,
  newPreferredQuality?: number,
): void {
  if (!canonicalKey || season == null || !newPreferredQuality || newPreferredQuality <= 0) return;
  for (const queuedTask of batchQueue) {
    if (queuedTask.canonicalKey === canonicalKey && queuedTask.season === season) {
      queuedTask.preferredQuality = newPreferredQuality;
      seasonPolicyOverrides.set(queuedTask.seasonKey, {
        preferredQuality: newPreferredQuality,
        qualityPolicy: queuedTask.qualityPolicy,
      });
    }
  }
}

export function resolveBatchQualityPrompt(choice: BatchQualityDecision): void {
  const res = promptResolver;
  promptResolver = null;
  activePrompt = null;
  emitPrompt();
  res?.(choice);
}

function askBatchQualityDecision(prompt: BatchQualityPrompt): Promise<BatchQualityDecision> {
  return new Promise((resolve) => {
    activePrompt = prompt;
    promptResolver = resolve;
    emitPrompt();
  });
}

/** Filter a season's episodes to aired episodes not already saved or queued/active/paused/held. */
export function selectMissingEpisodes(
  episodes: Episode[],
  opts: {
    canonicalKey: string;
    season: number;
    audio?: string;
    items: DownloadedEntry[];
    jobs: DownloadJob[];
    airedCount?: number;
    airedCountAuthoritative?: boolean;
    seriesStatus?: string;
  },
): Episode[] {
  return episodes.filter((ep) => {
    if (
      isUnairedEpisode(ep, {
        airedCount: opts.airedCount,
        airedCountAuthoritative: opts.airedCountAuthoritative,
        seriesStatus: opts.seriesStatus,
      })
    ) {
      return false;
    }
    if (hasDownloadedEpisode(opts.canonicalKey, opts.season, ep.number, opts.audio, opts.items)) {
      return false;
    }
    const inJobs = opts.jobs.some((j) => {
      if (j.isFilm || j.status === "cancelled" || j.status === "completed" || j.status === "failed") return false;
      if (j.canonicalKey !== opts.canonicalKey && j.mediaKey !== opts.canonicalKey) return false;
      if (j.season != null ? j.season !== opts.season : opts.season === 0) return false;
      if (j.episode !== ep.number) return false;
      if (opts.audio && j.audio && j.audio !== "dual" && j.audio !== opts.audio) return false;
      return true;
    });
    return !inJobs;
  });
}

interface ResolveServerOutcome {
  status: "ready" | "below_target" | "empty" | "aborted";
  req?: PlaybackRequest;
  chosen?: StreamCandidate;
  fallbacks?: StreamCandidate[];
  bestQuality?: number;
  targetQuality: number;
  format: DownloadFormat;
  policy: DownloadQualityPolicy;
}

function resolveBestDownloadServer(
  detail: MediaDetail,
  season: number | undefined,
  episode: Episode,
  seasonKey: string,
  audio?: Audio,
  preferredQuality?: number,
  preferredFormat?: DownloadFormat,
  qualityPolicy?: DownloadQualityPolicy,
): Promise<ResolveServerOutcome> {
  // Taken at call time, so a cancel while the source layer loads still counts as a cancel.
  const resolveGen = drainGen;
  // The source layer (extractors, Stremio, debrid) loads with the first download, not at startup:
  // this file is reached from Home and the title bar.
  return import("../sources/session").then(({ acquireSession }) => new Promise<ResolveServerOutcome>((resolve) => {
    const settings = getSettings();
    const targetQ = preferredQuality ?? getDownloadQuality(settings);
    const targetFmt = normalizeDownloadFormat(preferredFormat ?? settings.downloadFormat);
    const policy = normalizeDownloadQualityPolicy(qualityPolicy ?? settings.downloadQualityPolicy);

    const req = resolvePlaybackRequest(detail, season, episode.number, audio);
    if (!req) {
      resolve({ status: "empty", targetQuality: targetQ, format: targetFmt, policy });
      return;
    }

    const stickyProvider = seasonStickyProviders.get(seasonKey);
    const session = acquireSession(req);
    session.retain();
    session.start(6);

    let done = false;
    let expandedAll = false;
    let hardTimer: ReturnType<typeof setTimeout> | undefined;
    let expandTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let qualityTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (candidateIndex: number) => {
      if (done) return;
      done = true;
      clearTimeout(hardTimer);
      clearTimeout(expandTimer);
      clearTimeout(graceTimer);
      clearTimeout(qualityTimer);
      unsub();
      activeAbort = null;

      const snap = session.getSnapshot();
      const ranked = rankDownloadOptions(snap.candidates, targetQ, { preferredProviderId: stickyProvider });
      const chosen = ranked[candidateIndex];
      const fallbacks = ranked.filter((c) => c !== chosen).slice(0, 10);
      session.release();

      if (candidateIndex < 0 || resolveGen !== drainGen || currentTaskAborted) {
        resolve({ status: "aborted", targetQuality: targetQ, format: targetFmt, policy });
        return;
      }
      if (!chosen) {
        resolve({ status: "empty", targetQuality: targetQ, format: targetFmt, policy });
        return;
      }

      const topKnownQ = ranked.reduce<number | undefined>((max, c) => {
        const q = bestKnownQuality(c);
        return q != null && (max == null || q > max) ? q : max;
      }, undefined);

      if (topKnownQ != null && topKnownQ < targetQ) {
        resolve({
          status: "below_target",
          req,
          chosen,
          fallbacks,
          bestQuality: topKnownQ,
          targetQuality: targetQ,
          format: targetFmt,
          policy,
        });
        return;
      }

      resolve({
        status: "ready",
        req,
        chosen,
        fallbacks,
        bestQuality: topKnownQ,
        targetQuality: targetQ,
        format: targetFmt,
        policy,
      });
    };

    const ensureCheckAll = () => {
      if (!expandedAll) {
        expandedAll = true;
        session.checkAll();
      }
    };

    expandTimer = setTimeout(() => {
      const snap = session.getSnapshot();
      const hasTarget = snap.candidates.some((c) => candidateMeetsTargetQuality(c, targetQ));
      if (!hasTarget) ensureCheckAll();
    }, QUALITY_CHECK_ALL_AT_MS);

    const check = () => {
      if (resolveGen !== drainGen || currentTaskAborted) {
        finish(-1);
        return;
      }
      const snap = session.getSnapshot();
      const ranked = rankDownloadOptions(snap.candidates, targetQ, { preferredProviderId: stickyProvider });
      if (!snap.busy) {
        if (!expandedAll && !ranked.some((c) => candidateMeetsTargetQuality(c, targetQ))) {
          ensureCheckAll();
          if (session.getSnapshot().busy) return;
        }
        // With nothing found this reports "empty"; -1 is for a search that was called off.
        finish(0);
        return;
      }

      if (ranked.length > 0) {
        const topMeetsTarget = candidateMeetsTargetQuality(ranked[0], targetQ);
        const stickyStillPending =
          Boolean(stickyProvider) &&
          ranked[0].providerId !== stickyProvider &&
          snap.lanes.some(
            (l) => l.providerId === stickyProvider && l.status === "searching",
          );

        if (topMeetsTarget && !stickyStillPending && (ranked.length >= 2 || (snap.pick && ranked.includes(snap.pick)))) {
          finish(0);
          return;
        }
        if (topMeetsTarget) {
          if (!graceTimer) graceTimer = setTimeout(() => finish(0), EXTRA_SETTLE_GRACE_MS);
        } else {
          if (!expandedAll) ensureCheckAll();
          if (!qualityTimer) {
            qualityTimer = setTimeout(() => finish(0), QUALITY_WAIT_GRACE_MS);
          }
        }
      }
    };

    activeAbort = () => finish(-1);
    hardTimer = setTimeout(() => finish(0), RESOLVE_TIMEOUT_MS);
    const unsub = session.subscribe(check);
    check();
  }));
}

function taskMatchesScope(
  task: Pick<QueuedEpisodeTask, "canonicalKey" | "season">,
  opts?: { canonicalKey?: string; season?: number },
): boolean {
  if (opts?.canonicalKey && task.canonicalKey !== opts.canonicalKey) return false;
  if (opts?.season != null && task.season !== opts.season) return false;
  return true;
}

function buildStateFromSeasons(
  activeTask: QueuedEpisodeTask | null,
  pendingKeys: ReadonlySet<string>,
): BatchDownloadState {
  const seasons: Record<string, BatchSeasonSummary> = {};
  let total = 0;
  let queued = 0;
  let failed = 0;
  for (const [k, s] of batchSeasons) {
    seasons[k] = { ...s };
    total += s.total;
    queued += s.queued;
    failed += s.failed;
  }
  const firstSeason = activeTask
    ? batchSeasons.get(activeTask.seasonKey)
    : batchSeasons.values().next().value;
  return {
    active: batchSeasons.size > 0 || activeTask != null,
    title: activeTask?.detail.title ?? firstSeason?.title,
    canonicalKey: activeTask?.canonicalKey ?? firstSeason?.canonicalKey,
    season: activeTask?.season ?? firstSeason?.season,
    currentEp: activeTask?.episode.number ?? firstSeason?.currentEp,
    total,
    queued,
    failed,
    pendingKeys,
    seasons,
    offline: waitingForNetwork,
  };
}

let waitingForNetwork = false;

/** Without a connection every episode would come back as "no server". Resolves false when called off. */
async function waitForNetwork(calledOff: () => boolean): Promise<boolean> {
  if (!isKnownOffline()) return !calledOff();
  const stop = new AbortController();
  activeAbort = () => stop.abort();
  waitingForNetwork = true;
  batchState = { ...batchState, offline: true };
  emit();
  await waitForReachable(stop.signal);
  activeAbort = null;
  waitingForNetwork = false;
  batchState = { ...batchState, offline: false };
  emit();
  return !calledOff();
}

function finalizeSeasonBatch(seasonKey: string) {
  const cur = batchSeasons.get(seasonKey);
  if (!cur) return;
  const moreInSeason = batchQueue.some((q) => q.seasonKey === seasonKey);
  if (moreInSeason) return;

  batchSeasons.delete(seasonKey);
  seasonFirstChecked.delete(seasonKey);
  seasonPolicyOverrides.delete(seasonKey);
  seasonStickyProviders.delete(seasonKey);
  if (cur.silent) return;

  if (cur.total > 1) {
    if (cur.queued > 0 && cur.failed === 0) {
      toast(`Queued ${cur.queued} episodes of “${cur.title}” (S${cur.season}) for download`, {
        icon: "download",
      });
    } else if (cur.queued > 0) {
      toast(
        `Queued ${cur.queued} of ${cur.total} episodes of “${cur.title}” (S${cur.season}). No server had the other ${cur.failed}: they're in Downloads, to try again.`,
        { icon: "info" },
      );
    } else if (cur.failed > 0) {
      toast(`Couldn't find downloadable streams for “${cur.title}” S${cur.season}`, { icon: "info" });
    }
  } else if (cur.total === 1 && cur.failed > 0) {
    toast(`No downloadable server found for E${cur.currentEp ?? ""}`, { icon: "info" });
  }
}

async function drainBatchQueue() {
  if (working) return;
  working = true;
  const myGen = drainGen;
  // Stop was pressed while an episode was being prepared (its subtitles take a few seconds).
  const calledOff = () => myGen !== drainGen || currentTaskAborted;

  try {
    while (batchQueue.length > 0 && myGen === drainGen) {
      const task = batchQueue.shift()!;
      currentTask = task;
      currentTaskAborted = false;
      const sSummary = batchSeasons.get(task.seasonKey);
      if (sSummary) sSummary.currentEp = task.episode.number;
      batchState = buildStateFromSeasons(task, batchState.pendingKeys);
      emit();

      // A manual download may have started or finished while this Smart Offline task sat in the queue.
      if (ownedTaskAlreadyCovered(task)) {
        currentTask = null;
        currentTaskAborted = false;
        const nextPending = new Set(batchState.pendingKeys);
        nextPending.delete(task.taskKey);
        finalizeSeasonBatch(task.seasonKey);
        batchState = buildStateFromSeasons(null, nextPending);
        emit();
        continue;
      }

      const seasonOverride = seasonPolicyOverrides.get(task.seasonKey);
      const effectiveQ = seasonOverride?.preferredQuality ?? task.preferredQuality;
      const effectivePolicy = seasonOverride?.qualityPolicy ?? task.qualityPolicy;

      if (!(await waitForNetwork(calledOff)) && myGen !== drainGen) break;

      const outcome = await resolveBestDownloadServer(
        task.detail,
        task.season,
        task.episode,
        task.seasonKey,
        task.audio,
        effectiveQ,
        task.preferredFormat,
        effectivePolicy,
      );

      // The connection went while it was looking: that says nothing about the episode.
      if (outcome.status !== "ready" && outcome.status !== "below_target" && !calledOff() && !(await checkReachable({ okForMs: 20_000 }))) {
        if (calledOff()) continue;
        batchQueue.unshift(task);
        currentTask = null;
        emit();
        continue;
      }

      const isFirstSeasonCheck = !seasonFirstChecked.has(task.seasonKey);
      if (outcome.status === "ready" || outcome.status === "below_target") {
        seasonFirstChecked.add(task.seasonKey);
      }

      let ok = false;
      let countResult = true;
      /** Nothing to download anywhere (or not in this resolution): worth another try later. */
      let nothingFound = false;

      if (myGen === drainGen && !currentTaskAborted && outcome.status !== "aborted") {
        if (
          outcome.status === "below_target" &&
          outcome.chosen &&
          outcome.req &&
          outcome.bestQuality &&
          outcome.policy === "ask" &&
          isFirstSeasonCheck &&
          (sSummary?.total ?? 0) > 1
        ) {
          const remainingCount = batchQueue.filter((q) => q.seasonKey === task.seasonKey).length;
          const decision = await askBatchQualityDecision({
            id: task.taskKey,
            title: task.detail.title,
            canonicalKey: task.canonicalKey,
            season: task.season,
            episodeNumber: task.episode.number,
            episodeTitle: task.episode.title,
            targetQuality: outcome.targetQuality,
            bestQuality: outcome.bestQuality,
            providerName: outcome.chosen.providerName,
            totalEpisodes: sSummary?.total ?? 1,
            remainingEpisodes: remainingCount,
            format: outcome.format,
          });

          if (myGen !== drainGen || currentTaskAborted || decision === "cancel") {
            countResult = false;
            if (decision === "cancel" && myGen === drainGen) {
              const nextPending = new Set(batchState.pendingKeys);
              nextPending.delete(task.taskKey);
              batchState = buildStateFromSeasons(null, nextPending);
              currentTask = null;
              emit();
              cancelBatchDownloads({ silent: true, canonicalKey: task.canonicalKey, season: task.season });
              continue;
            }
          } else if (decision === "switch_season") {
            // Keep the user's qualityPolicy intact (e.g. "ask" or "strict") at the new lower target
            // so later episodes never silently drop even further without asking.
            const nextPolicy = outcome.policy;
            seasonPolicyOverrides.set(task.seasonKey, {
              preferredQuality: outcome.bestQuality,
              qualityPolicy: nextPolicy,
            });
            seasonStickyProviders.set(task.seasonKey, outcome.chosen.providerId);
            for (const queuedTask of batchQueue) {
              if (queuedTask.seasonKey === task.seasonKey) {
                queuedTask.preferredQuality = outcome.bestQuality;
                queuedTask.qualityPolicy = nextPolicy;
              }
            }
            const job = await startDownload(outcome.req, outcome.chosen, task.detail, task.episode.title, {
              silent: true,
              fallbacks: outcome.fallbacks,
              preferredQuality: outcome.bestQuality,
              preferredFormat: outcome.format,
              qualityPolicy: nextPolicy,
              replaceExisting: true,
              owner: task.owner,
              cancelled: calledOff,
            });
            ok = Boolean(job);
            if (ok) toast(
              `Switched Season ${task.season} downloads to ${formatResolution(outcome.bestQuality)} (${outcome.chosen.providerName})`,
              { icon: "download" },
            );
          } else if (decision === "accept_once") {
            const job = await startDownload(outcome.req, outcome.chosen, task.detail, task.episode.title, {
              silent: true,
              fallbacks: outcome.fallbacks,
              preferredQuality: outcome.bestQuality,
              preferredFormat: outcome.format,
              qualityPolicy: "best",
              replaceExisting: true,
              owner: task.owner,
              cancelled: calledOff,
            });
            ok = Boolean(job);
          } else if (decision === "skip_keep_target") {
            countResult = true;
            ok = false;
            nothingFound = true;
          }
        } else if (outcome.status === "empty") {
          nothingFound = true;
        } else if (outcome.chosen && outcome.req) {
          if (ownedTaskAlreadyCovered(task)) {
            countResult = false;
          } else {
            if (outcome.status === "ready") {
              seasonStickyProviders.set(task.seasonKey, outcome.chosen.providerId);
            }
            const job = await startDownload(outcome.req, outcome.chosen, task.detail, task.episode.title, {
              silent: true,
              fallbacks: outcome.fallbacks,
              preferredQuality: outcome.targetQuality,
              preferredFormat: outcome.format,
              qualityPolicy: outcome.policy,
              replaceExisting: true,
              owner: task.owner,
              cancelled: calledOff,
            });
            ok = Boolean(job);
          }
        }
      }

      const wasAborted = currentTaskAborted;
      if (nothingFound && !wasAborted && !task.owner && myGen === drainGen) {
        queueShows.set(task.canonicalKey, task.detail);
        const missed: UnavailableEpisode = {
          canonicalKey: task.canonicalKey,
          season: task.season,
          episode: { number: task.episode.number, title: task.episode.title, season: task.episode.season },
          audio: task.audio,
          preferredQuality: outcome.targetQuality,
          preferredFormat: task.preferredFormat,
          qualityPolicy: task.qualityPolicy,
          title: task.detail.title,
          at: Date.now(),
        };
        unavailable = [...unavailable.filter((u) => orderKey(u) !== task.taskKey), missed];
      }
      currentTask = null;
      currentTaskAborted = false;
      if (myGen !== drainGen) break;

      const nextPending = new Set(batchState.pendingKeys);
      nextPending.delete(task.taskKey);

      if (!wasAborted && countResult) {
        const cur = batchSeasons.get(task.seasonKey);
        if (cur) {
          if (ok) cur.queued++;
          else cur.failed++;
          finalizeSeasonBatch(task.seasonKey);
        }
      } else if (!wasAborted) {
        finalizeSeasonBatch(task.seasonKey);
      }

      batchState = buildStateFromSeasons(null, nextPending);
      emit();
    }
  } finally {
    currentTask = null;
    currentTaskAborted = false;
    working = false;
    if (myGen === drainGen && batchQueue.length === 0) {
      batchSeasons.clear();
      seasonFirstChecked.clear();
      seasonPolicyOverrides.clear();
      seasonStickyProviders.clear();
      batchState = {
        active: false,
        total: 0,
        queued: 0,
        failed: 0,
        pendingKeys: new Set(),
        seasons: {},
      };
      emit();
    } else if (batchQueue.length > 0) {
      void drainBatchQueue();
    }
  }
}

/** Puts saved orders back in the queue: after a restart, or to try again. Returns how many. */
function enqueueOrders(orders: readonly EpisodeOrder[], carriedOver = false): number {
  const nextPending = new Set(batchState.pendingKeys);
  let added = 0;
  for (const o of orders) {
    const detail = queueShows.get(o.canonicalKey);
    const taskKey = orderKey(o);
    if (!detail || nextPending.has(taskKey)) continue;
    const seasonKey = batchSeasonKey(o.canonicalKey, o.season);
    nextPending.add(taskKey);
    batchQueue.push({ ...o, episode: o.episode as Episode, taskKey, seasonKey, detail, carriedOver });
    const prev = batchSeasons.get(seasonKey);
    batchSeasons.set(seasonKey, {
      batchKey: seasonKey,
      title: detail.title,
      canonicalKey: o.canonicalKey,
      season: o.season,
      currentEp: prev?.currentEp ?? o.episode.number,
      total: (prev?.total ?? 0) + 1,
      queued: prev?.queued ?? 0,
      failed: prev?.failed ?? 0,
    });
    added++;
  }
  if (!added) return 0;
  batchState = buildStateFromSeasons(currentTask, nextPending);
  emit();
  void drainBatchQueue();
  return added;
}

/** Startup, and the downloads the engine resumes, come first. */
const RESUME_QUEUE_MS = 9_000;

/** After a restart: go on with the seasons that were being queued when the app closed. */
export function installSeasonQueue(delayMs = RESUME_QUEUE_MS): () => void {
  loadQueue();
  if (!held.length) return () => undefined;
  let live = true;
  const t = setTimeout(() => {
    void downloadsReady(60_000).then(() => {
      // The drive isn't there: they stay saved, for the next start.
      if (!live || !downloadsInitialized()) return;
      const waiting = held;
      held = [];
      const n = enqueueOrders(waiting, true);
      if (!n) emit();
      if (n) toast(`Going on with ${n} episode${n === 1 ? "" : "s"} you queued before`, { icon: "download" });
    });
  }, delayMs);
  return () => {
    live = false;
    clearTimeout(t);
  };
}

export async function queueEpisodeDownload(
  detail: MediaDetail,
  season: number | undefined,
  episode: Episode,
  audio?: Audio,
  preferredQuality?: number,
  preferredFormat?: DownloadFormat,
  qualityPolicy?: DownloadQualityPolicy,
  opts?: { silent?: boolean; owner?: string },
): Promise<boolean> {
  if (!isTauri()) {
    if (!opts?.silent) toast("Offline downloads work in the AbixCine desktop app.", { icon: "info" });
    return false;
  }
  const root = await ensureDownloadFolder();
  if (!root) return false;

  const cKey = detail.canonicalKey ?? detail.key;
  const sNum = season ?? 1;
  const sKey = batchSeasonKey(cKey, sNum);
  const taskKey = batchEpisodeKey(cKey, sNum, episode.number, audio);
  if (batchState.pendingKeys.has(taskKey)) return false;

  const nextPending = new Set(batchState.pendingKeys);
  nextPending.add(taskKey);
  batchQueue.push({
    taskKey,
    seasonKey: sKey,
    canonicalKey: cKey,
    detail,
    season: sNum,
    episode,
    audio,
    ...orderTerms(preferredQuality, preferredFormat, qualityPolicy),
    owner: opts?.owner,
  });
  unavailable = unavailable.filter((u) => orderKey(u) !== taskKey);

  const prevS = batchSeasons.get(sKey);
  batchSeasons.set(sKey, {
    batchKey: sKey,
    title: detail.title,
    canonicalKey: cKey,
    season: sNum,
    currentEp: prevS?.currentEp ?? episode.number,
    total: (prevS?.total ?? 0) + 1,
    queued: prevS?.queued ?? 0,
    failed: prevS?.failed ?? 0,
    silent: Boolean(opts?.silent) && (prevS?.silent ?? true),
  });

  batchState = buildStateFromSeasons(currentTask, nextPending);
  emit();
  void drainBatchQueue();
  return true;
}

export async function queueSeasonDownloads(
  detail: MediaDetail,
  season: number,
  episodes: Episode[],
  audio?: Audio,
  airedCount?: number,
  items?: DownloadedEntry[],
  jobs?: DownloadJob[],
  preferredQuality?: number,
  preferredFormat?: DownloadFormat,
  qualityPolicy?: DownloadQualityPolicy,
  airedCountAuthoritative?: boolean,
): Promise<void> {
  if (!isTauri()) {
    toast("Offline downloads work in the AbixCine desktop app.", { icon: "info" });
    return;
  }
  const root = await ensureDownloadFolder();
  if (!root) return;

  const cKey = detail.canonicalKey ?? detail.key;
  const sKey = batchSeasonKey(cKey, season);
  const missing =
    items && jobs
      ? selectMissingEpisodes(episodes, {
          canonicalKey: cKey,
          season,
          audio,
          items,
          jobs,
          airedCount,
          airedCountAuthoritative,
          seriesStatus: detail.status,
        })
      : episodes.filter((ep) => !isUnairedEpisode(ep, { airedCount, airedCountAuthoritative, seriesStatus: detail.status }));

  if (!missing.length) {
    toast(`Season ${season} is already saved or queued`, { icon: "check" });
    return;
  }

  const terms = orderTerms(preferredQuality, preferredFormat, qualityPolicy);
  const targetQ = terms.preferredQuality;
  // Seed sticky provider from any existing episode of this season that already hit target resolution.
  if (items && !seasonStickyProviders.has(sKey)) {
    const existingGood = items.find(
      (it) =>
        !it.isFilm &&
        (it.canonicalKey === cKey || it.mediaKey === cKey) &&
        (it.season ?? 1) === season &&
        it.qualityVerified &&
        (it.quality ?? 0) >= targetQ &&
        it.providerId !== "local-vault",
    );
    if (existingGood) {
      seasonStickyProviders.set(sKey, existingGood.providerId);
    }
  }

  const nextPending = new Set(batchState.pendingKeys);
  let added = 0;
  for (const ep of missing) {
    const taskKey = batchEpisodeKey(cKey, season, ep.number, audio);
    if (nextPending.has(taskKey)) continue;
    nextPending.add(taskKey);
    batchQueue.push({
      taskKey,
      seasonKey: sKey,
      canonicalKey: cKey,
      detail,
      season,
      episode: ep,
      audio,
      ...terms,
    });
    added++;
  }
  if (!added) return;
  unavailable = unavailable.filter((u) => !nextPending.has(orderKey(u)));

  const prevS = batchSeasons.get(sKey);
  batchSeasons.set(sKey, {
    batchKey: sKey,
    title: detail.title,
    canonicalKey: cKey,
    season,
    currentEp: prevS?.currentEp ?? missing[0]?.number,
    total: (prevS?.total ?? 0) + added,
    queued: prevS?.queued ?? 0,
    failed: prevS?.failed ?? 0,
  });

  batchState = buildStateFromSeasons(currentTask, nextPending);
  emit();
  // Saved in another resolution isn't missing, but the viewer asked for this one: say so.
  const otherSize = new Set(
    (items ?? [])
      .filter((it) => !it.isFilm && (it.canonicalKey === cKey || it.mediaKey === cKey) && (it.season ?? 1) === season && it.quality && it.quality !== targetQ)
      .map((it) => it.episode),
  ).size;
  const already = otherSize ? `. ${otherSize} already saved in another resolution ${otherSize === 1 ? "stays" : "stay"} as ${otherSize === 1 ? "it is" : "they are"}` : "";
  toast(`Finding ${formatResolution(targetQ)} servers for ${added} episode${added === 1 ? "" : "s"}${already}`, { icon: "download" });
  void drainBatchQueue();
}

export function cancelBatchDownloads(opts?: {
  silent?: boolean;
  canonicalKey?: string;
  season?: number;
}): boolean {
  if (!batchState.active && batchQueue.length === 0 && batchSeasons.size === 0 && !currentTask && !held.length) {
    return false;
  }

  const scoped = Boolean(opts?.canonicalKey != null || opts?.season != null);
  held = scoped ? held.filter((o) => !taskMatchesScope(o, opts)) : [];
  if (!scoped) {
    drainGen += 1;
    batchQueue = [];
    batchSeasons.clear();
    seasonFirstChecked.clear();
    seasonPolicyOverrides.clear();
    seasonStickyProviders.clear();
    currentTaskAborted = true;
    if (activePrompt) {
      resolveBatchQualityPrompt("cancel");
    }
    const abortFn = activeAbort;
    batchState = {
      active: false,
      total: 0,
      queued: 0,
      failed: 0,
      pendingKeys: new Set(),
      seasons: {},
    };
    emit();
    abortFn?.();
    if (!opts?.silent) {
      toast("Stopped remaining download queue", { icon: "info" });
    }
    return true;
  }

  const nextPending = new Set(batchState.pendingKeys);
  let matched = false;

  batchQueue = batchQueue.filter((t) => {
    if (taskMatchesScope(t, opts)) {
      nextPending.delete(t.taskKey);
      matched = true;
      return false;
    }
    return true;
  });

  for (const [k, s] of batchSeasons.entries()) {
    if (taskMatchesScope({ canonicalKey: s.canonicalKey, season: s.season }, opts)) {
      batchSeasons.delete(k);
      seasonFirstChecked.delete(k);
      seasonPolicyOverrides.delete(k);
      seasonStickyProviders.delete(k);
      matched = true;
    }
  }

  if (activePrompt && taskMatchesScope(activePrompt, opts)) {
    resolveBatchQualityPrompt("cancel");
    matched = true;
  }

  let abortFn: (() => void) | null = null;
  if (currentTask && taskMatchesScope(currentTask, opts)) {
    nextPending.delete(currentTask.taskKey);
    currentTaskAborted = true;
    abortFn = activeAbort;
    matched = true;
  }

  if (!matched) return false;

  batchState = buildStateFromSeasons(currentTask && !currentTaskAborted ? currentTask : null, nextPending);
  emit();
  abortFn?.();
  if (!opts?.silent) {
    toast(
      opts?.season != null ? `Stopped Season ${opts.season} download queue` : "Stopped remaining season download queue",
      { icon: "info" },
    );
  }
  return true;
}

/** Seed multi-season queue entries in Vitest without triggering network session resolution. */
export function __seedBatchQueueForTest(
  entries: Array<{ detail: MediaDetail; season: number; episodes: Episode[]; audio?: Audio }>,
): void {
  batchQueue = [];
  batchSeasons.clear();
  seasonFirstChecked.clear();
  seasonPolicyOverrides.clear();
  seasonStickyProviders.clear();
  currentTask = null;
  currentTaskAborted = false;
  drainGen += 1;
  const nextPending = new Set<string>();
  for (const e of entries) {
    const cKey = e.detail.canonicalKey ?? e.detail.key;
    const sKey = batchSeasonKey(cKey, e.season);
    for (const ep of e.episodes) {
      const taskKey = batchEpisodeKey(cKey, e.season, ep.number, e.audio);
      nextPending.add(taskKey);
      batchQueue.push({
        taskKey,
        seasonKey: sKey,
        canonicalKey: cKey,
        detail: e.detail,
        season: e.season,
        episode: ep,
        audio: e.audio,
        ...orderTerms(),
      });
    }
    batchSeasons.set(sKey, {
      batchKey: sKey,
      title: e.detail.title,
      canonicalKey: cKey,
      season: e.season,
      currentEp: e.episodes[0]?.number,
      total: e.episodes.length,
      queued: 0,
      failed: 0,
    });
  }
  batchState = buildStateFromSeasons(null, nextPending);
  emit();
}

/** Vitest only: the app was closed. Everything in memory goes, what was saved stays. */
export function __closeAppForTest(): void {
  drainGen += 1;
  currentTaskAborted = true;
  activeAbort?.();
  batchQueue = [];
  held = [];
  unavailable = [];
  queueLoaded = false;
  queueShows.clear();
  batchSeasons.clear();
  seasonFirstChecked.clear();
  seasonPolicyOverrides.clear();
  seasonStickyProviders.clear();
  batchState = buildStateFromSeasons(null, new Set());
}

export function __getBatchSnapshotForTest(): BatchDownloadState {
  return batchState;
}

registerBatchCancelHook((scope) =>
  cancelBatchDownloads({
    silent: true,
    canonicalKey: scope?.canonicalKey,
    season: scope?.season,
  }),
);
