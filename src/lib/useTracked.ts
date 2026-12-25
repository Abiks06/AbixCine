import { useMemo } from "react";
import { getTrackingState, useAiringRadar, type TrackingState } from "./airing";
import { useAllProgress, type ProgressEntry } from "./progress";
import type { Lane } from "./taste";
import { isFilm, type Media } from "./types";
import { useWatchlist } from "./watchlist";

export interface TrackedShow {
  media: Media;
  entry?: ProgressEntry;
  state: TrackingState;
}

/** The shows someone follows (watching, caught up or in My List) that have a new episode or one on its way, soonest first. */
export function useTrackedShows(lens: "all" | Lane = "all"): { shows: TrackedShow[]; nowMs: number } {
  const progress = useAllProgress();
  const watchlist = useWatchlist();

  const trackedEntries = useMemo(() => {
    const byKey = new Map<string, { media: Media; entry?: ProgressEntry }>();
    for (const p of progress) {
      if (p.finished || isFilm(p.media)) continue;
      if (lens === "anime" && p.media.kind !== "anime") continue;
      if (lens === "series" && p.media.kind !== "tv") continue;
      if (lens === "film") continue;
      byKey.set(p.media.key, { media: p.media, entry: p });
    }
    for (const w of watchlist) {
      if (isFilm(w.media)) continue;
      if (lens === "anime" && w.media.kind !== "anime") continue;
      if (lens === "series" && w.media.kind !== "tv") continue;
      if (lens === "film") continue;
      if (!byKey.has(w.media.key)) byKey.set(w.media.key, { media: w.media });
    }
    return [...byKey.values()];
  }, [progress, watchlist, lens]);

  const trackedMedia = useMemo(() => trackedEntries.map((t) => t.media), [trackedEntries]);
  const { airingMap, nowMs } = useAiringRadar(trackedMedia);

  const shows = useMemo(
    () =>
      trackedEntries
        .map(({ media, entry }) => {
          const state = getTrackingState(media, entry, airingMap[media.key], nowMs);
          if (state.kind !== "new-episode" && state.kind !== "caught-up" && !state.nextAiring) return null;
          if (state.kind === "completed") return null;
          const sortTime = state.kind === "new-episode" ? 0 : (state.nextAiring?.at ?? Number.MAX_SAFE_INTEGER);
          return { media, entry, state, sortTime };
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x))
        .sort((a, b) => a.sortTime - b.sortTime),
    [trackedEntries, airingMap, nowMs],
  );
  return { shows, nowMs };
}
