/** How big a download is likely to be, so quality can be chosen with the space it takes in view. */

/** Typical video plus audio, in Mbit/s, of what the servers carry at each height. */
const TYPICAL_MBPS: [height: number, mbps: number][] = [
  [2160, 14],
  [1440, 7],
  [1080, 4],
  [720, 2],
  [0, 1],
];

export interface SizeHint {
  bytes: number;
  /** The server gave the file's size; anything else is worked out. */
  exact: boolean;
}

export function estimateDownloadSize(opts: {
  quality: number;
  /** Minutes. */
  runtime?: number;
  /** The file the download would take, when its server says how big it is. */
  fileBytes?: number;
  /** Episodes of the same show already saved: the best guide to the next one. */
  saved?: readonly { quality?: number | null; fileSize?: number | null }[];
}): SizeHint | undefined {
  const { quality, runtime, fileBytes, saved = [] } = opts;
  // Under 5 MB is a playlist or an error page, not a film.
  if (fileBytes && fileBytes > 5e6) return { bytes: fileBytes, exact: true };
  const same = saved.filter((s) => s.quality === quality && (s.fileSize ?? 0) > 5e6).map((s) => s.fileSize as number);
  if (same.length) return { bytes: same.reduce((a, b) => a + b, 0) / same.length, exact: false };
  if (!runtime || runtime <= 0) return undefined;
  const mbps = TYPICAL_MBPS.find(([h]) => quality >= h)![1];
  return { bytes: (mbps * 1e6 * runtime * 60) / 8, exact: false };
}

/** Would it leave the drive under this much room? A nearly full drive makes Windows itself struggle. */
const KEEP_FREE = 1e9;
export const wontFit = (size: SizeHint | undefined, free: number | undefined) => !!size && free != null && size.bytes + KEEP_FREE > free;
