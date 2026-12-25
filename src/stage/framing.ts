import { READ_W } from "./colours";

/**
 * How a picture is laid into the window. TMDB's backdrops are 16:9 and fill it. AniList's banners are
 * about 19:4: filling the window with one would throw most of it away and blow the rest up, so it
 * takes the top part of the window only and the shade below carries on from it. A cover or poster is
 * turned into a wide picture first (pictures.ts).
 */
export interface Frame {
  /** How much of the window's height the picture takes, from the top. */
  span: number;
  /** Which slice shows when it can't all fit: 0 is the left end, 1 the right. */
  focus: number;
  /** The width and height it is drawn at, in window pixels, before any zoom. */
  w: number;
  h: number;
}

const BANNER = 2.4;
/** Below this shape the window is a column: the words go under the picture, not beside it. */
export const COLUMN = 0.9;

export const isPortrait = (w: number, h: number) => w / h < 1.15;

export function spanFor(pictureShape: number, windowShape: number): number {
  if (windowShape < COLUMN) return 0.6;
  return pictureShape > BANNER ? 0.66 : 1;
}

/**
 * The slice to show when only `part` of the width fits: keep the subject in view and, beside words,
 * out from under them.
 */
export function focusFor(interest: Float32Array, part: number, beside: boolean): number {
  if (part > 0.995) return 0.5;
  const total = interest.reduce((a, b) => a + b, 0);
  if (!total) return 0.5;
  let best = -1;
  let at = 0.5;
  for (let step = 0; step <= 20; step++) {
    const f = step / 20;
    let sum = 0;
    for (let x = 0; x < READ_W; x++) {
      const u = ((x + 0.5) / READ_W - f * (1 - part)) / part;
      if (u < 0 || u > 1) continue;
      // Beside words, the left 42% of the window belongs to them.
      const wanted = !beside
        ? Math.exp(-(((u - 0.5) / 0.3) ** 2))
        : u < 0.42 ? 0.12 : u < 0.6 ? 0.12 + (u - 0.42) * 4.9 : u < 0.92 ? 1 : 0.5;
      sum += interest[x] * wanted;
    }
    const score = (sum / total) * (1 - 0.1 * Math.abs(f - 0.5));
    if (score > best) {
      best = score;
      at = f;
    }
  }
  return at;
}

export function frameFor(picture: { w: number; h: number; interest: Float32Array }, windowW: number, windowH: number): Frame {
  const shape = picture.w / picture.h;
  const span = spanFor(shape, windowW / windowH);
  const k = Math.max(windowW / picture.w, (windowH * span) / picture.h);
  const w = picture.w * k;
  return { span, w, h: picture.h * k, focus: focusFor(picture.interest, windowW / w, windowW / windowH >= COLUMN) };
}
