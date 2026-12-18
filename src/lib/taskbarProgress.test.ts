import { describe, expect, it } from "vitest";
import type { DownloadJob } from "./downloads";
import { taskbarStateFor } from "./taskbarProgress";

const job = (status: DownloadJob["status"], percent = 0) => ({ status, percent }) as DownloadJob;

describe("taskbarStateFor", () => {
  it("hides the bar when nothing is left to do", () => {
    expect(taskbarStateFor([])).toEqual({ status: "none" });
    expect(taskbarStateFor([job("completed", 100), job("failed", 40), job("cancelled")])).toEqual({ status: "none" });
  });

  it("averages running downloads", () => {
    expect(taskbarStateFor([job("downloading", 50), job("remuxing", 98), job("queued", 0)])).toEqual({ status: "normal", progress: 49 });
  });

  it("is indeterminate while downloads are only queued", () => {
    expect(taskbarStateFor([job("queued"), job("queued")])).toEqual({ status: "indeterminate" });
  });

  it("shows paused when only held downloads remain", () => {
    expect(taskbarStateFor([job("paused", 30), job("completed", 100)])).toEqual({ status: "paused", progress: 30 });
  });

  it("ignores paused jobs while something is running, and clamps bad values", () => {
    expect(taskbarStateFor([job("downloading", 140), job("paused", 10)])).toEqual({ status: "normal", progress: 100 });
    expect(taskbarStateFor([job("downloading", Number.NaN)])).toEqual({ status: "normal", progress: 0 });
  });
});
