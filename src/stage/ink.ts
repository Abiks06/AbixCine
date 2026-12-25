/** Whether a set of pixels is lettering too dark to read on a dark picture. Clear pixels don't count. */
export function isDarkInk(px: Uint8ClampedArray): boolean {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] < 120) continue;
    sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    n++;
  }
  return n > 0 && sum / n < 88;
}
