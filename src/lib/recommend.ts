import type { TasteSignals } from "./ratings";
import { crewJobs, leadJob } from "./credits";
import type { ProgressEntry } from "./progress";
import { laneOf, tasteFrom, type Lane } from "./taste";
import { baseTitle } from "./titleBase";
import type { Media, MediaDetail } from "./types";
import { isUnreleasedMedia } from "./normalizer";

export type RecommendMode = "for-you" | "queue" | "because" | "acclaimed" | "surprise";
export type RecommendBadge = "queue" | "because" | "taste" | "fresh" | "gem";

export interface RecommendedPick {
  media: Media;
  score: number;
  matchPct: number;
  /** False when cold-start or in non-personalized modes (Acclaimed / Surprise) so we never show fake % matches. */
  showMatchPct: boolean;
  reason: string;
  badge: RecommendBadge;
  seedTitle?: string;
}

export interface SeedRelated {
  source: Media;
  items: Media[];
}

export interface GenreWeight {
  genre: string;
  weight: number;
}

export interface TasteShelf {
  id: string;
  eyebrow: string;
  title: string;
  accentWord: string;
  items: Media[];
}

const DAY = 86_400_000;
/** Interest in a title halves every five weeks. */
const ENGAGEMENT_HALF_LIFE_DAYS = 35;

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

function completedEpisodes(p: ProgressEntry): number {
  return Object.values(p.episodes ?? {}).filter((e) => e?.completed).length;
}

/**
 * How much a watch says about the viewer's taste: a finished film or a binge counts fully, a film
 * abandoned after a few minutes not at all. Decays with age (half-life five weeks).
 */
export function engagementWeight(p: ProgressEntry, now = Date.now()): number {
  const ageDays = Math.max(0, (now - p.updatedAt) / DAY);
  const decay = 0.5 ** (ageDays / ENGAGEMENT_HALF_LIFE_DAYS);
  const eps = completedEpisodes(p);
  let base: number;
  if (p.finished || p.caughtUp) base = 1.6;
  else if (eps >= 1) base = Math.min(1.65, 1 + Math.log2(eps + 1) * 0.25);
  else {
    const ratio = p.duration > 0 ? p.position / p.duration : 0;
    if (ratio >= 0.5) base = 1.1;
    else if (ratio >= 0.2 || p.position >= 900) base = 0.65;
    else if (p.upNext) base = 0.65;
    else base = 0;
  }
  return base * decay;
}

/** A title someone said they loved stays a strong signal for months, long after a mere watch has faded. */
const LOVED_HALF_LIFE_DAYS = 180;
export const lovedWeight = (at: number, now = Date.now()) => 2 * 0.5 ** (Math.max(0, (now - at) / DAY) / LOVED_HALF_LIFE_DAYS);

const NO_SIGNALS: TasteSignals = { loved: [], disliked: [] };

/** Started, barely watched, and left alone for a week: a mild signal against its genres. */
export function isAbandoned(p: ProgressEntry, now = Date.now()): boolean {
  if (p.finished || p.caughtUp || p.upNext || completedEpisodes(p) > 0) return false;
  const ratio = p.duration > 0 ? p.position / p.duration : 0;
  return ratio < 0.15 && (now - p.updatedAt) / DAY >= 7;
}

/** The same show under any of its seasons. */
const titleId = (m: Media) => (m.kind === "anime" ? baseTitle(m.title ?? "") : m.title?.trim().toLowerCase()) || m.key;

/** One progress entry per title (a series saves one per season), the most engaged one kept. */
function bestEntryPerTitle(progress: ProgressEntry[], now: number): { entry: ProgressEntry; weight: number }[] {
  const byTitle = new Map<string, { entry: ProgressEntry; weight: number }>();
  for (const p of progress) {
    const id = titleId(p.media);
    const weight = engagementWeight(p, now);
    const cur = byTitle.get(id);
    if (!cur || weight > cur.weight || (weight === cur.weight && p.updatedAt > cur.entry.updatedAt)) byTitle.set(id, { entry: p, weight });
  }
  return [...byTitle.values()];
}

/**
 * The titles recommendations are built around: the most engaged recent watches (at most two per
 * lane first when looking across everything, so one binge can't crowd out film or series taste),
 * topped up from My List when there's little history. A title marked "Loved it" leads for months;
 * one marked "Not for me" never seeds anything, however much of it was watched.
 */
export function selectRecommendationSeeds(
  progress: ProgressEntry[],
  watchlist: { media: Media; addedAt: number }[],
  lens: "all" | Lane,
  now = Date.now(),
  max = 5,
  signals: TasteSignals = NO_SIGNALS,
): Media[] {
  const disliked = new Set(signals.disliked.map(titleId));
  const byTitle = new Map(bestEntryPerTitle(progress, now).map(({ entry, weight }) => [titleId(entry.media), { media: entry.media, weight, at: entry.updatedAt }]));
  for (const { media, at } of signals.loved) {
    const watched = byTitle.get(titleId(media));
    byTitle.set(titleId(media), { media: watched?.media ?? media, weight: Math.max(watched?.weight ?? 0, lovedWeight(at, now)), at: Math.max(watched?.at ?? 0, at) });
  }
  const ranked = [...byTitle.entries()]
    .filter(([id, x]) => x.weight > 0 && !disliked.has(id) && (lens === "all" || laneOf(x.media) === lens))
    .map(([, x]) => x)
    .sort((a, b) => b.weight - a.weight || b.at - a.at);
  const picked: Media[] = [];
  const seen = new Set<string>();
  const take = (m: Media) => {
    if (seen.has(m.key) || picked.length >= max) return;
    seen.add(m.key);
    picked.push(m);
  };
  if (lens === "all") {
    const perLane = new Map<Lane, number>();
    for (const x of ranked) {
      const lane = laneOf(x.media);
      if ((perLane.get(lane) ?? 0) >= 2) continue;
      perLane.set(lane, (perLane.get(lane) ?? 0) + 1);
      take(x.media);
    }
  }
  for (const x of ranked) take(x.media);
  if (picked.length < 4) {
    const touched = new Set(progress.map((p) => p.media.key));
    const saved = [...watchlist].sort((a, b) => b.addedAt - a.addedAt);
    let added = 0;
    for (const w of saved) {
      if (added >= 2 || picked.length >= max) break;
      if (touched.has(w.media.key) || disliked.has(titleId(w.media)) || (lens !== "all" && laneOf(w.media) !== lens)) continue;
      const before = picked.length;
      take(w.media);
      if (picked.length > before) added++;
    }
  }
  return picked;
}

export interface Affinity {
  /** `source:id` for people and studios, the lowercased name for keywords. */
  key: string;
  id?: number;
  source?: "tmdb" | "anilist";
  name: string;
  weight: number;
  /** How many seeds it appeared in. */
  seedCount: number;
  /** People: "Director" or "Created by". */
  role?: string;
}

export interface TasteProfile {
  genres: GenreWeight[];
  topGenres: string[];
  topGenrePairs: [string, string][];
  keywords: Affinity[];
  directors: Affinity[];
  actors: Affinity[];
  studios: Affinity[];
  /** Original language → share of seed weight (0..1). */
  languages: Map<string, number>;
  /** Decade (1990, 2000…) → share of seed weight (0..1). */
  decades: Map<number, number>;
}

/** Keywords too generic to say anything about taste. */
const KEYWORD_STOPLIST = new Set([
  "based on novel or book", "based on comic", "based on manga", "duringcreditsstinger", "aftercreditsstinger", "sequel", "prequel",
  "male protagonist", "female protagonist", "remake", "woman director", "based on true story", "anime", "based on a novel",
  "live action remake", "3d", "imax", "short film", "ensemble cast",
]);

function addAffinity(map: Map<string, Affinity>, key: string, base: Omit<Affinity, "weight" | "seedCount" | "key">, weight: number, seedKey: string, seedsSeen: Map<string, Set<string>>) {
  const cur = map.get(key);
  if (cur) cur.weight += weight;
  else map.set(key, { key, ...base, weight, seedCount: 0 });
  const seeds = seedsSeen.get(key) ?? new Set<string>();
  seeds.add(seedKey);
  seedsSeen.set(key, seeds);
}

/**
 * Everything the recommendation rows lean on, weighted by how engaged each watch was: genres,
 * plot keywords / tags, directors and creators, recurring actors, anime studios, and mild
 * language and era preferences.
 */
export function buildTasteProfile(
  progress: ProgressEntry[],
  watchlist: { media: Media; addedAt: number }[],
  seedDetails: readonly MediaDetail[],
  catalogByKey: Map<string, Media>,
  opts: { now?: number; seedGenres?: readonly string[]; dismissedGenres?: readonly string[]; signals?: TasteSignals } = {},
): TasteProfile {
  const now = opts.now ?? Date.now();
  const genres = extractGenreProfile(progress, watchlist, catalogByKey, now, opts);
  const topGenres = genres.slice(0, 5).map((g) => g.genre);
  const topGenrePairs: [string, string][] = [];
  for (let i = 0; i < Math.min(3, topGenres.length); i++)
    for (let j = i + 1; j < Math.min(3, topGenres.length); j++) topGenrePairs.push([topGenres[i], topGenres[j]]);

  const weightByKey = new Map<string, number>();
  for (const p of progress) weightByKey.set(p.media.key, Math.max(weightByKey.get(p.media.key) ?? 0, engagementWeight(p, now)));
  for (const { media, at } of opts.signals?.loved ?? []) weightByKey.set(media.key, Math.max(weightByKey.get(media.key) ?? 0, lovedWeight(at, now)));

  const keywords = new Map<string, Affinity>();
  const directors = new Map<string, Affinity>();
  const actors = new Map<string, Affinity>();
  const studios = new Map<string, Affinity>();
  const seen = new Map<string, Set<string>>();
  const languages = new Map<string, number>();
  const decades = new Map<number, number>();
  let total = 0;

  for (const d of seedDetails) {
    const w = weightByKey.get(d.key) || (watchlist.some((x) => x.media.key === d.key) ? 0.5 : 0.4);
    const source = d.key.startsWith("anilist:") ? ("anilist" as const) : ("tmdb" as const);
    total += w;
    (d.keywords ?? []).slice(0, 12).forEach((k, idx) => {
      const low = k.name.trim().toLowerCase();
      if (!low || KEYWORD_STOPLIST.has(low)) return;
      addAffinity(keywords, `kw:${low}`, { name: k.name, source, ...(k.id != null ? { id: k.id } : {}) }, w * Math.max(0.4, 1 - idx * 0.06), d.key, seen);
    });
    const lead = leadJob(d);
    for (const c of d.crew) {
      const jobs = crewJobs(c);
      if (!jobs.some((j) => lead.re.test(j))) continue;
      const src = c.source ?? source;
      addAffinity(directors, `${src}:${c.id ?? c.name}`, { name: c.name, source: src, ...(c.id != null ? { id: c.id } : {}), role: lead.label }, w, d.key, seen);
    }
    for (const c of d.cast.slice(0, 4)) {
      const src = c.source ?? source;
      // AniList cast entries are characters; the person is the voice actor.
      const name = src === "anilist" ? c.actor : c.name;
      if (!name || c.id == null) continue;
      addAffinity(actors, `${src}:${c.id}`, { name, source: src, id: c.id }, 0.55 * w, d.key, seen);
    }
    for (const st of d.studioIds ?? []) addAffinity(studios, `anilist:${st.id}`, { name: st.name, source: "anilist", id: st.id }, w, d.key, seen);
    if (d.originalLanguage) languages.set(d.originalLanguage, (languages.get(d.originalLanguage) ?? 0) + w);
    if (d.year) {
      const dec = Math.floor(d.year / 10) * 10;
      decades.set(dec, (decades.get(dec) ?? 0) + w);
    }
  }

  const finish = (map: Map<string, Affinity>, recurringBoost = 1) =>
    [...map.values()]
      .map((a) => {
        const seedCount = seen.get(a.key)?.size ?? 1;
        return { ...a, seedCount, weight: a.weight * (seedCount >= 2 ? recurringBoost : 1) };
      })
      .sort((a, b) => b.weight - a.weight || b.seedCount - a.seedCount);
  const share = <K,>(m: Map<K, number>) => new Map([...m].map(([k, v]) => [k, total > 0 ? v / total : 0] as [K, number]));

  return {
    genres,
    topGenres,
    topGenrePairs,
    keywords: finish(keywords, 1.25),
    directors: finish(directors, 1.25),
    actors: finish(actors, 1.5),
    studios: finish(studios, 1.25),
    languages: share(languages),
    decades: share(decades),
  };
}

const COMPOUND_GENRE_MAP: Record<string, string[]> = {
  "sci-fi & fantasy": ["Sci-Fi", "Fantasy"],
  "science fiction": ["Sci-Fi"],
  "action & adventure": ["Action", "Adventure"],
  "war & politics": ["War", "Politics"],
};

/** Split compound TMDB/AniList genre labels into normalized comparable tags. */
export function normalizeGenres(genres: readonly string[] | undefined): string[] {
  if (!genres?.length) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of genres) {
    const t = raw.trim();
    if (!t) continue;
    const mapped = COMPOUND_GENRE_MAP[t.toLowerCase()];
    const parts = mapped ?? (t.includes("&") ? t.split("&").map((p) => p.trim()) : [t]);
    for (const p of parts) {
      if (!p) continue;
      const low = p.toLowerCase();
      if (!seen.has(low)) {
        seen.add(low);
        out.push(p);
      }
    }
  }
  return out;
}

/** Derive weighted genre affinity from watch history (enriched by catalog metadata), My List, optional cold-start seeds, and dismissal damping. */
export function extractGenreProfile(
  progress: ProgressEntry[],
  watchlist: { media: Media; addedAt: number }[],
  catalogByKey: Map<string, Media>,
  now = Date.now(),
  opts?: { seedGenres?: readonly string[]; dismissedGenres?: readonly string[]; signals?: TasteSignals },
): GenreWeight[] {
  const weights = new Map<string, number>();
  const seen = new Set<string>();
  const addWatch = (genres: readonly string[], w: number) =>
    genres.slice(0, 4).forEach((g, idx) => {
      const factor = idx === 0 ? 1 : idx === 1 ? 0.72 : 0.48;
      weights.set(g, (weights.get(g) ?? 0) + w * factor);
    });

  // What they said outright comes first, and stands in for having watched it.
  const { loved, disliked } = opts?.signals ?? NO_SIGNALS;
  for (const { media, at } of loved) {
    seen.add(media.title?.toLowerCase() || media.key);
    addWatch(normalizeGenres(media.genres?.length ? media.genres : catalogByKey.get(media.key)?.genres), lovedWeight(at, now));
  }
  for (const m of disliked) seen.add(m.title?.toLowerCase() || m.key);

  const abandonedGenres: string[] = [];
  for (const p of [...progress].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const id = p.media.title?.toLowerCase() || p.media.key;
    if (seen.has(id)) continue;
    seen.add(id);
    const catalogHit = catalogByKey.get(p.media.key);
    const genres = normalizeGenres(p.media.genres?.length ? p.media.genres : catalogHit?.genres);
    if (!genres.length) continue;
    if (isAbandoned(p, now)) abandonedGenres.push(...genres.slice(0, 2));
    const w = engagementWeight(p, now);
    if (w <= 0) continue;
    addWatch(genres, w);
  }

  for (const e of watchlist) {
    const genres = normalizeGenres(e.media.genres?.length ? e.media.genres : catalogByKey.get(e.media.key)?.genres);
    genres.slice(0, 3).forEach((g, idx) => {
      weights.set(g, (weights.get(g) ?? 0) + (idx === 0 ? 0.75 : 0.45));
    });
  }

  for (const g of normalizeGenres(opts?.seedGenres)) {
    weights.set(g, (weights.get(g) ?? 0) + 0.9);
  }

  for (const g of abandonedGenres) {
    const cur = weights.get(g) ?? 0;
    if (cur > 0) weights.set(g, Math.max(0.05, cur - 0.12));
  }

  for (const g of [...normalizeGenres(opts?.dismissedGenres), ...disliked.flatMap((m) => normalizeGenres(m.genres).slice(0, 2))]) {
    const cur = weights.get(g) ?? 0;
    if (cur > 0) weights.set(g, Math.max(0.05, cur - 0.35));
  }

  return [...weights.entries()]
    .map(([genre, weight]) => ({ genre, weight }))
    .sort((a, b) => b.weight - a.weight);
}

export interface PersonPool {
  kind: "director" | "studio" | "actor";
  name: string;
  /** "Director" or "Created by" for people behind the camera. */
  role?: string;
  /** Relative affinity, 0..1. */
  weight: number;
  items: Media[];
}

export interface DiscoverPool {
  /** What the pool is about, e.g. "Time travel" or "Psychological". */
  label: string;
  genre?: string;
  /** Relative affinity, 0..1. */
  affinity: number;
  items: Media[];
}

interface CandidateMeta {
  media: Media;
  inWatchlist: boolean;
  watchlistRecency: number;
  becauseOf?: string;
  becauseRank: number;
  /** Every seed that recommended it: two watched titles agreeing is the strongest signal there is. */
  becauseSources: string[];
  inFresh: boolean;
  inAiring: boolean;
  inAcclaimed: boolean;
  director?: { name: string; weight: number };
  studio?: { name: string; weight: number };
  actor?: { name: string; weight: number };
  theme?: { label: string; genre?: string; affinity: number };
}

/**
 * Titles already watched or being watched, including other seasons and cours of an anime
 * (AniList gives each its own entry), so recommendations never suggest "Season 2" of a show.
 * A rated title counts as watched: they have made up their mind about it.
 */
export function watchedFilter(progress: ProgressEntry[], signals: TasteSignals = NO_SIGNALS) {
  const finishedKeys = new Set<string>();
  const activeKeys = new Set<string>();
  const titles = new Set<string>();
  const animeBases = new Set<string>();
  const known = (m: Media) => {
    const titleNorm = m.title?.trim().toLowerCase();
    if (titleNorm) titles.add(titleNorm);
    if (laneOf(m) !== "anime") return;
    for (const t of [m.title, m.originalTitle]) {
      const b = t ? baseTitle(t) : "";
      if (b.length >= 3) animeBases.add(b);
    }
  };
  for (const m of [...signals.loved.map((l) => l.media), ...signals.disliked]) {
    finishedKeys.add(m.key);
    known(m);
  }
  for (const p of progress) {
    const engaged = p.finished || p.caughtUp || p.position > 15 || p.upNext;
    if (!engaged) continue;
    if (p.finished || p.caughtUp) finishedKeys.add(p.media.key);
    else activeKeys.add(p.media.key);
    known(p.media);
  }
  return (m: Media) => {
    if (finishedKeys.has(m.key) || activeKeys.has(m.key)) return true;
    const t = m.title?.trim().toLowerCase();
    if (t && titles.has(t)) return true;
    if (animeBases.size && laneOf(m) === "anime") {
      for (const x of [m.title, m.originalTitle]) {
        const b = x ? baseTitle(x) : "";
        if (b && animeBases.has(b)) return true;
      }
    }
    return false;
  };
}

/** Score bonus for matching the viewer's usual language and era (at most 0.3 together). */
function familiarityBonus(m: Media, profile: TasteProfile): number {
  const lang = m.originalLanguage ? (profile.languages.get(m.originalLanguage) ?? 0) : 0;
  const dec = m.year ? (profile.decades.get(Math.floor(m.year / 10) * 10) ?? 0) : 0;
  return Math.min(0.3, lang * 0.18 + dec * 0.12);
}

/** How well a title's genres fit the profile, 0..~1. */
function genreFit(m: Media, genreWeightMap: Map<string, number>, maxGenreWeight: number) {
  const normGenres = normalizeGenres(m.genres);
  const matched = normGenres.filter((g) => (genreWeightMap.get(g) ?? 0) > 0);
  const affinity = matched.reduce((sum, g) => sum + (genreWeightMap.get(g) ?? 0) / maxGenreWeight, 0) / Math.max(1, Math.min(2, normGenres.length || 1));
  return { normGenres, matched, affinity };
}

const qualityOf = (rating: number | undefined) => {
  const r = rating ?? 6.8;
  return clamp01((r - 5.2) / 4.2) * 1.15 - (rating != null && r < 6 ? 0.8 : 0);
};

/** How well any title suits the viewer: its genres, how well it is rated, their usual language and years. */
export function tasteFit(profile: TasteProfile): (m: Media) => number {
  const genreWeightMap = new Map(profile.genres.map((g) => [g.genre, g.weight]));
  const maxGenreWeight = profile.genres[0]?.weight || 1;
  return (m) => genreFit(m, genreWeightMap, maxGenreWeight).affinity * 0.6 + qualityOf(m.rating) * 0.6 + familiarityBonus(m, profile);
}

/**
 * Curate personalized next-watch picks across watch history, My List, related titles,
 * and catalog feeds while filtering out finished, currently active, or unreleased items.
 * With `seedDetails`, `personPools` and `discoverPools` it also weighs directors, studios,
 * recurring actors and themes the viewer keeps coming back to.
 */
export function buildRecommendations(opts: {
  progress: ProgressEntry[];
  watchlist: { media: Media; addedAt: number }[];
  seedRelated: SeedRelated[];
  catalogPools: { label: "fresh" | "popular" | "acclaimed" | "airing"; items: Media[] }[];
  lens: "all" | Lane;
  mode: RecommendMode;
  dismissed?: ReadonlySet<string>;
  dismissedGenres?: readonly string[];
  seedGenres?: readonly string[];
  seedKey?: string;
  shuffleOffset?: number;
  limit?: number;
  now?: number;
  seedDetails?: readonly MediaDetail[];
  personPools?: readonly PersonPool[];
  discoverPools?: readonly DiscoverPool[];
  /** Titles rated "Loved it" or "Not for me". */
  signals?: TasteSignals;
}): { picks: RecommendedPick[]; topGenres: string[]; hasSignals: boolean } {
  const {
    progress,
    watchlist,
    seedRelated,
    catalogPools,
    lens,
    mode,
    dismissed = new Set<string>(),
    dismissedGenres,
    seedGenres,
    seedKey,
    shuffleOffset = 0,
    limit = 5,
    now = Date.now(),
    seedDetails = [],
    personPools = [],
    discoverPools = [],
    signals = NO_SIGNALS,
  } = opts;
  const lovedKeys = new Set(signals.loved.map((l) => l.media.key));

  const catalogByKey = new Map<string, Media>();
  const remember = (m: Media) => {
    if (!catalogByKey.has(m.key)) catalogByKey.set(m.key, m);
  };
  for (const pool of catalogPools) pool.items.forEach(remember);
  for (const sr of seedRelated) sr.items.forEach(remember);
  for (const w of watchlist) remember(w.media);
  for (const d of seedDetails) remember(d);

  const watched = watchedFilter(progress, signals);
  const isExcluded = (m: Media) => {
    if (dismissed.has(m.key) || isUnreleasedMedia(m) || watched(m)) return true;
    if (lens !== "all" && laneOf(m) !== lens) return true;
    return false;
  };

  const taste = tasteFrom(progress, watchlist, now);
  const profile = buildTasteProfile(progress, watchlist, seedDetails, catalogByKey, { now, seedGenres, dismissedGenres, signals });
  const genreProfile = profile.genres;
  const topGenres = profile.topGenres;
  const genreWeightMap = new Map(genreProfile.map((g) => [g.genre, g.weight]));
  const maxGenreWeight = genreProfile[0]?.weight || 1;
  const lovedTitles = new Set(seedRelated.filter((sr) => lovedKeys.has(sr.source.key)).map((sr) => sr.source.title));
  /** "Because you loved Arrival", or "watched" for something they only watched. */
  const because = (titles: string[]) => `Because you ${titles.every((t) => lovedTitles.has(t)) ? "loved" : "watched"} ${titles.join(" & ")}`;
  const hasSignals = progress.length > 0 || watchlist.length > 0 || signals.loved.length > 0 || (seedGenres?.length ?? 0) > 0;

  const candidates = new Map<string, CandidateMeta>();
  const ensure = (m: Media): CandidateMeta | null => {
    if (isExcluded(m)) return null;
    const existing = candidates.get(m.key);
    if (existing) {
      if (!existing.media.backdrop && m.backdrop) existing.media = { ...existing.media, backdrop: m.backdrop };
      if (!existing.media.overview && m.overview) existing.media = { ...existing.media, overview: m.overview };
      if (!existing.media.genres?.length && m.genres?.length) existing.media = { ...existing.media, genres: m.genres };
      return existing;
    }
    const rich = catalogByKey.get(m.key);
    const merged: Media = rich
      ? {
          ...m,
          backdrop: m.backdrop ?? rich.backdrop,
          poster: m.poster ?? rich.poster,
          overview: m.overview || rich.overview,
          genres: m.genres?.length ? m.genres : rich.genres,
          rating: m.rating ?? rich.rating,
        }
      : m;
    const entry: CandidateMeta = {
      media: merged,
      inWatchlist: false,
      watchlistRecency: 0,
      becauseRank: Number.POSITIVE_INFINITY,
      becauseSources: [],
      inFresh: false,
      inAiring: false,
      inAcclaimed: false,
    };
    candidates.set(m.key, entry);
    return entry;
  };

  watchlist.forEach((w, idx) => {
    const c = ensure(w.media);
    if (!c) return;
    c.inWatchlist = true;
    c.watchlistRecency = Math.max(0.2, 1 - idx * 0.08);
  });

  seedRelated.forEach((sr, sIdx) => {
    if (seedKey && mode === "because" && sr.source.key !== seedKey) return;
    sr.items.forEach((m, rIdx) => {
      const c = ensure(m);
      if (!c) return;
      if (!c.becauseSources.includes(sr.source.title)) c.becauseSources.push(sr.source.title);
      const rank = sIdx * 10 + rIdx;
      if (rank < c.becauseRank) {
        c.becauseRank = rank;
        c.becauseOf = sr.source.title;
      }
    });
  });

  for (const pool of catalogPools) {
    for (const m of pool.items) {
      const c = ensure(m);
      if (!c) continue;
      if (pool.label === "fresh") c.inFresh = true;
      if (pool.label === "airing") c.inAiring = true;
      if (pool.label === "acclaimed") c.inAcclaimed = true;
    }
  }

  if (mode === "for-you" || mode === "because") {
    for (const pool of personPools) {
      for (const m of pool.items.slice(0, 14)) {
        const c = ensure(m);
        if (!c) continue;
        const sig = { name: pool.name, weight: clamp01(pool.weight) };
        if (pool.kind === "director" && (!c.director || c.director.weight < sig.weight)) c.director = sig;
        if (pool.kind === "studio" && (!c.studio || c.studio.weight < sig.weight)) c.studio = sig;
        if (pool.kind === "actor" && (!c.actor || c.actor.weight < sig.weight)) c.actor = sig;
      }
    }
    for (const pool of discoverPools) {
      for (const m of pool.items.slice(0, 14)) {
        const c = ensure(m);
        if (!c) continue;
        if (!c.theme || c.theme.affinity < pool.affinity) c.theme = { label: pool.label, genre: pool.genre, affinity: clamp01(pool.affinity) };
      }
    }
  }

  let poolList = [...candidates.values()].filter((c) => c.media.poster || c.media.backdrop);
  if (mode === "queue") poolList = poolList.filter((c) => c.inWatchlist);
  else if (mode === "because") poolList = poolList.filter((c) => c.becauseOf);
  else if (mode === "acclaimed") {
    const high = poolList.filter((c) => c.inAcclaimed || (c.media.rating ?? 0) >= 7.5);
    if (high.length >= 3) poolList = high;
  } else if (mode === "surprise" && topGenres[0]) {
    const outsideTop = poolList.filter((c) => !normalizeGenres(c.media.genres).includes(topGenres[0]) && (c.media.rating ?? 0) >= 7.0);
    if (outsideTop.length >= 4) poolList = outsideTop;
  }

  const primaryGenre = topGenres[0];

  const scored: (RecommendedPick & { inWatchlist?: boolean })[] = poolList.map((c) => {
    const m = c.media;
    const lane = laneOf(m);
    const laneShare = taste.share[lane] ?? 1 / 3;
    const { normGenres, matched: matchedGenres, affinity: genreAffinity } = genreFit(m, genreWeightMap, maxGenreWeight);
    const ratingScore = clamp01(((m.rating ?? 6.8) - 5) / 4.5);
    const hasWideArt = m.backdrop ? 0.1 : 0;

    // Personal signals, each capped so no single one decides everything.
    const sources = c.becauseSources.length;
    const consensus = c.becauseOf ? Math.max(0.4, 1 - c.becauseRank * 0.045) * 1.45 + Math.min(2.2, (sources - 1) * 0.85) : 0;
    const people = Math.min(1.6, (c.director?.weight ?? 0) * 1.35 + (c.studio?.weight ?? 0) * 1.0 + (c.actor?.weight ?? 0) * 0.85);
    const keywords = Math.min(1.2, (c.theme?.affinity ?? 0) * 1.15);
    const genre = genreAffinity * 1.35;
    const quality = qualityOf(m.rating);
    const familiar = familiarityBonus(m, profile);

    let score = consensus + people + keywords + genre + quality + laneShare * 0.9 + familiar + hasWideArt;
    let badge: RecommendBadge = "taste";
    let reason = matchedGenres.length >= 2
      ? `Matches your ${matchedGenres.slice(0, 2).join(" & ")} taste`
      : matchedGenres[0]
        ? `Picked for your ${matchedGenres[0]} affinity`
        : m.rating && m.rating >= 8
          ? `Critically acclaimed · ★ ${m.rating.toFixed(1)}`
          : lane === "anime"
            ? "Featured Anime pick"
            : lane === "series"
              ? "Trending Series pick"
              : "Popular Cinema pick";

    // Most specific reason first.
    if (sources >= 2) {
      reason = because(c.becauseSources.slice(0, 2));
      badge = "because";
    } else if (c.director) reason = `More from ${c.director.name}`;
    else if (c.studio) reason = `From ${c.studio.name}`;
    else if (c.actor) reason = `Starring ${c.actor.name}`;
    else if (c.becauseOf) {
      reason = because([c.becauseOf]);
      badge = "because";
    } else if (c.theme) reason = c.theme.genre && c.theme.genre !== c.theme.label ? `${c.theme.label} · ${c.theme.genre} for your taste` : `${c.theme.label} for your taste`;

    if (c.inWatchlist) {
      // Balance My List presence in "For you" so it recommends new discoveries alongside saved items.
      score += 0.95 + c.watchlistRecency * 0.4;
      badge = "queue";
      reason = c.becauseOf ? `In My List · Similar to ${c.becauseOf}` : "Saved in My List · Ready to start";
    } else if (badge !== "because" && c.inAiring && lane === "anime") {
      score += 0.35;
      if (!c.director && !c.studio && !c.actor && !c.theme) {
        badge = "fresh";
        if (!matchedGenres.length) reason = m.nextAiring ? `Simulcast Episode ${m.nextAiring.episode} airing soon` : "Airing weekly this season";
      }
    } else if (badge !== "because" && c.inFresh) {
      score += 0.4;
      if (!c.director && !c.studio && !c.actor && !c.theme) {
        badge = "fresh";
        if (!matchedGenres.length) reason = "Fresh arrival matching your calibration";
      }
    } else if (badge !== "because" && (c.inAcclaimed || (m.rating ?? 0) >= 8.2)) {
      score += 0.3;
      if (!c.director && !c.studio && !c.actor && !c.theme) badge = "gem";
    }

    if (mode === "acclaimed") {
      score = ratingScore * 2.8 + (c.inAcclaimed ? 1.1 : 0) + genreAffinity * 0.7 + hasWideArt;
      badge = "gem";
      reason = m.rating ? `Critically acclaimed · ★ ${m.rating.toFixed(1)}` : "Highly rated highlight";
    } else if (mode === "surprise") {
      const outside = primaryGenre && !normGenres.includes(primaryGenre) ? 1.35 : 0;
      const novel = c.inWatchlist ? -0.6 : 0.3;
      score = ratingScore * 2.0 + outside + novel + hasWideArt + ((m.key.length % 7) * 0.04);
      badge = "gem";
      reason = normGenres[0]
        ? `A ${normGenres[0]} change of pace${m.rating ? ` · ★ ${m.rating.toFixed(1)}` : ""}`
        : "Curated discovery outside your routine";
    } else if (mode === "queue") {
      score = 2.4 + c.watchlistRecency * 1.4 + ratingScore * 0.8 + genreAffinity * 0.8;
      badge = "queue";
      reason = c.becauseOf ? `From My List · Like ${c.becauseOf}` : "Saved in My List · Ready tonight";
    } else if (mode === "because" && c.becauseOf) {
      score = 2.4 - c.becauseRank * 0.06 + Math.min(1.7, (sources - 1) * 0.85) + ratingScore * 0.9 + genreAffinity * 0.6 + people * 0.4;
      badge = "because";
      reason = because(sources >= 2 ? c.becauseSources.slice(0, 2) : [c.becauseOf]);
    }

    const showMatchPct = hasSignals && (mode === "for-you" || mode === "because" || mode === "queue");
    // An absolute match, not stretched across the pool: weak matches read as weak.
    const signal = clamp01((genre + Math.min(2.2, consensus) + people + keywords + Math.max(0, quality) * 0.5 + (c.inWatchlist ? 0.6 : 0)) / 4.2);

    return {
      media: m,
      score,
      matchPct: Math.round(Math.max(72, Math.min(98, 72 + signal * 26))),
      showMatchPct,
      reason,
      badge,
      seedTitle: c.becauseOf,
      inWatchlist: c.inWatchlist,
    };
  });

  scored.sort((a, b) => b.score - a.score || (b.media.rating ?? 0) - (a.media.rating ?? 0));

  // Apply optional shuffle rotation across the strong candidate pool without dropping quality
  let ordered = scored;
  const rotWindow = Math.min(ordered.length, Math.max(limit * 3, 12));
  if (shuffleOffset > 0 && rotWindow > limit) {
    const head = ordered.slice(0, rotWindow);
    const shift = shuffleOffset % Math.max(1, head.length - 1);
    ordered = [...head.slice(shift), ...head.slice(0, shift), ...ordered.slice(rotWindow)];
  }

  // Enforce lane variety & avoid saturating "for-you" with My List items
  let picks: RecommendedPick[];
  if (mode === "for-you" && ordered.length > limit) {
    const remaining = [...ordered];
    const selected: (RecommendedPick & { inWatchlist?: boolean })[] = [];
    const firstWithBackdrop = remaining.findIndex((p, idx) => idx < 5 && p.media.backdrop && !p.inWatchlist);
    const fallbackBackdrop = firstWithBackdrop >= 0 ? firstWithBackdrop : remaining.findIndex((p, idx) => idx < 5 && p.media.backdrop);
    if (fallbackBackdrop > 0) {
      selected.push(remaining.splice(fallbackBackdrop, 1)[0]);
    } else if (remaining.length) {
      selected.push(remaining.shift()!);
    }
    while (selected.length < limit && remaining.length) {
      const watchlistUsed = selected.filter((s) => s.inWatchlist).length;
      const counts = new Map<Lane, number>();
      for (const s of selected) counts.set(laneOf(s.media), (counts.get(laneOf(s.media)) ?? 0) + 1);
      const nonWlCount = remaining.filter((r) => !r.inWatchlist).length;
      const diverseIdx = remaining.findIndex((c) => {
        if (c.inWatchlist && watchlistUsed >= 1 && nonWlCount > 0) return false;
        if (lens === "all" && (counts.get(laneOf(c.media)) ?? 0) >= 2) return false;
        return true;
      });
      const fallbackIdx = remaining.findIndex((c) => !(c.inWatchlist && watchlistUsed >= 1 && nonWlCount > 0));
      const takeIdx = diverseIdx >= 0 && diverseIdx < 10 ? diverseIdx : fallbackIdx >= 0 ? fallbackIdx : 0;
      selected.push(remaining.splice(takeIdx, 1)[0]);
    }
    picks = selected.map(({ inWatchlist: _, ...rest }) => rest);
  } else {
    const remaining = [...ordered];
    const firstWithBackdrop = remaining.findIndex((p, idx) => idx < 4 && p.media.backdrop);
    if (firstWithBackdrop > 0) {
      const [lead] = remaining.splice(firstWithBackdrop, 1);
      picks = [lead, ...remaining.slice(0, limit - 1)].map(({ inWatchlist: _, ...rest }) => rest);
    } else {
      picks = remaining.slice(0, limit).map(({ inWatchlist: _, ...rest }) => rest);
    }
  }

  return { picks, topGenres, hasSignals };
}

/** Build up to two personalized below-the-fold shelves tuned to the viewer's top genres & taste. */
export function buildTasteShelves(opts: {
  topGenres: readonly string[];
  hasSignals: boolean;
  progress: ProgressEntry[];
  candidates: Media[];
  excludeKeys?: ReadonlySet<string>;
  lens: "all" | Lane;
}): TasteShelf[] {
  const { topGenres, hasSignals, progress, candidates, excludeKeys = new Set(), lens } = opts;
  if (!hasSignals || !topGenres.length || !candidates.length) return [];

  const doneOrActive = new Set<string>(excludeKeys);
  for (const p of progress) {
    if (p.finished || p.caughtUp || p.position > 15 || p.upNext) doneOrActive.add(p.media.key);
  }

  const dedup = new Map<string, Media>();
  for (const m of candidates) {
    if (doneOrActive.has(m.key) || isUnreleasedMedia(m)) continue;
    if (lens !== "all" && laneOf(m) !== lens) continue;
    if (!dedup.has(m.key)) dedup.set(m.key, m);
  }
  const pool = [...dedup.values()];
  const shelves: TasteShelf[] = [];
  const usedInShelves = new Set<string>();

  const g1 = topGenres[0];
  const g1Low = g1.toLowerCase();
  const g1Items = pool
    .filter((m) => normalizeGenres(m.genres).some((g) => g.toLowerCase() === g1Low))
    .sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))
    .slice(0, 14);
  if (g1Items.length >= 4) {
    g1Items.forEach((m) => usedInShelves.add(m.key));
    shelves.push({
      id: `taste-genre-${g1Low}`,
      eyebrow: "Tuned to your library & watch history",
      title: `Because you gravitate to`,
      accentWord: g1,
      items: g1Items,
    });
  }

  const g2 = topGenres[1];
  const gemItems = pool
    .filter((m) => {
      if (usedInShelves.has(m.key)) return false;
      const genres = normalizeGenres(m.genres);
      const matchesSecond = g2 ? genres.some((g) => g.toLowerCase() === g2.toLowerCase()) : true;
      return matchesSecond && (m.rating ?? 0) >= 7.6;
    })
    .sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))
    .slice(0, 14);
  if (gemItems.length >= 4) {
    shelves.push({
      id: "taste-gems",
      eyebrow: g2 ? `Highly rated ${g2} highlights` : "Critically rated for your profile",
      title: "Curated",
      accentWord: "standouts",
      items: gemItems,
    });
  }

  return shelves;
}

export type RecommendationRowKind = "because" | "director" | "actor" | "studio" | "theme" | "gems" | "collection";

export interface RecommendationRow {
  id: string;
  kind: RecommendationRowKind;
  eyebrow?: string;
  title: string;
  accentWord: string;
  items: Media[];
}

const ROW_MAX = 14;
const ROW_MIN = 4;

/**
 * Netflix-style personal rows: "Because you watched X" for several seeds, more from a favourite
 * director or studio, a theme row, a recurring actor, an unfinished franchise and hidden gems.
 * No title appears in two rows, a row needs at least four titles (a collection two), and nothing
 * watched, in progress, dismissed, unreleased or a sequel of a watched anime shows up.
 */
export function buildRecommendationRows(opts: {
  progress: ProgressEntry[];
  watchlist: { media: Media; addedAt: number }[];
  lens: "all" | Lane;
  /** Seed details in seed order (most engaged first). */
  seedDetails: readonly MediaDetail[];
  personPools?: readonly PersonPool[];
  discoverPools?: readonly (DiscoverPool & { kind?: "theme" | "gems" })[];
  collection?: { name: string; parts: Media[] } | null;
  /** Catalog titles to draw hidden gems from when there is no discover pool for them. */
  gemsFallback?: readonly Media[];
  dismissed?: ReadonlySet<string>;
  dismissedGenres?: readonly string[];
  seedGenres?: readonly string[];
  /** Already on screen elsewhere (top picks, Continue watching). */
  excludeKeys?: ReadonlySet<string>;
  /** Leaves a title out for any other reason. */
  skip?: (m: Media) => boolean;
  signals?: TasteSignals;
  maxRows?: number;
  /** Only these kinds of row, at most this many of each. Without it, every kind the viewer has. */
  only?: Partial<Record<RecommendationRowKind, number>>;
  now?: number;
}): RecommendationRow[] {
  const {
    progress,
    watchlist,
    lens,
    seedDetails,
    personPools = [],
    discoverPools = [],
    collection,
    gemsFallback = [],
    dismissed = new Set<string>(),
    excludeKeys = new Set<string>(),
    skip,
    signals = NO_SIGNALS,
    maxRows = 6,
    only,
    now = Date.now(),
  } = opts;
  if (!seedDetails.length && !personPools.length && !discoverPools.length) return [];

  const catalogByKey = new Map<string, Media>(seedDetails.map((d) => [d.key, d]));
  const profile = buildTasteProfile(progress, watchlist, seedDetails, catalogByKey, {
    now,
    seedGenres: opts.seedGenres,
    dismissedGenres: opts.dismissedGenres,
    signals,
  });
  const lovedKeys = new Set(signals.loved.map((l) => l.media.key));
  const fit = tasteFit(profile);
  const watched = watchedFilter(progress, signals);
  const used = new Set<string>(excludeKeys);
  const seedKeys = new Set(seedDetails.map((d) => d.key));

  const eligible = (m: Media) =>
    !used.has(m.key) &&
    !seedKeys.has(m.key) &&
    !dismissed.has(m.key) &&
    !isUnreleasedMedia(m) &&
    !watched(m) &&
    !skip?.(m) &&
    Boolean(m.poster || m.backdrop) &&
    (lens === "all" || laneOf(m) === lens);

  /** Keep the source's own order as the main signal, nudged by taste fit and quality. */
  const rank = (items: readonly Media[], keepOrder = 0.04) => {
    const seen = new Set<string>();
    return items
      .filter((m) => {
        if (seen.has(m.key) || !eligible(m)) return false;
        seen.add(m.key);
        return true;
      })
      .map((m, idx) => ({
        m,
        s: -idx * keepOrder + fit(m),
      }))
      .sort((a, b) => b.s - a.s)
      .map((x) => x.m);
  };

  const rows: RecommendationRow[] = [];
  const commit = (row: Omit<RecommendationRow, "items">, items: Media[], min = ROW_MIN) => {
    if (rows.length >= maxRows) return false;
    if (only && rows.filter((r) => r.kind === row.kind).length >= (only[row.kind] ?? 0)) return false;
    const picked = items.slice(0, ROW_MAX);
    if (picked.length < min) return false;
    picked.forEach((m) => used.add(m.key));
    rows.push({ ...row, items: picked });
    return true;
  };

  const becauseRow = (d: MediaDetail | undefined) => {
    if (!d) return false;
    return commit(
      { id: `because-${d.key}`, kind: "because", eyebrow: lovedKeys.has(d.key) ? "Because you loved" : "Because you watched", title: "More like", accentWord: d.title },
      rank(d.related),
    );
  };

  const pool = (kind: PersonPool["kind"]) => personPools.find((p) => p.kind === kind && p.items.length);
  const personRow = (p: PersonPool | undefined) => {
    if (!p) return false;
    const ranked = rank(p.items, 0.06);
    if (p.kind === "director")
      return commit({ id: `director-${p.name}`, kind: "director", eyebrow: p.role === "Created by" ? "From the creator you keep watching" : "From the director you keep watching", title: "More from", accentWord: p.name }, ranked);
    if (p.kind === "studio")
      return commit({ id: `studio-${p.name}`, kind: "studio", eyebrow: "The studio behind your favourites", title: "From", accentWord: p.name }, ranked);
    return commit({ id: `actor-${p.name}`, kind: "actor", eyebrow: "Someone you keep watching", title: "Starring", accentWord: p.name }, ranked);
  };

  const themeRow = () => {
    const t = discoverPools.find((p) => (p.kind ?? "theme") === "theme" && p.items.length);
    if (!t) return false;
    return commit(
      { id: `theme-${t.label}`, kind: "theme", eyebrow: "Tuned to your taste", title: t.label, accentWord: t.genre && t.genre !== t.label ? t.genre.toLowerCase() : "for you" },
      rank(t.items, 0.03),
    );
  };

  const gemsRow = () => {
    const g = discoverPools.find((p) => p.kind === "gems" && p.items.length);
    const genre = g?.genre ?? profile.topGenres[0];
    const source = g ? g.items : gemsFallback.filter((m) => !genre || normalizeGenres(m.genres).includes(genre));
    const items = rank(source.filter((m) => (m.rating ?? 0) >= 7.6), 0.02);
    return commit({ id: "gems", kind: "gems", eyebrow: genre ? `Highly rated ${genre.toLowerCase()} you haven't seen` : "Highly rated for your taste", title: "Hidden", accentWord: "gems" }, items);
  };

  const collectionRow = () => {
    if (!collection) return false;
    return commit(
      { id: `collection-${collection.name}`, kind: "collection", eyebrow: "Finish the story", title: "Complete", accentWord: collection.name },
      collection.parts.filter(eligible),
      2,
    );
  };

  // Seeds for "Because you watched": the first, then one from a different lane when there is one.
  const [seed1, ...restSeeds] = seedDetails;
  const seed2 = restSeeds.find((d) => laneOf(d) !== (seed1 && laneOf(seed1))) ?? restSeeds[0];
  const laterSeeds = restSeeds.filter((d) => d !== seed2);

  becauseRow(seed1);
  personRow(pool("director") ?? pool("studio"));
  becauseRow(seed2);
  themeRow();
  personRow(pool("actor"));
  collectionRow();
  for (const d of laterSeeds) becauseRow(d);
  gemsRow();
  return rows;
}
