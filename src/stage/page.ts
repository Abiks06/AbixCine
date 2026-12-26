import { contrast, oklchToRgb, rgbToOklch, type Oklch, type Rgb } from "../lib/oklch";

/**
 * A page in the full colour of a picture: what it is painted with, its words, and an accent. A bright
 * or a warm picture gives a light page with dark words, any other a deep page with light words.
 */
export interface PageColours {
  /** The page is light, so what stands on it is dark. */
  day: boolean;
  /** As CSS. */
  page: string;
  ink: string;
  accent: string;
}

/** Every word reaches this against the page (WCAG AA for text of any size). */
export const READABLE = 4.5;
/** Quieter words are the ink with this much of it left, and have to reach it as well. */
export const QUIET = 0.8;

const BINS = 24;
const STEP = 0.01;
/** Less colour than this and the picture counts as black and white: it isn't given a hue it hasn't got. */
const GREY = 0.02;

const css = (c: Rgb) => `rgb(${c.join(" ")})`;
const over = (ink: Rgb, page: Rgb, share: number) => ink.map((v, i) => Math.round(v * share + page[i] * (1 - share))) as Rgb;

/** Lighter or darker, a little at a time, until it will do. The hue stays. */
function until(from: Oklch, by: number, will: (c: Rgb) => boolean): Rgb {
  const [, c, h] = from;
  let l = from[0];
  let rgb = oklchToRgb(from);
  while (!will(rgb) && l > 0 && l < 1) {
    l += by;
    rgb = oklchToRgb([l, c, h]);
  }
  return rgb;
}

/** The two hues there are most of. The second is far from the first, or made from it when there is none. */
function hues(d: Uint8ClampedArray) {
  const bins = Array.from({ length: BINS }, () => ({ w: 0, c: 0, x: 0, y: 0 }));
  let light = 0;
  for (let i = 0; i < d.length; i += 4) {
    const [l, c, h] = rgbToOklch(d[i], d[i + 1], d[i + 2]);
    light += l;
    // Strong colour counts most, and next to nothing where it is too dark or too bright to be seen as one.
    const w = c * c * (l > 0.12 && l < 0.95 ? 1 : 0.1);
    const bin = bins[Math.floor((h / 360) * BINS) % BINS];
    bin.w += w;
    bin.c += w * c;
    bin.x += w * Math.cos((h * Math.PI) / 180);
    bin.y += w * Math.sin((h * Math.PI) / 180);
  }
  // Neighbours count too, so a colour that lies across two bins isn't split. One that is nearly empty
  // between two full ones takes its colour from them: its own would be next to nothing.
  const ranked = bins
    .map((own, i) => {
      const sum = (of: keyof typeof own) => own[of] + 0.6 * (bins[(i + 1) % BINS][of] + bins[(i + BINS - 1) % BINS][of]);
      const w = sum("w");
      const { x, y, c, w: n } = own.w > w * 0.3 ? own : { x: sum("x"), y: sum("y"), c: sum("c"), w };
      return { h: ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360, c: n && c / n, w };
    })
    .sort((a, b) => b.w - a.w);
  const one = ranked[0];
  const apart = (h: number) => Math.min(Math.abs(h - one.h), 360 - Math.abs(h - one.h));
  const two = ranked.find((b) => apart(b.h) > 50 && b.w > one.w * 0.06) ?? { h: (one.h + 40) % 360, c: one.c * 0.5 };
  return { one, two, light: light / (d.length / 4) };
}

/** `d` is the RGBA of a small copy of the picture. */
export function readPage(d: Uint8ClampedArray): PageColours {
  const { one, two, light } = hues(d);
  const c = Math.min(0.19, one.c * 1.3);
  const warm = one.h > 32 && one.h < 115 && c > 0.09;
  const day = warm || light > 0.54;
  // Orange turns brown when it is darkened and pink when it is lightened: a light page leans to yellow.
  const hue = warm && one.h < 62 ? one.h + (64 - one.h) * 0.7 : one.h;

  const ink = oklchToRgb(day ? [0.2, Math.min(0.05, c * 0.5), one.h] : [0.97, Math.min(0.02, c * 0.2), one.h]);
  const base: Oklch = !day ? [0.42 + Math.min(0.07, c * 0.4), c, one.h] : warm ? [0.75, Math.min(0.16, c), hue] : [0.82, Math.min(0.1, c), hue];
  const page = until(base, day ? STEP : -STEP, (p) => contrast(over(ink, p, QUIET), p) >= READABLE);
  const strength = one.c < GREY ? one.c : Math.min(0.13, Math.max(0.05, two.c * (day ? 1 : 1.2)));
  const accent = until([day ? 0.36 : 0.84, strength, two.h], day ? -STEP : STEP, (a) => contrast(a, page) >= READABLE);
  return { day, page: css(page), ink: css(ink), accent: css(accent) };
}
