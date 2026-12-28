// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Splash } from "./Splash";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeWorker {
  static last: FakeWorker;
  onmessage?: (e: { data: string }) => void;
  onerror?: () => void;
  told: object[] = [];
  ended = false;
  constructor() {
    FakeWorker.last = this;
  }
  postMessage(m: object) {
    this.told.push(m);
  }
  terminate() {
    this.ended = true;
  }
}

const canvas = HTMLCanvasElement.prototype as { transferControlToOffscreen?: unknown };
let root: Root;
let box: HTMLElement;
const launch = () => box.querySelector(".launch");
const show = (skip = false) => act(async () => root.render(<Splash skip={skip} />));
const say = (data: string) => act(async () => FakeWorker.last.onmessage?.({ data }));

describe("the launch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("Worker", FakeWorker);
    canvas.transferControlToOffscreen = () => ({});
    box = document.createElement("div");
    root = createRoot(box);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
    delete canvas.transferControlToOffscreen;
  });

  it("stays closed until its canvas is up, opens, and leaves nothing behind", async () => {
    await show();
    const w = FakeWorker.last;
    expect(launch()?.className).toBe("launch closed");
    expect(launch()?.textContent).toBe("AbixCine");
    expect(w.told).toHaveLength(1);
    await say("up");
    expect(launch()?.className).toBe("launch opening");
    expect(w.told[1]).toHaveProperty("openIn");
    const canvasUp = launch()!.querySelector("canvas")!;
    await say("gone");
    expect(launch()).toBeNull();
    // At once: it is never taken out of the page's tree while the app is open.
    expect(w.ended).toBe(true);
    expect(canvasUp.isConnected || canvasUp.parentNode).toBeFalsy();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("opens at once when the worker can't draw either", async () => {
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const said = vi.fn();
    vi.stubGlobal("postMessage", said);
    await import("./curtain.worker");
    self.onmessage!({ data: { canvas: { getContext: () => null }, width: 1, height: 1 } } as unknown as MessageEvent);
    self.onmessage = null;
    expect(said).toHaveBeenCalledWith("gone");
  });

  it("goes at the first key or click", async () => {
    await show();
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" })));
    expect(launch()).toBeNull();
    expect(FakeWorker.last.ended).toBe(true);
  });

  it("goes when the curtain fails", async () => {
    await show();
    await act(async () => FakeWorker.last.onerror?.());
    expect(launch()).toBeNull();
  });

  it("goes after a while when the curtain never opens", async () => {
    await show();
    await act(async () => void (await vi.advanceTimersByTimeAsync(2499)));
    expect(launch()).not.toBeNull();
    await act(async () => void (await vi.advanceTimersByTimeAsync(1)));
    expect(launch()).toBeNull();
  });

  it("is left out where it can't be drawn", async () => {
    vi.stubGlobal("Worker", undefined);
    await show();
    expect(launch()).toBeNull();
  });

  it("is left out when less motion is wanted", async () => {
    await show(true);
    expect(launch()).toBeNull();
  });
});
