import { isTauri } from "@tauri-apps/api/core";
import type { DownloadJob } from "./downloads";

export type TaskbarState = { status: "none" | "normal" | "indeterminate" | "paused" | "error"; progress?: number };

const RUNNING = new Set(["queued", "downloading", "remuxing"]);
/** On hold: paused by the viewer, or waiting for them to accept a different quality. */
const HELD = new Set(["paused", "awaitingQuality"]);
/** How long a failure keeps the button red once the queue has stopped. */
export const TASKBAR_ERROR_MS = 10 * 60_000;

/**
 * What the Windows taskbar button should show for the download queue: the average progress of
 * running downloads (green), an indeterminate bar while they're only queued, paused (yellow)
 * when everything left is on hold or needs an answer, red for a few minutes when the queue
 * stopped on a fresh failure, and nothing otherwise.
 */
export function taskbarStateFor(jobs: readonly DownloadJob[], now = Date.now()): TaskbarState {
  const running = jobs.filter((j) => RUNNING.has(j.status));
  const pool = running.length ? running : jobs.filter((j) => HELD.has(j.status));
  if (!pool.length) {
    // A clock change can leave `updatedAt` in the future: that isn't "lately".
    const failedLately = jobs.some((j) => {
      const age = now - (j.updatedAt ?? 0);
      return j.status === "failed" && age >= 0 && age < TASKBAR_ERROR_MS;
    });
    return failedLately ? { status: "error", progress: 100 } : { status: "none" };
  }
  if (running.length && running.every((j) => j.status === "queued" && !(j.percent > 0))) return { status: "indeterminate" };
  const pct = pool.reduce((sum, j) => sum + (Number.isFinite(j.percent) ? Math.min(100, Math.max(0, j.percent)) : 0), 0) / pool.length;
  const progress = Math.round(pct);
  if (running.length) return { status: "normal", progress };
  // Windows draws a 0% paused bar as nothing at all: show a full yellow bar instead.
  return { status: "paused", progress: progress > 0 ? progress : 100 };
}

/** When a red (error) bar should go away by itself, or null if the state has no expiry. */
export function taskbarErrorExpiry(jobs: readonly DownloadJob[], state: TaskbarState): number | null {
  if (state.status !== "error") return null;
  const last = Math.max(...jobs.filter((j) => j.status === "failed").map((j) => j.updatedAt ?? 0));
  return Number.isFinite(last) ? last + TASKBAR_ERROR_MS : null;
}

const same = (a: TaskbarState | null, b: TaskbarState) => !!a && a.status === b.status && a.progress === b.progress;

type SetProgressBar = (state: TaskbarState) => Promise<unknown>;

function setTaskbar(state: TaskbarState): Promise<unknown> {
  return import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
    (getCurrentWindow().setProgressBar as unknown as SetProgressBar)(state),
  );
}

/** Mirror the download queue onto the taskbar button. Returns a function that stops it and clears the bar. */
export function installTaskbarProgress(
  subscribe: (cb: () => void) => () => void,
  getJobs: () => readonly DownloadJob[],
  apply: SetProgressBar = setTaskbar,
): () => void {
  if (!isTauri()) return () => {};
  let last: TaskbarState | null = null;
  let stopped = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const push = () => {
    if (stopped) return;
    const jobs = getJobs();
    const next = taskbarStateFor(jobs);
    clearTimeout(expiry);
    const until = taskbarErrorExpiry(jobs, next);
    // Clamped: a future timestamp must not overflow setTimeout into a tight loop.
    if (until != null) expiry = setTimeout(push, Math.min(TASKBAR_ERROR_MS, Math.max(0, until - Date.now())) + 50);
    if (same(last, next)) return;
    last = next;
    void apply(next).catch(() => {});
  };
  const unsub = subscribe(push);
  push();
  return () => {
    stopped = true;
    clearTimeout(expiry);
    unsub();
    if (last && last.status !== "none") void apply({ status: "none" }).catch(() => {});
  };
}
