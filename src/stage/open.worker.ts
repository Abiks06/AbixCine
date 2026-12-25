import { glow, open } from "./open";
import { openTile, type TileOrder } from "./tile";

export type Job = { id: number } & ({ src: string; maxWidth?: number } | { hue: number } | { tile: TileOrder });

self.onmessage = async ({ data: job }: MessageEvent<Job>) => {
  try {
    if ("tile" in job) {
      const image = await openTile(job.tile);
      return postMessage({ id: job.id, done: image }, { transfer: [image] });
    }
    const picture = await ("hue" in job ? glow(job.hue) : open(job.src, job.maxWidth));
    postMessage({ id: job.id, done: picture }, { transfer: [picture.image] });
  } catch (e) {
    postMessage({ id: job.id, error: String(e) });
  }
};
