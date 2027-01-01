import { whenAnimeMappingsHydrated } from "./animeMapping";
import { cached, peekCache } from "./cache";
import { api, getAuth, isWakingError, whenServerAwake } from "./account";
import { isFutureIsoDate, isNextAiringInFuture, isUnreleasedMedia, normalizeEpisodes, normalizeTmdbSeasons, tmdbReleaseWindows, todayIso, type RawTmdbSeason } from "./normalizer";
import { buildTmdbCast, buildTmdbCrew, curatePersonCredits, type TmdbCastRaw, type TmdbCrewRaw, type TmdbPersonCreditRaw } from "./credits";
import { fetchTimed } from "./fetchTimed";
import { rankHotTmdb, type HotEntry, type TmdbHotSignal } from "./hot";
import { userRegion } from "./region";
import { countRequest } from "./requests";
import { getSettings } from "./settings";
import type { Episode, Media, MediaDetail, PersonCredit, PersonDetail } from "./types";

export type { PersonCredit, PersonDetail };

const API = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p";
const HOUR = 3600_000;

const ownKey = () => getSettings().tmdbKey.trim();
/** Through the AbixCine server, which allows each viewer 120 requests a minute. */
export const isTmdbShared = () => !ownKey();
/** Real catalog is available with your own key, or through the AbixCine server when it holds one. */
export const hasTmdb = () => !!ownKey() || (getAuth().tmdbProxy && !!getAuth().user);

/** Transport-level in-flight deduplication for identical TMDB requests. */
const inflightGet = new Map<string, Promise<unknown>>();

interface TmdbRawMedia {
  id?: number | string;
  media_type?: string;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  overview?: string;
  release_date?: string;
  first_air_date?: string;
  vote_average?: number;
  poster_path?: string | null;
  backdrop_path?: string | null;
  genre_ids?: number[];
  origin_country?: string[];
  original_language?: string;
  genres?: { id: number; name: string }[];
  popularity?: number;
}

interface TmdbPersonHitRaw {
  id?: number;
  media_type?: string;
  name?: string;
  profile_path?: string | null;
  known_for_department?: string;
  known_for?: { title?: string; name?: string }[];
  popularity?: number;
}

interface TmdbListResponse {
  results?: TmdbRawMedia[];
}

interface TmdbEpisodeSummaryRaw {
  season_number?: number;
  episode_number?: number;
  name?: string;
  air_date?: string;
  runtime?: number;
}

interface TmdbEpisodeRaw extends TmdbEpisodeSummaryRaw {
  overview?: string;
  still_path?: string | null;
  vote_average?: number;
}

interface TmdbDetailPayload extends TmdbRawMedia {
  videos?: { results?: { site?: string; type?: string; official?: boolean; key?: string }[] };
  release_dates?: { results?: { iso_3166_1?: string; release_dates?: { certification?: string; type?: number; release_date?: string }[] }[] };
  content_ratings?: { results?: { iso_3166_1?: string; rating?: string }[] };
  created_by?: { id?: number; name?: string; profile_path?: string | null }[];
  /** Films: the film's credits. */
  credits?: { cast?: TmdbCastRaw[]; crew?: TmdbCrewRaw[] };
  /** Series: credits across every season (`credits` on a series only covers the latest one). */
  aggregate_credits?: { cast?: TmdbCastRaw[]; crew?: TmdbCrewRaw[] };
  /** Films return `keywords`, series return `results`. */
  keywords?: { keywords?: { id?: number; name?: string }[]; results?: { id?: number; name?: string }[] };
  recommendations?: TmdbListResponse;
  similar?: TmdbListResponse;
  images?: { logos?: { iso_639_1?: string; file_path?: string }[] };
  seasons?: RawTmdbSeason[];
  runtime?: number;
  episode_run_time?: number[];
  last_episode_to_air?: TmdbEpisodeSummaryRaw;
  next_episode_to_air?: TmdbEpisodeSummaryRaw;
  tagline?: string;
  status?: string;
  last_air_date?: string;
  budget?: number;
  revenue?: number;
  production_companies?: { name?: string }[];
  networks?: { name?: string }[];
  production_countries?: { name?: string }[];
  imdb_id?: string;
  external_ids?: { imdb_id?: string };
  homepage?: string;
  vote_count?: number;
  belongs_to_collection?: { id?: number; name?: string; poster_path?: string | null; backdrop_path?: string | null };
  number_of_episodes?: number;
}

async function get<T = unknown>(path: string, params: Record<string, string | number> = {}): Promise<T> {
  const sig = `${path}|${JSON.stringify(params)}`;
  const existing = inflightGet.get(sig);
  if (existing) return existing as Promise<T>;

  countRequest("tmdb");
  const req = (async () => {
    const key = ownKey();
    if (!key) {
      const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
      const url = `/tmdb${path}?${qs}`;
      // Through the AbixCine server, which may be asleep on a cold launch: wait for it to wake
      // (shared across every request) and ask again, rather than handing back nothing. Without
      // this, the first open of the day showed anime only until you left Home and came back.
      for (let attempt = 0; ; attempt++) {
        try {
          return (await api(url)) as T;
        } catch (e) {
          if (attempt >= 2 || !isWakingError(e) || !(await whenServerAwake())) throw e;
        }
      }
    }
    const url = new URL(API + path);
    const headers: Record<string, string> = { accept: "application/json" };
    // Accept either a v3 API key or a v4 read-access token.
    if (key.length > 60) headers.Authorization = `Bearer ${key}`;
    else url.searchParams.set("api_key", key);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const res = await fetchTimed(url, { headers }, "TMDB");
    if (!res.ok) throw new Error(`TMDB ${res.status}`);
    return (await res.json()) as T;
  })().finally(() => inflightGet.delete(sig));

  inflightGet.set(sig, req);
  return req;
}

const img = (p: string | null | undefined, size: string) => (p ? `${IMG}/${size}${p}` : undefined);

function toMedia(r: TmdbRawMedia, fallbackKind?: "movie" | "tv"): Media | null {
  const kind = (r.media_type ?? fallbackKind) as "movie" | "tv";
  if (kind !== "movie" && kind !== "tv") return null;
  const date = r.release_date || r.first_air_date;
  // TMDB tags Japanese animation as genre 16 + origin JP; surface it as anime.
  const isAnime = r.genre_ids?.includes(16) && (r.origin_country?.includes("JP") || r.original_language === "ja");
  return {
    key: `tmdb:${kind}:${r.id}`,
    kind: isAnime && kind === "tv" ? "anime" : kind,
    tmdbId: typeof r.id === "number" ? r.id : Number(r.id) || undefined,
    title: r.title || r.name || "Untitled",
    originalTitle: r.original_title || r.original_name,
    originalLanguage: r.original_language,
    overview: r.overview ?? "",
    year: date && /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : undefined,
    releaseDate: date || undefined,
    rating: r.vote_average ? Math.round(r.vote_average * 10) / 10 : undefined,
    poster: img(r.poster_path, "w500"),
    backdrop: img(r.backdrop_path, "w1280"),
    // Detail records carry { id, name } objects; lists and search only carry ids.
    genres: r.genres?.length ? r.genres.map((g) => g.name) : (r.genre_ids ?? []).map((id) => GENRES[id]).filter(Boolean),
  };
}

/** TMDB's genre ids (movie and TV share one numbering). Stable for years, so no extra request per launch. */
const GENRES: Record<number, string> = {
  28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy", 80: "Crime", 99: "Documentary", 18: "Drama", 10751: "Family",
  14: "Fantasy", 36: "History", 27: "Horror", 10402: "Music", 9648: "Mystery", 10749: "Romance", 878: "Sci-Fi", 10770: "TV Movie",
  53: "Thriller", 10752: "War", 37: "Western", 10759: "Action & Adventure", 10762: "Kids", 10763: "News", 10764: "Reality",
  10765: "Sci-Fi & Fantasy", 10766: "Soap", 10767: "Talk", 10768: "War & Politics",
};

/** Genre names that are spelled differently between films and series on TMDB. */
const MOVIE_GENRE_ALIASES: Record<string, number> = { "science fiction": 878, "sci-fi & fantasy": 878, "action & adventure": 28, "war & politics": 10752 };
const TV_GENRE_ALIASES: Record<string, number> = {
  action: 10759, adventure: 10759, "sci-fi": 10765, "science fiction": 10765, fantasy: 10765, war: 10768, politics: 10768,
};
/** TMDB genres that only exist for one of the two kinds. */
const TV_ONLY = new Set([10759, 10762, 10763, 10764, 10765, 10766, 10767, 10768]);
const TV_GENRE_IDS = new Set([10759, 16, 35, 80, 99, 18, 10751, 10762, 9648, 10763, 10764, 10765, 10766, 10767, 10768, 37]);

/** The TMDB genre id for a genre name, for /discover queries. Series use their combined genres (Sci-Fi → Sci-Fi & Fantasy). */
export function tmdbGenreId(name: string, kind: "movie" | "tv"): number | undefined {
  const low = name.trim().toLowerCase();
  if (!low) return undefined;
  if (kind === "tv") {
    const alias = TV_GENRE_ALIASES[low];
    if (alias) return alias;
    const id = Object.entries(GENRES).find(([, n]) => n.toLowerCase() === low)?.[0];
    return id && TV_GENRE_IDS.has(Number(id)) ? Number(id) : undefined;
  }
  const alias = MOVIE_GENRE_ALIASES[low];
  if (alias) return alias;
  const id = Object.entries(GENRES).find(([, n]) => n.toLowerCase() === low)?.[0];
  return id && !TV_ONLY.has(Number(id)) && Number(id) !== 10770 ? Number(id) : undefined;
}

/** The one spelling a genre goes by here, whichever way TMDB wrote it ("Science Fiction" is "Sci-Fi"). */
export function tmdbGenreName(name: string, kind: "movie" | "tv"): string | undefined {
  const id = tmdbGenreId(name, kind);
  return id ? GENRES[id] : undefined;
}

const list = (rows: TmdbRawMedia[] | undefined, kind?: "movie" | "tv") => (rows ?? []).map((r) => toMedia(r, kind)).filter(Boolean) as Media[];

type Feed = { id: string; title: string; path: string; kind?: "movie" | "tv"; params?: Record<string, string | number>; /** minutes */ ttl?: number; allowUnreleased?: boolean };

const daysFromNow = (n: number) => todayIso(new Date(Date.now() + n * 86400_000));
/** Date windows are worked out when the feed loads, so "new" always means new today. */
function liveParams(f: Feed): Record<string, string | number> | undefined {
  // "New releases" means new to watch at home: a digital (4), physical (5) or TV (6) release in
  // the last 60 days in any region — not a festival premiere or a film still only in cinemas.
  if (f.id === "new-movies")
    return { ...f.params, with_release_type: "4|5|6", "release_date.gte": daysFromNow(-60), "release_date.lte": daysFromNow(0), "vote_count.gte": 20 };
  if (f.id === "new-tv") return { ...f.params, "first_air_date.gte": daysFromNow(-60), "first_air_date.lte": daysFromNow(0), "vote_count.gte": 5 };
  if (f.id === "soon") return { ...f.params, "primary_release_date.gte": daysFromNow(1), "primary_release_date.lte": daysFromNow(60) };
  if (f.path === "/discover/movie" && !f.allowUnreleased) {
    return { ...f.params, "primary_release_date.lte": daysFromNow(0) };
  }
  if (f.path === "/discover/tv" && !f.allowUnreleased) {
    return { ...f.params, "first_air_date.lte": daysFromNow(0) };
  }
  return f.params;
}

export const FEEDS: Record<"home" | "movie" | "tv", Feed[]> = {
  home: [
    { id: "trending", title: "Trending today", path: "/trending/all/day", ttl: 30 },
    { id: "pop-movies", title: "Popular movies", path: "/movie/popular", kind: "movie", ttl: 60 },
    { id: "pop-tv", title: "Popular series", path: "/tv/popular", kind: "tv", ttl: 60 },
    { id: "top-movies", title: "Critically acclaimed", path: "/movie/top_rated", kind: "movie", ttl: 720 },
    { id: "new-movies", title: "New releases", path: "/discover/movie", kind: "movie", params: { sort_by: "popularity.desc" }, ttl: 120 },
    { id: "new-tv", title: "New series", path: "/discover/tv", kind: "tv", params: { sort_by: "popularity.desc" }, ttl: 120 },
    { id: "soon", title: "Coming soon", path: "/discover/movie", kind: "movie", params: { sort_by: "popularity.desc" }, ttl: 360, allowUnreleased: true },
  ],
  movie: [
    { id: "now", title: "In theaters now", path: "/movie/now_playing", kind: "movie", ttl: 120 },
    { id: "pop", title: "Popular", path: "/movie/popular", kind: "movie" },
    { id: "top", title: "Top rated", path: "/movie/top_rated", kind: "movie" },
    { id: "scifi", title: "Science fiction", path: "/discover/movie", kind: "movie", params: { with_genres: 878, sort_by: "popularity.desc" } },
    { id: "thriller", title: "Thrillers", path: "/discover/movie", kind: "movie", params: { with_genres: 53, sort_by: "popularity.desc" } },
  ],
  tv: [
    { id: "air", title: "On the air", path: "/tv/on_the_air", kind: "tv", ttl: 120 },
    { id: "pop", title: "Popular", path: "/tv/popular", kind: "tv" },
    { id: "top", title: "Top rated", path: "/tv/top_rated", kind: "tv" },
    { id: "drama", title: "Drama", path: "/discover/tv", kind: "tv", params: { with_genres: 18, sort_by: "popularity.desc" } },
    { id: "crime", title: "Crime", path: "/discover/tv", kind: "tv", params: { with_genres: 80, sort_by: "popularity.desc" } },
  ],
};

export function peekFeed(f: Feed): Media[] | undefined {
  if (!hasTmdb()) return undefined;
  const params = liveParams(f);
  const ttl = (f.ttl ?? 180) * 60_000;
  return peekCache<Media[]>(`tmdb:v2:${f.path}:${JSON.stringify(params ?? {})}`, ttl);
}

export async function loadFeed(f: Feed, _i?: number): Promise<Media[]> {
  if (!hasTmdb()) return [];
  const params = liveParams(f);
  const ttl = (f.ttl ?? 180) * 60_000;
  return cached(`tmdb:v2:${f.path}:${JSON.stringify(params ?? {})}`, ttl, async () => {
    const r = await get<TmdbListResponse>(f.path, params);
    return list(r.results, f.kind).filter((m) => {
      if (!(m.poster || m.backdrop)) return false;
      if (f.allowUnreleased) return isFutureIsoDate(m.releaseDate);
      return !isFutureIsoDate(m.releaseDate) && Boolean(m.releaseDate || m.year);
    });
  });
}

/** Whether this list is at hand, so that showing it costs no request. */
export const hasDiscovered = (kind: "movie" | "tv", params: Record<string, string | number>, ttlMin = 360) => Boolean(peekCache(discoverKey(kind, params), ttlMin * 60_000));
const discoverKey = (kind: "movie" | "tv", params: Record<string, string | number>) => `tmdb:discover:v1:${kind}:${JSON.stringify(params)}`;

/**
 * A cached /discover query for recommendation rows: released titles with artwork only. Params are
 * TMDB's own (with_genres, with_keywords, with_people, sort_by, vote_count.gte…).
 */
export async function tmdbDiscover(kind: "movie" | "tv", params: Record<string, string | number>, ttlMin = 360): Promise<Media[]> {
  if (!hasTmdb()) return [];
  const dateCap = kind === "movie" ? "primary_release_date.lte" : "first_air_date.lte";
  const full = { include_adult: "false", ...params, [dateCap]: params[dateCap] ?? daysFromNow(0) };
  return cached(discoverKey(kind, params), ttlMin * 60_000, async () => {
    const r = await get<TmdbListResponse>(`/discover/${kind}`, full);
    return list(r.results, kind).filter((m) => (m.poster || m.backdrop) && !isUnreleasedMedia(m) && Boolean(m.releaseDate || m.year));
  });
}

export async function searchTmdb(q: string): Promise<Media[]> {
  const cleanQ = q.trim().toLowerCase();
  if (!cleanQ || !hasTmdb()) return [];
  return cached(`tmdb:search:v2:${cleanQ}`, 30 * 60_000, async () => {
    const r = await get<TmdbListResponse>("/search/multi", { query: q.trim(), include_adult: "false" });
    return list(r.results);
  });
}

export interface PersonHit {
  id: number;
  name: string;
  photo?: string;
  /** TMDB's department: "Acting", "Directing"… */
  department?: string;
  /** Up to three titles they're best known for. */
  knownFor: string[];
  popularity: number;
}

/** People by name. It asks exactly what searchTmdb asks, so run together they share one request. */
export async function searchTmdbPeople(q: string): Promise<PersonHit[]> {
  const cleanQ = q.trim().toLowerCase();
  if (!cleanQ || !hasTmdb()) return [];
  return cached(`tmdb:people:v1:${cleanQ}`, 30 * 60_000, async () => {
    const r = await get<{ results?: TmdbPersonHitRaw[] }>("/search/multi", { query: q.trim(), include_adult: "false" });
    return (r.results ?? [])
      .filter((p) => p.media_type === "person" && Number.isInteger(p.id) && !!p.name)
      .map((p) => ({
        id: p.id as number,
        name: p.name as string,
        photo: img(p.profile_path, "w185"),
        department: p.known_for_department || undefined,
        knownFor: (p.known_for ?? []).map((k) => k.title || k.name).filter((t): t is string => Boolean(t)).slice(0, 3),
        popularity: p.popularity ?? 0,
      }));
  });
}

/** The user's region, for age ratings and release dates (see region.ts); US as the fallback. */
const region = userRegion;

export interface WatchProvider {
  id: number;
  name: string;
  logo?: string;
}

const providersKey = (kind: "movie" | "tv", reg: string) => `tmdb:providers:v1:${kind}:${reg}`;

export function peekWatchProviders(kind: "movie" | "tv"): WatchProvider[] | undefined {
  return hasTmdb() ? peekCache<WatchProvider[]>(providersKey(kind, region()), 7 * 24 * HOUR) : undefined;
}

/**
 * The streaming services sold in the user's country, in TMDB's display order (the big ones
 * first). Falls back to the US list where TMDB knows too few. Cached for a week.
 */
export async function loadWatchProviders(kind: "movie" | "tv", limit = 16): Promise<WatchProvider[]> {
  if (!hasTmdb()) return [];
  const reg = region();
  return cached(providersKey(kind, reg), 7 * 24 * HOUR, async () => {
    const fetchFor = async (r: string) => {
      const res = await get<{ results?: { provider_id: number; provider_name: string; logo_path?: string | null; display_priorities?: Record<string, number>; display_priority?: number }[] }>(
        `/watch/providers/${kind}`,
        { watch_region: r },
      );
      return (res.results ?? [])
        .map((p) => ({ p, order: p.display_priorities?.[r] ?? p.display_priority ?? 999 }))
        .sort((a, b) => a.order - b.order)
        // Channel add-ons ("Netflix basic with Ads", "… Amazon Channel") repeat a service already listed.
        .filter(({ p }) => !!p.provider_name && !/ (with ads|amazon channel|apple tv channel|roku premium channel)$/i.test(p.provider_name))
        .slice(0, limit)
        .map(({ p }) => ({ id: p.provider_id, name: p.provider_name, ...(p.logo_path ? { logo: img(p.logo_path, "w92") } : {}) }));
    };
    const own = await fetchFor(reg);
    return own.length >= 4 || reg === "US" ? own : fetchFor("US");
  });
}

/** What's popular on one streaming service in the user's country. */
export function providerTitles(kind: "movie" | "tv", providerId: number): Promise<Media[]> {
  return tmdbDiscover(kind, {
    with_watch_providers: providerId,
    watch_region: region(),
    with_watch_monetization_types: "flatrate|free|ads",
    sort_by: "popularity.desc",
  }, 180);
}

/** The most popular titles made in the user's country (a Nollywood row in Nigeria, say). */
export function localTitles(kind: "movie" | "tv", country = region()): Promise<Media[]> {
  return tmdbDiscover(kind, { with_origin_country: country, sort_by: "popularity.desc", "vote_count.gte": 3 }, 360);
}

/** The most popular titles in one genre. */
export function genreTitles(kind: "movie" | "tv", genreId: number): Promise<Media[]> {
  return tmdbDiscover(kind, { with_genres: genreId, sort_by: "popularity.desc", "vote_count.gte": 80 }, 360);
}

export type GenreSort = "featured" | "rating" | "year" | "title";

/** One page of a whole genre, or of every genre, for browsing past the few titles the shelves happen to hold. */
export function genrePage(kind: "movie" | "tv", genreId: number | undefined, sort: GenreSort, page: number): Promise<Media[]> {
  const film = kind === "movie";
  const order = {
    featured: "popularity.desc",
    rating: "vote_average.desc",
    year: film ? "primary_release_date.desc" : "first_air_date.desc",
    title: film ? "title.asc" : "name.asc",
  }[sort];
  // Enough votes for a rating to mean something, and few enough for something new to show up.
  const votes = { featured: 20, rating: film ? 500 : 200, year: 5, title: film ? 200 : 80 }[sort];
  return tmdbDiscover(kind, { ...(genreId ? { with_genres: genreId } : {}), sort_by: order, "vote_count.gte": votes, page }, 180);
}

export async function tmdbDetail(key: string): Promise<MediaDetail> {
  const [, kind, id] = key.split(":") as [string, "movie" | "tv", string];
  if ((kind !== "movie" && kind !== "tv") || !id) throw new Error(`Invalid TMDB key: ${key}`);

  return cached(
    `tmdb:detail:v7:${kind}:${id}`,
    3 * HOUR,
    async () => {
      const extra = kind === "movie" ? "release_dates" : "content_ratings";
      const r = await get<TmdbDetailPayload>(`/${kind}/${id}`, {
        append_to_response: `videos,${kind === "tv" ? "aggregate_credits" : "credits"},keywords,recommendations,similar,images,external_ids,${extra}`,
        include_image_language: "en,null",
      });
      const base = toMedia({ ...r, media_type: kind, genre_ids: r.genres?.map((g) => g.id) }, kind);
      if (!base) throw new Error(`Invalid TMDB ${kind} payload for ${id}`);
      const trailer =
        r.videos?.results?.find((v) => v.site === "YouTube" && v.type === "Trailer" && v.official) ??
        r.videos?.results?.find((v) => v.site === "YouTube" && v.type === "Trailer");
      const reg = region();
      const cert =
        kind === "movie"
          ? (["" + reg, "US"].map((c) => r.release_dates?.results?.find((x) => x.iso_3166_1 === c)?.release_dates?.find((d) => d.certification)?.certification).find(Boolean))
          : ([reg, "US"].map((c) => r.content_ratings?.results?.find((x) => x.iso_3166_1 === c)?.rating).find(Boolean));
      const credits = kind === "tv" ? (r.aggregate_credits ?? r.credits) : r.credits;
      const ep = (e?: TmdbEpisodeSummaryRaw) =>
        e && e.season_number != null && e.episode_number != null
          ? { season: e.season_number, episode: e.episode_number, name: e.name ?? "", airDate: e.air_date }
          : undefined;
      // TMDB's recommendations first; similar titles fill out a short list (niche films often
      // have two or three recommendations), but only well-rated ones that share a genre.
      const related = list(r.recommendations?.results ?? [], kind);
      const relatedKeys = new Set([base.key, ...related.map((m) => m.key)]);
      const baseGenres = new Set(base.genres);
      for (const m of list(r.similar?.results ?? [], kind)) {
        if (related.length >= 20) break;
        if (relatedKeys.has(m.key) || (m.rating ?? 0) < 6.4 || !m.genres.some((g) => baseGenres.has(g))) continue;
        relatedKeys.add(m.key);
        related.push(m);
      }
      const keywords = (r.keywords?.keywords ?? r.keywords?.results ?? [])
        .filter((k): k is { id?: number; name: string } => Boolean(k.name))
        .slice(0, 15)
        .map((k) => ({ ...(k.id != null ? { id: k.id } : {}), name: k.name }));
      // Splitting seasons into cours reads the anime index: wait for it (briefly) so an early visit
      // doesn't cache an unsplit season for three hours.
      if (kind === "tv") await whenAnimeMappingsHydrated();
      const lastEpisode = ep(r.last_episode_to_air);
      const nextEpisode = ep(r.next_episode_to_air);
      const nextAirMs = nextEpisode?.airDate ? new Date(`${nextEpisode.airDate}T12:00:00`).getTime() : NaN;
      const synthesizedNextAiring =
        nextEpisode && Number.isFinite(nextAirMs)
          ? {
              episode: nextEpisode.episode,
              season: nextEpisode.season,
              at: nextAirMs,
              dateOnly: true as const,
              ...(nextEpisode.name ? { title: nextEpisode.name } : {}),
            }
          : undefined;
      const normalizedSeasons =
        kind === "tv"
          ? normalizeTmdbSeasons(r.seasons, base.key, Number(id), {
              lastEpisode,
              nextEpisode,
              status: r.status,
            })
          : undefined;

      return {
        ...base,
        backdrop: img(r.backdrop_path, "original") ?? base.backdrop,
        logo: img((r.images?.logos?.find((l) => l.iso_639_1 === "en") ?? r.images?.logos?.[0])?.file_path, "w500"),
        // TMDB reports an unknown runtime as 0, which would read as "0m" and pass every "fits tonight" filter.
        runtime: [r.runtime, r.episode_run_time?.[0], r.last_episode_to_air?.runtime].find((n) => typeof n === "number" && n > 0),
        tagline: r.tagline || undefined,
        status: r.status,
        seasons: normalizedSeasons?.seasons.length ? normalizedSeasons.seasons : undefined,
        specials: normalizedSeasons?.specials.length ? normalizedSeasons.specials : undefined,
        upcomingSeasons: normalizedSeasons?.upcomingSeasons.length ? normalizedSeasons.upcomingSeasons : undefined,
        canonicalKey: normalizedSeasons?.canonicalKey ?? base.key,
        initialSeason: normalizedSeasons?.initialSeason,
        trailerYouTubeId: trailer?.key,
        cast: buildTmdbCast(kind, credits?.cast, img),
        crew: buildTmdbCrew(kind, r.created_by, credits?.crew, img),
        related: related.slice(0, 20),
        ...(keywords.length ? { keywords } : {}),
        releaseDate: r.release_date || r.first_air_date || undefined,
        ...(kind === "movie" ? releaseWindowFields(r.release_dates?.results) : {}),
        endDate: kind === "tv" && (r.status === "Ended" || r.status === "Canceled") ? r.last_air_date : undefined,
        budget: r.budget || undefined,
        revenue: r.revenue || undefined,
        originalLanguage: r.original_language,
        certification: cert || undefined,
        companies: (r.production_companies ?? []).slice(0, 4).map((c) => c.name).filter((n): n is string => Boolean(n)),
        networks: (r.networks ?? []).slice(0, 3).map((n) => n.name).filter((n): n is string => Boolean(n)),
        countries: (r.production_countries ?? []).map((c) => c.name).filter((n): n is string => Boolean(n)),
        imdbId: r.imdb_id ?? r.external_ids?.imdb_id ?? undefined,
        homepage: r.homepage || undefined,
        voteCount: r.vote_count,
        collection: r.belongs_to_collection?.name,
        collectionId: r.belongs_to_collection?.id,
        lastEpisode,
        nextEpisode,
        ...(synthesizedNextAiring ? { nextAiring: synthesizedNextAiring } : {}),
        totalEpisodes: r.number_of_episodes,
        fetchedAt: Date.now(),
      };
    },
    (det, cachedAt) => {
      const now = Date.now();
      if (now - cachedAt < 5 * 60_000) return false;
      return Boolean(det.nextAiring && !isNextAiringInFuture(det.nextAiring, new Date(now)));
    },
  );
}

function releaseWindowFields(results: Parameters<typeof tmdbReleaseWindows>[0]) {
  const w = tmdbReleaseWindows(results);
  return { theatricalReleaseDate: w.theatrical, digitalReleaseDate: w.digital };
}

const HOT_TTL = 30 * 60_000;
const hotCacheKey = (kind: "movie" | "tv") => `tmdb:hot:v1:${kind}`;

export function peekHotTmdb(kind: "movie" | "tv"): HotEntry[] | undefined {
  return hasTmdb() ? peekCache<HotEntry[]>(hotCacheKey(kind), HOT_TTL) : undefined;
}

/**
 * The hottest films or series out right now, ranked (see hot.ts): trending today and this week,
 * plus what's in cinemas / airing this week. Three requests, cached together for 30 minutes.
 */
export async function loadHotTmdb(kind: "movie" | "tv"): Promise<HotEntry[]> {
  if (!hasTmdb()) return [];
  return cached(hotCacheKey(kind), HOT_TTL, async () => {
    const current = kind === "movie" ? "/movie/now_playing" : "/tv/on_the_air";
    const [day, week, now] = await Promise.all([
      get<TmdbListResponse>(`/trending/${kind}/day`),
      get<TmdbListResponse>(`/trending/${kind}/week`),
      get<TmdbListResponse>(current).catch(() => ({ results: [] }) as TmdbListResponse),
    ]);
    const signals: TmdbHotSignal[] = [];
    const add = (rows: TmdbRawMedia[] | undefined, mark: (i: number) => Partial<TmdbHotSignal>) =>
      (rows ?? []).forEach((r, i) => {
        const media = toMedia(r, kind);
        if (media) signals.push({ media, popularity: r.popularity, ...mark(i) });
      });
    add(day.results, (i) => ({ dayRank: i }));
    add(week.results, (i) => ({ weekRank: i }));
    const currentKeys = new Set((now.results ?? []).map((r) => `tmdb:${kind}:${r.id}`));
    for (const sig of signals) if (currentKeys.has(sig.media.key)) sig.current = true;
    const ranked = rankHotTmdb(kind, signals);
    if (!ranked.length) throw new Error("TMDB hot chart came back empty");
    return ranked;
  });
}

/** Throws when TMDB can't be reached: a season it couldn't tell about isn't one without episodes. */
export async function tmdbSeason(key: string, season: number): Promise<Episode[]> {
  const [, kind, id] = key.split(":");
  if (kind !== "tv" || !id || !Number.isInteger(season) || season < 0) return [];
  return cached(`tmdb:season:v2:${id}:${season}`, 2 * HOUR, async () => {
    const r = await get<{ episodes?: TmdbEpisodeRaw[] }>(`/tv/${id}/season/${season}`);
    const rawList = Array.isArray(r?.episodes) ? r.episodes : [];
    const mapped = rawList.map((e) => ({
      season,
      number: typeof e?.episode_number === "number" ? e.episode_number : 0,
      title: e?.name,
      overview: e?.overview,
      still: img(e?.still_path, "w300"),
      runtime: e?.runtime,
      airDate: e?.air_date,
      rating: e?.vote_average ? Math.round(e.vote_average * 10) / 10 : undefined,
    }));
    return normalizeEpisodes(mapped, season);
  });
}

export interface TmdbCollection {
  id: number;
  name: string;
  overview?: string;
  backdrop?: string;
  parts: Media[];
}

/** Fetch all films belonging to a TMDB collection (franchise / trilogy / saga) in chronological order. */
export async function tmdbCollection(collectionId: number): Promise<TmdbCollection | null> {
  if (!Number.isInteger(collectionId) || collectionId <= 0 || !hasTmdb()) return null;
  try {
    return await cached(`tmdb:collection:v1:${collectionId}`, 6 * HOUR, async () => {
      const r = await get<{
        id?: number;
        name?: string;
        overview?: string;
        backdrop_path?: string | null;
        parts?: TmdbRawMedia[];
      }>(`/collection/${collectionId}`);
      const parts = list(r?.parts, "movie")
        .filter((p) => p.poster || p.backdrop)
        .sort((a, b) => {
          const da = a.releaseDate || (a.year ? `${a.year}-12-31` : "9999-12-31");
          const db = b.releaseDate || (b.year ? `${b.year}-12-31` : "9999-12-31");
          return da.localeCompare(db);
        });
      if (parts.length < 2) return null;
      return {
        id: r?.id ?? collectionId,
        name: r?.name || "Collection",
        overview: r?.overview || undefined,
        backdrop: img(r?.backdrop_path, "w1280"),
        parts,
      };
    });
  } catch {
    return null;
  }
}

interface TmdbCreditRaw extends TmdbRawMedia, Omit<TmdbPersonCreditRaw, keyof TmdbRawMedia> {
  popularity?: number;
}

/** Fetch an actor or filmmaker's biography and combined TMDB credits. */
export async function tmdbPerson(id: number, fallbackName?: string): Promise<PersonDetail | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  if (!hasTmdb()) {
    return fallbackName ? { id, source: "tmdb", name: fallbackName, credits: [] } : null;
  }
  try {
    return await cached(`tmdb:person:v4:${id}`, 6 * HOUR, async () => {
      const r = await get<{
        id?: number;
        name?: string;
        profile_path?: string | null;
        known_for_department?: string;
        biography?: string;
        birthday?: string;
        deathday?: string;
        place_of_birth?: string;
        combined_credits?: { cast?: TmdbCreditRaw[]; crew?: TmdbCreditRaw[] };
      }>(`/person/${id}`, { append_to_response: "combined_credits" });

      const credits = curatePersonCredits(r?.known_for_department, r?.combined_credits?.cast, r?.combined_credits?.crew, (raw) => toMedia(raw));

      return {
        id: r?.id ?? id,
        source: "tmdb",
        name: r?.name || fallbackName || "Person",
        photo: img(r?.profile_path, "h632"),
        knownFor: r?.known_for_department || undefined,
        biography: r?.biography || undefined,
        birthday: r?.birthday || undefined,
        deathday: r?.deathday || undefined,
        placeOfBirth: r?.place_of_birth || undefined,
        credits,
      };
    });
  } catch {
    return fallbackName ? { id, source: "tmdb", name: fallbackName, credits: [] } : null;
  }
}
