import { useMemo } from "react";
import { loadHotAnime, peekHotAnime } from "./anilist";
import { mergeHot, type HotEntry } from "./hot";
import { hasTmdb, loadHotTmdb, peekHotTmdb } from "./tmdb";
import { useAsync } from "./useAsync";

/** What's hot this week across films, series and anime, for a search page nobody has typed in yet. */
export function useHotPicks(limit = 12): HotEntry[] {
  const tmdb = hasTmdb();
  const hot = useAsync(
    async () => {
      const [films, shows, anime] = await Promise.all([
        tmdb ? loadHotTmdb("movie").catch(() => [] as HotEntry[]) : [],
        tmdb ? loadHotTmdb("tv").catch(() => [] as HotEntry[]) : [],
        loadHotAnime().catch(() => [] as HotEntry[]),
      ]);
      return [films, shows, anime];
    },
    [tmdb],
    { keepPrevious: true, initialData: [tmdb ? peekHotTmdb("movie") ?? [] : [], tmdb ? peekHotTmdb("tv") ?? [] : [], peekHotAnime() ?? []] },
  );
  return useMemo(() => mergeHot(hot.data ?? [], limit), [hot.data, limit]);
}
