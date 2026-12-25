import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Picture } from "./pictures";

const painter = { resize: vi.fn(), hang: vi.fn(), paint: vi.fn(), dispose: vi.fn() };
const make = vi.fn<() => typeof painter | null>(() => painter);
vi.mock("./painter", () => ({ Painter: { make: () => make() } }));
const openPicture = vi.fn();
vi.mock("./pictures", async (real) => {
  const actual = await real<typeof import("./pictures")>();
  class Shelf extends actual.PictureShelf {
    constructor(inUse: (p: Picture) => boolean) {
      super(inUse, 10, openPicture);
    }
  }
  return { ...actual, PictureShelf: Shelf, openPicture: (src: string) => openPicture(src) };
});
const { Stage } = await import("./stage");

const picture = (src: string): Picture => ({
  src, w: 1280, h: 720, composed: false, image: { close: vi.fn() } as unknown as ImageBitmap,
  colours: { interest: new Float32Array(48).fill(1), shadeRgb: [0, 0, 0.1], shade: "hsl(200 50% 7%)", light: "white", veil: 0.8 },
});
const shot = (key: string, ...sources: string[]) => ({ key, sources: async () => sources, blank: async () => picture("blank") });

let frames: FrameRequestCallback[] = [];
let clock = 0;
/** Runs the frames asked for, 16 ms apart, until none is wanted. Returns how many were drawn. */
const play = (max: number) => {
  let n = 0;
  while (frames.length && n < max) {
    clock += 16;
    n++;
    frames.splice(0).forEach((f) => f(clock));
  }
  return n;
};

function setup(opts = {}) {
  const host = document.createElement("div");
  Object.defineProperty(host, "clientWidth", { value: 1440 });
  Object.defineProperty(host, "clientHeight", { value: 900 });
  document.body.append(host);
  const stage = new Stage(host, opts);
  return { host, stage, canvas: () => host.querySelector<HTMLCanvasElement>(".stage-picture") };
}
const event = (type: string) => new Event(type, { cancelable: true });

beforeEach(() => {
  frames = [];
  clock = 1000;
  vi.useFakeTimers();
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => frames.push(f));
  vi.stubGlobal("cancelAnimationFrame", () => (frames = []));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  openPicture.mockImplementation(async (src: string) => picture(src));
  make.mockImplementation(() => painter);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  document.body.replaceChildren();
});

describe("the stage", () => {
  it("stops drawing once the picture has settled", async () => {
    const { stage } = setup();
    await stage.show(shot("a", "a.jpg"));
    const drawn = play(3000);
    expect(drawn).toBeGreaterThan(100);
    expect(drawn).toBeLessThan(1100); // about 15 s of frames
    expect(stage.moving).toBe(false);
  });

  it("never draws an arrival below zero, even when a frame is stamped before the click", async () => {
    const { stage } = setup();
    await stage.show(shot("a", "a.jpg"));
    frames.splice(0).forEach((f) => f(clock - 8));
    expect(painter.paint.mock.calls.at(-1)![0].arrival).toBe(0);
  });

  it("shows the last title asked for, not the last picture to arrive", async () => {
    const { stage } = setup();
    let slow!: (p: Picture) => void;
    openPicture.mockImplementation((src: string) => (src === "slow.jpg" ? new Promise((r) => (slow = r)) : Promise.resolve(picture(src))));
    const first = stage.show(shot("a", "slow.jpg"));
    await stage.show(shot("b", "b.jpg"));
    slow(picture("slow.jpg"));
    await first;
    expect(painter.hang).toHaveBeenCalledTimes(1);
  });

  it("moves on to the cover, then to a plain colour, when a picture can't be had", async () => {
    const { stage } = setup();
    openPicture.mockImplementation(async (src: string) => {
      if (src !== "cover.jpg") throw new Error("404");
      return picture(src);
    });
    await stage.show(shot("a", "gone.jpg", "cover.jpg"));
    expect(openPicture.mock.calls.map(([s]) => s)).toEqual(["gone.jpg", "cover.jpg"]);
    await stage.show(shot("b", "gone.jpg"));
    expect(painter.hang).toHaveBeenCalledTimes(2);
  });

  it("uses still pictures without a graphics card, and in safe graphics mode never asks for one", async () => {
    make.mockImplementation(() => null);
    const a = setup();
    await a.stage.show(shot("a", "a.jpg"));
    expect(a.stage.mode).toBe("still");
    expect(a.canvas()).toBeNull();
    make.mockClear();
    const b = setup({ plain: true });
    expect(b.stage.mode).toBe("still");
    expect(make).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);
  });

  it("shows a still while the graphics card resets, then puts the picture back", async () => {
    const { stage, canvas } = setup();
    await stage.show(shot("a", "a.jpg"));
    const lost = event("webglcontextlost");
    canvas()!.dispatchEvent(lost);
    expect(lost.defaultPrevented).toBe(true); // or the browser never gives it back
    expect(stage.mode).toBe("still");
    canvas()!.dispatchEvent(event("webglcontextrestored"));
    expect(stage.mode).toBe("gl");
    expect(painter.hang).toHaveBeenCalledTimes(2);
    expect(painter.paint.mock.calls.at(-1)![0].arrival).toBe(1);
  });

  it("stays with stills when the graphics card keeps resetting", async () => {
    const { stage, canvas } = setup();
    await stage.show(shot("a", "a.jpg"));
    for (let i = 0; i < 3; i++) {
      canvas()?.dispatchEvent(event("webglcontextlost"));
      canvas()?.dispatchEvent(event("webglcontextrestored"));
    }
    expect(stage.mode).toBe("still");
    expect(canvas()).toBeNull();
  });

  it("gives everything back when the page closes", async () => {
    const { host, stage } = setup();
    await stage.show(shot("a", "a.jpg"));
    stage.dispose();
    expect(painter.dispose).toHaveBeenCalled();
    expect(host.childElementCount).toBe(0);
    expect(frames).toHaveLength(0);
  });
});
