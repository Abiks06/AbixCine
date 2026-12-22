/**
 * Ways in that aren't a ranking: streaming services sold where you live, genre tiles, and what's
 * popular in your country. Each shelf loads only once it's scrolled near, so the home page's first
 * paint costs nothing extra.
 */
import { useEffect, useMemo, useState } from "react";
import { discoverAnime } from "../lib/anilist";
import { regionName, userRegion } from "../lib/region";
import { genreTitles, hasTmdb, loadWatchProviders, localTitles, peekWatchProviders, providerTitles, tmdbGenreId, type WatchProvider } from "../lib/tmdb";
import type { Lane } from "../lib/taste";
import type { Media } from "../lib/types";
import { useAsync } from "../lib/useAsync";
import { useNearViewport } from "../lib/useRecommendations";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";
import { Art } from "./Art";
import { Row } from "./Row";
import { SectionHead } from "./SectionHead";

type TmdbKind = "movie" | "tv";
const KIND_LABEL: Record<TmdbKind, string> = { movie: "Films", tv: "Series" };
const LANE_LABEL: Record<Lane, string> = { film: "Films", series: "Series", anime: "Anime" };
const NONE: Media[] = [];

function LaneSwitch<T extends string>({ value, options, labels, onChange, label }: { value: T; options: readonly T[]; labels: Record<T, string>; onChange: (v: T) => void; label: string }) {
  const ind = useSlidingIndicator();
  if (options.length < 2) return null;
  return (
    <div className="seg-pills" role="tablist" aria-label={label} ref={ind}>
      {options.map((o) => (
        <button key={o} role="tab" aria-selected={value === o} className={value === o ? "on" : ""} onClick={() => onChange(o)}>
          {labels[o]}
        </button>
      ))}
    </div>
  );
}

const PROVIDER_KEY = "abx.provider.v1";
const readProvider = () => {
  try {
    return Number(localStorage.getItem(PROVIDER_KEY)) || undefined;
  } catch {
    return undefined;
  }
};

/** Streaming services sold in your country, and what's popular on the one you pick (remembered). */
export function ProviderShelf({ kinds }: { kinds: readonly TmdbKind[] }) {
  const [setEl, near] = useNearViewport<HTMLElement>();
  const [kind, setKind] = useState<TmdbKind>(kinds[0]);
  const [picked, setPicked] = useState<number | undefined>(readProvider);
  useEffect(() => {
    if (!kinds.includes(kind)) setKind(kinds[0]);
  }, [kinds, kind]);
  const providers = useAsync(() => (near ? loadWatchProviders(kind).catch(() => [] as WatchProvider[]) : Promise.resolve(undefined)), [near, kind], {
    keepPrevious: true,
    initialData: peekWatchProviders(kind),
  });
  const list = providers.data ?? [];
  const active = list.find((p) => p.id === picked) ?? list[0];
  const titles = useAsync(() => (active ? providerTitles(kind, active.id).catch(() => NONE) : Promise.resolve(NONE)), [kind, active?.id], { keepPrevious: true });
  const country = regionName(userRegion());

  if (!hasTmdb() || (!providers.loading && !list.length)) return <section ref={setEl} aria-hidden style={{ minHeight: 1 }} />;
  return (
    <section className="shelf provider-shelf" ref={setEl}>
      <SectionHead
        eyebrow={`Where to watch in ${country}`}
        title="Streaming"
        accentWord="services"
        right={<LaneSwitch value={kind} options={kinds} labels={KIND_LABEL} onChange={setKind} label="Films or series" />}
      />
      <div className="provider-rail" role="listbox" aria-label="Streaming service">
        {(list.length ? list : Array.from({ length: 10 }, () => undefined)).map((p, i) =>
          p ? (
            <button
              key={p.id}
              type="button"
              role="option"
              aria-selected={active?.id === p.id}
              className={`provider ${active?.id === p.id ? "on" : ""}`}
              onClick={() => {
                setPicked(p.id);
                try {
                  localStorage.setItem(PROVIDER_KEY, String(p.id));
                } catch {
                  /* private mode */
                }
              }}
            >
              <span className="provider-logo">{p.logo ? <img src={p.logo} alt="" loading="lazy" decoding="async" /> : p.name.slice(0, 1)}</span>
              <span className="provider-name">{p.name}</span>
            </button>
          ) : (
            <span key={i} className="provider skeleton"><span className="provider-logo" /></span>
          ),
        )}
      </div>
      {active && (
        <Row
          title={`Popular on ${active.name}`}
          accentWord={KIND_LABEL[kind].toLowerCase()}
          kindless
          items={titles.data?.slice(0, 20)}
          loading={titles.loading && !titles.data?.length}
        />
      )}
    </section>
  );
}

export const GENRES: Record<Lane, string[]> = {
  film: ["Action", "Adventure", "Animation", "Comedy", "Crime", "Documentary", "Drama", "Family", "Fantasy", "History", "Horror", "Music", "Mystery", "Romance", "Sci-Fi", "Thriller", "War", "Western"],
  series: ["Action & Adventure", "Animation", "Comedy", "Crime", "Documentary", "Drama", "Family", "Mystery", "Sci-Fi & Fantasy", "War & Politics", "Western"],
  anime: ["Action", "Adventure", "Comedy", "Drama", "Fantasy", "Horror", "Mecha", "Music", "Mystery", "Psychological", "Romance", "Sci-Fi", "Slice of Life", "Sports", "Supernatural", "Thriller"],
};

const matches = (tile: string, taste: string) => {
  const a = tile.toLowerCase();
  const b = taste.toLowerCase();
  return a === b || a.split(" & ").includes(b) || b.split(" & ").includes(a);
};

/** Genre tiles, your genres first, each wearing art from a title in it; pick one for a row. */
export function GenreShelf({ lanes, topGenres = [], pool = NONE }: { lanes: readonly Lane[]; topGenres?: readonly string[]; pool?: readonly Media[] }) {
  const [setEl, near] = useNearViewport<HTMLElement>();
  const [lane, setLane] = useState<Lane>(lanes[0]);
  const [picked, setPicked] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!lanes.includes(lane)) setLane(lanes[0]);
  }, [lanes, lane]);

  const tiles = useMemo(() => {
    const rank = (g: string) => {
      const i = topGenres.findIndex((t) => matches(g, t));
      return i < 0 ? 99 : i;
    };
    const names = [...GENRES[lane]].sort((a, b) => rank(a) - rank(b));
    const inLane = pool.filter((m) => (lane === "anime" ? m.key.startsWith("anilist:") : !m.key.startsWith("anilist:") && (lane === "film" ? m.kind === "movie" : m.kind === "tv")));
    const used = new Set<string>();
    return names.map((name) => {
      const fits = (m: Media) => !used.has(m.key) && m.genres.some((g) => matches(name, g));
      // Wide art suits a wide tile; a poster only when nothing in the genre has any.
      const art = inLane.find((m) => m.backdrop && fits(m)) ?? inLane.find((m) => m.poster && fits(m));
      if (art) used.add(art.key);
      return { name, art, yours: rank(name) < 99 };
    });
  }, [lane, topGenres, pool]);

  const active = tiles.find((t) => t.name === picked) ?? tiles[0];
  const titles = useAsync(
    () => {
      if (!near || !active) return Promise.resolve(NONE);
      if (lane === "anime") return discoverAnime({ genres: [active.name], sort: "POPULARITY_DESC" }).catch(() => NONE);
      const kind: TmdbKind = lane === "film" ? "movie" : "tv";
      const id = tmdbGenreId(active.name, kind);
      return id ? genreTitles(kind, id).catch(() => NONE) : Promise.resolve(NONE);
    },
    [near, lane, active?.name],
    { keepPrevious: true },
  );

  if (!lanes.length) return null;
  return (
    <section className="shelf genre-shelf" ref={setEl}>
      <SectionHead
        eyebrow="Find your mood"
        title="Browse by"
        accentWord="genre"
        right={<LaneSwitch value={lane} options={lanes} labels={LANE_LABEL} onChange={(l) => (setLane(l), setPicked(undefined))} label="Lane" />}
      />
      <div className="genre-tiles" role="listbox" aria-label="Genre">
        {tiles.map((t, i) => (
          <button
            key={t.name}
            type="button"
            role="option"
            aria-selected={active?.name === t.name}
            className={`genre-tile ${active?.name === t.name ? "on" : ""}`}
            style={{ ["--h" as string]: (i * 47) % 360 }}
            onClick={() => setPicked(t.name)}
          >
            {t.art && <Art media={t.art} variant="backdrop" size="sm" />}
            <span className="gt-shade" aria-hidden />
            {t.yours && <span className="gt-badge">Your genre</span>}
            <span className="gt-name">{t.name}</span>
          </button>
        ))}
      </div>
      {active && (
        <Row
          title={active.name}
          accentWord={LANE_LABEL[lane].toLowerCase()}
          kindless
          items={titles.data?.slice(0, 20)}
          loading={titles.loading && !titles.data?.length}
        />
      )}
    </section>
  );
}

/** What's popular among titles made in your country; nothing in the US, where that's every row. */
export function LocalShelf({ kinds }: { kinds: readonly TmdbKind[] }) {
  const [setEl, near] = useNearViewport<HTMLDivElement>();
  const [kind, setKind] = useState<TmdbKind>(kinds[0]);
  const region = userRegion();
  const titles = useAsync(() => (near && region !== "US" ? localTitles(kind).catch(() => NONE) : Promise.resolve(NONE)), [near, kind, region], { keepPrevious: true });
  const items = (titles.data?.length ?? 0) >= 4 ? titles.data : undefined;
  if (!hasTmdb() || region === "US") return null;
  return (
    <div ref={setEl} style={{ minHeight: 1 }}>
      <Row
        eyebrow="Made where you are"
        title="Popular in"
        accentWord={regionName(region)}
        kindless
        items={items?.slice(0, 20)}
        loading={near && titles.loading && !items}
        right={<LaneSwitch value={kind} options={kinds} labels={KIND_LABEL} onChange={setKind} label="Films or series" />}
      />
    </div>
  );
}
