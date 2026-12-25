import { READ_H, READ_W, readColours, type PictureColours } from "./colours";
import { isPortrait } from "./framing";

/**
 * Opens a picture: fetches it, reads its colours, and turns a tall cover into a wide picture. It runs
 * in a worker (open.worker.ts), because any of this can take longer than a frame.
 */
export interface Picture {
  src: string;
  image: ImageBitmap;
  w: number;
  h: number;
  colours: PictureColours;
  /** Drawn from a tall cover: there is no sharper version worth fetching. */
  composed: boolean;
}

const TIMEOUT_MS = 15_000;
/** The pixels as they are in the file, so the graphics card takes them without converting each one. */
export const AS_IS: ImageBitmapOptions = { colorSpaceConversion: "none", premultiplyAlpha: "none" };

/**
 * The bytes of a picture the graphics card may use. A poster shown in a plain <img> is in the
 * browser's cache without the header that allows this (TMDB and AniList send it only when asked),
 * and that copy is then refused: ask the server again before giving up.
 */
export async function fetchPicture(src: string): Promise<Blob> {
  const get = async (cache: RequestCache) => {
    const res = await fetch(src, { cache, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`picture ${res.status}`);
    return res.blob();
  };
  try {
    return await get("default");
  } catch (e) {
    if (!(e instanceof TypeError)) throw e;
    return get("reload");
  }
}

/** Kept in ordinary memory: fetching the pixels back from the graphics card holds everything up. */
export function draw2d(w: number, h: number) {
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("no 2d context");
  ctx.imageSmoothingQuality = "high";
  return { canvas, ctx };
}

function read(image: ImageBitmap): PictureColours {
  const { ctx } = draw2d(READ_W, READ_H);
  ctx.drawImage(image, 0, 0, READ_W, READ_H);
  return readColours(ctx.getImageData(0, 0, READ_W, READ_H).data);
}

/** A tall cover as a wide picture: itself on the right, melting into a soft copy of its own colours. */
export async function widen(cover: ImageBitmap, W = 1600, H = 900): Promise<ImageBitmap> {
  const { canvas: out, ctx } = draw2d(W, H);
  const { canvas: soft, ctx: small } = draw2d(24, 14);
  const { canvas: side, ctx: right } = draw2d(W / 2, H);
  small.drawImage(cover, 0, cover.height * 0.15, cover.width, cover.width * (H / W), 0, 0, 24, 14);
  ctx.filter = `blur(${W / 40}px) brightness(0.62) saturate(1.15)`;
  ctx.drawImage(soft, -W / 20, -H / 15, W * 1.1, H * 1.1334);
  ctx.filter = "none";
  // Faces sit in the upper half of a cover, so what doesn't fit is taken off the bottom.
  const k = side.width / cover.width;
  right.drawImage(cover, 0, -Math.max(0, cover.height * k - H) * 0.2, side.width, cover.height * k);
  right.globalCompositeOperation = "destination-in";
  const fade = right.createLinearGradient(0, 0, side.width, 0);
  fade.addColorStop(0, "transparent");
  fade.addColorStop(0.45, "black");
  right.fillStyle = fade;
  right.fillRect(0, 0, side.width, H);
  ctx.drawImage(side, W - side.width, 0);
  return out.transferToImageBitmap();
}

export async function open(src: string, maxWidth?: number): Promise<Picture> {
  const blob = await fetchPicture(src);
  const [opened, small] = await Promise.all([
    createImageBitmap(blob, AS_IS),
    createImageBitmap(blob, { ...AS_IS, resizeWidth: READ_W, resizeHeight: READ_H, resizeQuality: "medium" }),
  ]);
  let image = opened;
  let colours: PictureColours;
  const composed = isPortrait(opened.width, opened.height);
  if (composed) {
    image = await widen(opened);
    colours = read(image);
    opened.close();
  } else {
    colours = read(small);
    if (maxWidth && opened.width > maxWidth) {
      image = await createImageBitmap(blob, { ...AS_IS, resizeWidth: maxWidth, resizeHeight: Math.round((opened.height * maxWidth) / opened.width), resizeQuality: "high" });
      opened.close();
    }
  }
  small.close();
  return { src, image, w: image.width, h: image.height, colours, composed };
}

/** With no artwork at all: a soft glow in the title's own colour, so the last title's picture never stays. */
export async function glow(hue: number): Promise<Picture> {
  const { canvas, ctx } = draw2d(320, 180);
  const g = ctx.createRadialGradient(230, 50, 0, 230, 50, 240);
  g.addColorStop(0, `oklch(0.5 0.13 ${hue})`);
  g.addColorStop(1, `oklch(0.17 0.05 ${hue})`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 320, 180);
  const image = canvas.transferToImageBitmap();
  return { src: "", image, w: 320, h: 180, colours: read(image), composed: true };
}
