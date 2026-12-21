import { describe, expect, it } from "vitest";
import {
  candidateMeetsTargetQuality,
  downloadFormatLabel,
  downloadScore,
  isDownloadableCandidate,
  normalizeVideoResolution,
  rankDownloadOptions,
} from "./downloadRank";
import { hlsMaxHeight, hlsVariantHeights } from "../sources/registry";
import type { StreamCandidate } from "../sources/types";

const makeCand = (overrides: Partial<StreamCandidate> = {}): StreamCandidate => ({
  providerId: "vidlink-direct",
  providerName: "VidLink",
  label: "1080p",
  url: "https://cdn.example/stream.m3u8",
  kind: "hls",
  via: "direct",
  probe: { ok: true, latencyMs: 120, quality: 1080 },
  ...overrides,
});

describe("isDownloadableCandidate", () => {
  it("excludes local files, embeds, magnets, mismatches, and expired links while allowing non-DRM DASH", () => {
    expect(isDownloadableCandidate(makeCand({ providerId: "local", kind: "file" }))).toBe(false);
    expect(isDownloadableCandidate(makeCand({ providerId: "downloads", kind: "file" }))).toBe(false);
    expect(isDownloadableCandidate(makeCand({ kind: "embed", via: "embed" }))).toBe(false);
    expect(isDownloadableCandidate(makeCand({ kind: "dash", url: "https://cdn.example/a.mpd" }))).toBe(true);
    expect(isDownloadableCandidate(makeCand({ kind: "file", url: "https://cdn.example/video.mkv", notWebReady: true }))).toBe(true);
    expect(isDownloadableCandidate(makeCand({ kind: "file", url: "magnet:?xt=urn:btih:123", notWebReady: true }))).toBe(false);
    expect(isDownloadableCandidate(makeCand({ kind: "file", url: "magnet:?xt=urn:btih:123" }))).toBe(false);
    expect(isDownloadableCandidate(makeCand({ identity: { status: "mismatch" } }))).toBe(false);
    expect(
      isDownloadableCandidate(
        makeCand({ url: "https://cdn.example/a.m3u8?expires=1600000000" }),
      ),
    ).toBe(false);
    expect(isDownloadableCandidate(makeCand({ probe: { ok: false, latencyMs: 50, error: "404" } }))).toBe(false);
  });

  it("allows verified direct files, direct/sniffed HLS streams, and Jellyfin original downloads", () => {
    expect(isDownloadableCandidate(makeCand({ kind: "file", url: "https://cdn.example/movie.mp4" }))).toBe(true);
    expect(isDownloadableCandidate(makeCand({ kind: "hls", via: "sniffed" }))).toBe(true);
    expect(
      isDownloadableCandidate(
        makeCand({
          providerId: "jellyfin",
          kind: "hls",
          probe: undefined,
          downloadUrl: "http://192.168.1.10:8096/Items/abc/Download?api_key=123",
        }),
      ),
    ).toBe(true);
  });
});

describe("rankDownloadOptions", () => {
  it("implicitly orders original/direct files ahead of direct HLS ahead of sniffed HLS", () => {
    const sniffed = makeCand({
      providerId: "vidfast",
      providerName: "VidFast",
      url: "https://cdn.example/sniffed.m3u8",
      kind: "hls",
      via: "sniffed",
      probe: { ok: true, latencyMs: 90, quality: 1080 },
    });
    const directHls = makeCand({
      providerId: "vixsrc",
      providerName: "VixSrc",
      url: "https://cdn.example/direct.m3u8",
      kind: "hls",
      via: "direct",
      probe: { ok: true, latencyMs: 110, quality: 1080 },
    });
    const directFile = makeCand({
      providerId: "flixnest",
      providerName: "FlixNest",
      url: "https://cdn.example/ep1.mp4",
      kind: "file",
      via: "direct",
      probe: { ok: true, latencyMs: 160, quality: 1080 },
    });
    const jellyfinOrig = makeCand({
      providerId: "jellyfin",
      providerName: "Jellyfin",
      url: "http://192.168.1.10:8096/Videos/1/master.m3u8",
      downloadUrl: "http://192.168.1.10:8096/Items/1/Download?api_key=k",
      kind: "hls",
      via: "direct",
      probe: { ok: true, latencyMs: 50, quality: 1080 },
    });

    const ranked = rankDownloadOptions([sniffed, directHls, directFile, jellyfinOrig], 1080);
    expect(ranked.map((c) => c.providerId)).toEqual(["jellyfin", "flixnest", "vixsrc", "vidfast"]);
    expect(downloadScore(jellyfinOrig, 1080)).toBeGreaterThan(downloadScore(directFile, 1080));
  });

  it("doesn't mark a file down because this PC can't play it", () => {
    const file = { kind: "file" as const, url: "https://cdn.example/a.mkv", probe: { ok: true, latencyMs: 120, quality: 2160 } };
    const plays = downloadScore(makeCand({ ...file, score: 60, formatPenalty: 0 }), 2160);
    expect(downloadScore(makeCand({ ...file, score: -30, formatPenalty: 90 }), 2160)).toBe(plays);
  });

  it("weighs resolution fit and deduplicates matching stream URLs", () => {
    const hd = makeCand({ providerId: "a", url: "https://cdn.example/same.mp4", kind: "file", probe: { ok: true, latencyMs: 400, quality: 1080 } });
    const sd = makeCand({ providerId: "b", url: "https://cdn.example/sd.mp4", kind: "file", probe: { ok: true, latencyMs: 100, quality: 480 } });
    const dup = makeCand({ providerId: "c", url: "https://cdn.example/same.mp4", kind: "file", probe: { ok: true, latencyMs: 900, quality: 1080 } });

    const ranked = rankDownloadOptions([sd, dup, hd], 1080);
    expect(ranked).toHaveLength(2);
    expect(ranked[0].providerId).toBe("a");
    expect(ranked[1].providerId).toBe("b");
  });

  it("ranks 1080p HLS strictly ahead of 480p/640p or unknown-quality direct files when targeting 1080p", () => {
    const sd480File = makeCand({
      providerId: "low480",
      url: "https://cdn.example/480.mp4",
      kind: "file",
      via: "direct",
      probe: { ok: true, latencyMs: 60, quality: 480 },
    });
    const sd640File = makeCand({
      providerId: "low640",
      url: "https://cdn.example/640.mp4",
      kind: "file",
      via: "direct",
      probe: { ok: true, latencyMs: 60, quality: 640 },
    });
    const unknownFile = makeCand({
      providerId: "unknown-file",
      url: "https://cdn.example/unknown.mp4",
      kind: "file",
      via: "direct",
      probe: { ok: true, latencyMs: 50 },
    });
    const hdSniffedHls = makeCand({
      providerId: "hd-hls",
      url: "https://cdn.example/1080.m3u8",
      kind: "hls",
      via: "sniffed",
      probe: { ok: true, latencyMs: 420, quality: 1080 },
    });

    const ranked = rankDownloadOptions([sd480File, sd640File, unknownFile, hdSniffedHls], 1080);
    expect(ranked[0].providerId).toBe("hd-hls");
    expect(ranked[1].providerId).toBe("low640");
    expect(ranked[2].providerId).toBe("low480");
    expect(ranked[ranked.length - 1].providerId).toBe("unknown-file");
  });

  it("ranks verified 1080p ahead of unknown-resolution HLS when targeting 4K, and prefers sticky season provider at equal quality", () => {
    const unknownHls = makeCand({
      providerId: "mystery-hls",
      url: "https://cdn.example/mystery.m3u8",
      kind: "hls",
      via: "direct",
      probe: { ok: true, latencyMs: 50 },
    });
    const verified1080 = makeCand({
      providerId: "solid-1080",
      url: "https://cdn.example/1080.m3u8",
      kind: "hls",
      via: "direct",
      probe: { ok: true, latencyMs: 180, quality: 1080 },
    });
    const verified720 = makeCand({
      providerId: "solid-720",
      url: "https://cdn.example/720.m3u8",
      kind: "hls",
      via: "direct",
      probe: { ok: true, latencyMs: 120, quality: 720 },
    });
    const ranked4k = rankDownloadOptions([unknownHls, verified720, verified1080], 2160);
    expect(ranked4k.map((c) => c.providerId)).toEqual(["solid-1080", "solid-720", "mystery-hls"]);

    const peerA = makeCand({
      providerId: "alpha",
      url: "https://cdn.example/alpha.m3u8",
      probe: { ok: true, latencyMs: 400, quality: 2160 },
    });
    const peerB = makeCand({
      providerId: "beta",
      url: "https://cdn.example/beta.m3u8",
      probe: { ok: true, latencyMs: 90, quality: 2160 },
    });
    const stickyRanked = rankDownloadOptions([peerB, peerA], 2160, { preferredProviderId: "alpha" });
    expect(stickyRanked[0].providerId).toBe("alpha");
  });

  it("prefers adaptive HLS/DASH capable of hitting 720p/480p over oversized fixed MP4 files", () => {
    const fixed1080File = makeCand({
      providerId: "fixed-1080",
      url: "https://cdn.example/movie-1080p.mp4",
      kind: "file",
      via: "direct",
      probe: { ok: true, latencyMs: 50, quality: 1080 },
    });
    const adaptiveHls = makeCand({
      providerId: "adaptive-hls",
      url: "https://cdn.example/master.m3u8",
      kind: "hls",
      via: "direct",
      probe: { ok: true, latencyMs: 120, quality: 1080 },
    });
    const adaptiveDash = makeCand({
      providerId: "adaptive-dash",
      url: "https://cdn.example/manifest.mpd",
      kind: "dash",
      via: "direct",
      probe: { ok: true, latencyMs: 130, quality: 1080 },
    });

    const ranked720 = rankDownloadOptions([fixed1080File, adaptiveDash, adaptiveHls], 720);
    expect(ranked720[0].providerId).toBe("adaptive-hls");
    expect(ranked720[1].providerId).toBe("adaptive-dash");
    expect(ranked720[2].providerId).toBe("fixed-1080");
  });

  it("formats neutral delivery tags respecting picked target container format", () => {
    expect(downloadFormatLabel(makeCand({ downloadUrl: "http://jf/Download" }), "mkv")).toBe("Original");
    expect(downloadFormatLabel(makeCand({ kind: "file", url: "https://cdn/movie.mkv?t=1" }), "mp4")).toBe("MKV → MP4");
    expect(downloadFormatLabel(makeCand({ kind: "file", url: "https://cdn/movie.mp4" }), "mkv")).toBe("MP4 → MKV");
    expect(downloadFormatLabel(makeCand({ kind: "hls" }), "mkv")).toBe("HLS → MKV");
    expect(downloadFormatLabel(makeCand({ kind: "dash", url: "https://cdn/m.mpd" }), "mp4")).toBe("DASH → MP4");
  });

  it("normalizes CinemaScope ultrawide HLS dimensions and ranks variant ladders accurately for 720p targets", () => {
    expect(normalizeVideoResolution(1920, 800)).toBe(1080);
    expect(normalizeVideoResolution(1280, 534)).toBe(720);
    expect(normalizeVideoResolution(3840, 1608)).toBe(2160);

    const master = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x800",
      "1080.m3u8",
      "#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x534",
      "720.m3u8",
    ].join("\n");
    expect(hlsVariantHeights(master)).toEqual([720, 1080]);
    expect(hlsMaxHeight(master)).toBe(1080);

    const hls1080Only = makeCand({
      providerId: "hls-1080-only",
      url: "https://cdn.example/1080only.m3u8",
      kind: "hls",
      probe: { ok: true, latencyMs: 60, quality: 1080, qualities: [1080] },
    });
    const hlsMulti = makeCand({
      providerId: "hls-multi",
      url: "https://cdn.example/multi.m3u8",
      kind: "hls",
      probe: { ok: true, latencyMs: 180, quality: 1080, qualities: [480, 720, 1080] },
    });
    const fixed1080 = makeCand({
      providerId: "fixed-1080",
      url: "https://cdn.example/movie.mp4",
      kind: "file",
      probe: { ok: true, latencyMs: 50, quality: 1080 },
    });

    expect(candidateMeetsTargetQuality(hlsMulti, 720)).toBe(true);
    expect(candidateMeetsTargetQuality(hls1080Only, 720)).toBe(false);
    expect(candidateMeetsTargetQuality(fixed1080, 720)).toBe(false);
    expect(candidateMeetsTargetQuality(fixed1080, 1080)).toBe(true);

    const ranked720 = rankDownloadOptions([hls1080Only, fixed1080, hlsMulti], 720);
    expect(ranked720[0].providerId).toBe("hls-multi");
  });
});
