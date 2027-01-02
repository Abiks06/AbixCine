import { couldNot, plainReason } from "./errorText";
import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { useSyncExternalStore } from "react";
import { PROXY_URL_RX, unwrapProxyUrl, type StreamHeaders } from "../sources/native";
import { candKey, shareKey, type StreamCandidate, type SubtitleTrack } from "../sources/types";
import {
  getDownloadQuality,
  getSettings,
  normalizeDownloadFormat,
  normalizeDownloadQualityPolicy,
  updateSettings,
  type DownloadFormat,
  type DownloadQualityPolicy,
} from "./settings";
import { langBase, loadSubPref, type SubPref } from "./subtitles";
import { createLanes } from "./lanes";
import { logFrontendError } from "./startup";
import { toast } from "./toast";
import { isUnairedEpisode } from "./normalizer";
import { isFilm, type Episode, type Media, type MediaDetail, type PlaybackRequest } from "./types";

export type DownloadStatus =
  | "queued"
  | "downloading"
  | "remuxing"
  | "paused"
  | "awaitingQuality"
  | "completed"
  | "failed"
  | "cancelled";

export interface DownloadSubtitleReq {
  lang: string;
  label: string;
  url: string;
  format?: string;
  headers?: StreamHeaders;
  isForced?: boolean;
  isHearingImpaired?: boolean;
  content?: string;
}

export interface DownloadSourceReq {
  providerId: string;
  providerName: string;
  url: string;
  kind: string;
  headers: StreamHeaders;
  quality?: number;
  subtitles: DownloadSubtitleReq[];
}

export interface DownloadJob {
  id: string;
  root: string;
  mediaKey: string;
  canonicalKey: string;
  title: string;
  mediaKind: string;
  isFilm: boolean;
  year?: number;
  season?: number;
  episode?: number;
  episodeTitle?: string;
  audio?: string;
  quality?: number;
  preferredQuality?: number;
  /** What the user asked for. Unlike `preferredQuality` it never follows an approved lower quality. */
  requestedQuality?: number;
  preferredFormat?: DownloadFormat;
  qualityPolicy?: DownloadQualityPolicy;
  availableQuality?: number;
  resolvedQuality?: number;
  qualityVerified?: boolean;
  videoCodec?: string;
  container?: string;
  providerId: string;
  providerName: string;
  /** The viewer chose this server themself: it is never left for another one without asking them. */
  picked?: boolean;
  url: string;
  kind: string;
  status: DownloadStatus;
  stage?: string;
  bytesDownloaded: number;
  totalBytes?: number;
  segmentsDone?: number;
  segmentsTotal?: number;
  speedBps: number;
  etaSec?: number;
  percent: number;
  filePath?: string;
  error?: string;
  attemptIndex?: number;
  totalSources?: number;
  fallbacksRemaining?: number;
  triedProviders?: string[];
  failoverNotes?: string[];
  posterUrl?: string;
  createdAt: number;
  updatedAt: number;
}

export interface DownloadedEntry {
  id: string;
  mediaKey: string;
  canonicalKey: string;
  title: string;
  mediaKind: string;
  isFilm: boolean;
  year?: number;
  season?: number;
  episode?: number;
  episodeTitle?: string;
  audio?: string;
  quality?: number;
  qualityVerified?: boolean;
  /** Resolution the user asked for when it was downloaded (missing on older files). */
  requestedQuality?: number;
  videoCodec?: string;
  container?: string;
  webReady?: boolean;
  audioCodec?: string;
  audioChannels?: number;
  providerId: string;
  providerName: string;
  filePath: string;
  fileSize: number;
  subtitlePaths: string[];
  posterPath?: string;
  backdropPath?: string;
  /** The title's own lettering (missing on older downloads until `fillSavedArt`). */
  logoPath?: string;
  downloadedAt: number;
  mediaSnapshot?: Partial<MediaDetail>;
  /** Deleted or moved outside the app. Kept apart in the store: it is nothing to play. */
  missing?: boolean;
}

export interface DownloadSnapshot {
  root?: string | null;
  /** The whole folder can't be reached (its drive is unplugged). Absent when nobody looked. */
  rootMissing?: boolean;
  jobs: DownloadJob[];
  items: DownloadedEntry[];
  /** Something the viewer should know about how the list loaded (it was damaged, say). */
  notice?: string;
}

export interface DownloadsStoreState {
  root: string | null;
  defaultDir: string | null;
  jobs: DownloadJob[];
  /** Files that are there. */
  items: DownloadedEntry[];
  /** Files that were saved and aren't where they were. */
  missing: DownloadedEntry[];
  rootMissing: boolean;
  switchingIds: ReadonlySet<string>;
}

export interface SetupPromptState {
  open: boolean;
  defaultDir: string | null;
  busy: boolean;
}

let state: DownloadsStoreState = {
  root: getSettings().downloadsPath ?? null,
  defaultDir: null,
  jobs: [],
  items: [],
  missing: [],
  rootMissing: false,
  switchingIds: new Set<string>(),
};

let setupState: SetupPromptState = {
  open: false,
  defaultDir: null,
  busy: false,
};

let setupResolve: ((dir: string | null) => void) | null = null;
let setupPending: Promise<string | null> | null = null;
let folderInitInFlight: Promise<string | null> | null = null;
let initializedRoot: string | null = null;
let listenerReady = false;
let unlistenProgress: UnlistenFn | null = null;
let batchCancelHook: ((scope?: { canonicalKey?: string; season?: number }) => boolean) | null = null;
/** Automatic server changes since a download last finished or was changed by hand, and the servers they left. */
const autoRecoveries = new Map<string, { count: number; tried: Set<string>; lookedForExact?: boolean }>();
/** One more try is under way before the viewer is asked anything about these. */
const beforeAsking = new Set<string>();
/** Downloads that have had a new link from the server the viewer picked. */
const relinked = new Set<string>();
/** The end of an "Exact only" download. */
const NO_EXACT = /exact\s+\S+\s+unavailable/i;
/** More than this and the problem isn't the server: each round can cost a whole film's worth of data. */
const MAX_AUTO_RECOVERIES = 2;
/** Failures no server can help with: the disk and its folder. */
const LOCAL_TROUBLE =
  /no space|not enough space|disk full|permission|access is denied|read-only|outside the downloads|disk write|downloads folder can't be reached|os error (3|5|19|21|28|32|33|39|112|1167)\b/i;
/** The server did its part, and this PC couldn't finish: converting or naming the file. */
const FINISHING_TROUBLE =
  /could not finalize|app handle unavailable|app unavailable|ffmpeg is required|failed (to start|starting) (dash )?ffmpeg|ffmpeg process wait|ffmpeg stopped responding|local gateway isn't running/i;
/** The link is spent or was refused: only a new one can help. */
const LINK_GONE = /HTTP (401|403|404|410)\b|link has expired|webpage instead|HTML page/i;

export function registerBatchCancelHook(
  hook: (scope?: { canonicalKey?: string; season?: number }) => boolean,
): void {
  batchCancelHook = hook;
}

/** Normalize Windows/POSIX folder paths for reliable equality comparison. */
export function normalizePathKey(p?: string | null): string {
  if (!p) return "";
  let s = p.trim();
  if (s.startsWith("\\\\?\\UNC\\")) s = `\\\\${s.slice(8)}`;
  else if (s.startsWith("\\\\?\\")) s = s.slice(4);
  s = s.replace(/[\\/]+$/, "");
  if (/^[a-zA-Z]:/.test(s) || s.includes("\\")) {
    s = s.replace(/\//g, "\\").toLowerCase();
  }
  return s;
}

const listeners = new Set<() => void>();
const setupListeners = new Set<() => void>();
const changeCallbacks = new Set<() => void>();

function emit() {
  listeners.forEach((fn) => fn());
}

function setSwitching(jobId: string, on: boolean) {
  const next = new Set(state.switchingIds);
  if (on) next.add(jobId);
  else next.delete(jobId);
  state = { ...state, switchingIds: next };
  emit();
}

function emitSetup() {
  setupListeners.forEach((fn) => fn());
}

export function onDownloadsChanged(cb: () => void): () => void {
  changeCallbacks.add(cb);
  return () => changeCallbacks.delete(cb);
}

let lastRefreshAt = 0;
let refreshInFlight: Promise<DownloadSnapshot | null> | null = null;
let reconcileCleanup: (() => void) | null = null;

function itemSignature(items: DownloadedEntry[]): string {
  return items
    .map((it) => `${it.id}|${it.canonicalKey}|${it.filePath}|${it.fileSize}|${it.webReady ? 1 : 0}|${it.quality ?? ""}|${it.subtitlePaths?.length ?? 0}|${[it.posterPath, it.backdropPath, it.logoPath].filter(Boolean).length}`)
    .join("\n");
}

function jobsSignature(jobs: DownloadJob[]): string {
  return jobs
    .map(
      (j) =>
        `${j.id}|${j.status}|${Math.round(j.percent * 10)}|${j.bytesDownloaded}|${j.speedBps}|${j.stage ?? ""}|${j.error ?? ""}|${j.resolvedQuality ?? ""}|${j.availableQuality ?? ""}`,
    )
    .join("\n");
}

function notifyDownloadsChanged() {
  changeCallbacks.forEach((cb) => cb());
}

function applySnapshot(snap: DownloadSnapshot) {
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) return;
  const nextRoot = snap.root ?? state.root;
  const listed = Array.isArray(snap.items) ? snap.items : [];
  const nextItems = listed.filter((it) => !it.missing);
  const nextMissing = listed.filter((it) => it.missing);
  const nextJobs = Array.isArray(snap.jobs) ? snap.jobs : [];
  const itemsChanged = itemSignature(state.items) !== itemSignature(nextItems);
  const jobsChanged = jobsSignature(state.jobs) !== jobsSignature(nextJobs);
  const missingChanged = itemSignature(state.missing) !== itemSignature(nextMissing);
  const rootMissing = snap.rootMissing ?? (nextRoot === state.root && state.rootMissing);
  const rootChanged = nextRoot !== state.root || rootMissing !== state.rootMissing;
  if (!itemsChanged && !jobsChanged && !rootChanged && !missingChanged) return;
  state = {
    ...state,
    root: nextRoot,
    jobs: jobsChanged ? nextJobs : state.jobs,
    items: itemsChanged ? nextItems : state.items,
    missing: missingChanged ? nextMissing : state.missing,
    rootMissing,
  };
  emit();
  if (itemsChanged) notifyDownloadsChanged();
}

/** Store access outside React (the taskbar progress mirror). */
export function subscribeDownloads(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/** Downloaded files right now (for engines outside React). */
export function getDownloadedEntries(): DownloadedEntry[] {
  return state.items;
}

export function getDownloadJobs(): DownloadJob[] {
  return state.jobs;
}

export function useDownloads(): DownloadsStoreState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
  );
}

/** Selector returning only completed offline items; immune to 250ms active-download progress ticks. */
export function useDownloadedItems(): DownloadedEntry[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state.items,
  );
}

/** Files that were saved and aren't where they were; immune to download ticks. */
export function useMissingDownloads(): DownloadedEntry[] {
  return useSyncExternalStore(subscribeDownloads, () => state.missing);
}

/** The whole downloads folder can't be reached: its drive is unplugged. */
export function useRootMissing(): boolean {
  return useSyncExternalStore(subscribeDownloads, () => state.rootMissing);
}

/** The open downloads folder; immune to download ticks. */
export function useDownloadsRoot(): string | null {
  return useSyncExternalStore(subscribeDownloads, () => state.root);
}

/** A job that still belongs in the transfers list: running, on hold, waiting for an answer or failed. */
export const isLiveJob = (j: DownloadJob): boolean => j.status !== "completed" && j.status !== "cancelled";

/** Whether anything is in the transfers list; immune to download ticks. */
export function useHasLiveJobs(): boolean {
  return useSyncExternalStore(subscribeDownloads, () => state.jobs.some(isLiveJob));
}

let awaitingSnap: { sig: string; jobs: DownloadJob[] } = { sig: "", jobs: [] };

/** Selector returning only jobs currently awaiting a quality-mismatch decision; immune to download ticks. */
export function useAwaitingQualityJobs(): DownloadJob[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => {
      const list = state.jobs.filter((j) => j.status === "awaitingQuality" && !beforeAsking.has(j.id));
      const sig = list
        .map((j) => `${j.id}:${j.preferredQuality ?? ""}:${j.availableQuality ?? ""}:${j.resolvedQuality ?? ""}:${j.providerName}`)
        .join("|");
      if (sig === awaitingSnap.sig) return awaitingSnap.jobs;
      awaitingSnap = { sig, jobs: list };
      return list;
    },
  );
}

/** It stopped at the server the viewer picked, which can't deliver: only they can send it to another one. */
export const asksAboutServer = (j: DownloadJob): boolean =>
  j.status === "failed" && !!j.picked && !LOCAL_TROUBLE.test(j.error ?? "") && !FINISHING_TROUBLE.test(j.error ?? "");

/** It stands still until the viewer says something. */
export const needsAnswer = (j: DownloadJob): boolean => j.status === "awaitingQuality" || asksAboutServer(j);

/** The server works but doesn't have the one size that was asked for, so asking it again is no use. */
export const lacksTheSize = (j: DownloadJob): boolean => NO_EXACT.test(j.error ?? "");

/** What is saved came over a link that no longer works: the same server would begin again too. */
export const startsOver = (j: DownloadJob): boolean => j.bytesDownloaded > 0 && LINK_GONE.test(j.error ?? "");

/** What is wrong with the server, for the viewer: "VidFast stopped answering". */
export function serverTrouble(j: DownloadJob): string {
  const msg = j.error ?? "";
  const what = lacksTheSize(j)
    ? `doesn't have it in ${fmtRes(j.requestedQuality ?? j.preferredQuality ?? 1080)}`
    : LINK_GONE.test(msg)
      ? "refused the download"
      : /HTTP (408|429|5\d\d)\b/.test(msg)
        ? "is too busy right now"
        : /playable video|too small to be video/i.test(msg)
          ? "sent a file that doesn't play"
          : /playlist|timed out|stalled|interrupted|stopped early|segment|request failed/i.test(msg)
            ? "stopped answering"
            : "couldn't deliver it";
  return `${j.providerName} ${what}`;
}

let serverAskSnap: { sig: string; jobs: DownloadJob[] } = { sig: "", jobs: [] };

/** Downloads whose server, picked by the viewer, has failed, once nothing is being tried any more. */
export function useServerQuestions(): DownloadJob[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => {
      const list = state.jobs.filter((j) => asksAboutServer(j) && !beforeAsking.has(j.id) && !state.switchingIds.has(j.id));
      const sig = list.map((j) => `${j.id}:${j.providerName}:${j.error ?? ""}`).join("|");
      if (sig !== serverAskSnap.sig) serverAskSnap = { sig, jobs: list };
      return serverAskSnap.jobs;
    },
  );
}

/** Primitive selector that only re-renders when offline saved items transition between empty and non-empty. */
export function useHasDownloadedItems(): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state.items.length > 0,
  );
}

/** Primitive selector returning how many offline files exist for a specific title, immune to 250ms job ticks. */
export function useOfflineCountForMedia(canonicalKey: string, mediaKey: string): number {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state.items.filter((e) => e.canonicalKey === canonicalKey || e.mediaKey === mediaKey).length,
  );
}

/**
 * Title-scoped selector for Title.tsx: avoids re-rendering the entire Title page 4x/sec
 * when unrelated shows have active download ticks.
 */
const titleDownloadsCache = new Map<string, { sig: string; value: { root: string | null; items: DownloadedEntry[]; jobs: DownloadJob[]; switchingIds: ReadonlySet<string> } }>();

const NO_KEYS: readonly string[] = [];

/** `moreKeys`: further names of the same title. An anime's seasons each have their own. */
export function useDownloadsForMedia(canonicalKey: string, mediaKey?: string, moreKeys: readonly string[] = NO_KEYS) {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => {
      const mine = (e: { canonicalKey: string; mediaKey: string }) =>
        [e.canonicalKey, e.mediaKey].some((k) => k === canonicalKey || (mediaKey && k === mediaKey) || moreKeys.includes(k));
      const items = state.items.filter(mine);
      const jobs = state.jobs.filter(mine);
      const sig = `${state.root ?? ""}|${itemSignature(items)}|${jobs.map((j) => `${j.id}:${j.status}:${Math.round(j.percent)}:${j.resolvedQuality ?? ""}`).join(",")}|${[...state.switchingIds].filter((id) => jobs.some((j) => j.id === id)).join(",")}`;
      // Both keys: two callers asking for different items under one name would replace each
      // other's snapshot for ever, and React gives up on a value that never settles.
      const slot = `${canonicalKey}|${mediaKey ?? ""}|${moreKeys.join(",")}`;
      const prev = titleDownloadsCache.get(slot);
      if (prev && prev.sig === sig) return prev.value;
      const value = { root: state.root, items, jobs, switchingIds: state.switchingIds };
      titleDownloadsCache.set(slot, { sig, value });
      return value;
    },
  );
}

/** Selector returning only the set of job IDs currently switching servers. */
export function useSwitchingDownloadIds(): ReadonlySet<string> {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state.switchingIds,
  );
}

let badgeSnap: { active: number; awaiting: number } = { active: 0, awaiting: 0 };

function getBadgeSnapshot(): { active: number; awaiting: number } {
  let active = 0;
  let awaiting = 0;
  for (const j of state.jobs) {
    if (j.status === "queued" || j.status === "downloading" || j.status === "remuxing") active += 1;
    else if (needsAnswer(j)) awaiting += 1;
  }
  if (badgeSnap.active !== active || badgeSnap.awaiting !== awaiting) {
    badgeSnap = { active, awaiting };
  }
  return badgeSnap;
}

/** Primitive selector returning how many downloads are currently queued, active, or remuxing. */
export function useActiveDownloadCount(): number {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => getBadgeSnapshot().active,
  );
}

/** Selector returning active download count alongside the count that waits for an answer, for rail alerts. */
export function useDownloadBadgeState(): { active: number; awaiting: number } {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getBadgeSnapshot,
  );
}

export interface DownloadTopbarSummary {
  active: number;
  paused: number;
  awaiting: number;
  failed: number;
  savedCount: number;
  avgPct: number;
  speedText: string;
}

let topbarSummarySnap: DownloadTopbarSummary = {
  active: 0,
  paused: 0,
  awaiting: 0,
  failed: 0,
  savedCount: 0,
  avgPct: 0,
  speedText: "",
};

function getTopbarSummarySnapshot(): DownloadTopbarSummary {
  let active = 0;
  let paused = 0;
  let awaiting = 0;
  let failed = 0;
  let pctSum = 0;
  let speedSum = 0;
  for (const j of state.jobs) {
    if (j.status === "queued" || j.status === "downloading" || j.status === "remuxing") {
      active += 1;
      pctSum += j.percent || 0;
      speedSum += j.speedBps || 0;
    } else if (j.status === "paused") {
      paused += 1;
    } else if (needsAnswer(j)) {
      awaiting += 1;
    } else if (j.status === "failed") {
      failed += 1;
    }
  }
  const avgPct = active > 0 ? Math.round(pctSum / active) : 0;
  const speedText = fmtSpeed(speedSum);
  const savedCount = state.items.length;
  if (
    topbarSummarySnap.active !== active ||
    topbarSummarySnap.paused !== paused ||
    topbarSummarySnap.awaiting !== awaiting ||
    topbarSummarySnap.failed !== failed ||
    topbarSummarySnap.savedCount !== savedCount ||
    topbarSummarySnap.avgPct !== avgPct ||
    topbarSummarySnap.speedText !== speedText
  ) {
    topbarSummarySnap = { active, paused, awaiting, failed, savedCount, avgPct, speedText };
  }
  return topbarSummarySnap;
}

/** Narrow topbar selector that only re-renders when visible pill numbers or formatted speed change. */
export function useDownloadTopbarSummary(): DownloadTopbarSummary {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getTopbarSummarySnapshot,
  );
}

export function useDownloadSetupPrompt() {
  const prompt = useSyncExternalStore(
    (cb) => {
      setupListeners.add(cb);
      return () => setupListeners.delete(cb);
    },
    () => setupState,
  );
  return {
    ...prompt,
    chooseFolder: chooseCustomDownloadFolder,
    useDefault: confirmDefaultDownloadFolder,
    cancel: cancelDownloadFolderPrompt,
  };
}

export async function getDefaultDownloadsDir(): Promise<string | null> {
  if (!isTauri()) return null;
  if (state.defaultDir) return state.defaultDir;
  try {
    const dir = await invoke<string>("download_default_dir");
    state = { ...state, defaultDir: dir };
    setupState = { ...setupState, defaultDir: dir };
    emit();
    emitSetup();
    return dir;
  } catch {
    return null;
  }
}

/**
 * Automatic recoveries, two at a time (as many as download at once). After a restart every saved
 * link can have expired, and a season's worth of jobs would otherwise search all sources together.
 */
const inRecoveryLane = createLanes(2);
function recoverInTurn(job: DownloadJob): Promise<boolean> {
  return inRecoveryLane(async () => {
    // Cancelled, or retried by hand, while it waited.
    if (state.jobs.find((j) => j.id === job.id)?.status !== "failed") return true;
    return switchDownloadToNextServer(job, { auto: true });
  });
}

/**
 * The servers a download started with are those that had answered by then, and all of them turned out
 * smaller or dead. Others may have the wanted size, so look once before settling for less.
 */
function lookForExact(job: DownloadJob): Promise<boolean> | null {
  const past = autoRecoveries.get(job.id) ?? { count: 0, tried: new Set<string>() };
  if (past.lookedForExact || !(job.requestedQuality ?? job.preferredQuality)) return null;
  past.lookedForExact = true;
  autoRecoveries.set(job.id, past);
  return tryBeforeAsking(job, () => switchDownloadToNextServer(job, { auto: true, exact: true }));
}

/** Nothing is asked about `job` until `look` has had its turn and is over. */
function tryBeforeAsking(job: DownloadJob, look: () => Promise<boolean>): Promise<boolean> {
  beforeAsking.add(job.id);
  emit();
  return inRecoveryLane(async () => {
    if (state.jobs.find((j) => j.id === job.id)?.status !== job.status) return true;
    return look();
  }).finally(() => {
    beforeAsking.delete(job.id);
    emit();
  });
}

async function attachProgressListener() {
  if (listenerReady || !isTauri()) return;
  listenerReady = true;
  try {
    unlistenProgress = await listen<DownloadJob>("abx://download-progress", (ev) => {
      const job = ev.payload;
      if (!job?.id) return;
      const prev = state.jobs.find((j) => j.id === job.id);

      let nextJobs: DownloadJob[];
      if (job.status === "cancelled") {
        relinked.delete(job.id);
        nextJobs = state.jobs.filter((j) => j.id !== job.id);
      } else {
        const exists = state.jobs.some((j) => j.id === job.id);
        nextJobs = exists ? state.jobs.map((j) => (j.id === job.id ? job : j)) : [job, ...state.jobs];
      }
      state = { ...state, jobs: nextJobs };
      emit();

      if (job.status === "completed" && prev?.status !== "completed") {
        autoRecoveries.delete(job.id);
        relinked.delete(job.id);
        const epTag = !job.isFilm && job.episode != null ? ` S${String(job.season ?? 1).padStart(2, "0")}E${String(job.episode).padStart(2, "0")}` : "";
        const qInfo = formatDownloadQuality(job);
        const fmtTag = (job.container || job.preferredFormat || "mp4").toUpperCase();
        const qPart = qInfo.verified ? ` (${qInfo.label} ${fmtTag})` : ` (${fmtTag})`;
        toast(`Saved “${job.title}${epTag}”${qPart} for offline playback`, { icon: "check" });
        void refreshDownloads().then(() => notifyDownloadsChanged());
      } else if (job.status === "awaitingQuality" && prev?.status !== "awaitingQuality") {
        // The viewer picked this server: whether another one may be used is for them to say.
        if (!job.picked) void lookForExact(job);
      } else if (job.status === "failed" && prev?.status !== "failed") {
        const msg = job.error || "";
        if (asksAboutServer(job)) {
          // The link may be to blame rather than the server. A new one begins at zero, so not with a part saved.
          if (!job.bytesDownloaded && !lacksTheSize(job) && !relinked.has(job.id)) {
            void tryBeforeAsking(job, () => newLinkFromSameServer(job));
          }
          return;
        }
        // Not about the server, so there is nothing to ask, and it isn't left either.
        if (job.picked) {
          toast(`Download failed: ${plainReason(msg) || job.title}`, { icon: "info" });
          return;
        }
        const again = NO_EXACT.test(msg) ? lookForExact(job) : null;
        if (again) {
          void again.then((switched) => !switched && toast(`Download failed: ${plainReason(msg) || job.title}`, { icon: "info" }));
          return;
        }
        const past = autoRecoveries.get(job.id) ?? { count: 0, tried: new Set<string>() };
        if (!LOCAL_TROUBLE.test(msg) && !NO_EXACT.test(msg) && past.count < MAX_AUTO_RECOVERIES) {
          past.count++;
          for (const id of [job.providerId, ...(job.triedProviders ?? [])]) past.tried.add(id);
          autoRecoveries.set(job.id, past);
          void recoverInTurn(job).then((switched) => {
            if (!switched) {
              // Nothing was used up: a retry by hand may look for a server again.
              autoRecoveries.delete(job.id);
              toast(`Download failed: ${plainReason(msg) || job.title}`, { icon: "info" });
            }
          });
        } else {
          toast(`Download failed: ${plainReason(msg) || job.title}`, { icon: "info" });
        }
      }
    });
    if (typeof window !== "undefined" && !reconcileCleanup) {
      const onFocus = () => {
        if (downloadsInitialized()) void refreshDownloads({ minIntervalMs: 30_000 });
        else openFolderAgain();
      };
      const onVis = () => {
        if (typeof document === "undefined" || document.visibilityState !== "visible") return;
        onFocus();
      };
      window.addEventListener("focus", onFocus);
      document?.addEventListener?.("visibilitychange", onVis);
      const timer = window.setInterval(() => {
        if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
        if (!downloadsInitialized()) openFolderAgain();
        else if (state.items.length > 0 || state.missing.length > 0) void refreshDownloads({ minIntervalMs: 30_000 });
      }, 60_000);
      reconcileCleanup = () => {
        window.removeEventListener("focus", onFocus);
        document?.removeEventListener?.("visibilitychange", onVis);
        window.clearInterval(timer);
      };
    }
  } catch {
    listenerReady = false;
  }
}

export async function refreshDownloads(opts?: { minIntervalMs?: number }): Promise<DownloadSnapshot | null> {
  if (!isTauri()) return null;
  if (opts?.minIntervalMs && lastRefreshAt > 0 && Date.now() - lastRefreshAt < opts.minIntervalMs) {
    return null;
  }
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const snap = await invoke<DownloadSnapshot>("download_list");
      lastRefreshAt = Date.now();
      applySnapshot(snap);
      return snap && typeof snap === "object" && !Array.isArray(snap) ? snap : null;
    } catch {
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

export interface MigrateDownloadsResponse {
  root: string | null;
  movedFiles: number;
  migrated: boolean;
}

export async function configureDownloadsRoot(dir: string): Promise<string | null> {
  if (!isTauri() || !dir.trim()) return null;
  const trimmed = dir.trim();
  const snap = await invoke<DownloadSnapshot>("download_init_root", { root: trimmed });
  initializedRoot = snap.root ?? trimmed;
  if (normalizePathKey(getSettings().downloadsPath) !== normalizePathKey(initializedRoot)) {
    updateSettings({ downloadsPath: initializedRoot });
  }
  applySnapshot(snap);
  notifyDownloadsChanged();
  folderOpened(snap);
  return initializedRoot;
}

let folderMove: Promise<unknown> | null = null;

/**
 * Resolves when the downloads folder isn't being moved. Starting a download in the old folder while
 * its files are on their way would open that folder again, and leave the library in two places.
 */
export async function downloadsFolderSettled(): Promise<void> {
  while (folderMove) await folderMove;
}

export function migrateDownloadsFolder(newDir: string, moveFiles: boolean): Promise<MigrateDownloadsResponse> {
  const move = moveDownloadsFolder(newDir, moveFiles);
  // Together with one already under way: a second is refused at once, while the first goes on.
  const done = Promise.allSettled([folderMove, move]).then(() => {
    if (folderMove === done) folderMove = null;
  });
  folderMove = done;
  return move;
}

async function moveDownloadsFolder(newDir: string, moveFiles: boolean): Promise<MigrateDownloadsResponse> {
  if (!isTauri() || !newDir.trim()) {
    return { root: null, movedFiles: 0, migrated: false };
  }
  // Moving stops the downloads that are running. They go on afterwards, also when the move failed.
  const res = await invoke<{ snapshot: DownloadSnapshot; movedFiles: number; migrated: boolean }>(
    "download_migrate_root",
    { newRoot: newDir.trim(), moveFiles },
  ).finally(() => scheduleInterruptedResume(500));
  initializedRoot = res.snapshot.root ?? newDir.trim();
  if (normalizePathKey(getSettings().downloadsPath) !== normalizePathKey(initializedRoot)) {
    updateSettings({ downloadsPath: initializedRoot });
  }
  applySnapshot(res.snapshot);
  notifyDownloadsChanged();
  if (res.snapshot.notice) toast(res.snapshot.notice, { icon: "info", lifeMs: NOTICE_MS });
  return { root: initializedRoot, movedFiles: res.movedFiles, migrated: res.migrated };
}

/** Lets startup settle (settings, sources, the network) before downloads compete with it. */
const RESUME_DELAY_MS = 5_000;
/** Messages about a damaged list are long, and matter. */
const NOTICE_MS = 12_000;
let resumeTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * After a folder is opened: start again the downloads that stopped only because the app closed.
 * Offline, every one of them would fail and use up its backup servers, so that waits for a connection.
 */
function scheduleInterruptedResume(delayMs = RESUME_DELAY_MS): void {
  clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      window.addEventListener("online", () => scheduleInterruptedResume(), { once: true });
      return;
    }
    void resumeInterruptedDownloads();
  }, delayMs);
}

/** What a freshly opened folder brings: a message about its list, and downloads to go on with. */
function folderOpened(snap: DownloadSnapshot): void {
  if (snap.notice) toast(snap.notice, { icon: "info", lifeMs: NOTICE_MS });
  scheduleInterruptedResume();
}

/** The folder is there but its download list couldn't be read (see `load_store` in downloads.rs). */
function unreadableListMessage(e: unknown): string | null {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.startsWith("The download list can't be read") ? msg : null;
}

let initPromise: Promise<void> | null = null;

/**
 * Resolves once the saved downloads folder has been registered with the backend (or that
 * failed), capped at `timeoutMs`. Until then the backend refuses to serve files from it, so the
 * Downloaded source must not look for or check files before this: a copy found too early used to
 * fail its check, show as "standby", and lose to an online server.
 */
export function downloadsReady(timeoutMs = 4000): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  const p = initPromise ?? initDownloads();
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.catch(() => undefined),
    new Promise<void>((r) => {
      t = setTimeout(r, timeoutMs);
    }),
  ]).finally(() => clearTimeout(t));
}

/** The saved downloads folder is registered with the backend and its files and jobs are loaded. */
export function downloadsInitialized(): boolean {
  const saved = getSettings().downloadsPath;
  return Boolean(saved && initializedRoot && normalizePathKey(saved) === normalizePathKey(initializedRoot));
}

export function initDownloads(): Promise<void> {
  initPromise ??= initDownloadsOnce().catch(() => undefined);
  return initPromise;
}

let reopening = false;
/** The drive with the downloads wasn't there at start-up: look whether it has been plugged in since. */
function openFolderAgain(): void {
  if (reopening || !getSettings().downloadsPath || downloadsInitialized()) return;
  reopening = true;
  void initDownloads()
    .then(() => (downloadsInitialized() ? undefined : initDownloadsOnce(true)))
    .catch(() => undefined)
    .finally(() => {
      reopening = false;
    });
}

async function initDownloadsOnce(quiet = false): Promise<void> {
  if (!isTauri()) return;
  await attachProgressListener();
  void getDefaultDownloadsDir();
  const saved = getSettings().downloadsPath;
  if (saved && normalizePathKey(saved) !== normalizePathKey(initializedRoot)) {
    try {
      const snap = await invoke<DownloadSnapshot>("download_init_root", { root: saved });
      initializedRoot = snap.root ?? saved;
      if (getSettings().downloadsPath !== initializedRoot) {
        updateSettings({ downloadsPath: initializedRoot });
      }
      applySnapshot(snap);
      notifyDownloadsChanged();
      folderOpened(snap);
    } catch (e: unknown) {
      /* folder unreachable (unplugged drive): keep configured path without losing settings */
      const unreadable = unreadableListMessage(e);
      if (unreadable && !quiet) toast(unreadable, { icon: "info", lifeMs: NOTICE_MS });
    }
  }
}

export function ensureDownloadFolder(): Promise<string | null> {
  if (!isTauri()) return Promise.resolve(null);
  if (folderMove) return downloadsFolderSettled().then(ensureDownloadFolder);
  const saved = getSettings().downloadsPath;
  if (saved) {
    void attachProgressListener();
    if (normalizePathKey(initializedRoot) !== normalizePathKey(saved)) {
      if (!folderInitInFlight) {
        folderInitInFlight = configureDownloadsRoot(saved)
          .catch((e: unknown) => {
            toast(unreadableListMessage(e) ?? "Downloads folder is unreachable. Reconnect it or choose a new folder in Settings.", {
              icon: "info",
            });
            return null;
          })
          .finally(() => {
            folderInitInFlight = null;
          });
      }
      return folderInitInFlight;
    }
    return Promise.resolve(initializedRoot ?? saved);
  }
  if (setupPending) return setupPending;

  setupPending = (async () => {
    await attachProgressListener();
    const defDir = await getDefaultDownloadsDir();
    setupState = { open: true, defaultDir: defDir, busy: false };
    emitSetup();
    return await new Promise<string | null>((resolve) => {
      setupResolve = resolve;
    });
  })();
  return setupPending;
}

function resolveSetup(dir: string | null) {
  const res = setupResolve;
  setupResolve = null;
  setupPending = null;
  setupState = { ...setupState, open: false, busy: false };
  emitSetup();
  res?.(dir);
}

async function chooseCustomDownloadFolder() {
  if (!setupState.open || setupState.busy) return;
  setupState = { ...setupState, busy: true };
  emitSetup();
  try {
    const picked = await open({
      directory: true,
      multiple: false,
      defaultPath: setupState.defaultDir ?? undefined,
      title: "Choose or create a Downloads folder",
    });
    if (typeof picked === "string" && picked.trim()) {
      const configured = await configureDownloadsRoot(picked);
      resolveSetup(configured);
      return;
    }
  } catch (e: unknown) {
    toast(couldNot("select folder", e), { icon: "info" });
  }
  setupState = { ...setupState, busy: false };
  emitSetup();
}

async function confirmDefaultDownloadFolder() {
  if (!setupState.open || setupState.busy) return;
  setupState = { ...setupState, busy: true };
  emitSetup();
  try {
    const dir = setupState.defaultDir ?? (await getDefaultDownloadsDir());
    if (dir) {
      const configured = await configureDownloadsRoot(dir);
      resolveSetup(configured);
      return;
    }
  } catch (e: unknown) {
    toast(couldNot("initialize Downloads folder", e), { icon: "info" });
  }
  setupState = { ...setupState, busy: false };
  emitSetup();
}

function cancelDownloadFolderPrompt() {
  if (!setupState.open) return;
  resolveSetup(null);
}

export function compactSnapshot(media: Media, detail?: MediaDetail): Partial<MediaDetail> {
  const src: Partial<MediaDetail> = detail ?? media;
  return {
    key: media.key,
    canonicalKey: src.canonicalKey ?? media.key,
    kind: media.kind,
    title: media.title,
    originalTitle: media.originalTitle,
    overview: media.overview,
    poster: media.poster,
    backdrop: media.backdrop,
    logo: src.logo ?? media.logo,
    year: media.year,
    rating: media.rating,
    genres: media.genres ?? [],
    runtime: src.runtime,
    format: media.format,
    episodeCount: src.episodeCount,
    totalEpisodes: src.totalEpisodes,
    status: media.status,
    originalLanguage: media.originalLanguage,
    certification: src.certification,
    tmdbId: src.tmdbId,
    imdbId: src.imdbId,
    anilistId: media.anilistId ?? src.anilistId,
    malId: media.malId ?? src.malId,
    seasons: src.seasons,
    specials: src.specials,
    initialSeason: src.initialSeason,
  };
}

const TMDB_ART_RX = /^(https:\/\/image\.tmdb\.org\/t\/p\/)[a-z0-9]+(\/.+)$/;
export function sizeTmdbArt(url: string | undefined, size: string): string | undefined {
  const m = url?.match(TMDB_ART_RX);
  return m ? `${m[1]}${size}${m[2]}` : url;
}

export function localArtUrl(path?: string): string | undefined {
  if (!path) return undefined;
  return isTauri() ? convertFileSrc(path) : undefined;
}

export function prioritizeDownloadSubtitles(
  subtitles: readonly SubtitleTrack[] | undefined,
  pref: Pick<SubPref, "lang" | "secondaryLang" | "preferHearingImpaired"> = loadSubPref(),
  fallbackHeaders: StreamHeaders = {},
): DownloadSubtitleReq[] {
  if (!subtitles?.length) return [];
  const pBase = langBase(pref.lang || "en");
  const sBase = pref.secondaryLang ? langBase(pref.secondaryLang) : "";

  const seenUrls = new Set<string>();
  const scored: { req: DownloadSubtitleReq; score: number; index: number }[] = [];

  for (let i = 0; i < subtitles.length; i++) {
    const s = subtitles[i];
    if (!s.url || (!/^https?:\/\//i.test(s.url) && !PROXY_URL_RX.test(s.url))) continue;
    const subUnwrapped = unwrapProxyUrl(s.url);
    const urlLow = subUnwrapped.url.toLowerCase();
    if (seenUrls.has(urlLow)) continue;
    seenUrls.add(urlLow);

    const mergedHeaders: StreamHeaders = { ...fallbackHeaders, ...subUnwrapped.headers };
    const req: DownloadSubtitleReq = {
      lang: s.lang || "und",
      label: s.label || "Subtitles",
      url: subUnwrapped.url,
      ...(s.format ? { format: s.format } : {}),
      ...(Object.keys(mergedHeaders).length ? { headers: mergedHeaders } : {}),
      ...(s.isForced != null ? { isForced: s.isForced } : {}),
      ...(s.isHearingImpaired != null ? { isHearingImpaired: s.isHearingImpaired } : {}),
    };

    const lBase = langBase(s.lang || "und");
    let score = 0;
    if (lBase !== "und" && lBase === pBase) score += 100;
    else if (sBase && sBase !== "und" && lBase === sBase) score += 60;
    else if (lBase === "en") score += 30;

    if (!s.isForced) score += 20;
    if (pref.preferHearingImpaired === "avoid" && s.isHearingImpaired) score -= 8;
    else if (pref.preferHearingImpaired === "prefer" && s.isHearingImpaired) score += 8;
    if (s.isDefault) score += 3;
    if (s.format === "ass" || s.format === "ssa") score += 2;
    else if (s.format === "srt") score += 1;

    scored.push({ req, score, index: i });
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, 8).map((x) => x.req);
}

export function buildDownloadSource(
  candidate: StreamCandidate,
  pref: Pick<SubPref, "lang" | "secondaryLang" | "preferHearingImpaired"> = loadSubPref(),
  preferredQuality?: number,
): DownloadSourceReq {
  // For Jellyfin items, only download the raw original file (`downloadUrl`) when it does not
  // exceed the user's chosen quality; otherwise fall back to Jellyfin's adaptive HLS stream.
  const candQuality = candidate.probe?.quality ?? candidate.quality;
  const useDownloadUrl = Boolean(
    candidate.downloadUrl &&
      !(candidate.kind === "hls" && preferredQuality && candQuality && candQuality > preferredQuality),
  );
  const rawSource = useDownloadUrl ? candidate.downloadUrl! : candidate.url;
  const unwrapped = unwrapProxyUrl(rawSource);
  const targetKind = useDownloadUrl
    ? "file"
    : candidate.kind === "hls"
      ? "hls"
      : candidate.kind === "dash"
        ? "dash"
        : "file";
  const headers = useDownloadUrl
    ? (candidate.headers ?? {})
    : { ...unwrapped.headers, ...candidate.headers };

  const subtitles = prioritizeDownloadSubtitles(candidate.subtitles, pref, headers);

  return {
    providerId: candidate.providerId,
    providerName: candidate.providerName,
    url: unwrapped.url,
    kind: targetKind,
    headers,
    quality: candQuality,
    subtitles,
  };
}

function mergeDownloadSubtitleLists(
  base: readonly DownloadSubtitleReq[],
  extra: readonly DownloadSubtitleReq[],
): DownloadSubtitleReq[] {
  const out: DownloadSubtitleReq[] = [];
  const seenUrls = new Set<string>();
  for (const s of [...base, ...extra]) {
    if (out.length >= 8) break;
    const key = s.url.toLowerCase();
    if (seenUrls.has(key)) continue;
    seenUrls.add(key);
    out.push(s);
  }
  return out;
}

function hasNonForcedLang(subs: readonly DownloadSubtitleReq[], targetLang: string): boolean {
  const want = langBase(targetLang);
  if (!want || want === "und") return true;
  return subs.some((s) => langBase(s.lang) === want && !s.isForced);
}

function preferredSubLangList(pref: Pick<SubPref, "lang" | "secondaryLang">): string[] {
  const out: string[] = [];
  for (const raw of [pref.lang || "en", pref.secondaryLang || "", "en"]) {
    const b = langBase(raw);
    if (b && b !== "und" && !out.includes(b)) out.push(b);
  }
  return out;
}

function streamHeadersToRecord(h?: StreamHeaders): Record<string, string> | undefined {
  if (!h) return undefined;
  const out: Record<string, string> = {};
  if (h.referer) out.Referer = h.referer;
  if (h.origin) out.Origin = h.origin;
  if (h.ua) out["User-Agent"] = h.ua;
  return Object.keys(out).length ? out : undefined;
}

const SUB_ENRICH_TIMEOUT_MS = 4500;

async function enrichDownloadSubtitles(
  req: PlaybackRequest,
  primary: DownloadSourceReq,
  fallbacks: DownloadSourceReq[],
  detail: MediaDetail | undefined,
  pref: Pick<SubPref, "lang" | "secondaryLang" | "preferHearingImpaired">,
): Promise<void> {
  const wantPrimary = langBase(pref.lang || "en");
  const wantSecondary = pref.secondaryLang ? langBase(pref.secondaryLang) : "";

  // 1. Borrow matching subtitles from fallback sources if primary lacks them.
  const siblingSubs: DownloadSubtitleReq[] = [];
  for (const fb of fallbacks) {
    for (const s of fb.subtitles) {
      const lb = langBase(s.lang);
      if (lb === wantPrimary || (wantSecondary && lb === wantSecondary) || primary.subtitles.length < 2) {
        siblingSubs.push(s);
      }
    }
  }
  if (siblingSubs.length > 0) {
    primary.subtitles = mergeDownloadSubtitleLists(primary.subtitles, siblingSubs);
  }

  // 2. Decrypt any encrypted KissKH subtitle URLs & auto-fetch online subs if missing requested languages.
  const missingLangs = [
    ...(wantPrimary && wantPrimary !== "und" && !hasNonForcedLang(primary.subtitles, wantPrimary) ? [wantPrimary] : []),
    ...(wantSecondary && wantSecondary !== "und" && wantSecondary !== wantPrimary && !hasNonForcedLang(primary.subtitles, wantSecondary)
      ? [wantSecondary]
      : []),
  ];

  const needOnline = missingLangs.length > 0 && (typeof navigator === "undefined" || navigator.onLine !== false);
  let hasEncrypted: boolean;
  try {
    const { isEncryptedSubCandidateUrl } = await import("./kisskhSubs");
    hasEncrypted = primary.subtitles.some((s) => !s.content && isEncryptedSubCandidateUrl(s.url));
  } catch {
    hasEncrypted = false;
  }

  if (!needOnline && !hasEncrypted) return;

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), SUB_ENRICH_TIMEOUT_MS);
  try {
    const [{ fetchAndParseSubtitle, searchOnlineSubtitles }, { isEncryptedSubCandidateUrl }] = await Promise.all([
      import("./subtitleProviders"),
      import("./kisskhSubs"),
    ]);

    if (hasEncrypted) {
      await Promise.all(
        primary.subtitles.map(async (sub) => {
          if (sub.content || !isEncryptedSubCandidateUrl(sub.url)) return;
          try {
            const parsed = await fetchAndParseSubtitle(sub.url, {
              formatHint: sub.format,
              lang: sub.lang,
              headers: streamHeadersToRecord(sub.headers),
              signal: ctl.signal,
              episode: { season: req.season, episode: req.episode },
            });
            if (parsed.raw.trim()) {
              sub.content = parsed.raw;
              sub.format = parsed.format ?? sub.format;
            }
          } catch {
            /* keep raw URL if decrypt times out */
          }
        }),
      );
    }

    if (needOnline) {
      const mediaDetail = detail ?? (req.media as Partial<MediaDetail>);
      const kind: "movie" | "tv" | "anime" = isFilm(req.media)
        ? "movie"
        : req.media.kind === "anime"
          ? "anime"
          : "tv";
      const subdlApiKey = getSettings().subdlApiKey?.trim() || undefined;
      const results = await searchOnlineSubtitles(
        {
          tmdbId: mediaDetail.tmdbId ?? req.media.tmdbId,
          imdbId: mediaDetail.imdbId,
          title: mediaDetail.title ?? req.media.title,
          year: mediaDetail.year ?? req.media.year,
          kind,
          season: req.season,
          episode: req.episode,
          languages: missingLangs,
          preferHearingImpaired: pref.preferHearingImpaired,
          subdlApiKey,
        },
        ctl.signal,
      );

      const onlineFetched: DownloadSubtitleReq[] = [];
      for (const langNeeded of missingLangs) {
        const match =
          results.find((r) => langBase(r.lang) === langNeeded && !r.forced) ??
          results.find((r) => langBase(r.lang) === langNeeded);
        if (!match) continue;
        try {
          const parsed = await fetchAndParseSubtitle(match.url, {
            formatHint: match.format,
            lang: match.lang,
            signal: ctl.signal,
            episode: { season: req.season, episode: req.episode },
          });
          if (parsed.raw.trim()) {
            onlineFetched.push({
              lang: match.lang || langNeeded,
              label: match.release ? `${match.langName || match.lang} · ${match.release}` : match.langName || match.lang,
              url: match.url,
              format: parsed.format ?? match.format,
              content: parsed.raw,
              ...(match.forced ? { isForced: true } : {}),
              ...(match.hearingImpaired ? { isHearingImpaired: true } : {}),
            });
          }
        } catch {
          /* try next or proceed without blocking video download */
        }
      }

      if (onlineFetched.length > 0) {
        primary.subtitles = mergeDownloadSubtitleLists(onlineFetched, primary.subtitles);
      }
    }
  } catch {
    /* never block or fail a video download if subtitle enrichment fails */
  } finally {
    clearTimeout(timer);
  }

  for (const fb of fallbacks) {
    fb.subtitles = mergeDownloadSubtitleLists(fb.subtitles, primary.subtitles);
  }
}

export async function fetchMissingDownloadSubtitles(entry: DownloadedEntry): Promise<number> {
  if (!isTauri()) return 0;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    toast("Connect to the internet to fetch subtitles for saved items.", { icon: "info" });
    return 0;
  }

  const pref = loadSubPref();
  const wantPrimary = langBase(pref.lang || "en");
  const wantSecondary = pref.secondaryLang ? langBase(pref.secondaryLang) : "";
  const languages = [
    ...(wantPrimary && wantPrimary !== "und" ? [wantPrimary] : ["en"]),
    ...(wantSecondary && wantSecondary !== "und" && wantSecondary !== wantPrimary ? [wantSecondary] : []),
  ];

  const snap = entry.mediaSnapshot;
  const kind: "movie" | "tv" | "anime" = entry.isFilm
    ? "movie"
    : entry.mediaKind === "anime"
      ? "anime"
      : "tv";
  const subdlApiKey = getSettings().subdlApiKey?.trim() || undefined;

  try {
    const { fetchAndParseSubtitle, searchOnlineSubtitles } = await import("./subtitleProviders");
    const results = await searchOnlineSubtitles({
      tmdbId: snap?.tmdbId,
      imdbId: snap?.imdbId,
      title: snap?.title ?? entry.title,
      year: snap?.year ?? entry.year,
      kind,
      season: entry.season,
      episode: entry.episode,
      languages,
      preferHearingImpaired: pref.preferHearingImpaired,
      localPath: entry.filePath,
      fileSize: entry.fileSize,
      subdlApiKey,
    });

    if (!results.length) {
      toast(`No online subtitles found for “${entry.title}”`, { icon: "info" });
      return 0;
    }

    const baseName = entry.filePath.split(/[\\/]/).pop() ?? "video";
    const stem =
      baseName
        .replace(/\.[^.]+$/, "")
        // eslint-disable-next-line no-control-regex
        .replace(/[/\\:*?"<>|\x00]/g, "_")
        .replace(/\.{2,}/g, ".") || "subtitle";

    let saved = 0;
    for (const wantLang of languages) {
      const hit =
        results.find((r) => langBase(r.lang) === wantLang && !r.forced) ??
        results.find((r) => langBase(r.lang) === wantLang) ??
        (saved === 0 ? results[0] : undefined);
      if (!hit) continue;
      const parsed = await fetchAndParseSubtitle(hit.url, {
        formatHint: hit.format,
        lang: hit.lang,
        episode: { season: entry.season, episode: entry.episode },
      });
      if (!parsed.raw.trim()) continue;
      const fmt: string = parsed.format ?? hit.format;
      const safeExt = fmt === "ass" || fmt === "ssa" || fmt === "vtt" ? fmt : "srt";
      const code = langBase(hit.lang) !== "und" ? langBase(hit.lang) : wantLang;
      const sdhPart = hit.hearingImpaired ? ".sdh" : "";
      const filename = `${stem}.${code}${sdhPart}.${safeExt}`;
      await invoke<string>("save_sidecar_subtitle", {
        videoPath: entry.filePath,
        filename,
        content: parsed.raw,
      });
      saved++;
    }

    if (saved > 0) {
      await refreshDownloads({ minIntervalMs: 0 });
      toast(`Saved ${saved} offline subtitle${saved === 1 ? "" : "s"} for “${entry.title}”`, { icon: "check" });
    } else {
      toast(`Couldn't download subtitles for “${entry.title}”`, { icon: "info" });
    }
    return saved;
  } catch (e: unknown) {
    toast(couldNot("look up subtitles", e), { icon: "info" });
    return 0;
  }
}

/** A download that was just started (or restarted: `isNew` is false when it took over an existing job). */
export interface DownloadStarted {
  id: string;
  isNew: boolean;
  /** The Smart Offline rule that asked for it; missing when the viewer did. */
  owner?: string;
}
const startedListeners = new Set<(e: DownloadStarted) => void>();
export function onDownloadStarted(cb: (e: DownloadStarted) => void): () => void {
  startedListeners.add(cb);
  return () => {
    startedListeners.delete(cb);
  };
}

export async function startDownload(
  req: PlaybackRequest,
  candidate: StreamCandidate,
  detail?: MediaDetail,
  episodeTitle?: string,
  opts?: {
    silent?: boolean;
    fallbacks?: StreamCandidate[];
    preferredQuality?: number;
    preferredFormat?: DownloadFormat;
    qualityPolicy?: DownloadQualityPolicy;
    replaceExisting?: boolean;
    /** The viewer chose this very server: it is never left for a fallback without asking them. */
    picked?: boolean;
    owner?: string;
    /** Asked right before the download is queued: true when it was called off meanwhile. */
    cancelled?: () => boolean;
  },
): Promise<DownloadJob | null> {
  if (!isTauri()) {
    toast("Offline downloads work in the AbixCine desktop app.", { icon: "info" });
    return null;
  }
  if (!(await ensureDownloadFolder())) return null;

  const settings = getSettings();
  const targetQuality = opts?.preferredQuality ?? getDownloadQuality(settings);
  const targetFormat = normalizeDownloadFormat(opts?.preferredFormat ?? settings.downloadFormat);
  const qualityPolicy = normalizeDownloadQualityPolicy(opts?.qualityPolicy ?? settings.downloadQualityPolicy);

  const pref = loadSubPref();
  const primary = buildDownloadSource(candidate, pref, targetQuality);
  const seenUrls = new Set<string>([primary.url.toLowerCase()]);
  const providerCounts = new Map<string, number>([[shareKey(candidate), 1]]);
  const fallbacks: DownloadSourceReq[] = [];
  // Deduplicate by URL (not providerId) so multi-quality & multi-addon streams from Stremio,
  // FlixNest, Castle, VidLink, etc. stay available as quality fallbacks.
  for (const fbCand of opts?.fallbacks ?? []) {
    if (fallbacks.length >= 12) break;
    const fb = buildDownloadSource(fbCand, pref, targetQuality);
    const low = fb.url.toLowerCase();
    if (seenUrls.has(low)) continue;
    const count = providerCounts.get(shareKey(fbCand)) ?? 0;
    if (count >= 4) continue;
    seenUrls.add(low);
    providerCounts.set(shareKey(fbCand), count + 1);
    fallbacks.push(fb);
  }

  await enrichDownloadSubtitles(req, primary, fallbacks, detail, pref);
  // Asked for only now: the folder may have been moved during the subtitle search.
  const root = await ensureDownloadFolder();
  if (!root || opts?.cancelled?.()) return null;

  const mediaDetail = detail ?? (req.media as Partial<MediaDetail>);
  const posterUrl = sizeTmdbArt(req.media.poster ?? detail?.poster, "w500");
  const backdropUrl = sizeTmdbArt(req.media.backdrop ?? detail?.backdrop, "w1280");
  const logoUrl = sizeTmdbArt(detail?.logo ?? req.media.logo, "w500");
  const payload = {
    root,
    mediaKey: req.media.key,
    canonicalKey: mediaDetail.canonicalKey ?? req.media.key,
    title: req.media.title,
    mediaKind: req.media.kind,
    isFilm: isFilm(req.media),
    year: req.media.year,
    season: req.season,
    episode: req.episode,
    episodeTitle,
    audio: req.audio ?? (candidate.audio !== "unknown" ? candidate.audio : undefined),
    quality: primary.quality,
    providerId: primary.providerId,
    providerName: primary.providerName,
    url: primary.url,
    kind: primary.kind,
    headers: primary.headers,
    preferredQuality: targetQuality,
    preferredFormat: targetFormat,
    qualityPolicy,
    subtitles: primary.subtitles,
    preferredSubLangs: preferredSubLangList(pref),
    fallbacks,
    replaceExisting: opts?.replaceExisting ?? true,
    picked: opts?.picked ?? false,
    posterUrl,
    backdropUrl,
    logoUrl,
    mediaSnapshot: compactSnapshot(req.media, detail),
  };

  try {
    const before = new Set(state.jobs.map((j) => j.id));
    const job = await invoke<DownloadJob>("download_start", { req: payload });
    // The engine keeps the id when a title is asked for again, but this is a new request.
    autoRecoveries.delete(job.id);
    relinked.delete(job.id);
    // The engine announces new jobs too, sometimes before this returns: go by what was here before.
    const isNew = !before.has(job.id);
    const exists = state.jobs.some((j) => j.id === job.id);
    state = { ...state, jobs: exists ? state.jobs.map((j) => (j.id === job.id ? job : j)) : [job, ...state.jobs] };
    emit();
    startedListeners.forEach((l) => l({ id: job.id, isNew, owner: opts?.owner }));
    if (!opts?.silent) {
      const qLabel = targetQuality >= 2160 ? "4K" : `${targetQuality}p`;
      const backupNote = fallbacks.length > 0 && !opts?.picked ? ` · ${fallbacks.length} backup${fallbacks.length === 1 ? "" : "s"}` : "";
      toast(
        `Queued “${req.media.title}” (${candidate.providerName} · up to ${qLabel} ${targetFormat.toUpperCase()}${backupNote})`,
        { icon: "download" },
      );
    }
    return job;
  } catch (e: unknown) {
    if (!opts?.silent) {
      toast(couldNot("start download", e), { icon: "info" });
    }
    return null;
  }
}

export async function switchDownloadSource(
  id: string,
  candidate: StreamCandidate,
  extraFallbacks: StreamCandidate[] = [],
  preferredQuality?: number,
  preferredFormat?: DownloadFormat,
  opts?: {
    auto?: boolean;
    /** Still the server the viewer picked, with another link. */
    picked?: boolean;
    /** What is being downloaded: with it, subtitles are looked for as they are for a new download. */
    title?: { req: PlaybackRequest; detail?: MediaDetail };
    /** Asked right before the switch: true when it is no longer wanted. */
    cancelled?: () => boolean;
  },
): Promise<DownloadJob | null> {
  if (!isTauri()) return null;
  const existing = state.jobs.find((j) => j.id === id);
  // Another server is looked for at the resolution the user asked for, not one approved as a fallback.
  const targetQ =
    preferredQuality ?? existing?.requestedQuality ?? existing?.preferredQuality ?? getDownloadQuality(getSettings());
  const pref = loadSubPref();
  const source = buildDownloadSource(candidate, pref, targetQ);
  const seenUrls = new Set<string>([source.url.toLowerCase()]);
  const providerCounts = new Map<string, number>([[shareKey(candidate), 1]]);
  const fallbacks: DownloadSourceReq[] = [];
  for (const c of extraFallbacks) {
    if (fallbacks.length >= 12) break;
    const fb = buildDownloadSource(c, pref, targetQ);
    const low = fb.url.toLowerCase();
    if (seenUrls.has(low)) continue;
    const count = providerCounts.get(shareKey(c)) ?? 0;
    if (count >= 4) continue;
    seenUrls.add(low);
    providerCounts.set(shareKey(c), count + 1);
    fallbacks.push(fb);
  }
  const fmt = normalizeDownloadFormat(preferredFormat ?? existing?.preferredFormat ?? getSettings().downloadFormat);
  if (opts?.title) await enrichDownloadSubtitles(opts.title.req, source, fallbacks, opts.title.detail, pref);
  await downloadsFolderSettled();
  if (opts?.cancelled?.()) return null;
  try {
    const job = await invoke<DownloadJob | null>("download_switch_source", {
      id,
      source,
      extraFallbacks: fallbacks,
      preferredQuality: targetQ,
      preferredFormat: fmt,
      qualityPolicy: existing?.qualityPolicy ?? normalizeDownloadQualityPolicy(getSettings().downloadQualityPolicy),
      picked: opts?.picked ?? false,
    });
    if (job) {
      // Only a choice by hand earns new automatic ones, or a download that can't work never ends.
      if (!opts?.auto) autoRecoveries.delete(job.id);
      const exists = state.jobs.some((j) => j.id === job.id);
      state = { ...state, jobs: exists ? state.jobs.map((j) => (j.id === job.id ? job : j)) : [job, ...state.jobs] };
      emit();
    }
    return job;
  } catch (e: unknown) {
    toast(couldNot("switch server", e), { icon: "info" });
    return null;
  }
}

/** Cancelled, paused, finished or started again while a server was being looked for: that stands. */
function calledOffSince(job: DownloadJob, auto?: boolean): () => boolean {
  const before = state.jobs.find((j) => j.id === job.id)?.status;
  return () => {
    if (!before) return false;
    const now = state.jobs.find((j) => j.id === job.id)?.status;
    if (!now || now === "cancelled" || now === "completed" || now === "remuxing") return true;
    return now !== before && (now === "paused" || !!auto);
  };
}

/** What `job` downloads, as it is asked of the servers. */
async function requestOf(job: DownloadJob): Promise<{ req: PlaybackRequest; detail: MediaDetail | null }> {
  const { getDetail, resolvePlaybackRequest } = await import("./catalog");
  const detail = await getDetail(job.canonicalKey || job.mediaKey).catch(() => null);
  const audioPref = job.audio === "sub" || job.audio === "dub" ? job.audio : undefined;
  const req = detail && resolvePlaybackRequest(detail, job.season, job.episode, audioPref);
  if (req) return { req, detail };
  return {
    detail,
    req: {
      media: {
        key: job.mediaKey,
        kind: (job.mediaKind as Media["kind"]) || "movie",
        title: job.title,
        overview: "",
        genres: [],
        year: job.year,
      },
      ...(job.season != null ? { season: job.season } : {}),
      ...(job.episode != null ? { episode: job.episode } : {}),
      ...(audioPref ? { audio: audioPref } : {}),
    },
  };
}

const linkOf = (c: StreamCandidate) => unwrapProxyUrl(c.downloadUrl ?? c.url).url.toLowerCase();
/** One server is waited for, not the whole list: with room for it to be slow. */
const SAME_SERVER_LIMIT_MS = 25_000;

/**
 * Starts `job` again at the server the viewer picked, over a new link. False when the server gives
 * none, which leaves the link there was.
 */
async function newLinkFromSameServer(job: DownloadJob): Promise<boolean> {
  relinked.add(job.id);
  const calledOff = calledOffSince(job, true);
  setSwitching(job.id, true);
  try {
    const [{ acquireSession }, { rankDownloadOptions }, { searchDownloadServers }, { req }] = await Promise.all([
      import("../sources/session"),
      import("./downloadRank"),
      import("./serverSearch"),
      requestOf(job),
    ]);
    // The size in force, which may be a smaller one the viewer has agreed to.
    const targetQ = job.preferredQuality ?? job.requestedQuality ?? getDownloadQuality(getSettings());
    const session = acquireSession(req);
    session.retain();
    // Its page is opened first, not in line behind those of the other servers.
    let opened = false;
    const openFirst = () => {
      const page = opened ? undefined : session.getSnapshot().candidates.find((c) => c.providerId === job.providerId && c.kind === "embed");
      if (!page) return;
      opened = true;
      void session.verify(candKey(page));
    };
    const stopLooking = session.subscribe(openFirst);
    try {
      openFirst();
      const rank = (all: StreamCandidate[]) => {
        const own = rankDownloadOptions(all, targetQ).filter((c) => c.providerId === job.providerId);
        const named = own.filter((c) => c.providerName === job.providerName);
        // Every add-on goes by the one id, so there only the name tells them apart.
        return named.length || job.providerId === "stremio" ? named : own;
      };
      const found = await searchDownloadServers(session, targetQ, { rank, limitMs: SAME_SERVER_LIMIT_MS }).done;
      const old = job.url.toLowerCase();
      const isNew = (c: StreamCandidate) => linkOf(c) !== old;
      let next: StreamCandidate | null | undefined = found?.find(isNew);
      const same = found?.[0];
      if (!next && same && !calledOff()) {
        // What was found may be minutes old, and the link with it.
        if (same.via === "sniffed") next = await session.refresh(candKey(same));
        else {
          await session.askServerAgain(job.providerId);
          // Only a stream that has been checked can be downloaded.
          const fresh = session.getSnapshot().candidates.filter((c) => c.providerId === job.providerId && !c.probe && isNew(c));
          await Promise.all(fresh.slice(0, 4).map((c) => session.verify(candKey(c))));
          next = rank(session.getSnapshot().candidates).find(isNew);
        }
      }
      if (calledOff()) return true;
      if (!next || next.probe?.ok === false || !isNew(next)) return false;
      const updated = await switchDownloadSource(job.id, next, [], targetQ, job.preferredFormat, { auto: true, picked: true, cancelled: calledOff });
      return !!updated || calledOff();
    } finally {
      stopLooking();
      session.release();
    }
  } catch (e: unknown) {
    // The server had failed before this, so that is still what the viewer is asked about.
    logFrontendError(`download: no new link from ${job.providerId}`, e);
    return false;
  } finally {
    setSwitching(job.id, false);
  }
}

export async function switchDownloadToNextServer(
  job: DownloadJob,
  /** `exact`: only a server with the size that was asked for will do. */
  opts?: { auto?: boolean; exact?: boolean },
): Promise<boolean> {
  if (!isTauri()) return false;
  if (state.switchingIds.has(job.id)) return false;
  const calledOff = calledOffSince(job, opts?.auto);
  setSwitching(job.id, true);
  if (!opts?.auto) {
    toast(`Finding another server for “${job.title}”…`, { icon: "download" });
  }
  try {
    const [{ acquireSession }, { candidateMeetsTargetQuality, rankDownloadOptions }, { searchDownloadServers }, { req, detail }] = await Promise.all([
      import("../sources/session"),
      import("./downloadRank"),
      import("./serverSearch"),
      requestOf(job),
    ]);

    const tried = new Set<string>([job.providerId, ...(job.triedProviders ?? []), ...(autoRecoveries.get(job.id)?.tried ?? [])]);
    const currentUrlLow = job.url.toLowerCase();
    // What was asked for, not a smaller size accepted when that wasn't to be had.
    const targetQ = job.requestedQuality ?? job.preferredQuality ?? getDownloadQuality(getSettings());
    const targetFmt = normalizeDownloadFormat(job.preferredFormat ?? getSettings().downloadFormat);
    const found = await searchDownloadServers(acquireSession(req), targetQ, {
      rank: (all) => {
        const fresh = rankDownloadOptions(all, targetQ).filter((c) => linkOf(c) !== currentUrlLow);
        const fits = (c: StreamCandidate) => candidateMeetsTargetQuality(c, targetQ);
        const isNew = (c: StreamCandidate) => !tried.has(c.providerId);
        const best = fresh.find((c) => isNew(c) && fits(c)) ?? fresh.find(fits) ?? (opts?.exact ? undefined : (fresh.find(isNew) ?? fresh[0]));
        return best ? [best, ...fresh.filter((c) => c !== best)] : [];
      },
    }).done;
    const picked = found?.length ? { next: found[0], rest: found.slice(1) } : null;

    if (calledOff()) return true;
    if (!picked) {
      if (!opts?.auto) {
        toast(`No working backup server found for “${job.title}”`, { icon: "info" });
      }
      return false;
    }

    const updated = await switchDownloadSource(job.id, picked.next, picked.rest.slice(0, 10), targetQ, targetFmt, {
      auto: opts?.auto,
      title: { req, detail: detail ?? undefined },
      cancelled: calledOff,
    });
    if (updated) {
      toast(
        opts?.auto
          ? `Switched “${job.title}” to ${picked.next.providerName}`
          : `Now downloading “${job.title}” from ${picked.next.providerName}`,
        { icon: "download" },
      );
      return true;
    }
    return calledOff();
  } catch {
    return false;
  } finally {
    setSwitching(job.id, false);
  }
}

/** Takes the failed downloads off the list, except those that wait for an answer. */
export async function clearFailedDownloads(): Promise<void> {
  if (!isTauri()) return;
  try {
    const ids = state.jobs.filter((j) => j.status === "failed" && !asksAboutServer(j)).map((j) => j.id);
    const snap = await invoke<DownloadSnapshot>("download_clear_failed", { ids });
    applySnapshot(snap);
  } catch (e: unknown) {
    toast(couldNot("clear failed downloads", e), { icon: "info" });
  }
}

export async function pauseDownload(id: string): Promise<void> {
  if (!isTauri()) return;
  try {
    const job = await invoke<DownloadJob | null>("download_pause", { id });
    if (job) {
      state = { ...state, jobs: state.jobs.map((j) => (j.id === job.id ? job : j)) };
      emit();
    }
  } catch (e: unknown) {
    toast(couldNot("pause download", e), { icon: "info" });
  }
}

/** Save a download that isn't finished as MP4 or MKV after all. What was fetched is kept. */
export async function setDownloadFormat(id: string, format: DownloadFormat): Promise<void> {
  if (!isTauri()) return;
  try {
    const job = await invoke<DownloadJob | null>("download_set_format", { id, format });
    if (job) {
      state = { ...state, jobs: state.jobs.map((j) => (j.id === job.id ? job : j)) };
      emit();
    }
  } catch (e: unknown) {
    toast(couldNot("change the format", e), { icon: "info" });
  }
}

export async function resumeDownload(id: string): Promise<void> {
  if (!isTauri()) return;
  const job = state.jobs.find((j) => j.id === id);
  if (job && asksAboutServer(job)) {
    // Already being tried once more.
    if (beforeAsking.has(id) || state.switchingIds.has(id)) return;
    // With a part saved and a link that may still work, it goes on from there.
    if ((!job.bytesDownloaded || startsOver(job)) && (await newLinkFromSameServer(job))) return;
  }
  try {
    const job = await invoke<DownloadJob | null>("download_resume", { id });
    if (job) {
      state = { ...state, jobs: state.jobs.map((j) => (j.id === job.id ? job : j)) };
      emit();
    }
  } catch (e: unknown) {
    toast(couldNot("resume download", e), { icon: "info" });
  }
}

/**
 * Start again downloads that stopped only because the app closed (`ids`: just these). The engine
 * checks each one's state, so jobs the viewer paused, or that already run again, are left alone.
 */
export async function resumeInterruptedDownloads(ids?: string[]): Promise<void> {
  if (!isTauri()) return;
  try {
    applySnapshot(await invoke<DownloadSnapshot>("download_resume_interrupted", { ids: ids ?? null }));
  } catch {
    /* they stay paused, with their Resume button */
  }
}

export async function cancelDownload(id: string): Promise<void> {
  if (!isTauri()) return;
  try {
    await invoke("download_cancel", { id });
    state = { ...state, jobs: state.jobs.filter((j) => j.id !== id) };
    emit();
  } catch (e: unknown) {
    toast(couldNot("cancel download", e), { icon: "info" });
  }
}

export async function pauseAllDownloads(scope?: { canonicalKey?: string; season?: number }): Promise<void> {
  if (!isTauri()) return;
  try {
    const snap = await invoke<DownloadSnapshot>("download_pause_all", {
      canonicalKey: scope?.canonicalKey ?? null,
      season: scope?.season ?? null,
    });
    applySnapshot(snap);
    toast(
      scope?.season != null ? `Paused Season ${scope.season} downloads` : "Paused active downloads",
      { icon: "info" },
    );
  } catch (e: unknown) {
    toast(couldNot("pause downloads", e), { icon: "info" });
  }
}

export async function resumeAllDownloads(scope?: { canonicalKey?: string; season?: number }): Promise<void> {
  if (!isTauri()) return;
  try {
    const snap = await invoke<DownloadSnapshot>("download_resume_all", {
      canonicalKey: scope?.canonicalKey ?? null,
      season: scope?.season ?? null,
    });
    applySnapshot(snap);
    toast(
      scope?.season != null ? `Resumed Season ${scope.season} downloads` : "Resumed queued downloads",
      { icon: "download" },
    );
  } catch (e: unknown) {
    toast(couldNot("resume downloads", e), { icon: "info" });
  }
}

export async function cancelAllDownloads(scope?: { canonicalKey?: string; season?: number }): Promise<void> {
  batchCancelHook?.(scope);
  if (!isTauri()) return;
  try {
    const snap = await invoke<DownloadSnapshot>("download_cancel_all", {
      canonicalKey: scope?.canonicalKey ?? null,
      season: scope?.season ?? null,
    });
    applySnapshot({
      ...snap,
      jobs: (snap.jobs ?? []).filter((j) => j.status !== "cancelled"),
    });
    toast(
      scope?.season != null
        ? `Stopped & cleared Season ${scope.season} downloads`
        : "Stopped & cleared all downloads",
      { icon: "info" },
    );
  } catch (e: unknown) {
    toast(couldNot("stop downloads", e), { icon: "info" });
  }
}

export async function resolveQualityMismatch(
  ids: string[],
  action: "accept" | "cancel",
  newPreferredQuality?: number,
): Promise<DownloadSnapshot | null> {
  if (!isTauri() || ids.length === 0) return null;
  try {
    const snap = await invoke<DownloadSnapshot>("download_resolve_quality", {
      ids,
      action,
      newPreferredQuality: newPreferredQuality ?? null,
    });
    applySnapshot({
      ...snap,
      jobs: (snap.jobs ?? []).filter((j) => j.status !== "cancelled"),
    });
    return snap;
  } catch (e: unknown) {
    toast(couldNot("update held downloads", e), { icon: "info" });
    return null;
  }
}

/** False when it couldn't be removed (the file is open somewhere, say): the entry stays. */
export async function removeDownloadedItem(id: string, deleteFile = true, opts?: { silent?: boolean }): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const snap = await invoke<DownloadSnapshot>("download_remove", { id, deleteFile });
    applySnapshot(snap);
    notifyDownloadsChanged();
    return true;
  } catch (e: unknown) {
    if (!opts?.silent) toast(couldNot("remove download", e), { icon: "info" });
    return false;
  }
}

export async function openDownloadsFolder(path?: string): Promise<void> {
  if (!isTauri()) return;
  const target = path || state.root || getSettings().downloadsPath || (await getDefaultDownloadsDir());
  if (!target) return;
  try {
    await invoke("download_open_folder", { path: target });
  } catch (e: unknown) {
    toast(couldNot("open folder", e), { icon: "info" });
  }
}

export function clearDownloadsConfig(): void {
  initializedRoot = null;
  updateSettings({ downloadsPath: undefined });
  state = { ...state, root: null, jobs: [], items: [], missing: [], rootMissing: false };
  emit();
  notifyDownloadsChanged();
}

export function disposeDownloadsListener(): void {
  unlistenProgress?.();
  unlistenProgress = null;
  reconcileCleanup?.();
  reconcileCleanup = null;
  listenerReady = false;
}

/* --------------------------------------------------------- synchronous query helpers */

function keySetForReq(req: Pick<PlaybackRequest, "media">): Set<string> {
  const keys = new Set<string>([req.media.key]);
  const detail = req.media as Partial<MediaDetail>;
  if (detail.canonicalKey) keys.add(detail.canonicalKey);
  for (const s of [...(detail.seasons ?? []), ...(detail.specials ?? [])]) {
    if (s.key) keys.add(s.key);
    for (const c of s.cours ?? []) {
      if (c.key) keys.add(c.key);
    }
  }
  return keys;
}

function entryMatchesKeys(entry: { mediaKey: string; canonicalKey: string }, keys: Set<string>): boolean {
  return keys.has(entry.canonicalKey) || keys.has(entry.mediaKey);
}

/** Fast synchronous check for Watch.tsx to detect if the requested title/episode is already downloaded. */
export function hasDownloadedMatchForWatch(
  key: string,
  canonicalKey: string,
  season?: number,
  episode?: number,
  audio?: string,
  items: DownloadedEntry[] = state.items,
): boolean {
  return items.some((e) => {
    if (!detailMatchesKey(e, key) && !detailMatchesKey(e, canonicalKey)) return false;
    if (!e.isFilm && episode != null && !isSavedEpisode(e, season, episode, undefined, e.mediaKey === key)) return false;
    if (audio && e.audio && e.audio !== "dual" && e.audio !== audio) return false;
    return true;
  });
}

/**
 * Is this file that episode? A file with no episode number is none of them: it used to count as every
 * one, so a stray extra could play in place of the episode asked for. One with no season is the show's
 * first season, or `absolute`, the number counted over the whole show (anime), never a Special.
 * `sameEntry`: the file belongs to this very season's own catalogue entry, whose numbers start at 1.
 */
function isSavedEpisode(
  e: { season?: number; episode?: number },
  season: number | undefined,
  episode: number,
  absolute?: number,
  sameEntry = false,
): boolean {
  if (e.episode == null) return false;
  if (e.season != null) return e.episode === episode && (season == null || e.season === season);
  if (season === 0) return false;
  if ((season ?? 1) <= 1 || sameEntry) return e.episode === episode;
  return absolute != null && e.episode === absolute;
}

/** The file belongs to the season that was asked for, not just to its show. */
const ownEntry = (e: { mediaKey: string; canonicalKey: string }, req: PlaybackRequest) =>
  e.mediaKey === req.media.key && e.mediaKey !== e.canonicalKey;

/** Match completed downloaded entries in the index for a playback request. */
export function findDownloadedEntries(
  req: PlaybackRequest,
  items: DownloadedEntry[] = state.items,
): DownloadedEntry[] {
  const keys = keySetForReq(req);
  const film = isFilm(req.media);
  return items.filter((e) => {
    if (!entryMatchesKeys(e, keys)) return false;
    if (film !== e.isFilm) return false;
    if (!film && req.episode != null && !isSavedEpisode(e, req.season, req.episode, req.absolute, ownEntry(e, req))) return false;
    if (req.audio && e.audio && e.audio !== "dual" && e.audio !== req.audio) return false;
    return true;
  });
}

/** Find an active, queued, paused, or completed download job for a request (optionally matching a server/URL). */
export function findDownloadJob(
  req: PlaybackRequest,
  candidate?: StreamCandidate,
  jobs: DownloadJob[] = state.jobs,
): DownloadJob | undefined {
  const keys = keySetForReq(req);
  const film = isFilm(req.media);
  const rawCand = candidate ? unwrapProxyUrl(candidate.downloadUrl ?? candidate.url).url : undefined;
  return jobs.find((j) => {
    if (j.status === "cancelled") return false;
    if (!entryMatchesKeys(j, keys)) return false;
    if (film !== j.isFilm) return false;
    if (!film && req.episode != null && !isSavedEpisode(j, req.season, req.episode, req.absolute, ownEntry(j, req))) return false;
    if (req.audio && j.audio && j.audio !== "dual" && j.audio !== req.audio) return false;
    if (rawCand) {
      return j.url === rawCand || j.providerId === candidate?.providerId;
    }
    return true;
  });
}

function detailMatchesKey(entry: DownloadedEntry, key: string): boolean {
  if (entry.canonicalKey === key || entry.mediaKey === key) return true;
  const snap = entry.mediaSnapshot;
  if (!snap) return false;
  if (snap.canonicalKey === key || snap.key === key) return true;
  for (const s of [...(snap.seasons ?? []), ...(snap.specials ?? [])]) {
    if (s.key === key) return true;
    if (s.cours?.some((c) => c.key === key)) return true;
  }
  return false;
}

/** A title's pictures on this PC, saved with its downloads: these show without a connection. */
export interface SavedPictures {
  poster?: string;
  backdrop?: string;
  logo?: string;
}

export function savedPictures(key: string, items: DownloadedEntry[] = state.items): SavedPictures | undefined {
  const mine = items.filter((e) => detailMatchesKey(e, key));
  const first = (path: (e: DownloadedEntry) => string | undefined) => mine.map((e) => localArtUrl(path(e))).find(Boolean);
  const found = { poster: first((e) => e.posterPath), backdrop: first((e) => e.backdropPath), logo: first((e) => e.logoPath) };
  return found.poster || found.backdrop || found.logo ? found : undefined;
}

const ASK_AGAIN_MS = 60_000;
const asked = new Map<string, number>();
/**
 * The title's details just came in, so its picture addresses are known: downloads that lack one get
 * it now. Those from before the lettering was saved have none, and a picture can have failed.
 */
export function fillSavedArt(detail: MediaDetail): void {
  if (!isTauri()) return;
  const key = detail.canonicalKey ?? detail.key;
  if (Date.now() - (asked.get(key) ?? -Infinity) < ASK_AGAIN_MS) return;
  const lacking = state.items.filter(
    (e) =>
      ((detail.logo && !e.logoPath) || (detail.poster && !e.posterPath) || (detail.backdrop && !e.backdropPath)) &&
      (detailMatchesKey(e, key) || detailMatchesKey(e, detail.key)),
  );
  if (!lacking.length) return;
  asked.set(key, Date.now());
  void invoke<DownloadSnapshot>("download_fill_art", {
    ids: lacking.map((e) => e.id),
    posterUrl: sizeTmdbArt(detail.poster, "w500"),
    backdropUrl: sizeTmdbArt(detail.backdrop, "w1280"),
    logoUrl: sizeTmdbArt(detail.logo, "w500"),
  }).then(applySnapshot, () => {});
}

/** Reconstruct cached `MediaDetail` from downloaded items so Title/Watch pages work fully offline. */
export function findOfflineDetail(key: string, items: DownloadedEntry[] = state.items): MediaDetail | undefined {
  const mine = items.filter((e) => detailMatchesKey(e, key));
  if (!mine.length) return undefined;
  const primary = mine[0];
  const snap = primary.mediaSnapshot ?? {};
  const saved = savedPictures(key, mine);

  const seasons = snap.seasons && snap.seasons.length > 0
    ? snap.seasons
    : !primary.isFilm
      ? [...new Set(mine.map((m) => m.season ?? 1))]
          .sort((a, b) => a - b)
          .map((num) => ({
            number: num,
            name: num === 0 ? "Specials" : `Season ${num}`,
            episodeCount: Math.max(...mine.filter((m) => (m.season ?? 1) === num).map((m) => m.episode ?? 1)),
            status: (num === 0 ? "special" : "aired") as "special" | "aired",
          }))
      : undefined;

  return {
    key: snap.key ?? primary.mediaKey,
    canonicalKey: snap.canonicalKey ?? primary.canonicalKey,
    kind: (snap.kind ?? primary.mediaKind) as Media["kind"],
    title: snap.title ?? primary.title,
    originalTitle: snap.originalTitle,
    overview: snap.overview ?? "Saved in your Downloads vault for offline playback.",
    poster: saved?.poster ?? snap.poster,
    backdrop: saved?.backdrop ?? snap.backdrop,
    logo: saved?.logo ?? snap.logo,
    year: snap.year ?? primary.year,
    rating: snap.rating,
    genres: snap.genres ?? [],
    runtime: snap.runtime,
    format: snap.format,
    episodeCount: snap.episodeCount ?? seasons?.[0]?.episodeCount,
    totalEpisodes: snap.totalEpisodes,
    status: snap.status ?? "RELEASED",
    originalLanguage: snap.originalLanguage,
    certification: snap.certification,
    tmdbId: snap.tmdbId,
    imdbId: snap.imdbId,
    anilistId: snap.anilistId,
    malId: snap.malId,
    seasons,
    specials: snap.specials,
    initialSeason: snap.initialSeason ?? seasons?.[0]?.number,
    cast: snap.cast ?? [],
    crew: snap.crew ?? [],
    related: snap.related ?? [],
  };
}

/** Synthesize an episode list from downloaded files when offline catalog fetches fail. */
export function findOfflineSeasonEpisodes(
  key: string,
  season = 1,
  items: DownloadedEntry[] = state.items,
): Episode[] {
  const seen = new Map<number, DownloadedEntry>();
  for (const e of items) {
    if (e.isFilm || !detailMatchesKey(e, key)) continue;
    if ((e.season ?? 1) !== season || e.episode == null) continue;
    if (!seen.has(e.episode)) seen.set(e.episode, e);
  }
  return [...seen.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([num, e]) => ({
      season: e.season ?? season,
      number: num,
      title: e.episodeTitle || `Episode ${num}`,
      overview: `Saved offline (${e.providerName})`,
      sourceKey: e.mediaKey,
      courEpisode: num,
    }));
}

const NATURAL_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Natural locale-aware comparison ("Ep 2" < "Ep 10", "S1E2" < "S1E12"). */
export function naturalCompare(a: string, b: string): number {
  return NATURAL_COLLATOR.compare(a, b);
}

export type DownloadVaultSort = "watching" | "recent" | "title" | "year" | "size";

export interface DownloadedTitleGroup {
  canonicalKey: string;
  media: MediaDetail;
  entries: DownloadedEntry[];
  totalSize: number;
  bestQuality?: number;
  audioTags: string[];
  isFilm: boolean;
  latestAt: number;
}

/** Group downloaded episode/film entries into sorted per-title offline vault cards. */
export function groupDownloadedTitles(items: DownloadedEntry[] = state.items): DownloadedTitleGroup[] {
  const byKey = new Map<string, DownloadedEntry[]>();
  for (const it of items) {
    const k = it.canonicalKey || it.mediaKey;
    const arr = byKey.get(k);
    if (arr) arr.push(it);
    else byKey.set(k, [it]);
  }
  const groups: DownloadedTitleGroup[] = [];
  for (const [canonicalKey, entries] of byKey) {
    const sorted = [...entries].sort(
      (a, b) =>
        (a.season ?? 0) - (b.season ?? 0) ||
        (a.episode ?? 0) - (b.episode ?? 0) ||
        naturalCompare(a.episodeTitle || a.filePath, b.episodeTitle || b.filePath) ||
        b.downloadedAt - a.downloadedAt,
    );
    const media = findOfflineDetail(canonicalKey, entries) ?? {
      key: sorted[0].mediaKey,
      canonicalKey,
      kind: sorted[0].mediaKind as Media["kind"],
      title: sorted[0].title,
      overview: "",
      genres: [],
      cast: [],
      crew: [],
      related: [],
    };
    const totalSize = sorted.reduce((sum, e) => sum + (e.fileSize || 0), 0);
    const bestQuality = sorted.reduce<number | undefined>(
      (max, e) => (e.quality ? Math.max(max ?? 0, e.quality) : max),
      undefined,
    );
    const audioTags = [...new Set(sorted.map((e) => e.audio).filter((a): a is string => Boolean(a && a !== "unknown")))];
    const latestAt = sorted.reduce((max, e) => Math.max(max, e.downloadedAt || 0), 0);
    groups.push({
      canonicalKey,
      media,
      entries: sorted,
      totalSize,
      bestQuality,
      audioTags,
      isFilm: sorted[0].isFilm,
      latestAt,
    });
  }
  return groups.sort((a, b) => b.latestAt - a.latestAt || naturalCompare(a.media.title, b.media.title));
}

export interface OrganizeVaultResult {
  snapshot: DownloadSnapshot;
  movedFiles: number;
  adoptedFiles: number;
  totalItems: number;
}

/** Tidy download vault folders: normalize paths into Movies/Series/Anime and adopt unindexed video files. */
export async function organizeDownloadedVault({ move = true }: { move?: boolean } = {}): Promise<OrganizeVaultResult | null> {
  if (!isTauri()) return null;
  try {
    const res = await invoke<OrganizeVaultResult>("download_organize_vault", { moveFiles: move });
    applySnapshot(res.snapshot);
    return res;
  } catch (e: unknown) {
    toast(couldNot("tidy the folders", e), { icon: "info" });
    return null;
  }
}

/** Lists videos the viewer put in the folder themself, without moving them. Returns how many are new. */
export async function listFoundFiles(): Promise<number> {
  if (!isTauri() || !downloadsInitialized() || state.rootMissing) return 0;
  try {
    const res = await invoke<OrganizeVaultResult>("download_organize_vault", { moveFiles: false });
    applySnapshot(res.snapshot);
    return res.adoptedFiles;
  } catch {
    return 0; // the folder is busy, or gone: next time
  }
}

/** What the catalogue calls some files found in the folder. */
export interface TitleIdentity {
  canonicalKey: string;
  mediaKey: string;
  title: string;
  mediaKind: string;
  isFilm: boolean;
  year?: number;
  /** For files whose names don't say a season. */
  season?: number;
  posterUrl?: string;
  backdropUrl?: string;
  logoUrl?: string;
  mediaSnapshot: Partial<MediaDetail>;
}

/** Names files found in the folder (`null`: back to what their file names say). */
export async function setFileIdentity(ids: string[], identity: TitleIdentity | null): Promise<void> {
  applySnapshot(await invoke<DownloadSnapshot>("download_set_identity", { ids, identity }));
}

/** Return the saved offline entry for a specific episode (and optional audio variant), if present. */
export function findDownloadedEpisode(
  canonicalKey: string,
  season: number | undefined,
  episode: number,
  audio?: string,
  items: DownloadedEntry[] = state.items,
): DownloadedEntry | undefined {
  return items.find((e) => {
    if (e.isFilm) return false;
    if (e.canonicalKey !== canonicalKey && e.mediaKey !== canonicalKey) return false;
    if (!isSavedEpisode(e, season, episode, undefined, e.mediaKey === canonicalKey && e.mediaKey !== e.canonicalKey)) return false;
    if (audio && e.audio && e.audio !== "dual" && e.audio !== audio) return false;
    return true;
  });
}

/** Check whether a specific episode (and optional audio variant) is already saved offline. */
export function hasDownloadedEpisode(
  canonicalKey: string,
  season: number | undefined,
  episode: number,
  audio?: string,
  items: DownloadedEntry[] = state.items,
): boolean {
  return Boolean(findDownloadedEpisode(canonicalKey, season, episode, audio, items));
}

/** Compact resolution tag such as "4K ✓" or "1080p" for episode pills and summary cards. */
const fmtRes = (n: number) => (n >= 2160 ? "4K" : `${n}p`);

/** "720p ✓", or "720p ✓ (asked 1080p)" when the file differs from what was requested. */
export function formatQualityTag(quality?: number, verified?: boolean, requested?: number): string | null {
  if (!quality || quality <= 0) return null;
  const label = verified ? `${fmtRes(quality)} ✓` : fmtRes(quality);
  return requested && requested > 0 && requested !== quality ? `${label} (asked ${fmtRes(requested)})` : label;
}

export interface SeasonDownloadProgress {
  total: number;
  completed: number;
  active: number;
  paused: number;
  awaitingQuality: number;
  failed: number;
  percent: number;
  completedPercent: number;
  speedBps: number;
  downloadingQualities: string[];
  downloadedQualities: string[];
}

/** Aggregate live download progress, completed ratio, and quality tags across all aired episodes in a season. */
export function computeSeasonDownloadProgress(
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
): SeasonDownloadProgress {
  const aired = episodes.filter(
    (ep) =>
      !isUnairedEpisode(ep, {
        airedCount: opts.airedCount,
        airedCountAuthoritative: opts.airedCountAuthoritative,
        seriesStatus: opts.seriesStatus,
      }),
  );
  const total = aired.length;
  let completed = 0;
  let active = 0;
  let paused = 0;
  let awaitingQuality = 0;
  let failed = 0;
  let fractional = 0;
  let speedBps = 0;
  const dlQuals = new Set<string>();
  const savedQuals = new Set<string>();

  for (const ep of aired) {
    const saved = findDownloadedEpisode(opts.canonicalKey, opts.season, ep.number, opts.audio, opts.items);
    if (saved) {
      completed++;
      fractional += 1;
      const q = formatQualityTag(saved.quality, saved.qualityVerified);
      if (q) savedQuals.add(q);
      continue;
    }
    const job = opts.jobs.find(
      (j) =>
        !j.isFilm &&
        j.status !== "cancelled" &&
        j.status !== "completed" &&
        (j.canonicalKey === opts.canonicalKey || j.mediaKey === opts.canonicalKey) &&
        (j.season == null || j.season === opts.season) &&
        j.episode === ep.number &&
        (!opts.audio || !j.audio || j.audio === "dual" || j.audio === opts.audio),
    );
    if (!job) continue;
    if (job.status === "failed") {
      failed++;
      continue;
    }
    if (job.status === "awaitingQuality") {
      awaitingQuality++;
      continue;
    }
    if (job.status === "paused") {
      paused++;
    } else {
      active++;
      speedBps += job.speedBps || 0;
    }
    fractional += Math.max(0, Math.min(0.99, (job.percent || 0) / 100));
    const qInfo = formatDownloadQuality(job);
    if (qInfo.label) dlQuals.add(qInfo.verified ? `${qInfo.label} ✓` : qInfo.label);
  }

  const percent = total > 0 ? Math.max(0, Math.min(100, (fractional / total) * 100)) : 0;
  const completedPercent = total > 0 ? Math.max(0, Math.min(100, (completed / total) * 100)) : 0;
  return {
    total,
    completed,
    active,
    paused,
    awaitingQuality,
    failed,
    percent,
    completedPercent,
    speedBps,
    downloadingQualities: [...dlQuals],
    downloadedQualities: [...savedQuals],
  };
}

/** Human-readable transfer speed ("12.4 MB/s"). */
export function fmtSpeed(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return "";
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(bps / 1024))} KB/s`;
}

/** Compact remaining-time string ("1m 14s", "42s", "1h 04m"). */
export function fmtEta(sec?: number): string {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return "";
  const s = Math.ceil(sec);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS ? `${m}m ${remS}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM ? `${h}h ${remM}m` : `${h}h`;
}

/** Compact, user-friendly quality label & verification status for UI badges and toasts. */
export function formatDownloadQuality(
  job: Pick<DownloadJob, "resolvedQuality" | "quality" | "preferredQuality" | "qualityVerified" | "requestedQuality">,
): { label: string; verified: boolean; title: string; mismatch: boolean } {
  const q = job.resolvedQuality ?? job.quality;
  const pref = job.preferredQuality;
  const asked = job.requestedQuality ?? pref;
  const fmtQ = fmtRes;
  if (q && q > 0) {
    const qStr = fmtQ(q);
    if (job.qualityVerified) {
      // Requested vs actual: a verified file at another resolution says so in the badge itself.
      if (asked && asked > 0 && asked !== q) {
        return {
          label: `${qStr} (asked ${fmtQ(asked)})`,
          verified: true,
          mismatch: true,
          title: `Verified ${qStr}. You asked for ${fmtQ(asked)}; it wasn't available from this server.`,
        };
      }
      return { label: qStr, verified: true, mismatch: false, title: `Verified ${qStr} stream` };
    }
    // Not started yet: `quality` is only what the server advertises, and the engine picks the
    // asked-for variant when the job starts (or holds it). Show the target, not the advert.
    if (!job.resolvedQuality && asked && asked > 0 && asked !== q) {
      const aStr = fmtQ(asked);
      return { label: `Up to ${aStr}`, verified: false, mismatch: false, title: `Targeting ${aStr}; this server lists ${qStr}` };
    }
    return { label: `~${qStr}`, verified: false, mismatch: false, title: `Reported ${qStr} stream` };
  }
  if (pref && pref > 0) {
    const pStr = fmtQ(pref);
    return { label: `Up to ${pStr}`, verified: false, mismatch: false, title: `Targeting ${pStr} quality` };
  }
  return { label: "Auto", verified: false, mismatch: false, title: "Best available quality" };
}

/** Human-readable transfer badge reflecting picked output container (e.g. "HLS → MKV", "DASH → MP4", "MKV"). */
export function formatDownloadTransferLabel(
  job: Pick<DownloadJob, "kind" | "preferredFormat" | "container" | "filePath">,
): string {
  const out = (
    job.container ||
    (job.filePath ? job.filePath.match(/\.([a-z0-9]{2,5})$/i)?.[1] : undefined) ||
    job.preferredFormat ||
    "mp4"
  ).toUpperCase();
  if (job.kind === "hls") return `HLS → ${out}`;
  if (job.kind === "dash") return `DASH → ${out}`;
  return out;
}

/** Uppercase output container badge for a completed downloaded entry ("MP4", "MKV", ...). */
export function entryContainer(entry: Pick<DownloadedEntry, "container" | "filePath">): string {
  const raw = entry.container || entry.filePath.match(/\.([a-z0-9]{2,5})$/i)?.[1] || "mp4";
  return raw.toUpperCase();
}

/** Seed test snapshot directly in Vitest without needing Tauri IPC. */
export function __setDownloadsStateForTest(next: Partial<DownloadsStoreState>) {
  state = { ...state, ...next };
  emit();
}
