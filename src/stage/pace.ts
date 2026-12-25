/**
 * Decides, from how far apart frames come, whether drawing the picture is too much for this PC. A slow
 * screen or a busy moment looks the same as slow drawing, so it tries fewer pixels first: only when that
 * helps was the drawing to blame. If it doesn't help, full size comes back and it stops looking.
 */
export type PaceVerdict = "keep" | "fewer-pixels" | "full-size" | "stop-drawing";

const SAMPLE = 45;
/** Under a steady 30 a second, which is also what a laptop saving its battery holds every page to. */
const SLOW_MS = 38;
/** A longer gap is the window being hidden or the PC waking up, not a frame. */
const GAP_MS = 250;
const HELPED = 0.75;

export class Pace {
  private frames: number[] = [];
  private before = 0;
  private settled = false;

  add(ms: number): PaceVerdict {
    if (this.settled || ms > GAP_MS) return "keep";
    this.frames.push(ms);
    if (this.frames.length < SAMPLE) return "keep";
    const median = this.frames.sort((a, b) => a - b)[SAMPLE >> 1];
    this.frames = [];
    if (!this.before) {
      if (median < SLOW_MS) return "keep";
      this.before = median;
      return "fewer-pixels";
    }
    this.settled = true;
    if (median > this.before * HELPED) return "full-size";
    return median < SLOW_MS ? "keep" : "stop-drawing";
  }
}
