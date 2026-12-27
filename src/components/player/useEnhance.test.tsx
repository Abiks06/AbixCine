import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotPossibleHere, type EnhancerOptions } from "../../lib/enhance";
import { enhanceStatus } from "./enhanceWords";
import { PASSING_MS, PASSING_TRIES, REST_MS, useEnhance } from "./useEnhance";

const runs: { mode: string; opts: EnhancerOptions; stop: ReturnType<typeof vi.fn> }[] = [];
let fail: Error | null = null;
vi.mock("../../lib/enhance", async (real) => ({
  ...(await real<typeof import("../../lib/enhance")>()),
  startEnhancer: vi.fn(async (_v: unknown, _c: unknown, mode: string, opts: EnhancerOptions) => {
    if (fail) throw fail;
    const stop = vi.fn();
    runs.push({ mode, opts, stop });
    return { stop, stats: () => ({ mode: opts.startAt ?? mode, gpuMs: 1, skipped: 0, chain: "", enlarges: false, hasRoom: false }) };
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let enh: ReturnType<typeof useEnhance>;
let root: Root;
const video = document.createElement("video");
const flash = vi.fn();
const last = () => runs[runs.length - 1];

function Probe({ url }: { url: string }) {
  enh = useEnhance({ video: { current: video }, canvas: { current: document.createElement("canvas") }, sourceUrl: url, videoGen: 0, isEmbed: false, preparingLocal: false, flash });
  return null;
}
const show = (url = "a") => act(async () => root.render(createElement(Probe, { url })));
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.setItem("abx.enhance.v1", "a");
  runs.length = 0;
  fail = null;
  flash.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  root = createRoot(document.createElement("div"));
  await show();
});
afterEach(async () => {
  await act(async () => root.unmount());
  localStorage.clear();
  vi.useRealTimers();
});

describe("upscaling the viewer chose", () => {
  it("rests when even the lightest mode is too much, then starts again by itself at the lightest", async () => {
    await act(async () => last().opts.onDowngrade?.("off", ""));
    expect(enh.enhancing).toBe("resting");
    expect(enh.enhance).toBe("a");
    expect(runs[0].stop).toHaveBeenCalled(); // no GPU work while it rests
    expect(enhanceStatus(enh)).toMatchObject({ tone: "paused", retry: "Try now" });
    await wait(REST_MS);
    expect(runs).toHaveLength(2);
    expect(last()).toMatchObject({ mode: "a", opts: { startAt: "clarity" } });
    expect(enh.enhancing).toBe("on");
    // Still too much: left alone for twice as long, and not announced again.
    await act(async () => last().opts.onDowngrade?.("off", ""));
    await wait(REST_MS);
    expect(runs).toHaveLength(2);
    await wait(REST_MS);
    expect(runs).toHaveLength(3);
    expect(flash).toHaveBeenCalledTimes(1);
  });

  it("tries again at once when the video gets a new size", async () => {
    await act(async () => last().opts.onDowngrade?.("off", ""));
    await act(async () => void video.dispatchEvent(new Event("resize")));
    expect(runs).toHaveLength(2);
    expect(enh.enhancing).toBe("on");
  });

  it("comes back after the driver restarts, but not for ever", async () => {
    for (let i = 0; i < PASSING_TRIES; i++) {
      await act(async () => last().opts.onFallback?.("the graphics driver restarted", true));
      expect(enh.enhancing).toBe("resting");
      await wait(PASSING_MS);
      expect(enh.enhancing).toBe("on");
    }
    await act(async () => last().opts.onFallback?.("the graphics driver restarted", true));
    expect(enh.enhancing).toBe("error");
    await act(async () => enh.retryEnhance());
    expect(enh.enhancing).toBe("on");
    expect(last().opts.startAt).toBeUndefined();
  });

  it("says plainly why a video can't be upscaled, and never shows a raw error", async () => {
    fail = new NotPossibleHere("this server doesn't let apps read its picture");
    await show("b");
    expect(enhanceStatus(enh)).toEqual({ tone: "no", title: "Not possible here", detail: "This server doesn't let apps read its picture.", retry: "Try again" });
    fail = new Error("WebGL2 shader compile error: 0x1");
    await show("c");
    expect(enhanceStatus(enh)?.detail).toBe("The graphics chip couldn't start it.");
    expect(enh.enhance).toBe("a");
  });

  it("stays on when the video already fills the window, and says why nothing is enlarged", () => {
    expect(enh.enhancing).toBe("on");
    expect(enhanceStatus(enh)).toMatchObject({ tone: "on", detail: expect.stringContaining("already fills this window") });
  });
});
