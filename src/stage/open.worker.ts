import { glow, open } from "./open";

export type Job = { id: number } & ({ src: string; maxWidth?: number } | { hue: number });

self.onmessage = async ({ data: job }: MessageEvent<Job>) => {
  try {
    const picture = await ("hue" in job ? glow(job.hue) : open(job.src, job.maxWidth));
    postMessage({ id: job.id, picture }, { transfer: [picture.image] });
  } catch (e) {
    postMessage({ id: job.id, error: String(e) });
  }
};
