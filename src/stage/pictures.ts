import { sized } from "../components/Art";
import type { Media } from "../lib/types";
import type { Picture } from "./open";
import type { TileOrder } from "./tile";

export type { Picture } from "./open";

const TMDB = /^https:\/\/image\.tmdb\.org\/t\/p\//;

/** Pictures to try for a title, best first. 1280 px wide is quick and covers most windows. */
export function sourcesFor(m: Pick<Media, "backdrop" | "poster">): string[] {
  const out = [m.backdrop && sized(m.backdrop, "w1280"), m.poster && sized(m.poster, "w780")];
  return [...new Set(out.filter((s): s is string => Boolean(s)))];
}

/** The full-size picture, when the window is wide enough for the 1280 px one to look soft. */
export function sharperFor(src: string, windowPx: number): string | undefined {
  return TMDB.test(src) && src.includes("/w1280/") && windowPx > 1400 ? sized(src, "original") : undefined;
}

type Order = { src: string; maxWidth?: number } | { hue: number } | { tile: TileOrder };
interface Waiting {
  resolve: (done: Picture | ImageBitmap) => void;
  reject: (e: Error) => void;
}

let worker: Worker | null = null;
let jobs = 0;
const waiting = new Map<number, Waiting>();

function theWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("./open.worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = ({ data }: MessageEvent<{ id: number; done?: Picture | ImageBitmap; error?: string }>) => {
    const job = waiting.get(data.id);
    waiting.delete(data.id);
    if (!job) (data.done && "image" in data.done ? data.done.image : data.done)?.close();
    else if (data.done) job.resolve(data.done);
    else job.reject(new Error(data.error));
  };
  worker.onerror = stopOpening;
  return worker;
}

/** Ends the worker. Pictures it still owed won't come; the next one asked for starts a new worker. */
export function stopOpening() {
  worker?.terminate();
  worker = null;
  for (const job of waiting.values()) job.reject(new Error("picture worker stopped"));
  waiting.clear();
}

const order = <T extends Picture | ImageBitmap>(o: Order) =>
  new Promise<T>((resolve, reject) => {
    const id = ++jobs;
    waiting.set(id, { resolve: resolve as Waiting["resolve"], reject });
    theWorker().postMessage({ id, ...o });
  });

export const openPicture = (src: string, maxWidth?: number) => order<Picture>({ src, maxWidth });
export const plainPicture = (hue: number) => order<Picture>({ hue });
export const openTile = (tile: TileOrder) => order<ImageBitmap>({ tile });

/** Opened pictures, a few at a time: each holds about 4 MB until it is closed. */
export class PictureShelf {
  private readonly open = new Map<string, Promise<Picture>>();

  constructor(
    private readonly inUse: (p: Picture) => boolean,
    private readonly max = 10,
    private readonly opener: (src: string) => Promise<Picture> = openPicture,
  ) {}

  get(src: string): Promise<Picture> {
    const known = this.open.get(src);
    if (known) {
      this.open.delete(src);
      this.open.set(src, known); // most recently used last
      return known;
    }
    const p = this.opener(src);
    this.open.set(src, p);
    p.catch(() => this.open.get(src) === p && this.open.delete(src));
    this.trim();
    return p;
  }

  private trim() {
    for (const [src, p] of this.open) {
      if (this.open.size <= this.max) return;
      this.open.delete(src);
      void p.then((picture) => !this.inUse(picture) && picture.image.close(), () => {});
    }
  }

  clear() {
    for (const p of this.open.values()) void p.then((picture) => picture.image.close(), () => {});
    this.open.clear();
  }
}
