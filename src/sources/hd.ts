import { normalizeVideoResolution } from "../lib/downloadRank";
import { canDecodeHevc, isHevcCodec } from "../lib/hevcSupport";
import { getSettings } from "../lib/settings";
import type { StreamCandidate } from "./types";

/** The lowest quality that is offered when anything is. Below it is a fallback for titles with no HD at all. */
export const MIN_HD_QUALITY = 720;

/** The viewer's own files, server and links are taken as they are. */
const OWN_SOURCES = new Set(["local", "downloads", "jellyfin", "manual"]);

/** The viewer's own file, server or link: never second-guessed. */
export const isOwnSource = (providerId: string) => OWN_SOURCES.has(providerId);

/** Known to be below HD. A stream that doesn't say how big it is gets the benefit of the doubt. */
export function isBelowHd(c: Pick<StreamCandidate, "providerId" | "probe" | "quality">): boolean {
  if (OWN_SOURCES.has(c.providerId)) return false;
  const q = c.probe?.quality ?? c.quality;
  return q != null && q > 0 && q < MIN_HD_QUALITY;
}

/** What counts as full quality for this viewer. 4K is a bonus with its own rules, so asking for it doesn't make 1080p poor. */
const FULL_QUALITY = 1080;

/**
 * Known to be less than the viewer asked for (720p for someone who wants 1080p). Like `isBelowHd`,
 * a stream that doesn't say how big it is gets the benefit of the doubt.
 */
export function isBelowWanted(c: Pick<StreamCandidate, "providerId" | "probe" | "quality">, preferred: number): boolean {
  if (OWN_SOURCES.has(c.providerId)) return false;
  const q = c.probe?.quality ?? c.quality;
  return q != null && q > 0 && q < Math.min(preferred, FULL_QUALITY);
}

/** What a picture of this height needs that this PC may lack: such a rung is no place to start. */
type Decodes = (codec: string | undefined, height: number) => boolean;

export interface Rung {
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

/** One version of an adaptive stream, as its master playlist lists it. */
export interface HlsVariant extends Rung {
  uri: string;
  /** Normalized height, 0 when the playlist doesn't say. */
  quality: number;
}

/** What this PC can show of a stream that names its codecs. */
export const decodesHere: Decodes = (codec, height) => !isHevcCodec(codec) || canDecodeHevc(height);

/** The versions a master playlist lists, in its own order. */
export function hlsVariants(master: string): HlsVariant[] {
  const out: HlsVariant[] = [];
  let info: string | undefined;
  for (const line of master.split(/\r?\n/).map((l) => l.trim())) {
    if (line.startsWith("#EXT-X-STREAM-INF:")) info = line.slice("#EXT-X-STREAM-INF:".length);
    else if (line && !line.startsWith("#") && info != null) {
      const size = info.match(/(?:^|,)RESOLUTION=(\d+)x(\d+)/i);
      const width = size ? Number(size[1]) : undefined;
      const height = size ? Number(size[2]) : undefined;
      const rate = info.match(/(?:^|,)AVERAGE-BANDWIDTH=(\d+)/) ?? info.match(/(?:^|,)BANDWIDTH=(\d+)/);
      const codecs = info.match(/(?:^|,)CODECS="([^"]*)"/i)?.[1].split(",").map((c) => c.trim());
      out.push({
        uri: line,
        width,
        height,
        quality: normalizeVideoResolution(width, height) ?? height ?? 0,
        bitrate: rate ? Number(rate[1]) : undefined,
        videoCodec: codecs?.find((c) => /^(?:avc|hvc|hev|dvh|av01|vp0?[89])/i.test(c)),
      });
      info = undefined;
    }
  }
  return out;
}

/** Versions tried before a stream is given up on: the one that would play, and two it could fall back to. */
const MAX_VERSIONS = 3;

/**
 * The version the player would start on, then what it could fall back to, best first. Checking the
 * first one listed proved nothing: that is often the smallest, which plays while the 1080p is gone.
 */
export function versionsToPlay(variants: readonly HlsVariant[], preferred = getSettings().preferredQuality, decodes: Decodes = decodesHere): HlsVariant[] {
  // The order hls.js puts them in, so the choice comes out the same.
  const sorted = [...variants].sort((a, b) => a.quality - b.quality || (a.bitrate ?? 0) - (b.bitrate ?? 0));
  const { start } = pickHlsStart(sorted, preferred, decodes);
  // One version, or none that names its size: the player takes the first as well.
  if (start < 0) return variants.slice(0, 1);
  const first = sorted[start];
  const rest = sorted.filter((v) => v !== first && v.quality > 0 && v.quality <= first.quality && decodes(v.videoCodec, v.quality)).reverse();
  return [first, ...rest].slice(0, MAX_VERSIONS);
}

/** Bits per second a clean H.264 picture of about this height takes; HEVC, AV1 and VP9 manage with less. */
const CLEAN_RATES: readonly (readonly [height: number, rate: number])[] = [[2160, 10_000_000], [1440, 5_500_000], [1080, 3_000_000], [720, 1_400_000]];
const EFFICIENT = /^(?:hvc|hev|dvh|av01|vp0?9)/i;
/** Below this, HD isn't possible: the playlist's number is a placeholder. */
const BOGUS_RATE = 200_000;

/**
 * How far a version's bitrate falls short of a clean picture at its size: 0.7 for a 1080p stream at
 * 0.9 Mbit/s, which is 1080p in name only. Undefined when it is fine, or when the playlist's numbers
 * can't be believed (none, absurdly low, or the same for every size).
 */
export function bitrateShortfall(v: HlsVariant | undefined, all: readonly HlsVariant[]): number | undefined {
  const rate = v?.bitrate ?? 0;
  if (!v || rate < BOGUS_RATE) return undefined;
  if (all.some((o) => o.quality !== v.quality && o.bitrate === v.bitrate)) return undefined;
  const clean = CLEAN_RATES.find(([height]) => v.quality >= height)?.[1];
  if (!clean) return undefined;
  const short = 1 - rate / (EFFICIENT.test(v.videoCodec ?? "") ? clean * 0.6 : clean);
  return short > 0 ? Math.round(short * 100) / 100 : undefined;
}

/** So little bitrate for its size (about 1 Mbit/s at 1080p) that a better stream is worth waiting for. */
export const STARVED = 0.65;

/**
 * An MP4's real picture size, read from its first bytes. Servers label files by hand, and wrongly.
 * Undefined when the header isn't there (it can sit at the end of the file).
 */
export function mp4Quality(b: Uint8Array): number | undefined {
  for (let i = 4; i + 32 <= b.length; i++) {
    const type = String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
    if (!/^(?:avc[13]|hvc1|hev1|dvh1|dvhe|av01|vp09)$/.test(type)) continue;
    // The same letters are also in the file's list of brands: a real entry goes on with six zero
    // bytes and a 1, and has its size 28 bytes in.
    if (b.subarray(i + 4, i + 11).some((x) => x !== 0) || b[i + 11] !== 1) continue;
    const q = normalizeVideoResolution((b[i + 28] << 8) | b[i + 29], (b[i + 30] << 8) | b[i + 31]);
    if (q) return q;
  }
  return undefined;
}
