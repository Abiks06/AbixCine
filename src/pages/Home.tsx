import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ActiveReel } from "../components/ActiveReel";
import { AiringStrip } from "../components/AiringStrip";
import { ChartLedger, type ChartTab } from "../components/ChartLedger";
import { DownloadsVault } from "../components/DownloadsVault";
import { DriveSection } from "../components/Drive";
import { FitsTonight } from "../components/FitsTonight";
import { Hero } from "../components/Hero";
import { HomeWelcome, type HomeLens } from "../components/HomeWelcome";
import { Icon } from "../components/Icon";
import { NextWatchDeck } from "../components/NextWatchDeck";
import { RecRows } from "../components/RecRows";
import { GenreShelf, LocalShelf, ProviderShelf } from "../components/DiscoverShelves";
import { Row } from "../components/Row";
import { useAuth } from "../lib/account";
import { ANIME_FEEDS, loadAnimeFeed, loadHotAnime, peekAnimeFeed, peekHotAnime } from "../lib/anilist";
import { dismissRecommendation, undismissRecommendation, useDismissed, useTasteSeeds } from "../lib/dismissed";
import { useHasDownloadedItems } from "../lib/downloads";
import { useFreshness } from "../lib/fresh";
import { useOnlineStatus } from "../lib/online";
import { removeProgress, restoreProgress, useContinueWatching, type ProgressEntry } from "../lib/progress";
import { buildRecommendationRows, buildRecommendations, type RecommendMode } from "../lib/recommend";
import { laneOf, mixByTaste, useTaste, type Lane } from "../lib/taste";
import { toast } from "../lib/toast";
import { useSettings } from "../lib/settings";
import { hotTags, mergeHot, type HotEntry } from "../lib/hot";
import { FEEDS, hasTmdb, loadFeed, loadHotTmdb, peekFeed, peekHotTmdb } from "../lib/tmdb";
import { type Media } from "../lib/types";
import { useAsync, useProgressiveFeeds } from "../lib/useAsync";
import { useNearViewport, useRecommendations } from "../lib/useRecommendations";

function DeferredDrive({ limit }: { limit?: number }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (ready) return;
    const el = hostRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setReady(true);
          io.disconnect();
        }
      },
      { rootMargin: "500px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [ready]);
  if (ready) return <DriveSection limit={limit} />;
  return <div ref={hostRef} style={{ minHeight: 1 }} aria-hidden />;
}

export function Home() {
  const s = useSettings();
  const auth = useAuth();
  const isOnline = useOnlineStatus();
  const hasDownloads = useHasDownloadedItems();
  const fresh = useFreshness();
  const [lens, setLens] = useState<HomeLens>("all");
  const [recMode, setRecMode] = useState<RecommendMode>("for-you");
  const [selectedSeedKey, setSelectedSeedKey] = useState<string | undefined>(undefined);
  const [shuffleOffset, setShuffleOffset] = useState(0);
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
  // Rows below the Top 10 (and the lookups only they need) wait until they're scrolled near.
  const [laterRowsRef, laterRowsNear] = useNearViewport<HTMLDivElement>();
  const rec = useRecommendations(lens, laterRowsNear);
  const { progress: progressList, watchlist, seeds, seedRelated, seedDetails } = rec;

  const d = feeds.items;
  const catalog = hasTmdb();
  const rowLoading = (i: number) => catalog && !feeds.settled[i] && !d[i];
  const poolLoading = catalog && [1, 2, 3, 4].some((i) => !feeds.settled[i]) && ![1, 2, 3, 4].some((i) => d[i]?.length);

  const activeSeedKey =
    selectedSeedKey && seedRelated.some((sr) => sr.source.key === selectedSeedKey)
      ? selectedSeedKey
      : seedRelated[0]?.source.key;
  const activeSeedTitle = seedRelated.find((sr) => sr.source.key === activeSeedKey)?.source.title ?? seeds[0]?.title;

  const effectiveRecMode: RecommendMode =
    recMode === "queue" && watchlist.length === 0
      ? "for-you"
      : recMode === "because" && !seedRelated.length
        ? "for-you"
        : recMode;

  const dismissedGenres = useMemo(() => dismissedRecords.flatMap((r) => r.genres), [dismissedRecords]);

  const recs = useMemo(
    () =>
      buildRecommendations({
        progress: progressList,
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
        mode: effectiveRecMode,
        dismissed: dismissedKeys,
        dismissedGenres,
        seedGenres: tasteSeeds,
        seedKey: activeSeedKey,
        shuffleOffset,
        limit: 5,
        seedDetails,
        personPools: rec.eagerPersonPools,
      }),
    [progressList, watchlist, seedRelated, seedDetails, rec.eagerPersonPools, d, hotFilms, hotShows, anime.data, animeTrending.data, animeTop.data, lens, effectiveRecMode, dismissedKeys, dismissedGenres, tasteSeeds, activeSeedKey, shuffleOffset],
  );

  const pool = useMemo(() => {
    const raw = [
      ...watchlist.map((w) => w.media),
      ...recs.picks.map((p) => p.media),
      ...(d[4] ?? []).slice(0, 6),
      ...(d[1] ?? []).slice(0, 6),
      ...(d[2] ?? []).slice(0, 4),
      ...(d[3] ?? []).slice(0, 2),
      ...(anime.data ?? []).slice(0, 4),
    ];
    const seen = new Set<string>();
    return raw.filter((m) => {
      if (seen.has(m.key)) return false;
      seen.add(m.key);
      return lens === "all" || laneOf(m) === lens;
    });
  }, [watchlist, recs.picks, d, anime.data, lens]);

  const stage = useMemo(() => {
    const art = (xs: Media[] | undefined) => (xs ?? []).filter((m) => m.backdrop || m.poster);
    // The stage leads with what's hot this week; the trending and popular feeds fill in.
    const trending = art(d[0]);
    const dedupe = (xs: Media[]) => xs.filter((m, i) => xs.findIndex((x) => x.key === m.key) === i);
    const pools = {
      film: dedupe([...art(hotFilms), ...trending.filter((m) => m.kind === "movie"), ...art(d[1])]),
      series: dedupe([...art(hotShows), ...trending.filter((m) => m.kind === "tv"), ...art(d[2])]),
      anime: art(animeTrending.data),
    };
    if (lens !== "all") return pools[lens].slice(0, 6);
    return mixByTaste(pools, taste, 6);
  }, [hotFilms, hotShows, d[0], d[1], d[2], animeTrending.data, taste, lens]); // eslint-disable-line react-hooks/exhaustive-deps

  const catalogPending = catalog && !feeds.settled[0] && !d[0] && !d[1] && !d[2];
  const staging = stage.length === 0 && (catalogPending || (animeTrending.loading && !animeTrending.data));

  const chartTabs: ChartTab[] = useMemo(() => {
    const loading = (x: { data?: unknown[]; loading: boolean }) => x.loading && !x.data?.length;
    const all = mergeHot([hotFilm.data, hotSeries.data, hotAnime.data]);
    return [
      ...(catalog
        ? [
            { id: "all", label: "All", chart: "hot-all", items: all.map((e) => e.media), tags: hotTags(all), loading: loading(hotFilm) && loading(hotSeries) },
            { id: "film", label: "Films", chart: "hot-movie", items: hotFilms, tags: hotTags(hotFilm.data), loading: loading(hotFilm) },
            { id: "series", label: "Series", chart: "hot-tv", items: hotShows, tags: hotTags(hotSeries.data), loading: loading(hotSeries) },
          ]
        : []),
      { id: "anime", label: "Anime", chart: "hot-anime", items: animeTrending.data, tags: hotTags(hotAnime.data), loading: loading(hotAnime) },
    ];
  }, [catalog, hotFilm, hotSeries, hotAnime, hotFilms, hotShows, animeTrending.data]);

  const defaultChart = lens !== "all" ? lens : catalog ? "all" : "anime";

  // Discover shelves (genres, streaming services, your country) follow the lens.
  const genreLanes = useMemo<Lane[]>(
    () => (lens !== "all" ? (catalog || lens === "anime" ? [lens] : []) : catalog ? (["film", "series", "anime"] as Lane[]) : ["anime"]),
    [lens, catalog],
  );
  const providerKinds = useMemo<("movie" | "tv")[]>(
    () => (!catalog || lens === "anime" ? [] : lens === "film" ? ["movie"] : lens === "series" ? ["tv"] : ["movie", "tv"]),
    [lens, catalog],
  );
  const genrePool = useMemo(
    () => [...(hotFilms ?? []), ...(d[1] ?? []), ...(hotShows ?? []), ...(d[2] ?? []), ...(d[3] ?? []), ...(animeTrending.data ?? []), ...(anime.data ?? []), ...(animeTop.data ?? [])],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [hotFilms, hotShows, d[1], d[2], d[3], animeTrending.data, anime.data, animeTop.data],
  );
  const showLane = (l: Lane) => lens === "all" || lens === l;

  const filmPct = Math.round(taste.share.film * 100);
  const seriesPct = Math.round(taste.share.series * 100);
  const animePct = Math.max(0, 100 - filmPct - seriesPct);

  const recRows = useMemo(() => {
    const exclude = new Set([...recs.picks.map((p) => p.media.key), ...cont.map((c) => c.media.key)]);
    return buildRecommendationRows({
      progress: progressList,
      watchlist,
      lens,
      seedDetails,
      personPools: rec.personPools,
      discoverPools: rec.discoverPools,
      collection: rec.collection,
      gemsFallback: [...(d[3] ?? []), ...(hotFilms ?? []), ...(hotShows ?? []), ...(animeTop.data ?? [])],
      dismissed: dismissedKeys,
      dismissedGenres,
      seedGenres: tasteSeeds,
      excludeKeys: exclude,
      maxRows: 6,
    });
  }, [recs.picks, cont, progressList, watchlist, lens, seedDetails, rec.personPools, rec.discoverPools, rec.collection, d, hotFilms, hotShows, animeTop.data, dismissedKeys, dismissedGenres, tasteSeeds]);

  const handleRemoveReel = useCallback((p: ProgressEntry) => {
    const gone = removeProgress(p.media.key);
    if (gone) toast(`Removed “${p.media.title}” from Continue watching`, { icon: "x", action: { label: "Undo", run: () => restoreProgress(gone) } });
  }, []);

  const heroLabel = lens === "all" ? "Tonight" : lens === "film" ? "Films" : lens === "series" ? "Series" : "Anime";
  const recsLoading = (catalog ? rowLoading(1) && rowLoading(4) : anime.loading && !anime.data) && !recs.picks.length;

  return (
    <div className="page-flush">
      <Hero items={stage} label={heroLabel} loading={staging} />

      {/* Resuming is the most frequent task on Home, so the reel sits right under the hero
          (HCI: order by frequency); the lens header and discovery rows follow it. */}
      <div className="shelves pad home-reel">
        <ActiveReel items={cont} onRemove={handleRemoveReel} />
      </div>

      <HomeWelcome
        lens={lens}
        onLens={setLens}
        catalog={catalog}
        filmPct={filmPct}
        seriesPct={seriesPct}
        animePct={animePct}
        topGenres={recs.topGenres}
        hasSignals={recs.hasSignals}
        hasDownloads={hasDownloads}
      />

      <div className="shelves pad">
        {!isOnline && hasDownloads && <DownloadsVault compact limit={8} />}

        {!catalog && (
          <Link to="/settings#catalog" className="notice" viewTransition>
            <Icon name="info" />
            <span>Films and series need the AbixCine server or your own TMDB key. Anime works either way. Open Settings to connect.</span>
            <Icon name="chevR" />
          </Link>
        )}

        <AiringStrip lens={lens} />

        <NextWatchDeck
          picks={recs.picks}
          topGenres={recs.topGenres}
          hasSignals={recs.hasSignals}
          loading={recsLoading}
          mode={effectiveRecMode}
          onMode={setRecMode}
          seeds={seedRelated.map((sr) => ({ key: sr.source.key, title: sr.source.title }))}
          selectedSeedKey={activeSeedKey}
          onSelectSeed={setSelectedSeedKey}
          seedTitle={activeSeedTitle}
          hasWatchlist={watchlist.length > 0}
          hasBecause={seedRelated.length > 0}
          onShuffle={() => setShuffleOffset((n) => n + 1)}
          onDismiss={(media) => {
            dismissRecommendation(media);
            toast(`Hid “${media.title}”`, {
              icon: "info",
              action: {
                label: "Undo",
                run: () => undismissRecommendation(media.key),
              },
            });
          }}
        />

        {(catalog || pool.some((m) => !isNaN(m.year ?? NaN))) && <FitsTonight pool={pool} loading={poolLoading} />}

        <RecRows rows={recRows.slice(0, 2)} />

        <ChartLedger
          title="Hot"
          accentWord="right now"
          eyebrow="Ranked by what people are watching this week"
          tabs={chartTabs}
          defaultTab={defaultChart}
        />

        <div ref={laterRowsRef} aria-hidden style={{ minHeight: 1 }} />
        {laterRowsNear && <RecRows rows={recRows.slice(2)} />}

        {showLane("anime") && (
          <Row
            title="Airing"
            accentWord="this season"
            to="/anime"
            variant="poster"
            frames
            items={anime.data}
            loading={anime.loading && !anime.data}
          />
        )}

        {showLane("film") && catalog && (
          <Row
            eyebrow="In the last six weeks"
            title="New"
            accentWord="releases"
            to="/movies"
            variant="poster"
            frames
            items={d[4]}
            loading={rowLoading(4)}
          />
        )}

        {isOnline && hasDownloads && <DownloadsVault compact limit={6} />}

        <DeferredDrive limit={6} />

        {showLane("series") && catalog && (
          <Row
            title="New"
            accentWord="series"
            to="/series"
            variant="poster"
            frames
            items={d[5]}
            loading={rowLoading(5)}
          />
        )}

        {showLane("film") && catalog && (
          <Row
            title="Popular"
            accentWord="films"
            to="/movies"
            variant="poster"
            frames
            items={d[1]}
            loading={rowLoading(1)}
          />
        )}

        {showLane("series") && catalog && (
          <Row
            title="Popular"
            accentWord="series"
            to="/series"
            variant="poster"
            frames
            items={d[2]}
            loading={rowLoading(2)}
          />
        )}

        {laterRowsNear && (
          <>
            <GenreShelf lanes={genreLanes} topGenres={recs.topGenres} pool={genrePool} />
            {providerKinds.length > 0 && <ProviderShelf kinds={providerKinds} />}
            {providerKinds.length > 0 && <LocalShelf kinds={providerKinds} />}
          </>
        )}

        {lens === "series" && catalog && (
          <Row
            title="Critically rated"
            accentWord="series"
            to="/series"
            variant="poster"
            frames
            items={(hotShows ?? []).filter((m) => (m.rating ?? 0) >= 7.5)}
            loading={hotSeries.loading && !hotShows}
          />
        )}

        {lens === "anime" && (
          <Row
            title="Critically acclaimed"
            accentWord="anime"
            to="/anime"
            variant="poster"
            frames
            items={animeTop.data}
            loading={animeTop.loading && !animeTop.data}
          />
        )}

        {showLane("film") && catalog && (
          <Row
            eyebrow="In the next two months"
            title="Coming"
            accentWord="soon"
            variant="poster"
            frames
            items={d[6]}
            loading={rowLoading(6)}
          />
        )}

        {showLane("film") && catalog && (
          <Row
            title="Critically"
            accentWord="acclaimed"
            variant="poster"
            frames
            items={d[3]}
            loading={rowLoading(3)}
          />
        )}
      </div>
    </div>
  );
}
