import { isTauri } from "@tauri-apps/api/core";
import type { DownloadJob } from "./downloads";

export type TaskbarState = { status: "none" | "normal" | "indeterminate" | "paused"; progress?: number };

const RUNNING = new Set(["queued", "downloading", "remuxing"]);

/**
 * What the Windows taskbar button should show for the download queue: the average progress of
 * running downloads (green), an indeterminate bar while they're only queued, paused (yellow)
 * when everything left is on hold, and nothing once the queue is done.
 */
export function taskbarStateFor(jobs: readonly DownloadJob[]): TaskbarState {
  const running = jobs.filter((j) => RUNNING.has(j.status));
  const pool = running.length ? running : jobs.filter((j) => j.status === "paused");
  if (!pool.length) return { status: "none" };
  if (running.length && running.every((j) => j.status === "queued" && !(j.percent > 0))) return { status: "indeterminate" };
  const pct = pool.reduce((sum, j) => sum + (Number.isFinite(j.percent) ? Math.min(100, Math.max(0, j.percent)) : 0), 0) / pool.length;
  return { status: running.length ? "normal" : "paused", progress: Math.round(pct) };
}

const same = (a: TaskbarState | null, b: TaskbarState) => !!a && a.status === b.status && a.progress === b.progress;

/** Mirror the download queue onto the taskbar button. Returns a function that stops it. */
export function installTaskbarProgress(subscribe: (cb: () => void) => () => void, getJobs: () => readonly DownloadJob[]): () => void {
  if (!isTauri()) return () => {};
  let last: TaskbarState | null = null;
  let stopped = false;
  const push = () => {
    const next = taskbarStateFor(getJobs());
    if (same(last, next)) return;
    last = next;
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => {
        if (stopped && next.status !== "none") return;
        return getCurrentWindow().setProgressBar(next as Parameters<ReturnType<typeof getCurrentWindow>["setProgressBar"]>[0]);
      })
      .catch(() => {});
  };
  const unsub = subscribe(push);
  push();
  return () => {
    stopped = true;
    unsub();
  };
}
