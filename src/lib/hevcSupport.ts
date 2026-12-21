let cached: boolean | undefined;
let cachedUhd: boolean | undefined;

/** The usual 4K file: 10-bit, 3840x2160. Many chips that decode 1080p HEVC can't do this. */
const UHD_TYPE = 'video/mp4; codecs="hvc1.2.4.L153.B0"';

/** The codec string alone doesn't say whether the chip manages this size: the browser is asked, once. */
function canDecodeUhdHevc(): boolean {
  if (cachedUhd != null) return cachedUhd;
  try {
    cachedUhd = typeof MediaSource !== "undefined" && MediaSource.isTypeSupported(UHD_TYPE);
    if (cachedUhd) {
      void navigator.mediaCapabilities
        ?.decodingInfo({ type: "media-source", video: { contentType: UHD_TYPE, width: 3840, height: 2160, bitrate: 40_000_000, framerate: 24 } })
        .then((info) => {
          if (!info.supported) cachedUhd = false;
        })
        .catch(() => {});
    }
  } catch {
    cachedUhd = false;
  }
  return cachedUhd;
}

/**
 * Whether this WebView can decode HEVC (H.265). WebView2 only decodes it in hardware, so it's
 * missing without the HEVC Video Extension, on older GPUs, and in safe graphics mode (GPU off),
 * where an HEVC file plays its sound over a black picture. Pass the picture's height when it is
 * known: 4K is asked about separately.
 */
export function canDecodeHevc(quality?: number): boolean {
  if (quality != null && quality > 1440) return canDecodeHevc() && canDecodeUhdHevc();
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

/** Ask the browser before the first stream is chosen, so the answer is there when it is needed. */
export function warmCodecSupport(): void {
  canDecodeHevc(2160);
}

/** An HEVC picture of this height stayed black although it was said to be supported: believe that instead. */
export function noteHevcFailed(quality?: number): void {
  cachedUhd = false;
  if (quality != null && quality <= 1440) cached = false;
}

/** Whether a release name says the video is HEVC ("Show.S01E02.1080p.x265-GRP.mkv"). */
export function namesHevc(...names: (string | null | undefined)[]): boolean {
  return names.some((n) => !!n && /(?:^|[^a-z0-9])(?:hevc|[hx][ ._-]?265)(?![0-9])/i.test(n));
}

export function isHevcCodec(codec: string | null | undefined): boolean {
  return Boolean(codec && /hevc|h\.?265|hvc1|hev1/i.test(codec));
}
