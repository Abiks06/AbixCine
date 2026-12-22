import { useMemo } from "react";
import { useDismissed, useTasteSeeds } from "../lib/dismissed";
import { useContinueWatching } from "../lib/progress";
import { buildRecommendationRows, type RecommendationRow } from "../lib/recommend";
import type { Lane } from "../lib/taste";
import type { Media } from "../lib/types";
import { useRecommendations } from "../lib/useRecommendations";
import { Row } from "./Row";

/** Personal recommendation rows ("Because you watched…", "More from…"), poster cards. */
export function RecRows({ rows, kindless }: { rows: RecommendationRow[]; kindless?: boolean }) {
  return (
    <>
      {rows.map((row) => (
        <Row key={row.id} eyebrow={row.eyebrow} title={row.title} accentWord={row.accentWord} variant="poster" frames kindless={kindless} items={row.items} />
      ))}
    </>
  );
}

/** Up to four personal rows for one lane (the Films, Series and Anime pages). */
export function useLaneRows(lane: Lane, extras: boolean, gemsFallback: readonly (Media[] | undefined)[]): RecommendationRow[] {
  const rec = useRecommendations(lane, extras);
  const { keys: dismissed, records } = useDismissed();
  const seedGenres = useTasteSeeds();
  const cont = useContinueWatching();
  const dismissedGenres = useMemo(() => records.flatMap((r) => r.genres), [records]);
  return useMemo(
    () =>
      buildRecommendationRows({
        progress: rec.progress,
        watchlist: rec.watchlist,
        lens: lane,
        seedDetails: rec.seedDetails,
        personPools: rec.personPools,
        discoverPools: rec.discoverPools,
        collection: rec.collection,
        gemsFallback: gemsFallback.flatMap((xs) => xs ?? []),
        dismissed,
        dismissedGenres,
        seedGenres,
        signals: rec.signals,
        excludeKeys: new Set(cont.map((c) => c.media.key)),
        maxRows: 4,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rec.progress, rec.watchlist, rec.signals, lane, rec.seedDetails, rec.personPools, rec.discoverPools, rec.collection, ...gemsFallback, dismissed, dismissedGenres, seedGenres, cont],
  );
}
