import { afterEach, describe, expect, it, vi } from "vitest";
import type { DownloadJob } from "./downloads";
import { installTaskbarProgress, TASKBAR_ERROR_MS, taskbarErrorExpiry, taskbarStateFor } from "./taskbarProgress";

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true }));

const job = (status: DownloadJob["status"], percent = 0, updatedAt?: number) => ({ status, percent, updatedAt }) as DownloadJob;
const NOW = 1_000_000_000;

describe("taskbarStateFor", () => {
  it("hides the bar when nothing is left to do", () => {
    expect(taskbarStateFor([], NOW)).toEqual({ status: "none" });
    expect(taskbarStateFor([job("completed", 100), job("failed", 40), job("cancelled")], NOW)).toEqual({ status: "none" });
  });

  it("averages running downloads", () => {
    expect(taskbarStateFor([job("downloading", 50), job("remuxing", 98), job("queued", 0)], NOW)).toEqual({ status: "normal", progress: 49 });
  });

  it("is indeterminate while downloads are only queued", () => {
    expect(taskbarStateFor([job("queued"), job("queued")], NOW)).toEqual({ status: "indeterminate" });
  });

  it("shows paused when only held downloads remain", () => {
    expect(taskbarStateFor([job("paused", 30), job("completed", 100)], NOW)).toEqual({ status: "paused", progress: 30 });
  });

  it("shows paused for a download waiting on a quality answer", () => {
    expect(taskbarStateFor([job("awaitingQuality", 0), job("paused", 40)], NOW)).toEqual({ status: "paused", progress: 20 });
  });

  it("ignores paused jobs while something is running, and clamps bad values", () => {
    expect(taskbarStateFor([job("downloading", 140), job("paused", 10)], NOW)).toEqual({ status: "normal", progress: 100 });
    expect(taskbarStateFor([job("downloading", Number.NaN)], NOW)).toEqual({ status: "normal", progress: 0 });
  });

  it("turns red for a while when the queue stopped on a fresh failure", () => {
    const fresh = job("failed", 40, NOW - 60_000);
    expect(taskbarStateFor([fresh, job("completed", 100)], NOW)).toEqual({ status: "error", progress: 100 });
    expect(taskbarStateFor([job("failed", 40, NOW - TASKBAR_ERROR_MS - 1)], NOW)).toEqual({ status: "none" });
    expect(taskbarStateFor([fresh, job("downloading", 30)], NOW)).toEqual({ status: "normal", progress: 30 });
    expect(taskbarStateFor([fresh, job("paused", 30)], NOW)).toEqual({ status: "paused", progress: 30 });
    expect(taskbarErrorExpiry([fresh], { status: "error", progress: 100 })).toBe(NOW - 60_000 + TASKBAR_ERROR_MS);
    expect(taskbarErrorExpiry([fresh], { status: "none" })).toBeNull();
  });
});

describe("installTaskbarProgress", () => {
  afterEach(() => vi.useRealTimers());

  it("mirrors changes, clears a red bar when it expires, and resets the button when stopped", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let jobs: DownloadJob[] = [job("downloading", 50)];
    let notify = () => {};
    const apply = vi.fn(() => Promise.resolve());
    const stop = installTaskbarProgress(
      (cb) => {
        notify = cb;
        return () => {
          notify = () => {};
        };
      },
      () => jobs,
      apply,
    );
    expect(apply).toHaveBeenLastCalledWith({ status: "normal", progress: 50 });

    jobs = [job("failed", 50, NOW)];
    notify();
    expect(apply).toHaveBeenLastCalledWith({ status: "error", progress: 100 });

    vi.advanceTimersByTime(TASKBAR_ERROR_MS + 100);
    expect(apply).toHaveBeenLastCalledWith({ status: "none" });

    jobs = [job("paused", 10)];
    notify();
    expect(apply).toHaveBeenLastCalledWith({ status: "paused", progress: 10 });
    stop();
    expect(apply).toHaveBeenLastCalledWith({ status: "none" });
    const calls = apply.mock.calls.length;
    notify();
    expect(apply).toHaveBeenCalledTimes(calls);
  });
});

describe("taskbar edge cases", () => {
  it("a paused queue at 0% still shows a (full) yellow bar", () => {
    expect(taskbarStateFor([job("awaitingQuality", 0)], NOW)).toEqual({ status: "paused", progress: 100 });
  });

  it("a failure stamped in the future (clock change) isn't fresh", () => {
    expect(taskbarStateFor([job("failed", 0, NOW + 60_000)], NOW)).toEqual({ status: "none" });
  });
});
