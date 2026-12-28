import { useSyncExternalStore } from "react";
import { acquireSession } from "../sources/session";
import { startDownload } from "./downloads";
import { searchDownloadServers } from "./serverSearch";
import type { DownloadFormat, DownloadQualityPolicy } from "./settings";
import { toast } from "./toast";
import { reqKey, type MediaDetail, type PlaybackRequest } from "./types";

/** Searches under way, by title or episode. They belong to the app, not to the page they began on. */
const searches = new Map<string, () => void>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => void listeners.delete(cb);
};

/** Whether a server to download this from is being looked for. */
export function useFindingDownload(req: PlaybackRequest): boolean {
  return useSyncExternalStore(subscribe, () => searches.has(reqKey(req)));
}

export function stopFindingDownload(req: PlaybackRequest): void {
  searches.get(reqKey(req))?.();
}

/**
 * Find the best server for what was asked and download from it. It goes on when the viewer leaves
 * the page. Resolves false when there was nothing to download.
 */
export async function findAndDownload(
  req: PlaybackRequest,
  want: { quality: number; format: DownloadFormat; policy: DownloadQualityPolicy; detail?: MediaDetail; episodeTitle?: string },
): Promise<boolean> {
  const key = reqKey(req);
  if (searches.has(key)) return true;
  let off = false;
  const search = searchDownloadServers(acquireSession(req), want.quality);
  searches.set(key, () => {
    off = true;
    search.stop();
  });
  emit();
  try {
    const found = await search.done;
    if (!found || off) return true;
    if (!found.length) {
      toast(`No downloadable stream found for “${req.media.title}”`, { icon: "info" });
      return false;
    }
    await startDownload(req, found[0], want.detail, want.episodeTitle, {
      fallbacks: found.slice(1, 13),
      preferredQuality: want.quality,
      preferredFormat: want.format,
      qualityPolicy: want.policy,
      replaceExisting: true,
      cancelled: () => off,
    });
    return true;
  } finally {
    searches.delete(key);
    emit();
  }
}
