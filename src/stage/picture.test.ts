import { afterEach, describe, expect, it, vi } from "vitest";
import { READ_H, READ_W, okHue, readColours } from "./colours";
import { focusFor, frameFor, spanFor } from "./framing";
import { fetchPicture } from "./open";
import { PictureShelf, sharperFor, sourcesFor, type Picture } from "./pictures";

/** A 48 × 27 picture from a colour for each spot. */
const paint = (at: (x: number, y: number) => [number, number, number]) => {
  const d = new Uint8ClampedArray(READ_W * READ_H * 4);
  for (let y = 0; y < READ_H; y++) for (let x = 0; x < READ_W; x++) d.set([...at(x, y), 255], (y * READ_W + x) * 4);
  return d;
};

describe("reading a picture's colours", () => {
  it("takes the light from the strongest colour and keeps orange orange", () => {
    const c = readColours(paint((x) => (x > 20 ? [235, 130, 20] : [20, 22, 28])));
    const hue = Number(c.light.match(/ (\d+)\)$/)?.[1]);
    expect(hue).toBeGreaterThan(45);
    expect(hue).toBeLessThan(75);
  });
  it("gives a black and white picture a plain light, not a made-up colour", () => {
    expect(readColours(paint((x) => [x * 5, x * 5, x * 5])).light).toBe("oklch(0.95 0.012 90)");
  });
  it("asks for more shade behind words when the left side is bright", () => {
    const bright = readColours(paint(() => [240, 240, 240])).veil;
    const dark = readColours(paint(() => [10, 10, 10])).veil;
    expect(bright).toBe(1);
    expect(dark).toBeLessThan(0.7);
  });
  it("keeps hues going round the wheel in order", () => {
    expect([0, 60, 120, 210, 300].map(okHue)).toEqual([27, 105, 143, 235, 325]);
  });
});

describe("framing", () => {
  const spot = (at: number) => Float32Array.from({ length: READ_W }, (_, x) => (Math.abs(x - at) < 3 ? 1 : 0));

  it("fills the window with a backdrop, and gives a wide banner the top part only", () => {
    expect(spanFor(16 / 9, 1.6)).toBe(1);
    expect(spanFor(1900 / 400, 1.6)).toBeLessThan(0.7);
    expect(spanFor(16 / 9, 0.5)).toBe(0.6);
  });
  it("keeps a subject on the left of the picture out from under the words", () => {
    // The subject is a fifth of the way across; showing the left end puts it as far right as it goes.
    expect(focusFor(spot(10), 0.6, true)).toBeLessThan(0.2);
    expect(focusFor(spot(40), 0.6, true)).toBeGreaterThan(0.5);
  });
  it("centres the subject when the words go underneath", () => {
    const f = focusFor(spot(24), 0.4, false);
    expect(f).toBeGreaterThan(0.35);
    expect(f).toBeLessThan(0.65);
  });
  it("always covers the part of the window it is given", () => {
    for (const [w, h] of [[1920, 1080], [900, 600], [1280, 960], [390, 844], [3440, 1440]]) {
      for (const [pw, ph] of [[1280, 720], [1900, 400], [600, 400]]) {
        const f = frameFor({ w: pw, h: ph, interest: spot(24) }, w, h);
        expect(f.w).toBeGreaterThanOrEqual(w - 0.01);
        expect(f.h).toBeGreaterThanOrEqual(h * f.span - 0.01);
      }
    }
  });
});

describe("choosing and fetching a picture", () => {
  afterEach(() => vi.unstubAllGlobals());
  const TMDB = "https://image.tmdb.org/t/p";

  it("starts with the quick backdrop, then the cover, and leaves other addresses alone", () => {
    expect(sourcesFor({ backdrop: `${TMDB}/original/a.jpg`, poster: `${TMDB}/w500/b.jpg` })).toEqual([`${TMDB}/w1280/a.jpg`, `${TMDB}/w780/b.jpg`]);
    expect(sourcesFor({ backdrop: "http://asset.localhost/x.jpg" })).toEqual(["http://asset.localhost/x.jpg"]);
    expect(sourcesFor({})).toEqual([]);
  });
  it("fetches the full-size picture only for a wide window", () => {
    expect(sharperFor(`${TMDB}/w1280/a.jpg`, 1920)).toBe(`${TMDB}/original/a.jpg`);
    expect(sharperFor(`${TMDB}/w1280/a.jpg`, 1300)).toBeUndefined();
    expect(sharperFor("https://s4.anilist.co/b.jpg", 1920)).toBeUndefined();
  });
  it("asks the server again when the copy a card left in the cache can't be used", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(new Response("x"));
    vi.stubGlobal("fetch", fetch);
    await expect(fetchPicture("https://s4.anilist.co/b.jpg")).resolves.toBeInstanceOf(Blob);
    expect(fetch.mock.calls.map(([, o]) => o.cache)).toEqual(["default", "reload"]);
  });
  it("does not ask twice for a picture that isn't there", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("", { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    await expect(fetchPicture("https://s4.anilist.co/b.jpg")).rejects.toThrow("404");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("the shelf of opened pictures", () => {
  const opener = () => {
    const closed: string[] = [];
    const open = vi.fn(async (src: string) => ({ src, image: { close: () => closed.push(src) } }) as unknown as Picture);
    return { closed, open };
  };
  it("lets go of the one used longest ago, but never the one on screen", async () => {
    const { closed, open } = opener();
    const shelf = new PictureShelf((p) => p.src === "a", 2, open);
    await shelf.get("a");
    await shelf.get("b");
    await shelf.get("c");
    await shelf.get("d");
    await Promise.resolve();
    expect(closed).toEqual(["b"]);
  });
  it("tries again after a failure", async () => {
    const open = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ src: "a" });
    const shelf = new PictureShelf(() => false, 2, open);
    await expect(shelf.get("a")).rejects.toThrow("offline");
    await expect(shelf.get("a")).resolves.toEqual({ src: "a" });
  });
});
