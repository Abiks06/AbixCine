import { normalizeVideoResolution } from "../lib/downloadRank";
import type { StreamCandidate } from "./types";

/** The lowest quality that is offered when anything is. Below it is a fallback for titles with no HD at all. */
export const MIN_HD_QUALITY = 720;

/** The viewer's own files, server and links are taken as they are. */
const OWN_SOURCES = new Set(["local", "downloads", "jellyfin", "manual"]);

/** Known to be below HD. A stream that doesn't say how big it is gets the benefit of the doubt. */
export function isBelowHd(c: Pick<StreamCandidate, "providerId" | "probe" | "quality">): boolean {
  if (OWN_SOURCES.has(c.providerId)) return false;
  const q = c.probe?.quality ?? c.quality;
  return q != null && q > 0 && q < MIN_HD_QUALITY;
}

/** What a picture of this height needs that this PC may lack: such a rung is no place to start. */
type Decodes = (codec: string | undefined, height: number) => boolean;

interface Rung {
  videoCodec?: string;
  width?: number;
  height?: number;
  bitrate?: number;
  maxBitrate?: number;
}

/**
 * Where an adaptive stream starts and how far down it may go by itself: the best rung within the
 * preferred quality, but never below HD while the stream has HD.
 */
export function pickHlsStart(levels: readonly Rung[], preferred: number, decodes: Decodes = () => true): { start: number; floorBitrate: number } {
  const sized = levels.map((l, i) => ({ i, q: normalizeVideoResolution(l.width, l.height) ?? l.height ?? 0, rate: l.maxBitrate || l.bitrate || 0 })).filter((l) => l.q > 0 && decodes(levels[l.i].videoCodec, l.q));
  const hd = sized.filter((l) => l.q >= MIN_HD_QUALITY);
  const pool = hd.length ? hd : sized;
  if (levels.length < 2 || !pool.length) return { start: -1, floorBitrate: 0 };
  const within = pool.filter((l) => l.q <= preferred);
  const best = within.length ? within.reduce((a, b) => (b.q > a.q ? b : a)) : pool.reduce((a, b) => (b.q < a.q ? b : a));
  return { start: best.i, floorBitrate: hd.length && hd.length < sized.length ? Math.min(...hd.map((l) => l.rate)) : 0 };
}
