import { isUrlTokenExpired, unwrapProxyUrl } from "../sources/native";
import type { StreamCandidate } from "../sources/types";
import type { DownloadFormat } from "./settings";

/**
 * Determine whether a server candidate can be saved for offline playback.
 * Unsniffed embeds, local/downloaded files, manual torrents,
 * suspect title mismatches, and expired links are excluded.
 */
export function isDownloadableCandidate(c: StreamCandidate): boolean {
  if (c.providerId === "local" || c.providerId === "downloads") return false;
  if (c.kind === "embed") return false;
  if (/^(?:magnet:|asset:|https?:\/\/asset\.localhost)/i.test(c.url)) return false;
  if (c.identity?.status === "mismatch") return false;
  // Require a verified ready candidate (or a candidate with an explicit direct download endpoint)
  if (!c.probe?.ok && !c.downloadUrl) return false;
  const rawUrl = unwrapProxyUrl(c.downloadUrl ?? c.url).url;
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  if (isUrlTokenExpired(c.url)) return false;
  return c.kind === "file" || c.kind === "hls" || c.kind === "dash" || Boolean(c.downloadUrl);
}

/**
 * Normalize CinemaScope / ultrawide dimensions (e.g. 1920x800 -> 1080, 1280x534 -> 720,
 * 3840x1608 -> 2160) to standard quality tiers matching Rust `normalize_video_resolution`.
 */
export function normalizeVideoResolution(width?: number, height?: number): number | undefined {
  const w = width && Number.isFinite(width) && width > 0 ? Math.round(width) : 0;
  const h = height && Number.isFinite(height) && height > 0 ? Math.round(height) : 0;
  if (w >= 3800 || h >= 2000) return 2160;
  if (w >= 2500 || h >= 1400) return 1440;
  if (w >= 1880 || h >= 1040) return 1080;
  if (w >= 1240 || h >= 700) return 720;
  if (h >= 560) return h;
  if (w >= 820 || h >= 460) return 480;
  if (h >= 240) return h;
  return undefined;
}

/** Format vertical height as a readable resolution badge ("4K", "1080p", etc.). */
export function formatResolution(q?: number): string {
  if (!q || !Number.isFinite(q) || q <= 0) return "";
  return q >= 2160 ? "4K" : `${Math.round(q)}p`;
}

/** Distinct normalized variant heights for an adaptive stream when probed. */
export function candidateQualities(c: StreamCandidate): number[] | undefined {
  const raw = c.probe?.qualities ?? c.qualities;
  if (!raw || raw.length === 0) return undefined;
  const clean = [...new Set(raw.filter((q) => Number.isFinite(q) && q > 0))].sort((a, b) => a - b);
  return clean.length > 0 ? clean : undefined;
}

/** Highest verified or declared vertical height for a candidate, if known. */
export function bestKnownQuality(c: StreamCandidate): number | undefined {
  const ladder = candidateQualities(c);
  if (ladder?.length) return ladder[ladder.length - 1];
  const q = c.probe?.quality ?? c.quality;
  return q != null && Number.isFinite(q) && q > 0 ? q : undefined;
}

/**
 * Resolution the downloader will actually obtain from `c` for `preferredQuality`.
 * For adaptive streams with a known variant ladder, picks the highest variant `<= target`
 * (or closest above if none is `<= target`). For fixed files, returns the file's fixed resolution.
 */
export function effectiveQualityForTarget(c: StreamCandidate, preferredQuality = 1080): number | undefined {
  const target = Math.max(240, preferredQuality || 1080);
  const isFixedFile = Boolean(c.downloadUrl || c.kind === "file");
  if (!isFixedFile) {
    const ladder = candidateQualities(c);
    if (ladder?.length) {
      const within = ladder.filter((h) => h <= target);
      if (within.length) return within[within.length - 1];
      return ladder[0];
    }
  }
  return bestKnownQuality(c);
}

/**
 * Check whether a candidate can deliver the requested target quality cleanly without dropping lower
 * (and for fixed files / known ladders, without silently overshooting to a much higher resolution).
 */
export function candidateMeetsTargetQuality(c: StreamCandidate, preferredQuality = 1080): boolean {
  const target = Math.max(240, preferredQuality || 1080);
  const isFixedFile = Boolean(c.downloadUrl || c.kind === "file");
  const q = bestKnownQuality(c);
  if (q == null) return false;
  if (isFixedFile) {
    return q === target;
  }
  const ladder = candidateQualities(c);
  if (ladder?.length) {
    return ladder.includes(target);
  }
  return q >= target;
}

/**
 * Resolution-exact server scoring for offline downloads.
 *
 * Verified high resolutions strictly outrank unverified/unknown streams so picking 4K
 * falls back predictably (e.g. 1080p -> 720p) instead of picking an unknown 640p stream.
 * Adaptive streams with a probed variant ladder are scored on the variant they will actually pick,
 * so a 1080p-only HLS stream never beats a true 720p stream when 720p is chosen.
 * Passing `preferredProviderId` helps lock bulk season downloads to one reliable server.
 */
export function downloadScore(
  c: StreamCandidate,
  preferredQuality = 1080,
  opts?: { preferredProviderId?: string },
): number {
  let pts = 0;
  const target = Math.max(240, preferredQuality || 1080);
  const q = bestKnownQuality(c);
  const ladder = candidateQualities(c);
  const isFixedFile = Boolean(c.downloadUrl || c.kind === "file");

  if (q != null && q > 0) {
    if (isFixedFile) {
      if (q === target) {
        // Exact match on a fixed direct file is ideal (zero muxing needed if container matches).
        pts += 200;
      } else if (q > target) {
        // Fixed files cannot pick a lower adaptive bitrate variant; penalize oversized files so
        // an adaptive HLS/DASH stream with a matching variant wins first.
        const ratioOver = (q - target) / target;
        pts += Math.max(125, 185 - ratioOver * 35);
      } else {
        // Verified lower resolution stays well above unknown-resolution guesses.
        pts += 120 + Math.pow(q / target, 0.85) * 68;
      }
    } else if (ladder?.length) {
      // Adaptive HLS / DASH with verified variant ladder: score by the actual variant selected.
      const picked = effectiveQualityForTarget(c, target) ?? q;
      if (picked === target) {
        pts += 200;
      } else if (picked > target) {
        // Overshoot: lowest available variant still exceeds user's chosen quality (e.g. 1080p-only stream for 720p).
        const ratioOver = (picked - target) / target;
        pts += Math.max(130, 186 - ratioOver * 35);
      } else {
        pts += 120 + Math.pow(picked / target, 0.85) * 68;
      }
    } else {
      // Adaptive HLS / DASH without known ladder: assume max >= target can likely cap to target.
      if (q >= target) {
        const tinyOver = Math.min(4, ((q - target) / target) * 2);
        pts += 200 - tinyOver;
      } else {
        pts += 120 + Math.pow(q / target, 0.85) * 68;
      }
    }
  } else {
    // Unknown resolution ranks strictly below verified HD/SD streams.
    pts += isFixedFile ? 72 : 108;
  }

  // Delivery method tie-breaker at equal resolution fit
  if (isFixedFile) {
    if (c.providerId === "jellyfin" && (q == null || q <= target)) pts += 24;
    else if (q == null || q <= target) pts += 18;
    else pts += 4;
  } else if (c.kind === "hls") {
    pts += c.via === "direct" ? 15 : 8;
  } else if (c.kind === "dash") {
    pts += 11;
  }

  // Season consistency bonus: keeps episodes locked onto the same verified server when available.
  if (opts?.preferredProviderId && c.providerId === opts.preferredProviderId) {
    pts += candidateMeetsTargetQuality(c, target) ? 24 : 5;
  }

  // Measured latency, subtitle availability & audio richness
  const latencyMs = c.probe?.latencyMs ?? 1200;
  const speedPts = (1 - Math.min(latencyMs, 8000) / 8000) * 14;
  pts += speedPts;

  const subCount = Math.min(4, c.subtitles?.length ?? 0);
  pts += subCount * 1.5;
  if (c.audio === "dual") pts += 3;
  if (c.score != null && Number.isFinite(c.score)) {
    pts += Math.max(-12, Math.min(12, (c.score + (c.formatPenalty ?? 0)) * 0.1));
  }

  return pts;
}

/** Deduplicate identical target streams and rank downloadable servers best-to-worst implicitly. */
export function rankDownloadOptions(
  candidates: StreamCandidate[],
  preferredQuality = 1080,
  opts?: { preferredProviderId?: string },
): StreamCandidate[] {
  const ranked = candidates
    .filter(isDownloadableCandidate)
    .map((c) => ({ c, s: downloadScore(c, preferredQuality, opts) }))
    .sort((a, b) => b.s - a.s);

  const seen = new Set<string>();
  const out: StreamCandidate[] = [];
  for (const { c } of ranked) {
    const raw = unwrapProxyUrl(c.downloadUrl ?? c.url).url.toLowerCase();
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(c);
  }
  return out;
}

/** Detect source container extension from candidate URL when known. */
export function sourceContainerExt(c: StreamCandidate): string {
  const raw = unwrapProxyUrl(c.downloadUrl ?? c.url).url.split(/[?#]/)[0].toLowerCase();
  if (raw.endsWith(".mkv")) return "mkv";
  if (raw.endsWith(".webm")) return "webm";
  if (raw.endsWith(".mov")) return "mov";
  if (raw.endsWith(".m4v")) return "m4v";
  if (raw.endsWith(".mp4")) return "mp4";
  return "";
}

/** Container/delivery format label shown beside each server option, reflecting user's target format. */
export function downloadFormatLabel(c: StreamCandidate, targetFormat: DownloadFormat = "mp4"): string {
  const dst = targetFormat.toUpperCase();
  if (c.downloadUrl) {
    const ext = sourceContainerExt(c).toUpperCase();
    if (!ext) return "Original";
    return ext !== dst ? `${ext} → ${dst}` : ext;
  }
  if (c.kind === "hls") return `HLS → ${dst}`;
  if (c.kind === "dash") return `DASH → ${dst}`;
  const srcExt = sourceContainerExt(c).toUpperCase();
  if (srcExt) return srcExt !== dst ? `${srcExt} → ${dst}` : srcExt;
  return `Direct → ${dst}`;
}
