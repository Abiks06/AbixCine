import { isTauri } from "@tauri-apps/api/core";
import { downloadsReady, findDownloadedEntries, refreshDownloads } from "../lib/downloads";
import type { PlaybackRequest } from "../lib/types";
import { isFilm } from "../lib/types";
import {
  audioOf,
  buildLocalStreamCandidate,
  episodeMatches,
  parseEpisode,
  relativeToLibrary,
  scanLibrary,
  titleMatches,
  type LibFile,
} from "./local";
import type { SourceProvider } from "./types";

/**
 * Downloaded offline server provider.
 * Looks up exact matches from `.abixcine/index.json` first (instant O(1), preserves anime/TMDB IDs
 * and bundled sidecar subtitles), then falls back to scanning `s.downloadsPath` for any files
 * copied or renamed manually inside the dedicated Downloads folder.
 */
export const downloadsProvider: SourceProvider = {
  id: "downloads",
  name: "Downloaded",
  category: "local",
  priority: 65,
  isEnabled: (s) => isTauri() && Boolean(s.downloadsPath),
  async find(req: PlaybackRequest, s, signal) {
    if (signal?.aborted || !s.downloadsPath) return [];
    // The backend only serves files from the downloads folder once it is registered: at launch
    // (Continue watching clicked straight away) wait for that instead of failing the file check.
    await downloadsReady();
    if (signal?.aborted) return [];

    // Check the in-memory index synchronously first so playback of an already-downloaded show
    // starts in <5 ms without blocking on a full-vault disk walk. Only reconcile synchronously
    // when nothing matched yet; otherwise reconcile quietly in the background.
    let exact = findDownloadedEntries(req);
    if (exact.length > 0) {
      void refreshDownloads({ minIntervalMs: 15_000 }).catch(() => null);
    } else {
      await refreshDownloads({ minIntervalMs: 1200 }).catch(() => null);
      if (signal?.aborted) return [];
      exact = findDownloadedEntries(req);
    }

    const seenPaths = new Set<string>();
    const results = await Promise.all(
      exact.map(async (entry) => {
        seenPaths.add(entry.filePath.toLowerCase());
        const fileName = entry.filePath.split(/[\\/]/).pop() ?? entry.title;
        const fakeFile: LibFile = {
          path: entry.filePath,
          name: fileName.replace(/\.(mkv|mp4|m4v|webm|mov|ts|m3u8|avi)$/i, ""),
          size: entry.fileSize,
          subs: entry.subtitlePaths,
        };
        const audio =
          entry.audio === "sub" || entry.audio === "dub" || entry.audio === "dual"
            ? entry.audio
            : undefined;
        return buildLocalStreamCandidate(fakeFile, {
          providerId: "downloads",
          providerName: "Downloaded",
          quality: entry.quality,
          audio,
          signal,
          // Never block video startup on ffprobe.exe for indexed downloads: sidecars load
          // instantly here and embedded MKV/MP4 tracks are probed lazily after playback attaches.
          skipSubtitleProbe: true,
          localWebReady: Boolean(entry.webReady),
          ...(entry.videoCodec ? { localVideoCodec: entry.videoCodec } : {}),
        });
      }),
    );

    if (signal?.aborted || results.length > 0) return results;

    // Fallback scan for files manually placed in downloadsPath when not found in index.json.
    const root = s.downloadsPath;
    const files = await scanLibrary([root], false, { registerRoots: false }).catch(() => [] as LibFile[]);
    if (signal?.aborted) return results;

    for (const f of files) {
      if (seenPaths.has(f.path.toLowerCase())) continue;
      const hay = relativeToLibrary(f.path, [root]).split(/[\\/]/).slice(-3).join(" ");
      if (!titleMatches(hay, req)) continue;
      const ep = parseEpisode(f.name, f.path);
      if (req.episode != null && !isFilm(req.media)) {
        if (!episodeMatches(ep, req)) continue;
      } else {
        if (ep.episode != null) continue;
      }
      const audio = req.audio ? audioOf(hay) : undefined;
      if (req.audio && audio && audio !== "dual" && audio !== req.audio) continue;

      seenPaths.add(f.path.toLowerCase());
      results.push(
        await buildLocalStreamCandidate(f, {
          providerId: "downloads",
          providerName: "Downloaded",
          audio,
          signal,
        }),
      );
    }

    return results;
  },
};
