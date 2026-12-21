let cached: boolean | undefined;

/**
 * Whether this WebView can decode HEVC (H.265). WebView2 only decodes it in hardware, so it's
 * missing without the HEVC Video Extension, on older GPUs, and in safe graphics mode (GPU off),
 * where an HEVC file plays its sound over a black picture.
 */
export function canDecodeHevc(): boolean {
  if (cached != null) return cached;
  const type = 'video/mp4; codecs="hvc1.1.6.L120.90"';
  try {
    const mse = typeof MediaSource !== "undefined" && MediaSource.isTypeSupported(type);
    const el = typeof document !== "undefined" ? document.createElement("video").canPlayType(type) : "";
    cached = Boolean(mse || el);
  } catch {
    cached = false;
  }
  return cached;
}

/** Whether a release name says the video is HEVC ("Show.S01E02.1080p.x265-GRP.mkv"). */
export function namesHevc(...names: (string | null | undefined)[]): boolean {
  return names.some((n) => !!n && /(?:^|[^a-z0-9])(?:hevc|[hx][ ._-]?265)(?![0-9])/i.test(n));
}

export function isHevcCodec(codec: string | null | undefined): boolean {
  return Boolean(codec && /hevc|h\.?265|hvc1|hev1/i.test(codec));
}
