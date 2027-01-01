import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { NavigationType, useNavigationType } from "react-router-dom";
import { useAuth } from "../lib/account";
import { Names, type TitleRow } from "../lib/homeRows";
import { reasonsFor } from "../lib/moreRows";
import { savedProvider } from "../lib/provider";
import { buildTasteProfile, tasteFit } from "../lib/recommend";
import { regionName, userRegion } from "../lib/region";
import { hasTmdb, loadWatchProviders } from "../lib/tmdb";
import type { Media, MediaDetail } from "../lib/types";
import { useAsync } from "../lib/useAsync";
import type { useHomeRows } from "../lib/useHome";
import { type MoreInput, MoreRows, shownAs, stillGood } from "./more";
import { catalogues } from "./moreFrom";

/** One for as long as the app runs: coming back to Home finds its rows as they were. */
const store = new MoreRows(catalogues);

/**
 * The rows under Home's own, for this viewer. `more` while others can still come; `reach` says how
 * many are left below the one they are on.
 */
export function useMoreRows({ rows: top, viewer, ready }: ReturnType<typeof useHomeRows>, online: boolean) {
  const back = useNavigationType() === NavigationType.Pop;
  const { user } = useAuth();
  const { progress, watchlist, signals, seedDetails, tasteSeeds, dismissedGenres, taste, seen, held } = viewer;
  // What they did, not how far into an episode they are. Read once, before the first picture.
  useState(() =>
    store.visit(
      user?.id,
      JSON.stringify([
        hasTmdb(),
        progress.map((p) => `${p.media.key}${p.finished || p.caughtUp ? "." : ""}`).sort(),
        watchlist.map((w) => w.media.key),
        signals.loved.map((l) => l.media.key),
        signals.disliked.map((m) => m.key),
        tasteSeeds,
      ]),
      back,
    ),
  );
  const state = useSyncExternalStore(store.subscribe, store.get);
  const tmdb = hasTmdb();
  const services = useAsync(() => (ready && tmdb ? loadWatchProviders("movie").catch(() => []) : Promise.resolve([])), [ready, tmdb], { keepPrevious: true }).data;

  const used = useMemo(() => new Set(top.flatMap((r) => r.reason ?? [])), [top]);
  const taken = useMemo(() => {
    const on = new Names();
    for (const r of top) for (const it of r.items) on.add(it.media);
    return (m: Media) => on.has(m) || seen(m);
  }, [top, seen]);
  const input = useMemo((): MoreInput => {
    const country = userRegion();
    return {
      plan: (found) => {
        const byKey = new Map<string, MediaDetail>([...found, ...seedDetails].map((d) => [d.key, d]));
        const details = [...byKey.values()];
        const profile = buildTasteProfile(progress, watchlist, details, new Map(byKey), { seedGenres: tasteSeeds, dismissedGenres, signals });
        const reasons = reasonsFor({ progress, watchlist, signals, profile, details, taste, tmdb, services, service: savedProvider(), country: { code: country, name: regionName(country) } });
        return { reasons, fit: tasteFit(profile) };
      },
      above: shownAs(top),
      used,
      taken,
      taste,
      held,
      online,
    };
  }, [top, used, taken, progress, watchlist, signals, seedDetails, tasteSeeds, dismissedGenres, taste, held, online, tmdb, services]);
  useEffect(() => {
    if (ready) store.update(input);
  }, [ready, input]);

  // Only the row that is new has to be gone through again.
  const gone = useMemo(() => new Map<TitleRow, TitleRow[]>(), [taken, used]); // eslint-disable-line react-hooks/exhaustive-deps
  const rows = useMemo(
    () =>
      state.rows.flatMap((row) => {
        const known = gone.get(row) ?? (used.has(row.id) ? [] : stillGood([row], taken));
        gone.set(row, known);
        return known;
      }),
    [state.rows, gone, used, taken],
  );
  const reach = useCallback((left: number) => store.reach(left), []);
  return { rows, more: state.more, reach };
}
