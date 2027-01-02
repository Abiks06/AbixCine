import { useMemo } from "react";
import { useAuth } from "./account";
import { ANIME_FEEDS, loadAnimeFeed, loadHotAnime, peekAnimeFeed, peekHotAnime } from "./anilist";
import { useDismissed, useTasteSeeds } from "./dismissed";
import { groupDownloadedTitles, useDownloadedItems } from "./downloads";
import { useFreshness } from "./fresh";
import { buildHomeRows, offlineRows, rowsWithoutInternet } from "./homeRows";
import { mergeHot, type HotEntry } from "./hot";
import { useOnlineStatus } from "./online";
import { useContinueWatching } from "./progress";
import { buildRecommendationRows, buildRecommendations, buildTasteProfile, tasteFit, watchedFilter, type RecommendMode } from "./recommend";
import { useSettings } from "./settings";
import { laneOf, useTaste, type Lane } from "./taste";
import { isUnreleasedMedia } from "./normalizer";
import { FEEDS, hasTmdb, loadFeed, loadHotTmdb, peekFeed, peekHotTmdb } from "./tmdb";
import type { Media } from "./types";
import { useAsync, useProgressiveFeeds } from "./useAsync";
import { useRecommendations } from "./useRecommendations";
import { useTrackedShows } from "./useTracked";

/**
 * Every title Home can show and what is known of the viewer's taste: one source for both looks, so a
 * change to what is fetched or recommended reaches both. `later` lets the lookups run that only the
 * lower rows need.
 */
export function useHomeTitles(lens: "all" | Lane, later: boolean) {
  const s = useSettings();
  const auth = useAuth();
  const fresh = useFreshness();
  const { keys: dismissedKeys, records: dismissedRecords } = useDismissed();
  const tasteSeeds = useTasteSeeds();

  const homeFeedsList = FEEDS.home;
  const feeds = useProgressiveFeeds(
    homeFeedsList.map((f, i) => () => loadFeed(f, i).catch(() => [] as Media[])),
    [s.tmdbKey, auth.tmdbProxy, fresh],
    {
      keepPrevious: true,
      initialItems: homeFeedsList.map((f) => peekFeed(f)),
    },
  );
  const anime = useAsync(() => loadAnimeFeed(ANIME_FEEDS[1], 1), [fresh], {
    keepPrevious: true,
    initialData: peekAnimeFeed(ANIME_FEEDS[1]),
  });
  // "Hot right now" charts: trending today and this week, weighted toward what's new (lib/hot.ts).
  const hotFilm = useAsync(() => loadHotTmdb("movie").catch(() => [] as HotEntry[]), [s.tmdbKey, auth.tmdbProxy, fresh], {
    keepPrevious: true,
    initialData: peekHotTmdb("movie"),
  });
  const hotSeries = useAsync(() => loadHotTmdb("tv").catch(() => [] as HotEntry[]), [s.tmdbKey, auth.tmdbProxy, fresh], {
    keepPrevious: true,
    initialData: peekHotTmdb("tv"),
  });
  const hotAnime = useAsync(() => loadHotAnime().catch(() => [] as HotEntry[]), [fresh], {
    keepPrevious: true,
    initialData: peekHotAnime(),
  });
  const hotFilms = useMemo(() => hotFilm.data?.map((e) => e.media), [hotFilm.data]);
  const hotShows = useMemo(() => hotSeries.data?.map((e) => e.media), [hotSeries.data]);
  const animeTrending = useMemo(() => ({ data: hotAnime.data?.map((e) => e.media), loading: hotAnime.loading }), [hotAnime.data, hotAnime.loading]);
  const animeTop = useAsync(() => loadAnimeFeed(ANIME_FEEDS[3], 3), [fresh], {
    keepPrevious: true,
    initialData: peekAnimeFeed(ANIME_FEEDS[3]),
  });
  const cont = useContinueWatching();
  const taste = useTaste();
  const rec = useRecommendations(lens, later);
  const dismissedGenres = useMemo(() => dismissedRecords.flatMap((r) => r.genres), [dismissedRecords]);

  return {
    lens,
    /** The TMDB lists by place in `FEEDS.home`, and which of them have answered. */
    feeds,
    anime,
    animeTop,
    animeTrending,
    hotFilm,
    hotSeries,
    hotAnime,
    hotFilms,
    hotShows,
    cont,
    taste,
    rec,
    dismissedKeys,
    dismissedGenres,
    tasteSeeds,
  };
}

export type HomeTitles = ReturnType<typeof useHomeTitles>;

/** The best few titles for this viewer, each with its reason. */
export function useHomePicks(t: HomeTitles, opts: { mode: RecommendMode; seedKey?: string; shuffleOffset?: number; limit: number }) {
  const { lens, rec, hotFilms, hotShows, anime, animeTop, animeTrending, dismissedKeys, dismissedGenres, tasteSeeds } = t;
  const { progress, watchlist, signals, seedRelated, seedDetails, eagerPersonPools } = rec;
  const { mode, seedKey, shuffleOffset, limit } = opts;
  const d = t.feeds.items;
  return useMemo(
    () =>
      buildRecommendations({
        progress,
        watchlist,
        seedRelated,
        catalogPools: [
          { label: "fresh", items: [...(d[4] ?? []), ...(d[5] ?? [])] },
          { label: "popular", items: [...(d[0] ?? []), ...(d[1] ?? []), ...(d[2] ?? [])] },
          { label: "acclaimed", items: [...(d[3] ?? []), ...(animeTop.data ?? [])] },
          { label: "popular", items: [...(hotFilms ?? []), ...(hotShows ?? [])] },
          { label: "airing", items: [...(anime.data ?? []), ...(animeTrending.data ?? [])] },
        ],
        lens,
        mode,
        dismissed: dismissedKeys,
        dismissedGenres,
        seedGenres: tasteSeeds,
        seedKey,
        shuffleOffset,
        limit,
        seedDetails,
        personPools: eagerPersonPools,
        signals,
      }),
    [progress, watchlist, signals, seedRelated, seedDetails, eagerPersonPools, d, hotFilms, hotShows, anime.data, animeTrending.data, animeTop.data, lens, mode, dismissedKeys, dismissedGenres, tasteSeeds, seedKey, shuffleOffset, limit],
  );
}

type RowOptions = Pick<Parameters<typeof buildRecommendationRows>[0], "excludeKeys" | "skip" | "maxRows" | "only">;

/** The rows made from their history ("Because you watched…"), given what the page already shows. */
export function usePersonalRows(t: HomeTitles) {
  const { lens, rec, hotFilms, hotShows, animeTop, dismissedKeys, dismissedGenres, tasteSeeds } = t;
  const { progress, watchlist, signals, seedDetails, personPools, discoverPools, collection } = rec;
  const d = t.feeds.items;
  return useMemo(
    () => (opts: RowOptions) =>
      buildRecommendationRows({
        progress,
        watchlist,
        lens,
        seedDetails,
        personPools,
        discoverPools,
        collection,
        gemsFallback: [...(d[3] ?? []), ...(hotFilms ?? []), ...(hotShows ?? []), ...(animeTop.data ?? [])],
        dismissed: dismissedKeys,
        dismissedGenres,
        seedGenres: tasteSeeds,
        signals,
        ...opts,
      }),
    [progress, watchlist, signals, lens, seedDetails, personPools, discoverPools, collection, d, hotFilms, hotShows, animeTop.data, dismissedKeys, dismissedGenres, tasteSeeds],
  );
}

const DAY = 86_400_000;
/** Worth a place on the wall: it can be watched, and there is something to see. */
export const showable = (m: Media) => Boolean(m.backdrop || m.poster) && !isUnreleasedMedia(m);

/**
 * The rows of the new Home (see `buildHomeRows`). `loading` while there is nothing to show yet. `all`
 * is every title loaded to make them, the ones closest to the viewer first, for "See all". `ready`
 * once what the top rows are made from has answered. `viewer` is what the rows further down are made
 * from (home/useMore.ts).
 */
export function useHomeRows() {
  const online = useOnlineStatus();
  // One row is on screen at a time, so every row has to be ready before it is reached.
  const t = useHomeTitles("all", online);
  const { hasSignals, picks } = useHomePicks(t, { mode: "for-you", limit: 12 });
  const personalRows = usePersonalRows(t);
  const { shows } = useTrackedShows();
  const downloaded = useDownloadedItems();
  const onDisk = useMemo(() => groupDownloadedTitles(downloaded), [downloaded]);
  const { feeds, anime, animeTop, hotFilm, hotSeries, hotAnime, cont, taste, rec, dismissedKeys, dismissedGenres, tasteSeeds } = t;
  const { progress, watchlist, signals, seedDetails } = rec;
  const d = feeds.items;

  const seen = useMemo(() => {
    const watched = watchedFilter(progress, signals);
    return (m: Media) => dismissedKeys.has(m.key) || watched(m);
  }, [progress, signals, dismissedKeys]);

  const rows = useMemo(() => {
    const profile = buildTasteProfile(progress, watchlist, seedDetails, new Map(seedDetails.map((x) => [x.key, x])), { seedGenres: tasteSeeds, dismissedGenres, signals });
    const fit = tasteFit(profile);
    // What people are watching leads, and taste moves things up from there.
    const forThem = (xs: readonly Media[] | undefined) =>
      (xs ?? []).map((m, i) => ({ m, s: fit(m) - i * 0.04 })).sort((a, b) => b.s - a.s).map((x) => x.m);
    const lately = (m: Media) => Boolean(m.releaseDate) && Date.now() - Date.parse(m.releaseDate!) <= 60 * DAY;
    const newFilms = d[4] ?? [];
    const newShows = [...(d[5] ?? []), ...(anime.data ?? []).filter(lately)];
    const known = buildHomeRows({
      offline: false,
      newcomer: !hasSignals,
      taste,
      going: cont,
      picks,
      fresh: {
        film: forThem(newFilms.filter((m) => laneOf(m) === "film")),
        series: forThem(newShows.filter((m) => laneOf(m) === "series")),
        anime: forThem(newShows.filter((m) => laneOf(m) === "anime")),
      },
      episodes: shows
        .filter((x) => x.state.kind === "new-episode")
        .map((x) => ({ media: x.media, entry: x.entry, play: x.state.nextPlay, note: x.state.detail })),
      hot: mergeHot([hotFilm.data, hotSeries.data, hotAnime.data], 40),
      personal: (taken) => personalRows({ skip: taken, maxRows: 3, only: { because: 1, director: 1, studio: 1, gems: 1 } }),
      saved: watchlist,
      seen,
      onDisk,
    });
    return online ? known : rowsWithoutInternet(offlineRows({ going: cont, onDisk }), known);
  }, [online, hasSignals, picks, personalRows, shows, onDisk, d, anime.data, hotFilm.data, hotSeries.data, hotAnime.data, cont, taste, progress, watchlist, signals, seedDetails, seen, dismissedGenres, tasteSeeds]);

  const all = useMemo(() => {
    const own = rows.flatMap((r) => r.items.map((it) => it.media));
    if (!online) return own;
    const lists = [
      watchlist.map((w) => w.media),
      ...rec.seedRelated.map((p) => p.items),
      ...[...rec.personPools, ...rec.discoverPools].map((p) => p.items),
      mergeHot([hotFilm.data, hotSeries.data, hotAnime.data], 60).map((h) => h.media),
      ...d.map((list) => list ?? []),
      anime.data ?? [],
      animeTop.data ?? [],
    ];
    return own.concat(...lists.map((list) => list.filter(showable)));
  }, [rows, online, watchlist, rec.seedRelated, rec.personPools, rec.discoverPools, hotFilm.data, hotSeries.data, hotAnime.data, d, anime.data, animeTop.data]);

  const waiting = (hasTmdb() && feeds.settled.some((done) => !done)) || (hotAnime.loading && !hotAnime.data);
  const ready = !online || (feeds.settled.every(Boolean) && [anime, animeTop, hotFilm, hotSeries, hotAnime].every((x) => x.data !== undefined || !x.loading) && rec.picksReady);
  const viewer = useMemo(
    () => ({
      progress, watchlist, signals, seedDetails, tasteSeeds, dismissedGenres, taste, seen,
      /** The lists loaded for these rows, which hold more than is shown of them. */
      held: {
        popularFilms: d[1], popularSeries: d[2], topFilms: d[3], newFilms: d[4], newSeries: d[5],
        season: anime.data, topAnime: animeTop.data,
        hotFilms: hotFilm.data?.map((h) => h.media), hotSeries: hotSeries.data?.map((h) => h.media), hotAnime: hotAnime.data?.map((h) => h.media),
      },
    }),
    [progress, watchlist, signals, seedDetails, tasteSeeds, dismissedGenres, taste, seen, d, anime.data, animeTop.data, hotFilm.data, hotSeries.data, hotAnime.data],
  );
  return { rows, all, turnedAway: dismissedKeys as ReadonlySet<string>, viewer, loading: online && !rows.length && waiting, ready };
}
