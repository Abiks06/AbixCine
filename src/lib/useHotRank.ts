import { useMemo } from "react";
import { loadHotAnime, peekHotAnime } from "./anilist";
import type { HotEntry } from "./hot";
import { hasTmdb, loadHotTmdb, peekHotTmdb } from "./tmdb";
import type { Media } from "./types";
import { useAsync } from "./useAsync";

export interface HotRank {
  rank: number;
  /** "#3 in Films this week" */
  label: string;
}

/** Where a title stands in the hot chart for its lane, as a pure lookup. Top 10 only. */
export function findHotRank(m: Pick<Media, "key" | "kind" | "tmdbId" | "anilistId">, chart: readonly HotEntry[] | undefined, laneLabel: string): HotRank | null {
  const idx = (chart ?? []).slice(0, 10).findIndex(
    (e) =>
      e.media.key === m.key ||
      (m.anilistId != null && e.media.anilistId === m.anilistId) ||
      (m.tmdbId != null && e.media.tmdbId === m.tmdbId && e.media.kind === m.kind),
  );
  return idx < 0 ? null : { rank: idx + 1, label: `#${idx + 1} in ${laneLabel} this week` };
}

/**
 * The title's place in "Hot right now", read from the cached charts (loaded once per 30 minutes
 * for the title's own lane), or null when it isn't in the top 10.
 */
export function useHotRank(m: Pick<Media, "key" | "kind" | "tmdbId" | "anilistId"> | null | undefined): HotRank | null {
  const lane = !m ? null : m.key.startsWith("anilist:") ? "anime" : m.kind === "movie" ? "movie" : m.key.startsWith("tmdb:tv:") ? "tv" : null;
  const chart = useAsync(
    (): Promise<HotEntry[]> =>
      lane === "anime" ? loadHotAnime().catch(() => []) : lane && hasTmdb() ? loadHotTmdb(lane).catch(() => []) : Promise.resolve([]),
    [lane],
    { keepPrevious: true, initialData: lane === "anime" ? peekHotAnime() : lane ? peekHotTmdb(lane) : undefined },
  );
  return useMemo(
    () => (m && lane ? findHotRank(m, chart.data, lane === "anime" ? "Anime" : lane === "movie" ? "Films" : "Series") : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [m?.key, m?.tmdbId, m?.anilistId, lane, chart.data],
  );
}
