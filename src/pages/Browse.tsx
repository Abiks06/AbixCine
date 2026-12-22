import { Fragment, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Ambient } from "../components/Ambient";
import { Card, CardSkeleton } from "../components/Card";
import { ChartLedger } from "../components/ChartLedger";
import { Hero } from "../components/Hero";
import { RecRows, useLaneRows } from "../components/RecRows";
import { GENRES, GenreShelf, LocalShelf, ProviderShelf } from "../components/DiscoverShelves";
import { GenreGrid } from "../components/GenreGrid";
import { Icon } from "../components/Icon";
import { Row } from "../components/Row";
import { useAuth } from "../lib/account";
import { ANIME_FEEDS, animeGenrePage, loadAnimeFeed, loadHotAnime, peekHotAnime } from "../lib/anilist";
import { useFreshness } from "../lib/fresh";
import { useSettings } from "../lib/settings";
import { hotTags, type HotEntry } from "../lib/hot";
import { FEEDS, genrePage, hasTmdb, loadFeed, loadHotTmdb, peekHotTmdb, tmdbGenreId, tmdbGenreName, type GenreSort as Sort } from "../lib/tmdb";
import type { Media } from "../lib/types";
import { useAsync, useProgressiveFeeds } from "../lib/useAsync";
import { useNearViewport } from "../lib/useRecommendations";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";

const NONE: Media[] = [];
type ViewMode = "editorial" | "archive";

const SORTS: { id: Sort; label: string }[] = [
  { id: "featured", label: "Featured" },
  { id: "rating", label: "Top rated" },
  { id: "year", label: "Newest" },
  { id: "title", label: "A–Z" },
];

function NothingHere({ catalog, busy, onRetry }: { catalog: boolean; busy: boolean; onRetry: () => void }) {
  if (!catalog) {
    return (
      <div className="empty">
        <span className="empty-ic"><Icon name="film" size={28} /></span>
        <h3>Connect a film catalog</h3>
        <p>Films and series come from the AbixCine server or your own TMDB key. Anime works either way.</p>
        <div className="empty-acts">
          <Link to="/settings#catalog" className="btn play sm" viewTransition><Icon name="gear" size={15} /> Open Settings</Link>
          <Link to="/anime" className="btn glass sm" viewTransition><Icon name="spark" size={15} /> Browse anime</Link>
        </div>
      </div>
    );
  }
  return (
    <div className="empty">
      <span className="empty-ic"><Icon name="info" size={28} /></span>
      <h3>Couldn't reach the catalog</h3>
      <p>Check your connection, then try again.</p>
      <button className="btn play sm" onClick={onRetry} disabled={busy}>{busy ? <span className="mini-spin" /> : <Icon name="refresh" size={15} />} Try again</button>
    </div>
  );
}

/**
 * Genre and sort live in the address (`?genre=Horror&sort=rating`), so a genre can be linked to,
 * and opening a title then going Back returns to the same list.
 */
function useCatalogFilter(lists: (Media[] | undefined)[], names: readonly string[], canonical: (g: string) => string | undefined) {
  const [params, setParams] = useSearchParams();
  const set = (k: string, v: string, none: string) =>
    setParams(
      (cur) => {
        const next = new URLSearchParams(cur);
        if (v === none) next.delete(k);
        else next.set(k, v);
        return next;
      },
      { replace: true },
    );
  const activeGenre = canonical(params.get("genre") ?? "") ?? "All";
  const setGenre = (g: string) => set("genre", g, "All");
  const sort = SORTS.find((s) => s.id === params.get("sort"))?.id ?? "featured";
  const setSort = (s: Sort) => set("sort", s, "featured");
  const [view, setView] = useState<ViewMode>("editorial");

  const genres = useMemo(() => ["All", ...names, ...(activeGenre === "All" || names.includes(activeGenre) ? [] : [activeGenre])], [names, activeGenre]);

  const filtered = useMemo(() => {
    const map = new Map<string, Media>();
    for (const xs of lists) {
      for (const m of xs ?? []) {
        if (!map.has(m.key)) map.set(m.key, m);
      }
    }
    let out = [...map.values()];
    if (activeGenre !== "All") out = out.filter((m) => m.genres.includes(activeGenre));
    if (sort === "rating") out.sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
    else if (sort === "year") out.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
    else if (sort === "title") out.sort((a, b) => a.title.localeCompare(b.title));
    return out;
  }, [lists, activeGenre, sort]);

  const archiveMode = view === "archive" || activeGenre !== "All" || sort !== "featured";
  return { genres, activeGenre, setGenre, sort, setSort, view, setView, filtered, archiveMode };
}

function BrowseToolbar({
  title,
  accent,
  filter,
  count,
}: {
  title: string;
  accent: string;
  filter: ReturnType<typeof useCatalogFilter>;
  count: number;
}) {
  const sortInd = useSlidingIndicator();
  const viewInd = useSlidingIndicator();
  return (
    <div className="browse-bar pad">
      <div className="browse-bar-top">
        <div>
          <h1 className="browse-title">{title} <em>{accent}</em></h1>
        </div>
        <div className="browse-ctrls">
          <div className="seg-pills" role="radiogroup" aria-label="Sort titles" ref={sortInd}>
            {SORTS.map((o) => (
              <button key={o.id} role="radio" aria-checked={filter.sort === o.id} className={filter.sort === o.id ? "on" : ""} onClick={() => filter.setSort(o.id)}>
                {o.label}
              </button>
            ))}
          </div>
          <div className="view-pick" role="group" aria-label="Layout mode" ref={viewInd}>
            <button className={filter.view === "editorial" ? "on" : ""} aria-pressed={filter.view === "editorial"} title="Editorial spreads" aria-label="Editorial spreads" onClick={() => filter.setView("editorial")}>
              <Icon name="rows" size={15} />
            </button>
            <button className={filter.view === "archive" ? "on" : ""} aria-pressed={filter.view === "archive"} title="Poster archive wall" aria-label="Poster archive wall" onClick={() => filter.setView("archive")}>
              <Icon name="grid" size={15} />
            </button>
          </div>
        </div>
      </div>
      {filter.genres.length > 1 && (
        <div className="browse-genres">
          <div className="tabs">
            {filter.genres.map((g) => (
              <button
                key={g}
                type="button"
                className={`chip ${filter.activeGenre === g ? "on" : ""}`}
                onClick={() => filter.setGenre(g)}
              >
                {g}
              </button>
            ))}
          </div>
          {filter.archiveMode && filter.activeGenre === "All" && <span className="shelf-note">{count} TITLES</span>}
        </div>
      )}
    </div>
  );
}

export function Browse({ kind }: { kind: "movie" | "tv" }) {
  const s = useSettings();
  const auth = useAuth();
  const fresh = useFreshness();
  const feeds = FEEDS[kind];
  const data = useProgressiveFeeds(
    feeds.map((f, i) => () => loadFeed(f, i + (kind === "tv" ? 20 : 10)).catch(() => NONE)),
    [kind, s.tmdbKey, auth.tmdbProxy, fresh],
    { keepPrevious: true },
  );
  const hot = useAsync(() => loadHotTmdb(kind).catch(() => [] as HotEntry[]), [kind, s.tmdbKey, auth.tmdbProxy, fresh], {
    keepPrevious: true,
    initialData: peekHotTmdb(kind),
  });
  const hotItems = useMemo(() => hot.data?.map((e) => e.media), [hot.data]);
  const d = data.items;
  const filter = useCatalogFilter(d, GENRES[kind === "movie" ? "film" : "series"], (g) => tmdbGenreName(g, kind));
  const genreId = filter.activeGenre === "All" || !hasTmdb() ? undefined : tmdbGenreId(filter.activeGenre, kind);
  const stage = useMemo(() => d[1] ?? NONE, [d[1]]); // eslint-disable-line react-hooks/exhaustive-deps
  const empty = !data.loading && d.every((x) => !x?.length);
  const [laterRef, laterNear] = useNearViewport<HTMLDivElement>();
  const recRows = useLaneRows(kind === "movie" ? "film" : "series", laterNear, [d[2], hotItems]);

  return (
    <div className="page-flush">
      {filter.archiveMode && filter.filtered[0] && <Ambient media={filter.filtered[0]} />}
      {!filter.archiveMode && (
        <Hero items={stage} label={kind === "movie" ? "Popular films" : "Popular series"} loading={!data.settled[1] && !d[1]} />
      )}
      <BrowseToolbar
        title={filter.activeGenre !== "All" ? filter.activeGenre : kind === "movie" ? "Films" : "TV"}
        accent={filter.activeGenre !== "All" ? (kind === "movie" ? "films" : "series") : kind === "movie" ? "catalog" : "series"}
        filter={filter}
        count={filter.filtered.length}
      />

      <div className="shelves pad">
        {empty && !genreId && <NothingHere catalog={hasTmdb()} busy={data.loading} onRetry={data.reload} />}

        {genreId ? (
          <GenreGrid
            key={`${kind}:${genreId}:${filter.sort}`}
            id={`${kind}:${genreId}:${filter.sort}`}
            load={(page) => genrePage(kind, genreId, filter.sort, page)}
            fallback={filter.filtered}
          />
        ) : filter.archiveMode && !empty ? (
          filter.filtered.length === 0 && data.loading ? (
            <div className="grid">{Array.from({ length: 12 }, (_, i) => <CardSkeleton key={i} variant="poster" />)}</div>
          ) : filter.filtered.length === 0 ? (
            <div className="empty">
              <h3>No titles match {filter.activeGenre}</h3>
              <button className="btn glass sm" onClick={() => filter.setGenre("All")}>Reset filter</button>
            </div>
          ) : (
            <div className="grid">
              {filter.filtered.map((m, i) => (
                <Card key={m.key} media={m} index={i} variant="poster" kindless />
              ))}
            </div>
          )
        ) : (
          <>
            {!empty && (
              <ChartLedger
                title="Hot"
                accentWord={kind === "movie" ? "films right now" : "series right now"}
                eyebrow="Ranked by what people are watching this week"
                tabs={[{ id: kind, label: kind === "movie" ? "Films" : "Series", chart: `hot-${kind}`, items: hotItems, tags: hotTags(hot.data), loading: hot.loading && !hotItems?.length }]}
                defaultTab={kind}
              />
            )}
            {!empty && <RecRows rows={recRows.slice(0, 2)} kindless />}
            {feeds.map((f, i) => (
              <Fragment key={f.id}>
                <Row
                  title={f.title}
                  variant="poster"
                  frames
                  kindless
                  items={d[i]}
                  loading={!data.settled[i] && !d[i]}
                />
                {i === 1 && (
                  <>
                    <div ref={laterRef} aria-hidden style={{ minHeight: 1 }} />
                    {laterNear && !empty && <RecRows rows={recRows.slice(2)} kindless />}
                    {laterNear && <ProviderShelf kinds={[kind]} />}
                    {laterNear && <LocalShelf kinds={[kind]} />}
                  </>
                )}
              </Fragment>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

const ANIME_LANE = ["anime"] as const;
const animeGenre = (g: string) => GENRES.anime.find((x) => x.toLowerCase() === g.toLowerCase());

export function Anime() {
  const fresh = useFreshness();
  const data = useProgressiveFeeds(
    ANIME_FEEDS.map((f, i) => () => loadAnimeFeed(f, i).catch(() => NONE)),
    [fresh],
    { keepPrevious: true },
  );
  const d = data.items;
  const filter = useCatalogFilter(d, GENRES.anime, animeGenre);
  const genre = filter.activeGenre === "All" ? undefined : filter.activeGenre;
  const stage = useMemo(() => d[1] ?? NONE, [d[1]]); // eslint-disable-line react-hooks/exhaustive-deps
  const empty = !data.loading && d.every((x) => !x?.length);
  const [laterRef, laterNear] = useNearViewport<HTMLDivElement>();
  const recRows = useLaneRows("anime", laterNear, [d[3]]);
  const hot = useAsync(() => loadHotAnime().catch(() => [] as HotEntry[]), [fresh], { keepPrevious: true, initialData: peekHotAnime() });
  const hotItems = useMemo(() => hot.data?.map((e) => e.media), [hot.data]);
  const animePool = useMemo(() => [...(hotItems ?? []), ...d.flatMap((x) => x ?? [])], [hotItems, d]);

  return (
    <div className="page-flush">
      {filter.archiveMode && filter.filtered[0] && <Ambient media={filter.filtered[0]} />}
      {!filter.archiveMode && <Hero items={stage} label="This season" loading={!data.settled[1] && !d[1]} />}
      <BrowseToolbar
        title={genre ?? "Anime"}
        accent={genre ? "anime" : "simulcasts"}
        filter={filter}
        count={filter.filtered.length}
      />

      <div className="shelves pad">
        {empty && !genre && <NothingHere catalog busy={data.loading} onRetry={data.reload} />}

        {genre ? (
          <GenreGrid
            key={`anime:${genre}:${filter.sort}`}
            id={`anime:${genre}:${filter.sort}`}
            load={(page) => animeGenrePage(genre, filter.sort, page)}
            fallback={filter.filtered}
          />
        ) : filter.archiveMode && !empty ? (
          filter.filtered.length === 0 && data.loading ? (
            <div className="grid">{Array.from({ length: 12 }, (_, i) => <CardSkeleton key={i} variant="poster" />)}</div>
          ) : (
            <div className="grid">
              {filter.filtered.map((m, i) => (
                <Card key={m.key} media={m} index={i} variant="poster" kindless />
              ))}
            </div>
          )
        ) : (
          <>
            {!empty && (
              <ChartLedger
                title="Hot"
                accentWord="anime right now"
                eyebrow="Ranked by what people are watching this week"
                tabs={[
                  { id: "anime-hot", label: "Hot now", chart: "hot-anime", items: hotItems, tags: hotTags(hot.data), loading: hot.loading && !hotItems?.length },
                  { id: "anime-top", label: "All-time best", chart: ANIME_FEEDS[3].id, items: d[3], loading: !data.settled[3] && !d[3] },
                ]}
                defaultTab="anime-hot"
              />
            )}
            {!empty && <RecRows rows={recRows.slice(0, 2)} kindless />}
            <Row
              title="Airing"
              accentWord="this season"
              variant="poster"
              frames
              kindless
              items={d[1]}
              loading={!data.settled[1] && !d[1]}
            />
            <Row
              title={ANIME_FEEDS[0].title}
              variant="poster"
              frames
              kindless
              items={d[0]}
              loading={!data.settled[0] && !d[0]}
            />
            <div ref={laterRef} aria-hidden style={{ minHeight: 1 }} />
            {laterNear && !empty && <RecRows rows={recRows.slice(2)} kindless />}
            {laterNear && <GenreShelf lanes={ANIME_LANE} pool={animePool} />}
            <Row
              title={ANIME_FEEDS[2].title}
              variant="poster"
              frames
              kindless
              items={d[2]}
              loading={!data.settled[2] && !d[2]}
            />
          </>
        )}
      </div>
    </div>
  );
}
