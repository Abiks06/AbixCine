import { afterEach, describe, expect, it, vi } from "vitest";
import { cellFor, TrickplayEngine } from "./trickplay";

/** A video as Edge treats one outside the page: it seeks, but never announces a frame. */
class HiddenVideo extends EventTarget {
  duration = 100;
  videoWidth = 1280;
  seeks = true;
  requestVideoFrameCallback = () => 1;
  removeAttribute() {}
  load() {}
  set src(_: string) {
    queueMicrotask(() => this.dispatchEvent(new Event("loadedmetadata")));
  }
  set currentTime(_: number) {
    if (this.seeks) queueMicrotask(() => this.dispatchEvent(new Event("seeked")));
  }
}

describe("TrickplayEngine", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  function engine() {
    vi.useFakeTimers();
    const video = new HiddenVideo();
    const canvas = { getContext: () => ({ drawImage: () => {} }), toDataURL: () => "data:frame" };
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => (tag === "video" ? video : canvas)) as never);
    return { video, e: new TrickplayEngine("file", "film.mp4") };
  }

  it("draws the frame as soon as the seek is done", async () => {
    const { e } = engine();
    expect(await e.frameAt(20)).toBe("data:frame");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no seek waiting when the film is closed", async () => {
    const { video, e } = engine();
    video.seeks = false;
    const frame = e.frameAt(20);
    await vi.advanceTimersByTimeAsync(10);
    e.dispose();
    expect(await frame).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("cellFor", () => {
  const l = { intervalSec: 10, cols: 10, rows: 10, width: 192, height: 108 };
  it("finds the nearest picture on the right sheet", () => {
    expect(cellFor(0, l)).toEqual({ sheet: 0, x: 0, y: 0, n: 0 });
    expect(cellFor(34, l)).toEqual({ sheet: 0, x: 3 * 192, y: 0, n: 3 });
    expect(cellFor(125, l)).toMatchObject({ sheet: 0, x: 3 * 192, y: 108, n: 13 });
    expect(cellFor(1000, l)).toMatchObject({ sheet: 1, x: 0, y: 0, n: 100 });
  });
});
