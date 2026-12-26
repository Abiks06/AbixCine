/** Colours by how the eye sees them: lightness 0–1, chroma, and hue in degrees. */
export type Oklch = [l: number, c: number, h: number];
/** 0–255 each. */
export type Rgb = [r: number, g: number, b: number];

const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const unlin = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

/** sRGB (0-255) → OKLCH [lightness 0-1, chroma, hue 0-360]. */
export function rgbToOklch(r8: number, g8: number, b8: number): Oklch {
  const r = lin(r8 / 255), g = lin(g8 / 255), b = lin(b8 / 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(A, B);
  let H = (Math.atan2(B, A) * 180) / Math.PI;
  if (H < 0) H += 360;
  return [L, C, H];
}

/** What a screen shows for it, or null when no screen can: then it has too much colour for its lightness. */
function shown(L: number, C: number, H: number): Rgb | null {
  const a = C * Math.cos((H * Math.PI) / 180);
  const b = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
  if (rgb.some((v) => v < -0.0005 || v > 1.0005)) return null;
  return rgb.map((v) => Math.round(unlin(Math.min(1, Math.max(0, v))) * 255)) as Rgb;
}

/** The nearest colour a screen can show with the same lightness and hue. */
export function oklchToRgb([l, c, h]: Oklch): Rgb {
  const L = Math.min(1, Math.max(0, l));
  for (let i = 0; i < 40; i++) {
    const rgb = shown(L, c * (1 - i / 40), h);
    if (rgb) return rgb;
  }
  const grey = Math.round(unlin(L ** 3) * 255);
  return [grey, grey, grey];
}

const bright = ([r, g, b]: Rgb) => 0.2126 * lin(r / 255) + 0.7152 * lin(g / 255) + 0.0722 * lin(b / 255);

/** How far apart two colours are for reading, from 1 (the same) to 21 (black on white). WCAG 2's measure. */
export function contrast(a: Rgb, b: Rgb): number {
  const x = bright(a);
  const y = bright(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
