import { describe, expect, it } from "vitest";
import { contrast, oklchToRgb, rgbToOklch, type Rgb } from "../lib/oklch";
import { QUIET, READABLE, readPage } from "./page";

/** A picture with as much of each of these colours. */
const stripes = (...colours: Rgb[]) => Uint8ClampedArray.from(colours.flatMap((c) => [...c, 255]));
const rgb = (css: string) => css.match(/\d+/g)!.map(Number) as Rgb;
const hueOf = (css: string) => rgbToOklch(...rgb(css))[2];
/** Degrees between two hues, the short way round. */
const apart = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
const chromaOf = (css: string) => rgbToOklch(...rgb(css))[1];

const HUES = Array.from({ length: 72 }, (_, i) => i * 5);
const LIGHTS = [0.05, 0.2, 0.35, 0.5, 0.54, 0.6, 0.75, 0.9, 0.99];

describe("a page in a picture's own colour", () => {
  it("can be read whatever the picture: every hue, pale or strong, dark or bright, alone or with another", () => {
    const hard: string[] = [];
    let seen = 0;
    for (const h of HUES) {
      for (const c of [0.01, 0.05, 0.12, 0.3]) {
        for (const l of LIGHTS) {
          const one = oklchToRgb([l, c, h]);
          for (const d of [stripes(one), stripes(one, one, oklchToRgb([0.6, 0.15, (h + 140) % 360]))]) {
            const p = readPage(d);
            const [page, ink, accent] = [p.page, p.ink, p.accent].map(rgb);
            const quiet = ink.map((v, i) => v * QUIET + page[i] * (1 - QUIET)) as Rgb;
            seen++;
            if (contrast(ink, page) < READABLE || contrast(quiet, page) < READABLE - 0.05 || contrast(accent, page) < READABLE) hard.push(`${h} ${c} ${l}`);
          }
        }
      }
    }
    expect(seen).toBe(5184);
    expect(hard).toEqual([]);
  });

  it("is light for a bright or a warm picture and deep for any other, with words to match", () => {
    const page = (l: number, c: number, h: number) => readPage(stripes(oklchToRgb([l, c, h])));
    expect(page(0.8, 0.05, 240).day).toBe(true);
    expect(page(0.35, 0.14, 60).day).toBe(true); // a dim orange
    expect(page(0.35, 0.14, 260).day).toBe(false);
    for (const p of [page(0.8, 0.05, 240), page(0.35, 0.14, 260)]) {
      const lighter = rgbToOklch(...rgb(p.page))[0] > rgbToOklch(...rgb(p.ink))[0];
      expect(lighter).toBe(p.day);
    }
  });

  it("keeps the picture's hue, and takes the accent from its second one", () => {
    const p = readPage(stripes([20, 60, 160], [20, 60, 160], [20, 60, 160], [200, 60, 50]));
    expect(apart(hueOf(p.page), rgbToOklch(20, 60, 160)[2])).toBeLessThan(8);
    expect(apart(hueOf(p.accent), rgbToOklch(200, 60, 50)[2])).toBeLessThan(12);
  });

  it("finds the colour of a picture whose shades lie a little apart, with nothing in between", () => {
    const p = readPage(stripes(oklchToRgb([0.4, 0.13, 247]), oklchToRgb([0.4, 0.13, 277])));
    expect(apart(hueOf(p.page), 262)).toBeLessThan(18);
    expect(chromaOf(p.page)).toBeGreaterThan(0.1);
  });

  it("gives a black and white picture greys, not a made-up colour", () => {
    for (const d of [stripes([0, 0, 0]), stripes([30, 30, 30], [200, 200, 200]), stripes([255, 255, 255])]) {
      const p = readPage(d);
      for (const c of [p.page, p.ink, p.accent]) expect(chromaOf(c)).toBeLessThan(0.01);
    }
  });
});

describe("turning a colour into one a screen can show", () => {
  it("gives back what went in", () => {
    for (const c of [[255, 255, 255], [0, 0, 0], [234, 133, 76], [20, 60, 160], [94, 226, 150]] as Rgb[]) {
      oklchToRgb(rgbToOklch(...c)).forEach((v, i) => expect(Math.abs(v - c[i])).toBeLessThanOrEqual(1));
    }
  });
  it("takes colour away, not lightness, when there is more than a screen can show", () => {
    const [l, c, h] = rgbToOklch(...oklchToRgb([0.75, 0.4, 145]));
    expect(l).toBeCloseTo(0.75, 1);
    expect(c).toBeLessThan(0.4);
    expect(Math.abs(h - 145)).toBeLessThan(3);
  });
  it("measures contrast from 1 to 21", () => {
    expect(contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 1);
    expect(contrast([90, 90, 90], [90, 90, 90])).toBe(1);
  });
});
