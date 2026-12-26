import { useCallback, useEffect, useMemo, useState } from "react";
import { useAuth } from "../lib/account";
import { ANIME_FEEDS, animeGenrePage, loadAnimeFeed, loadHotAnime, peekAnimeFeed, peekHotAnime } from "../lib/anilist";
import { useDismissed, useTasteSeeds } from "../lib/dismissed";
import { groupDownloadedTitles, useDownloadedItems } from "../lib/downloads";
import { useFreshness } from "../lib/fresh";
import { GENRES, sameGenre, theirsFirst } from "../lib/genre";
import { offlineRows, type TitleRow } from "../lib/homeRows";
import type { HotEntry } from "../lib/hot";
import { useOnlineStatus } from "../lib/online";
import { useContinueWatching } from "../lib/progress";
import { savedProvider, saveProvider } from "../lib/provider";
import { buildRecommendationRows, buildTasteProfile, watchedFilter } from "../lib/recommend";
import { regionName, userRegion } from "../lib/region";
import { useSettings } from "../lib/settings";
import { laneOf, type Lane } from "../lib/taste";
import { FEEDS, genrePage, type GenreSort, hasTmdb, loadFeed, loadHotTmdb, loadWatchProviders, localTitles, peekFeed, peekHotTmdb, peekWatchProviders, providerTitles, tmdbGenreId, tmdbGenreName, type WatchProvider } from "../lib/tmdb";
import { toast } from "../lib/toast";
import type { Media } from "../lib/types";
import { useAsync, useProgressiveFeeds } from "../lib/useAsync";
import { useRecommendations } from "../lib/useRecommendations";
import { buildGenreRows, buildSectionRows, GENRE_ROWS } from "./sections";

const NONE: Media[] = [];
/** Until they have a favourite. */
const FIRST_GENRE: Record<Lane, string> = { film: "Sci-Fi", series: "Drama", anime: "Action" };
const kindOf = (lane: Lane) => (lane === "film" ? "movie" : "tv");

/** The one spelling a genre goes by in this section. Undefined when it has no such genre. */
export const genreIn = (lane: Lane, name: string | null): string | undefined =>
  !name ? undefined : lane === "anime" ? GENRES.anime.find((g) => g.toLowerCase() === name.toLowerCase()) : tmdbGenreName(name, kindOf(lane));

/** One page of a section, or of one genre in it, in any order. */
export function pageOf(lane: Lane, genre: string | undefined, sort: GenreSort, page: number): Promise<Media[]> {
  if (lane === "anime") return animeGenrePage(genre, sort, page);
  const kind = kindOf(lane);
  return genrePage(kind, genre ? tmdbGenreId(genre, kind) : undefined, sort, page);
}

/** The titles that open the section, straight from the catalogue. */
function useLists(lane: Lane, on: boolean) {
  const s = useSettings();
  const auth = useAuth();
  const fresh = useFreshness();
  const deps = [lane, on, s.tmdbKey, auth.tmdbProxy, fresh];
  const sources = useMemo(
    () =>
      lane === "anime"
        ? [ANIME_FEEDS[1], ANIME_FEEDS[3], ANIME_FEEDS[2]].map((f) => ({ load: () => loadAnimeFeed(f), peek: () => peekAnimeFeed(f) }))
        : [FEEDS[kindOf(lane)][0], FEEDS[kindOf(lane)][2]].map((f) => ({ load: () => loadFeed(f), peek: () => peekFeed(f) })),
    [lane],
  );
  const feeds = useProgressiveFeeds(on ? sources.map((x) => x.load) : [], deps, { keepPrevious: true, initialItems: on ? sources.map((x) => x.peek()) : [] });
  const hot = useAsync(async (): Promise<HotEntry[] | undefined> => (!on ? undefined : lane === "anime" ? loadHotAnime() : loadHotTmdb(kindOf(lane))), deps, {
    keepPrevious: true,
    initialData: on ? (lane === "anime" ? peekHotAnime() : peekHotTmdb(kindOf(lane))) : undefined,
  });
  const { reload: again } = feeds;
  const { reload: againHot } = hot;
  const reload = useCallback(() => (again(), againHot()), [again, againHot]);
  return { airing: feeds.items[0], top: feeds.items[1], popular: feeds.items[2], hot: hot.data, loading: feeds.loading || hot.loading, ready: !feeds.loading && (hot.data !== undefined || !hot.loading), failed: Boolean(hot.error) || feeds.items.some((x) => !x), reload };
}

/** What is popular on the streaming service they chose, or the first one sold where they live. */
function useService(lane: Lane, on: boolean) {
  const kind = kindOf(lane);
  const [picked, setPicked] = useState(savedProvider);
  // A service can have nothing in this section: it is left out, and the next one takes its place.
  const [empty, setEmpty] = useState<ReadonlySet<number>>(new Set());
  const providers = useAsync(async (): Promise<WatchProvider[] | undefined> => (on ? loadWatchProviders(kind) : undefined), [on, kind], { keepPrevious: true, initialData: on ? peekWatchProviders(kind) : undefined });
  const list = useMemo(() => (providers.data ?? []).filter((p) => !empty.has(p.id)), [providers.data, empty]);
  const active = on ? list.find((p) => p.id === picked) ?? list[0] : undefined;
  const titles = useAsync(async () => (active ? { id: active.id, items: await providerTitles(kind, active.id) } : undefined), [kind, active?.id], { keepPrevious: true });
  const got = titles.data;
  const failed = Boolean(titles.error);
  useEffect(() => {
    if (!active || (!failed && (got?.id !== active.id || got.items.length))) return;
    if (active.id === picked && list.length > 1) toast(`Couldn't find anything on ${active.name}`, { icon: "info" });
    setEmpty((s) => new Set(s).add(active.id));
  }, [active, got, failed]); // eslint-disable-line react-hooks/exhaustive-deps

  return useMemo(() => {
    if (!active || !got?.items.length) return undefined;
    return {
      id: got.id,
      name: active.name,
      items: got.items,
      pick: {
        label: "Streaming service",
        choices: list.map((p) => ({ id: String(p.id), label: p.name, on: p.id === active.id })),
        onPick: (id: string) => {
          setPicked(Number(id));
          saveProvider(Number(id));
        },
      },
    };
  }, [active, got, list]);
}

/** Everything one section shows: its rows, or with a genre that genre's rows. */
export function useSection(lane: Lane, genre: string | undefined) {
  const online = useOnlineStatus();
  const catalog = lane === "anime" || hasTmdb();
  const on = online && catalog;
  const whole = on && !genre;
  const tmdb = whole && lane !== "anime";

  const lists = useLists(lane, whole);
  const service = useService(lane, tmdb);
  const region = userRegion();
  const local = useAsync(() => (tmdb && region !== "US" ? localTitles(kindOf(lane)) : Promise.resolve(NONE)), [tmdb, lane, region], { keepPrevious: true });
  const byGenre = useProgressiveFeeds(
    on && genre ? (["featured", "year", "rating"] as const).map((sort) => () => pageOf(lane, genre, sort, 1)) : [],
    [on, lane, genre],
  );

  const rec = useRecommendations(lane, whole);
  const { keys: turnedAway, records } = useDismissed();
  const seedGenres = useTasteSeeds();
  const cont = useContinueWatching();
  const { progress, watchlist, signals, seedDetails, personPools, discoverPools, collection } = rec;
  const dismissedGenres = useMemo(() => records.flatMap((r) => r.genres), [records]);
  const liked = useMemo(
    () => buildTasteProfile(progress, watchlist, seedDetails, new Map(seedDetails.map((d) => [d.key, d])), { seedGenres, dismissedGenres, signals }).topGenres.slice(0, 3),
    [progress, watchlist, seedDetails, seedGenres, dismissedGenres, signals],
  );
  const genres = useMemo(() => theirsFirst(GENRES[lane], liked), [lane, liked]);
  const favourite = GENRES[lane].find((g) => liked[0] && sameGenre(g, liked[0])) ?? FIRST_GENRE[lane];
  const own = useAsync(async () => (whole ? { name: favourite, items: await pageOf(lane, favourite, "featured", 1) } : undefined), [whole, lane, favourite], { keepPrevious: true });

  const downloaded = useDownloadedItems();
  const onDisk = useMemo(() => groupDownloadedTitles(downloaded).filter((g) => laneOf(g.media) === lane), [downloaded, lane]);

  const rows = useMemo((): TitleRow[] => {
    if (!online) return offlineRows({ going: cont, onDisk });
    if (genre) return buildGenreRows(Object.fromEntries(GENRE_ROWS.map((id, i) => [id, byGenre.items[i]])), turnedAway);
    const watched = watchedFilter(progress, signals);
    const going = new Set(cont.map((c) => c.media.key));
    return buildSectionRows({
      lane,
      hot: lists.hot,
      airing: lists.airing,
      popular: lists.popular,
      top: lists.top,
      service,
      genre: own.data,
      local: local.data && { country: regionName(region), items: local.data },
      turnedAway,
      seen: (m) => going.has(m.key) || watched(m),
      personal: (skip) =>
        buildRecommendationRows({
          progress, watchlist, lens: lane, seedDetails, personPools, discoverPools, collection, dismissedGenres, seedGenres, signals, skip,
          dismissed: turnedAway,
          excludeKeys: going,
          gemsFallback: [...(lists.top ?? []), ...(lists.hot ?? []).map((h) => h.media)],
          only: { because: 2, director: 1, studio: 1, actor: 1, theme: 1, collection: 1, gems: 1 },
          maxRows: 5,
        }),
    });
  }, [online, cont, onDisk, genre, byGenre.items, turnedAway, progress, signals, lane, lists.hot, lists.airing, lists.popular, lists.top, service, own.data, local.data, region, watchlist, seedDetails, personPools, discoverPools, collection, dismissedGenres, seedGenres]);

  const loading = on && (genre ? byGenre.loading : lists.loading);
  const failed = genre ? byGenre.items.some((x) => !x) : lists.failed;
  // For one draw after another genre is chosen, the lists are still those of the one before.
  const [asked, setAsked] = useState(genre);
  useEffect(() => setAsked(genre), [genre]);
  const ready = !on || (asked === genre && (genre ? !byGenre.loading : lists.ready && !rec.loading));
  return { rows, loading, ready, failed, online, catalog, genres, reload: genre ? byGenre.reload : lists.reload };
}
