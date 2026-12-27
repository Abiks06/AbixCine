import { oklchToRgb, rgbToOklch } from "../lib/oklch";
import { READ_H, READ_W } from "./size";

/**
 * The light a picture throws into a room: its colours with every shape gone, never brighter than white
 * words can stand on. The last pages without a picture of their own are lit with it (Afterglow).
 */
export const GLOW_W = 16;
export const GLOW_H = 9;
/** The lightest it gets. Quiet white words on a lifted button still read at 4.5 to 1 there. */
export const GLOW_LIGHTEST = 0.4;

const STEP = READ_W / GLOW_W;

/** `d` is the RGBA of the picture drawn at 48 × 27. Resolves to RGBA at 16 × 9. */
export function glowOf(d: Uint8ClampedArray): Uint8ClampedArray {
  const cells = Array.from({ length: GLOW_W * GLOW_H }, (_, i) => {
    const sum = [0, 0, 0];
    for (let y = 0; y < READ_H / GLOW_H; y++) {
      for (let x = 0; x < STEP; x++) {
        const at = ((Math.floor(i / GLOW_W) * STEP + y) * READ_W + (i % GLOW_W) * STEP + x) * 4;
        for (let c = 0; c < 3; c++) sum[c] += d[at + c];
      }
    }
    return sum.map((v) => v / (STEP * STEP));
  });
  const soft = cells.map((_, i) => {
    const [cx, cy] = [i % GLOW_W, Math.floor(i / GLOW_W)];
    const sum = [0, 0, 0];
    let all = 0;
    for (let y = Math.max(0, cy - 2); y <= Math.min(GLOW_H - 1, cy + 2); y++) {
      for (let x = Math.max(0, cx - 2); x <= Math.min(GLOW_W - 1, cx + 2); x++) {
        const w = (3 - Math.abs(x - cx)) * (3 - Math.abs(y - cy));
        all += w;
        cells[y * GLOW_W + x].forEach((v, c) => (sum[c] += v * w));
      }
    }
    return rgbToOklch(sum[0] / all, sum[1] / all, sum[2] / all);
  });
  // A dark film lights the room as much as a bright one, short of making a black picture grey.
  const k = GLOW_LIGHTEST / Math.max(0.24, ...soft.map(([l]) => l));
  const out = new Uint8ClampedArray(GLOW_W * GLOW_H * 4);
  soft.forEach(([l, c, h], i) => out.set([...oklchToRgb([l * k, Math.min(0.13, c * 1.35), h]), 255], i * 4));
  return out;
}
