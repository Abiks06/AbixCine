import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActiveReel } from "../components/ActiveReel";
import { CatalogActions, catalogReason } from "../components/CatalogNeeded";
import { AiringStrip } from "../components/AiringStrip";
import { ChartLedger, type ChartTab } from "../components/ChartLedger";
import { DownloadsVault } from "../components/DownloadsVault";
import { DriveSection } from "../components/Drive";
import { Hero } from "../components/Hero";
import { HomeWelcome, type HomeLens } from "../components/HomeWelcome";
import { Icon } from "../components/Icon";
import { NextWatchDeck } from "../components/NextWatchDeck";
import { RecRows } from "../components/RecRows";
import { GenreShelf, LocalShelf, ProviderShelf } from "../components/DiscoverShelves";
import { Row } from "../components/Row";
import { dismissRecommendation, undismissRecommendation } from "../lib/dismissed";
import { useHasDownloadedItems } from "../lib/downloads";
import { useOnlineStatus } from "../lib/online";
import { removeProgress, restoreProgress, type ProgressEntry } from "../lib/progress";
import type { RecommendMode } from "../lib/recommend";
import { laneOf, mixByTaste, type Lane } from "../lib/taste";
import { toast } from "../lib/toast";
import { hotTags, mergeHot } from "../lib/hot";
import { hasTmdb } from "../lib/tmdb";
import { type Media } from "../lib/types";
import { useHomePicks, useHomeTitles, usePersonalRows } from "../lib/useHome";
import { useNearViewport } from "../lib/useRecommendations";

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
  const isOnline = useOnlineStatus();
  const hasDownloads = useHasDownloadedItems();
  const [lens, setLens] = useState<HomeLens>("all");
  const [recMode, setRecMode] = useState<RecommendMode>("for-you");
  const [selectedSeedKey, setSelectedSeedKey] = useState<string | undefined>(undefined);
  const [shuffleOffset, setShuffleOffset] = useState(0);
  // Rows below the Top 10 (and the lookups only they need) wait until they're scrolled near.
  const [laterRowsRef, laterRowsNear] = useNearViewport<HTMLDivElement>();
  const titles = useHomeTitles(lens, laterRowsNear);
  const { feeds, anime, animeTop, animeTrending, hotFilm, hotSeries, hotAnime, hotFilms, hotShows, cont, taste } = titles;
  const { watchlist, seeds, seedRelated } = titles.rec;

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

  const recs = useHomePicks(titles, { mode: effectiveRecMode, seedKey: activeSeedKey, shuffleOffset, limit: 5 });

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

  const personalRows = usePersonalRows(titles);
  const recRows = useMemo(
    () => personalRows({ excludeKeys: new Set([...recs.picks.map((p) => p.media.key), ...cont.map((c) => c.media.key)]), maxRows: 6 }),
    [personalRows, recs.picks, cont],
  );

  const handleRemoveReel = useCallback((p: ProgressEntry) => {
    const gone = removeProgress(p.media.key);
    if (gone) toast(`Removed “${p.media.title}” from Continue watching`, { icon: "x", action: { label: "Undo", run: () => restoreProgress(gone) } });
  }, []);

  const heroLabel = lens === "all" ? "Tonight" : lens === "film" ? "Films" : lens === "series" ? "Series" : "Anime";
  const recsLoading = (catalog ? rowLoading(1) && rowLoading(4) : anime.loading && !anime.data) && !recs.picks.length;

  return (
    <div className="page-flush">
      {/* With something to resume, the hero is shorter so the Resume button is on screen at launch. */}
      <Hero items={stage} label={heroLabel} loading={staging} compact={cont.length > 0} />

      {/* Resuming is the most frequent task on Home, so the reel sits right under the hero
          (HCI: order by frequency); the lens header and discovery rows follow it. */}
      <div className="shelves pad home-reel">
        <ActiveReel items={cont} onRemove={handleRemoveReel} />
      </div>

      <HomeWelcome
        lens={lens}
        onLens={setLens}
        catalog={catalog}
        topGenres={recs.topGenres}
        hasDownloads={hasDownloads}
      />

      <div className="shelves pad">
        {!isOnline && hasDownloads && <DownloadsVault compact limit={8} />}

        {!catalog && (
          <div className="notice">
            <Icon name="info" />
            <span>{catalogReason()}</span>
            <CatalogActions />
          </div>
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
          pool={pool}
          poolLoading={poolLoading}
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
