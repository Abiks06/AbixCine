import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotPossibleHere, type EnhancerOptions, type EnhancerStats, type PictureFit } from "../../lib/enhance";
import { enhanceStatus } from "./enhanceWords";
import { PASSING_MS, PASSING_TRIES, REST_MS, useEnhance } from "./useEnhance";

const runs: { mode: string; opts: EnhancerOptions; stop: ReturnType<typeof vi.fn>; setFit: ReturnType<typeof vi.fn> }[] = [];
let fail: Error | null = null;
let level: EnhancerStats["level"] = "light";
/** Runs while it starts, before it is there. */
let early: ((opts: EnhancerOptions) => void) | null = null;
vi.mock("../../lib/enhance", async (real) => ({
  ...(await real<typeof import("../../lib/enhance")>()),
  startEnhancer: vi.fn(async (_v: unknown, _c: unknown, mode: string, opts: EnhancerOptions) => {
    if (fail) throw fail;
    const stop = vi.fn();
    const setFit = vi.fn();
    runs.push({ mode, opts, stop, setFit });
    if (level !== "fit") opts.onShow?.(true);
    early?.(opts);
    return { stop, setFit, stats: () => ({ mode, gpuMs: 1, skipped: 0, level }) };
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let enh: ReturnType<typeof useEnhance>;
let root: Root;
const video = document.createElement("video");
const flash = vi.fn();
const last = () => runs[runs.length - 1];
/** What each render of the page was told, in order. */
const renders: { videoGen: number; showing: boolean; started: number }[] = [];

function Probe({ url, fit, videoGen = 0 }: { url: string; fit: PictureFit; videoGen?: number }) {
  enh = useEnhance({ video: { current: video }, canvas: { current: document.createElement("canvas") }, sourceUrl: url, videoGen, isEmbed: false, preparingLocal: false, fit, flash });
  renders.push({ videoGen, showing: enh.showing, started: runs.length });
  return null;
}
const show = (url = "a", fit: PictureFit = "contain") => act(async () => root.render(createElement(Probe, { url, fit })));
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(async () => {
  vi.useFakeTimers();
  localStorage.setItem("abx.enhance.v1", "a");
  runs.length = 0;
  fail = early = null;
  level = "light";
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
  it("rests when even the light level is too much, then starts again by itself at that level", async () => {
    await act(async () => last().opts.onTooMuch?.(""));
    expect(enh.enhancing).toBe("resting");
    expect(enh.enhance).toBe("anime");
    expect(runs[0].stop).toHaveBeenCalled(); // no GPU work while it rests
    expect(enhanceStatus(enh)).toMatchObject({ tone: "paused", retry: "Try now" });
    await wait(REST_MS);
    expect(runs).toHaveLength(2);
    expect(last()).toMatchObject({ mode: "anime", opts: { startLight: true } });
    expect(enh.enhancing).toBe("on");
    // Still too much: left alone for twice as long, and not announced again.
    await act(async () => last().opts.onTooMuch?.(""));
    await wait(REST_MS);
    expect(runs).toHaveLength(2);
    await wait(REST_MS);
    expect(runs).toHaveLength(3);
    expect(flash).toHaveBeenCalledTimes(1);
  });

  it("tries again at once when the video gets a new size", async () => {
    await act(async () => last().opts.onTooMuch?.(""));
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
    expect(last().opts.startLight).toBe(false);
  });

  it("says plainly why a video can't be upscaled, and never shows a raw error", async () => {
    fail = new NotPossibleHere("this server doesn't let apps read its picture");
    await show("b");
    expect(enhanceStatus(enh)).toEqual({ tone: "no", title: "Not possible here", detail: "This server doesn't let apps read its picture.", retry: "Try again" });
    fail = new Error("WebGL2 shader compile error: 0x1");
    await show("c");
    expect(enhanceStatus(enh)?.detail).toBe("The graphics chip couldn't start it.");
    expect(enh.enhance).toBe("anime");
  });

  it("shows the video itself while it already fills the window, and says so", async () => {
    await act(async () => enh.setCompareAt(50));
    expect(enh).toMatchObject({ enhancing: "on", showing: true, comparing: true });
    level = "fit";
    await act(async () => last().opts.onShow?.(false));
    expect(enh).toMatchObject({ enhancing: "on", showing: false, comparing: false });
    expect(enhanceStatus(enh)).toMatchObject({ tone: "on", title: "Not needed right now", detail: expect.stringContaining("already fills this window") });
    level = "full";
    await act(async () => last().opts.onShow?.(true));
    expect(enh).toMatchObject({ showing: true, comparing: true });
    expect(enhanceStatus(enh)).toMatchObject({ title: "On" });
    expect(runs).toHaveLength(1);
  });

  it("follows another view without starting again", async () => {
    expect(last().opts.fit).toBe("contain");
    await show("a", "cover");
    expect(runs).toHaveLength(1);
    expect(last().setFit).toHaveBeenLastCalledWith("cover");
    await show("b", "cover");
    expect(last().opts.fit).toBe("cover");
  });

  it("gets a new canvas for every start", async () => {
    const keys = [enh.canvasKey];
    const next = async (change: () => void) => {
      await act(async () => change());
      keys.push(enh.canvasKey);
      expect(runs).toHaveLength(keys.length);
    };
    await next(() => enh.setProfile("locked"));
    await next(() => enh.pickEnhance("film"));
    await next(() => enh.retryEnhance());
    await next(() => root.render(createElement(Probe, { url: "a", fit: "contain", videoGen: 1 })));
    await next(() => root.render(createElement(Probe, { url: "b", fit: "contain", videoGen: 1 })));
    expect(new Set(keys).size).toBe(6);
  });

  it("closes the comparison with the upscaling, and on the next stream", async () => {
    const compare = () => act(async () => enh.setCompareAt(50));
    await compare();
    await act(async () => enh.pickEnhance("film"));
    expect(enh.comparing).toBe(true); // another mode is what one compares
    await act(async () => enh.pickEnhance("off"));
    await act(async () => enh.pickEnhance("film"));
    expect(enh).toMatchObject({ showing: true, comparing: false });
    await compare();
    expect(enh.comparing).toBe(true);
    await show("b");
    expect(enh).toMatchObject({ showing: true, comparing: false });
  });

  it("doesn't hide a film that takes the place of another for a moment: nothing is drawn for that one yet", async () => {
    expect(enh.showing).toBe(true);
    renders.length = 0;
    await act(async () => root.render(createElement(Probe, { url: "a", fit: "contain", videoGen: 1 })));
    const before = renders.filter((x) => x.videoGen === 1 && x.started === 1);
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((x) => !x.showing)).toBe(true);
    expect(enh.showing).toBe(true);
  });

  it("isn't on when it gave up while it started", async () => {
    early = (opts) => opts.onFallback?.("the graphics chip reported a problem", true);
    await show("b");
    expect(last().stop).toHaveBeenCalled();
    expect(enh).toMatchObject({ enhancing: "resting", showing: false });
  });

  it("moves between the light and the full level without a message, and the menu says which runs", async () => {
    for (const [now, words] of [["full", "at full quality"], ["light", "keeps the film smooth"]] as const) {
      level = now;
      await act(async () => last().opts.onLevel?.(now, ""));
      expect(enhanceStatus(enh)).toMatchObject({ tone: "on", detail: expect.stringContaining(words) });
    }
    expect(flash).not.toHaveBeenCalled();
    expect(runs).toHaveLength(1);
  });

  it("saves the mode that is picked, and starts it", async () => {
    await act(async () => enh.pickEnhance("film"));
    expect(last().mode).toBe("film");
    expect(localStorage.getItem("abx.enhance.v1")).toBe("film");
  });
});
