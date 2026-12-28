import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Picture } from "./pictures";

const painter = { resize: vi.fn(), hang: vi.fn(), load: vi.fn(), keep: vi.fn(), lend: vi.fn(() => ({})), paint: vi.fn(), paintGuest: vi.fn(), dispose: vi.fn() };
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
  colours: { interest: new Float32Array(48).fill(1), shadeRgb: [0, 0, 0.1], shade: "hsl(200 50% 7%)", light: "white", veil: 0.8, full: { day: true, page: "rgb(250 150 60)", ink: "rgb(40 10 0)", accent: "rgb(90 20 0)" }, glow: new Uint8ClampedArray(16 * 9 * 4) },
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
  it("tells the page its picture's full colours, and whether that makes it a light page", async () => {
    const { stage } = setup();
    await stage.show(shot("a", "a.jpg"));
    const root = document.documentElement;
    expect(["page", "ink", "accent"].map((n) => root.style.getPropertyValue(`--stage-${n}`))).toEqual(["rgb(250 150 60)", "rgb(40 10 0)", "rgb(90 20 0)"]);
    expect(root.dataset.stagePage).toBe("light");
  });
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

  describe("with a guest in the picture's place", () => {
    const guest = () => ({ attach: vi.fn(() => true), detach: vi.fn(), step: vi.fn(() => false), draw: vi.fn(), arrival: 0 });
    const enter = async () => {
      const all = setup();
      await all.stage.show(shot("a", "a.jpg"));
      play(100);
      const g = guest();
      expect(all.stage.enter(g)).toBe(true);
      return { ...all, g };
    };

    it("draws the guest until it rests, then nothing", async () => {
      const { stage, g } = await enter();
      painter.paint.mockClear();
      expect(play(500)).toBeLessThan(200);
      expect(painter.paintGuest).toHaveBeenCalled();
      expect(painter.paint).not.toHaveBeenCalled();
      expect(stage.moving).toBe(false);
      await stage.show(shot("b", "b.jpg")); // Home behind it doesn't get to change the picture
      expect(stage.showing).toBe("a");
      g.detach.mockClear();
      stage.dispose();
      expect(g.detach).toHaveBeenCalled();
    });

    it("lets the guest fly into a title, whose picture then stays", async () => {
      const { stage, g } = await enter();
      const heard: string[] = [];
      await stage.leave(shot("b", "b.jpg"), { near: () => heard.push("near"), landed: () => heard.push("landed"), gone: () => heard.push("gone") });
      play(5);
      expect(heard).toEqual([]);
      g.arrival = 0.9;
      play(5);
      expect(heard).toEqual(["near"]);
      g.arrival = 1;
      play(300);
      expect(heard).toEqual(["near", "landed", "gone"]);
      expect(stage).toMatchObject({ showing: "b", hosting: false });
      expect(painter.load).toHaveBeenCalledTimes(1);
      expect(painter.paint).toHaveBeenCalled();
      // It keeps its pictures for the next visit.
      expect(g.detach).not.toHaveBeenCalled();
      stage.enter(g);
      expect(g.attach).toHaveBeenCalledTimes(1);
    });

    it("keeps the shade off a picture that lands while nothing is written over it, until something is", async () => {
      const { stage, g } = await enter();
      stage.setLift(1);
      await stage.leave(shot("b", "b.jpg"));
      g.arrival = 1;
      play(300);
      const lift = () => painter.paint.mock.lastCall![0].lift;
      expect(stage.showing).toBe("b");
      expect(lift()).toBe(1);
      stage.setLift(0);
      play(300);
      expect(lift()).toBe(0);
    });

    it("takes its own picture back when the guest's page is gone, and shows the next page's", async () => {
      const { stage, g } = await enter();
      stage.setLift(0);
      painter.hang.mockClear();
      expect(stage.dismiss()).toBe(true);
      expect(stage).toMatchObject({ showing: "a", hosting: false });
      expect(painter.hang).toHaveBeenCalledTimes(1);
      await stage.show(shot("b", "b.jpg"));
      expect(stage.showing).toBe("b");
      play(300);
      expect(painter.paint.mock.lastCall![0].lift).toBe(0);
      expect(stage.enter(g)).toBe(true); // and it can be asked in again
      expect(stage.dismiss()).toBe(true);
      expect(stage.dismiss()).toBe(false);
    });

    it("opens no title once the page it was picked on is gone", async () => {
      const { stage, g } = await enter();
      const landed = vi.fn();
      await stage.leave(shot("b", "b.jpg"), { landed });
      play(5);
      expect(stage.dismiss()).toBe(true);
      g.arrival = 1;
      play(300);
      expect(landed).not.toHaveBeenCalled();
      expect(stage).toMatchObject({ showing: "a", hosting: false });
    });

    it("still arrives when the title it lands on takes its page away", async () => {
      const { stage, g } = await enter();
      let cut: boolean | undefined;
      await stage.leave(shot("b", "b.jpg"), { landed: () => (cut = stage.dismiss()) });
      g.arrival = 1;
      play(300);
      expect(cut).toBe(false);
      expect(stage).toMatchObject({ showing: "b", hosting: false });
    });

    it("waits on arrival for a slow picture, and forgets one they turned away from", async () => {
      const { stage, g } = await enter();
      let slow!: (p: Picture) => void;
      openPicture.mockImplementation(() => new Promise((r) => (slow = r)));
      const gone = vi.fn();
      const leaving = stage.leave(shot("b", "slow.jpg"), { gone });
      for (let i = 0; i < 5; i++) await Promise.resolve();
      g.arrival = 1;
      play(40);
      expect(stage.hosting).toBe(true);
      stage.stay();
      g.arrival = 0;
      slow(picture("slow.jpg"));
      await leaving;
      play(300);
      expect(gone).not.toHaveBeenCalled();
      expect(stage).toMatchObject({ showing: "a", hosting: true });
    });

    it("keeps a sharper picture that comes late away from the guest", async () => {
      const src = "https://image.tmdb.org/t/p/w1280/a.jpg";
      const { stage, canvas } = setup();
      await stage.show(shot("a", src));
      canvas()!.width = 2000;
      let late!: (p: Picture) => void;
      openPicture.mockImplementation(() => new Promise((r) => (late = r)));
      await vi.advanceTimersByTimeAsync(500);
      expect(openPicture).toHaveBeenLastCalledWith("https://image.tmdb.org/t/p/original/a.jpg");
      expect(stage.enter(guest())).toBe(true);
      painter.hang.mockClear();
      const sharp = picture("sharp.jpg");
      late(sharp);
      await vi.advanceTimersByTimeAsync(2000);
      expect(painter.hang).not.toHaveBeenCalled();
      expect(sharp.image.close).toHaveBeenCalled();
    });

    it("stops drawing while a slow picture is on its way, and arrives when it is there", async () => {
      const { stage, g } = await enter();
      let slow!: (p: Picture) => void;
      openPicture.mockImplementation(() => new Promise((r) => (slow = r)));
      const leaving = stage.leave(shot("b", "slow.jpg"));
      for (let i = 0; i < 5; i++) await Promise.resolve();
      g.arrival = 1;
      expect(play(1000)).toBeLessThan(1000);
      slow(picture("slow.jpg"));
      await leaving;
      play(300);
      expect(stage).toMatchObject({ showing: "b", hosting: false });
    });

    it("arrives in the title they went on to, not the one it was flying into", async () => {
      const { stage, g } = await enter();
      let slow!: (p: Picture) => void;
      openPicture.mockImplementation((src: string) => (src === "slow.jpg" ? new Promise((r) => (slow = r)) : Promise.resolve(picture(src))));
      const leaving = stage.leave(shot("b", "slow.jpg"));
      g.arrival = 1;
      play(5);
      await stage.show(shot("c", "c.jpg"));
      slow(picture("slow.jpg"));
      await leaving;
      play(400);
      expect(stage.showing).toBe("c");
      expect(stage.hosting).toBe(false);
    });

    it("hands the graphics card back to it after a reset, and sends it away when resets don't stop", async () => {
      const { stage, canvas, g } = await enter();
      canvas()!.dispatchEvent(event("webglcontextlost"));
      expect(g.detach).toHaveBeenCalledTimes(1);
      canvas()!.dispatchEvent(event("webglcontextrestored"));
      expect(g.attach).toHaveBeenCalledTimes(2);
      expect(stage).toMatchObject({ hosting: true, canDraw: true });
      for (let i = 0; i < 2; i++) {
        canvas()?.dispatchEvent(event("webglcontextlost"));
        canvas()?.dispatchEvent(event("webglcontextrestored"));
      }
      expect(stage).toMatchObject({ hosting: false, canDraw: false });
    });
  });
});
