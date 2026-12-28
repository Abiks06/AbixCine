import { edgeAt, FOLDS } from "./curtain";

/**
 * The curtain at launch, over the whole window. It is drawn from here so that it moves evenly while the
 * app is being put together, which keeps the page's own thread busy. The page is told when the closed
 * curtain is up, says when to open it, and is told when it is out of sight.
 */
export type ToCurtain = { canvas: OffscreenCanvas; width: number; height: number } | { openIn: number };
export type FromCurtain = "up" | "gone";

/** The mark's cloth with the house lights down: a whole window of it is seen in a dark room. */
const CLOTH = ["oklch(0.25 0.09 14)", "oklch(0.33 0.125 18)", "oklch(0.41 0.15 21)", "oklch(0.48 0.16 25)"];
const SWING_MS = 720;
/** Drawn aside while it still swings: one movement, not two. */
const PULL_AFTER_MS = 380;
const PULL_MS = 560;

const say = (what: FromCurtain) => (self as unknown as { postMessage(m: FromCurtain): void }).postMessage(what);
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let width = 0;
let height = 0;

const part = (ms: number, from: number, long: number) => Math.max(0, Math.min(1, (ms - from) / long));
const inOut = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);

function draw(ms: number) {
  if (!ctx) return;
  const open = inOut(part(ms, 0, SWING_MS));
  const pull = part(ms, PULL_AFTER_MS, PULL_MS) ** 2 * 60;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  // The lamp behind it, going down as the app comes into view.
  const lamp = 0.85 * (1 - part(ms, 300, 420));
  if (lamp > 0) {
    ctx.setTransform(width * 0.6, 0, 0, height * 0.95, width / 2, height);
    const light = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    light.addColorStop(0, `rgb(255 214 150 / ${lamp})`);
    light.addColorStop(0.55, `rgb(255 170 90 / ${lamp * 0.4})`);
    light.addColorStop(1, "rgb(255 170 90 / 0)");
    ctx.fillStyle = light;
    ctx.fillRect(-1, -1, 2, 1);
  }
  for (const side of [1, -1]) {
    ctx.setTransform((side * width) / 100, 0, 0, height / 100, side === 1 ? 0 : width, 0);
    for (let i = 0; i < FOLDS; i++) {
      const [x, x1, y1, x2, y2, x3, y3] = edgeAt(i, open);
      ctx.beginPath();
      ctx.moveTo(-199, -1);
      ctx.lineTo(x - pull, -1);
      ctx.bezierCurveTo(x1 - pull, y1, x2 - pull, y2, x3 - pull, y3);
      ctx.lineTo(x3 - pull, 102);
      ctx.lineTo(-199, 102);
      ctx.fillStyle = CLOTH[i];
      ctx.fill();
    }
  }
}

self.onmessage = ({ data }: MessageEvent<ToCurtain>) => {
  if ("canvas" in data) {
    ({ width, height } = data);
    ctx = data.canvas.getContext("2d");
    if (!ctx) return say("gone");
    draw(0);
    // Once this frame has been shown, it can take the place of the one the page drew.
    requestAnimationFrame(() => requestAnimationFrame(() => say("up")));
    return;
  }
  const began = performance.now() + data.openIn;
  requestAnimationFrame(function next() {
    const ms = performance.now() - began;
    draw(ms);
    if (ms < PULL_AFTER_MS + PULL_MS) requestAnimationFrame(next);
    else say("gone");
  });
};
