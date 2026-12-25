import lettering from "@fontsource-variable/host-grotesk/files/host-grotesk-latin-wght-normal.woff2?url";
import { isPortrait } from "./framing";
import { isDarkInk } from "./ink";
import { AS_IS, draw2d, fetchPicture, widen } from "./open";

/**
 * One tile of the wall (src/wall): a title's picture, small, with its name or its own lettering over
 * a corner of shade. Drawn in the picture worker, so the page only hands it to the graphics card.
 */
export interface TileOrder {
  /** Pictures to try, best first. */
  sources: string[];
  /** The title's own lettering, as a picture. */
  logo?: string;
  name: string;
  hue: number;
}

export const TILE_W = 320;
export const TILE_H = 180;
const EDGE = 18;

/** A worker doesn't see the page's typefaces. Names wait for theirs a moment, not for ever. */
let typeface: Promise<unknown> | undefined;
function theTypeface() {
  return (typeface ??= Promise.race([
    new FontFace("Tile", `url(${new URL(lettering, self.location.href).href})`, { weight: "300 800" }).load().then((f) => (self as unknown as { fonts: FontFaceSet }).fonts.add(f)),
    new Promise((r) => setTimeout(r, 1500)),
  ]).catch(() => {}));
}

async function picture(sources: string[]): Promise<ImageBitmap | null> {
  for (const src of sources) {
    try {
      const opened = await createImageBitmap(await fetchPicture(src), AS_IS);
      if (!isPortrait(opened.width, opened.height)) return opened;
      const wide = await widen(opened, TILE_W, TILE_H);
      opened.close();
      return wide;
    } catch {
      // the next one
    }
  }
  return null;
}

/** Lettering that can be read on a picture: dark ink turned white. */
async function mark(src: string) {
  const image = await createImageBitmap(await fetchPicture(src), AS_IS);
  const k = Math.min((TILE_W * 0.54) / image.width, (TILE_H * 0.42) / image.height);
  const w = Math.max(1, Math.round(image.width * k));
  const h = Math.max(1, Math.round(image.height * k));
  const { canvas, ctx } = draw2d(w, h);
  ctx.drawImage(image, 0, 0, w, h);
  image.close();
  if (isDarkInk(ctx.getImageData(0, 0, w, h).data)) {
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, w, h);
  }
  return canvas;
}

/** The name in at most two lines, cut with "…" when it is longer. */
export function linesOf(name: string, fits: (s: string) => boolean): string[] {
  const words = name.split(/\s+/);
  const lines = [""];
  for (const word of words) {
    const line = lines[lines.length - 1];
    const longer = line ? `${line} ${word}` : word;
    if (fits(longer) || !line) lines[lines.length - 1] = longer;
    else lines.push(word);
  }
  const cut = lines.length > 2;
  return lines.slice(0, 2).map((line, i) => {
    let s = cut && i === 1 ? `${line}…` : line;
    while (!fits(s) && s.length > 2) s = `${s.replace(/…$/, "").slice(0, -1).trimEnd()}…`;
    return s;
  });
}

export async function openTile({ sources, logo, name, hue }: TileOrder): Promise<ImageBitmap> {
  const [back, letters] = await Promise.all([picture(sources), logo ? mark(logo).catch(() => null) : null]);
  if (!letters) await theTypeface();
  const { canvas, ctx } = draw2d(TILE_W, TILE_H);
  if (back) {
    // The middle of a wide banner, the whole of anything the shape of a screen.
    const k = Math.max(TILE_W / back.width, TILE_H / back.height);
    ctx.drawImage(back, (TILE_W - back.width * k) / 2, (TILE_H - back.height * k) / 2, back.width * k, back.height * k);
    back.close();
  } else {
    ctx.fillStyle = `oklch(0.3 0.06 ${hue})`;
    ctx.fillRect(0, 0, TILE_W, TILE_H);
  }
  const shade = letters ? ctx.createLinearGradient(0, TILE_H, TILE_W * 0.55, TILE_H * 0.2) : ctx.createLinearGradient(0, TILE_H, 0, TILE_H * 0.3);
  shade.addColorStop(0, "rgba(0,0,0,.8)");
  if (!letters) shade.addColorStop(0.5, "rgba(0,0,0,.62)");
  shade.addColorStop(1, "transparent");
  ctx.fillStyle = shade;
  ctx.fillRect(0, 0, TILE_W, TILE_H);
  if (letters) ctx.drawImage(letters, EDGE, TILE_H - 16 - letters.height);
  else {
    ctx.fillStyle = "#fff";
    ctx.font = '700 23px "Tile", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif';
    const lines = linesOf(name, (s) => ctx.measureText(s).width <= TILE_W - EDGE * 2);
    lines.forEach((line, i) => ctx.fillText(line, EDGE, TILE_H - 19 - (lines.length - 1 - i) * 26));
  }
  return canvas.transferToImageBitmap();
}
