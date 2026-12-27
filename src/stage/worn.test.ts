import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contrast, type Rgb } from "../lib/oklch";
import { readColours } from "./colours";
import { GLOW_H, GLOW_W, glowOf } from "./glow";
import { READ_H, READ_W } from "./size";

const paint = (at: (x: number, y: number) => Rgb) => {
  const d = new Uint8ClampedArray(READ_W * READ_H * 4);
  for (let y = 0; y < READ_H; y++) for (let x = 0; x < READ_W; x++) d.set([...at(x, y), 255], (y * READ_W + x) * 4);
  return d;
};
const plain = (c: Rgb) => paint(() => c);
const ORANGE = readColours(plain([246, 146, 50]));
const NAVY = readColours(plain([24, 42, 96]));

describe("the light a picture throws", () => {
  const cell = (d: Uint8ClampedArray, x: number, y: number) => [...d.slice((y * GLOW_W + x) * 4, (y * GLOW_W + x) * 4 + 3)] as Rgb;
  const over = (c: Rgb, by: Rgb, share: number) => c.map((v, i) => v * (1 - share) + by[i] * share) as Rgb;

  it("lets quiet white words be read on a lifted button, whatever the picture", () => {
    const white: Rgb = [255, 255, 255];
    const noise = (x: number, y: number) => [(x * 37 + y * 91) % 256, (x * 73 + y * 11) % 256, (x * 5 + y * 59) % 256] as Rgb;
    for (const d of [plain(white), plain([0, 0, 0]), plain([255, 230, 0]), plain([0, 255, 255]), paint((x) => (x < 20 ? [0, 0, 0] : white)), paint(noise)]) {
      const glow = glowOf(d);
      expect(glow).toHaveLength(GLOW_W * GLOW_H * 4);
      for (let i = 0; i < GLOW_W * GLOW_H; i++) {
        const button = over(cell(glow, i % GLOW_W, Math.floor(i / GLOW_W)), white, 0.12);
        expect(contrast(over(button, white, 0.76), button)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
  it("comes from the side the colour is on", () => {
    const glow = glowOf(paint((x) => (x < 24 ? [220, 40, 20] : [20, 60, 220])));
    const [l, r] = [cell(glow, 0, 4), cell(glow, GLOW_W - 1, 4)];
    expect(l[0]).toBeGreaterThan(l[2]);
    expect(r[2]).toBeGreaterThan(r[0]);
  });
});

describe("the colours of the title last opened", () => {
  const root = document.documentElement;
  const page = () => root.style.getPropertyValue("--stage-page");
  /** The app, started again. */
  const start = async () => {
    vi.resetModules();
    root.removeAttribute("style");
    delete root.dataset.stagePage;
    return { ...(await import("./worn")), ...(await import("./look")) };
  };
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    root.className = "";
    root.removeAttribute("style");
    for (const k of ["colour", "mode", "stagePage", "theme"]) delete root.dataset[k];
  });

  it("change when a title is opened, not when one is pointed at, and are there next time", async () => {
    let app = await start();
    app.pictureUp("a", NAVY);
    app.titleOpened("a");
    app.markLook(true, "/library");
    expect(page()).toBe(NAVY.full.page);
    expect(root.dataset.mode).toBe("dark");

    app.markLook(true, "/");
    app.pictureUp("b", ORANGE); // pointed at on Home
    app.markLook(true, "/settings");
    expect(page()).toBe(NAVY.full.page);

    app.titleOpened("b");
    expect(page()).toBe(ORANGE.full.page);
    expect(root.dataset.mode).toBe("light");

    app = await start();
    app.markLook(true, "/library");
    expect(page()).toBe(ORANGE.full.page);
    expect(root.dataset.stagePage).toBe("light");
  });
  it("wait for the right picture when a title is opened before its picture is up", async () => {
    const app = await start();
    app.pictureUp("a", NAVY);
    app.titleOpened("b");
    app.pictureUp("a", NAVY);
    app.markLook(true, "/library");
    expect(page()).toBe(NAVY.full.page); // the first picture there was will do till then
    app.pictureUp("b", ORANGE);
    expect(page()).toBe(ORANGE.full.page);
  });
  it("stay when the title's picture can't be had, as without a connection", async () => {
    const app = await start();
    app.pictureUp("a", NAVY);
    app.titleOpened("a");
    app.pictureUp("a", ORANGE, true); // the same title on Home, with a glow drawn in place of its picture
    app.markLook(true, "/library");
    expect(page()).toBe(NAVY.full.page);
    app.pictureUp("a", ORANGE);
    expect(page()).toBe(ORANGE.full.page);
  });
  it("leave the colours of a picture that fills the window alone", async () => {
    const app = await start();
    app.pictureUp("a", NAVY);
    app.titleOpened("a");
    root.style.setProperty("--stage-page", "red"); // what the stage put there
    app.markLook(true, "/");
    app.titleOpened("c");
    app.pictureUp("c", ORANGE);
    expect(page()).toBe("red");
  });
  it("are left out when what was kept makes no sense", async () => {
    for (const bad of ["{", "null", "[]", JSON.stringify({ day: true }), JSON.stringify({ day: true, page: "red;}", ink: "rgb(1 2 3)", accent: "rgb(1 2 3)", shade: "rgb(1 2 3)", light: "rgb(1 2 3)" })]) {
      localStorage.setItem("abx.worn.v1", bad);
      const app = await start();
      app.markLook(true, "/library");
      expect(page(), bad).toBe("");
      expect(root.dataset.mode).toBe("dark");
    }
  });
  it("keep a glow only when it is a picture", async () => {
    const good = { ...ORANGE.full, shade: ORANGE.shade, light: ORANGE.light };
    for (const [glow, css] of [["data:image/jpeg;base64,AAAA", 'url("data:image/jpeg;base64,AAAA")'], ["https://example.com/x.png", "none"]]) {
      localStorage.setItem("abx.worn.v1", JSON.stringify({ ...good, glow }));
      const app = await start();
      app.markLook(true, "/library");
      expect(page()).toBe(ORANGE.full.page);
      expect(root.style.getPropertyValue("--stage-glow")).toBe(css);
    }
  });
});

describe("a title played without its own page", () => {
  it("is read once the film has got going, from a small copy", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    localStorage.clear();
    const close = vi.fn();
    const open = vi.fn(async () => ({ colours: ORANGE, image: { close } }));
    vi.doMock("./open", () => ({ open }));
    vi.doMock("./art", () => ({ shotFor: () => ({ sources: async () => ["https://image.tmdb.org/t/p/w1280/x.jpg"] }) }));
    const { registerMedia } = await import("../lib/dossier");
    const worn = await import("./worn");
    registerMedia({ key: "tmdb:movie:1", title: "X" } as never);
    worn.pictureUp("other", NAVY);
    worn.titlePlayed("tmdb:movie:1");
    await vi.advanceTimersByTimeAsync(3000);
    expect(open).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1500);
    await vi.waitFor(() => expect(JSON.parse(localStorage.getItem("abx.worn.v1")!).page).toBe(ORANGE.full.page));
    expect(open).toHaveBeenCalledWith("https://image.tmdb.org/t/p/w300/x.jpg");
    expect(close).toHaveBeenCalled();
    vi.useRealTimers();
    vi.doUnmock("./open");
    vi.doUnmock("./art");
  });
});
