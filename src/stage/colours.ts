import { glowOf } from "./glow";
import { readPage, type PageColours } from "./page";
import { READ_H, READ_W } from "./size";

export { READ_H, READ_W };

/**
 * What the big picture tells the page around it, read from a 48 × 27 copy of it: the shade that goes
 * behind words, the light for buttons and highlights, how strong the shade must be for white text to
 * stay readable, and where across the picture its subject is.
 */
export interface PictureColours {
  /** How much there is to look at in each of the 48 columns (see framing.ts). */
  interest: Float32Array;
  /** The shade as 0–1 RGB, for the graphics card, and as CSS. */
  shadeRgb: [number, number, number];
  shade: string;
  light: string;
  /** 0–1: a bright left side needs more shade behind the words. */
  veil: number;
  /** For a page painted in the picture's own colour. */
  full: PageColours;
  /** The light it throws into a room, 16 × 9 (see glow.ts). */
  glow: Uint8ClampedArray;
}

type Hsl = [h: number, s: number, l: number];

function toHsl(r8: number, g8: number, b8: number): Hsl {
  const r = r8 / 255;
  const g = g8 / 255;
  const b = b8 / 255;
  const hi = Math.max(r, g, b);
  const lo = Math.min(r, g, b);
  const l = (hi + lo) / 2;
  const d = hi - lo;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = hi === r ? ((g - b) / d + 6) % 6 : hi === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, Math.min(1, s), l];
}

function toRgb(h: number, s: number, l: number): [number, number, number] {
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

/** HSL and OKLCH number their hues differently. This keeps orange orange. */
const HUES = [[0, 27], [30, 55], [60, 105], [120, 143], [180, 195], [210, 235], [240, 264], [300, 325], [360, 387]] as const;
export function okHue(h: number): number {
  for (let i = 1; i < HUES.length; i++) {
    const [h0, o0] = HUES[i - 1];
    const [h1, o1] = HUES[i];
    if (h <= h1) return (o0 + ((h - h0) / (h1 - h0)) * (o1 - o0)) % 360;
  }
  return 60;
}

const luma = (d: Uint8ClampedArray, i: number) => (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;

/** Detail counts, skin-coloured detail counts more, and the middle of the height counts most. */
function readInterest(d: Uint8ClampedArray): Float32Array {
  const cols = new Float32Array(READ_W);
  const at = (x: number, y: number) => luma(d, (y * READ_W + x) * 4);
  for (let y = 2; y < 21; y++) {
    for (let x = 1; x < READ_W - 1; x++) {
      const i = (y * READ_W + x) * 4;
      const [h, s, l] = toHsl(d[i], d[i + 1], d[i + 2]);
      const edge = Math.abs(at(x + 1, y) - at(x - 1, y)) + Math.abs(at(x, y + 1) - at(x, y - 1));
      const skin = h > 6 && h < 44 && s > 0.16 && s < 0.72 && l > 0.2 && l < 0.82;
      cols[x] += edge * (skin ? 2.6 : 1) * (1 - Math.abs(y - 10) / 16);
    }
  }
  return cols;
}

/** `d` is the RGBA of the picture drawn at 48 × 27. */
export function readColours(d: Uint8ClampedArray): PictureColours {
  const bins = Array.from({ length: 24 }, () => ({ w: 0, x: 0, y: 0 }));
  const dark = { r: 0, g: 0, b: 0, w: 1e-6 };
  let left = 0;
  let n = 0;
  for (let y = 0; y < READ_H; y++) {
    for (let x = 0; x < READ_W; x++) {
      const i = (y * READ_W + x) * 4;
      const [h, s, l] = toHsl(d[i], d[i + 1], d[i + 2]);
      if (x < 26 && y > 6) {
        left += luma(d, i);
        n++;
      }
      const w = s * s * (1 - Math.abs(2 * l - 1));
      const bin = bins[Math.floor(h / 15) % 24];
      bin.w += w;
      bin.x += w * Math.cos((h * Math.PI) / 180);
      bin.y += w * Math.sin((h * Math.PI) / 180);
      const k = (1 - l) * (0.2 + s);
      dark.r += d[i] * k;
      dark.g += d[i + 1] * k;
      dark.b += d[i + 2] * k;
      dark.w += k;
    }
  }
  const top = bins.reduce((a, b) => (b.w > a.w ? b : a));
  const hue = ((Math.atan2(top.y, top.x) * 180) / Math.PI + 360) % 360;
  const [dh, ds] = toHsl(dark.r / dark.w, dark.g / dark.w, dark.b / dark.w);
  const sat = Math.min(0.64, ds * 1.3);
  return {
    interest: readInterest(d),
    shadeRgb: toRgb(dh, sat, 0.07),
    shade: `hsl(${dh.toFixed(0)} ${(sat * 100).toFixed(0)}% 7%)`,
    // A picture with next to no colour gets a warm white instead of a made-up hue.
    light: top.w > 6 ? `oklch(0.86 0.11 ${okHue(hue).toFixed(0)})` : "oklch(0.95 0.012 90)",
    veil: Math.min(1, 0.62 + (left / n) * 0.95),
    full: readPage(d),
    glow: glowOf(d),
  };
}
