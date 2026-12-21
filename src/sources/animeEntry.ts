import { resolveCourEpisodeMapping } from "../lib/animeMapping";
import { anilistEntryNames } from "../lib/anilist";
import { isFilm, type MediaDetail, type PlaybackRequest } from "../lib/types";
import { isSubtitleDrop, normalizeMatchTitle } from "./titleMatch";

/**
 * Finding an anime season on a site that lists every season, and often every half of one, as a show
 * of its own ("Black Clover", "Black Clover 2nd Season", "Attack on Titan Season 3 Part 2").
 *
 * A request carries the show's general title, so "closest title wins" always lands on season 1 and
 * plays the wrong episode. What identifies the entry is the season's own name, its season and part
 * number, and its year. When those don't point at one entry nothing is picked: another server is
 * better than another season.
 */

export interface EntryLabel {
  base: string;
  season?: number;
  part?: number;
  /** "The Final Season": which number that is, the title doesn't say. */
  final?: boolean;
  /** "Overlord II" reads as base "overlord", number 2; "Mob Psycho 100" shows why it's only a maybe. */
  bare?: { base: string; season: number };
}

/** Take the season and part off the end of a title. */
export function parseEntryLabel(raw: string): EntryLabel {
  let base = normalizeMatchTitle(raw).replace(/\s+tv$/, "");
  const out: EntryLabel = { base };
  const take = (...patterns: RegExp[]): number | undefined => {
    for (const re of patterns) {
      const m = base.match(re);
      if (!m) continue;
      base = m[1];
      return Number(m[2]);
    }
    return undefined;
  };
  out.part = take(/^(.+?)\s+(?:part|cour)\s*(\d{1,2})$/, /^(.+?)\s+(\d{1,2})(?:st|nd|rd|th)\s+(?:part|cour)$/);
  out.season = take(/^(.+?)\s+(?:season|series|s)\s*(\d{1,2})$/, /^(.+?)\s+(\d{1,2})(?:st|nd|rd|th)\s+season$/, /^(.+?)\s*第?\s*(\d{1,2})\s*期$/);
  if (out.season == null) {
    const final = base.match(/^(.+?)\s+(?:the\s+)?final\s+season$/);
    if (final) {
      base = final[1];
      out.final = true;
    } else {
      const bare = base.match(/^(.+?)\s+(\d{1,2})$/);
      if (bare) out.bare = { base: bare[1], season: Number(bare[2]) };
    }
  }
  out.base = base;
  return out;
}

export interface AnimeEntry {
  film: boolean;
  /** What this very season (or part) is called; the best thing to search for first. */
  names: string[];
  /** The show's titles without any season or part. */
  bases: string[];
  season: number;
  part: number;
  year?: number;
  /** Nothing older than this can be it. */
  minYear?: number;
  /** Episode number inside this entry, and inside the whole season. */
  episode: number;
  seasonEpisode: number;
}

export interface EntryCard {
  titles: string[];
  type: string;
  /** 0 when the site doesn't say. */
  year: number;
  eps: number;
}

/** "Sousou no Frieren (2026)": a site's way to name a continuation that shares its show's title. */
const NAMED_BY_YEAR = /[([]\s*(?:19|20)\d{2}\s*[)\]]\s*$/;
const GENERIC_NAME = /^(?:season|part|cour|specials?)\s*\d*$/i;
const compact = (norm: string) => norm.replace(/ /g, "");
const uniq = (list: (string | null | undefined)[]) => [...new Set(list.filter((t): t is string => !!t?.trim()).map((t) => t.trim()))];

/** Look the season's own name up without letting a slow answer hold the search. */
async function lookUpNames(id: number, signal?: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), 3_000);
    signal?.addEventListener("abort", () => resolve(null), { once: true });
  });
  try {
    return await Promise.race([anilistEntryNames(id).catch(() => null), gaveUp]);
  } finally {
    clearTimeout(timer);
  }
}

/** Work out which season, part and episode a request means, in the terms such sites use. */
export async function animeEntryFor(req: PlaybackRequest, signal?: AbortSignal): Promise<AnimeEntry> {
  const media = req.media as MediaDetail & { isAnimeMovie?: boolean };
  const own = uniq([media.originalTitle, media.title, ...(media.synonyms ?? [])]);
  const film = isFilm(media) || Boolean((req as { isAnimeMovie?: boolean }).isAnimeMovie) || Boolean(media.isAnimeMovie);
  if (film) {
    return { film, names: own, bases: [], season: 1, part: 1, year: media.year, episode: 1, seasonEpisode: 1 };
  }

  const wanted = req.season ?? media.initialSeason ?? 1;
  const seasonEpisode = req.episode ?? req.courEpisode ?? 1;
  const season = [...(media.seasons ?? []), ...(media.specials ?? [])].find((s) => s.number === wanted);
  const cours = season?.cours ?? [];
  const courAt = cours.findIndex((c) => seasonEpisode >= c.startEpisode && seasonEpisode <= c.endEpisode);
  const cour = cours[courAt >= 0 ? courAt : seasonEpisode > (cours.at(-1)?.endEpisode ?? Infinity) ? cours.length - 1 : 0];
  const courIndex = cour ? cours.indexOf(cour) : 0;
  const fromTmdb = media.key.startsWith("tmdb:");

  let episode = req.courEpisode;
  let entryId = cour?.anilistId ?? season?.anilistId ?? (fromTmdb ? undefined : (Number(media.key.match(/^anilist:(\d+)$/)?.[1]) || undefined));
  if (fromTmdb && (episode == null || entryId == null)) {
    // Ask by the TMDB season only: an id already on the page can belong to its first season.
    const mapped = await resolveCourEpisodeMapping({ key: media.key, kind: media.kind, tmdbId: media.tmdbId, season: wanted, episode: seasonEpisode }, signal);
    if (mapped.anilistId || mapped.malId) episode ??= mapped.courEpisode;
    entryId ??= mapped.anilistId;
  }

  const firstNames = new Set((media.seasons?.find((s) => s.number === 1)?.cours ?? []).slice(0, 1).map((c) => normalizeMatchTitle(c.title)));
  const isFirst = wanted === 1 && courIndex === 0;
  // The page's titles name this season only when it is the one the page was opened on.
  const pageIsThis = courIndex === 0 && wanted === (media.initialSeason ?? (media.seasons?.length || req.season != null ? 1 : wanted));

  let names = uniq([cour && !GENERIC_NAME.test(cour.title.trim()) ? cour.title : undefined]);
  let year = cour?.year ?? (courIndex === 0 ? season?.year : undefined);
  if (!isFirst && !names.length && entryId && !signal?.aborted) {
    const found = await lookUpNames(entryId, signal);
    if (found) {
      names = uniq(found.names);
      year = found.year ?? year;
    }
  }
  if (pageIsThis) {
    names = uniq([...names, ...own]);
    year ??= media.year;
  }
  // A later season that shares season 1's exact name can't be told apart by it.
  if (!isFirst) names = names.filter((n) => !firstNames.has(normalizeMatchTitle(n)));

  const labels = names.map(parseEntryLabel);
  const labelled = labels.find((l) => l.season != null);
  const parted = labels.find((l) => l.part != null);
  // A page opened on "Dr. Stone: Stone Wars" names that season, not the show.
  const pageNamesShow = pageIsThis || (media.initialSeason ?? 1) === 1;
  const ownLabels = own.map(parseEntryLabel).filter((l) => pageNamesShow || l.season != null || l.part != null || l.final);
  const bases = uniq([...labels, ...ownLabels, ...[...firstNames].map(parseEntryLabel)].map((l) => l.base));
  return {
    film,
    names,
    bases,
    // The number in the season's own name is the one the sites copy; ours counts entries.
    season: labelled?.season ?? wanted,
    part: parted?.part ?? (labelled ? 1 : courIndex + 1),
    year,
    minYear: media.year,
    episode: episode ?? seasonEpisode,
    seasonEpisode,
  };
}

const isLatin = (t: string) => /^[^\u0250-\uffff]+$/.test(t.normalize("NFKD").replace(/[\u0300-\u036f\u2010-\u201f]/g, ""));

/** Search terms, most specific first: the season's own name, then the show's. */
export function entryQueries(entry: AnimeEntry, req: PlaybackRequest, limit = 3): string[] {
  const seen = new Set<string>();
  // The season's own name isn't known (AniList slow, no id): ask for it the way most sites write it.
  const show = [req.media.title, req.media.originalTitle].find((t) => t && isLatin(t));
  const label = show && !entry.film && !entry.names.length && entry.season > 1 ? parseEntryLabel(show) : undefined;
  const guess = show && label ? `${label.season != null || label.part != null || label.final ? label.base : show} Season ${entry.season}` : undefined;
  const all = uniq([entry.names[0], guess, req.media.originalTitle, req.media.title, ...entry.bases]).filter((t) => {
    const norm = normalizeMatchTitle(t);
    return norm && !seen.has(norm) && seen.add(norm);
  });
  // Titles come in many languages; these sites are searched by romaji or English.
  return [...all.filter(isLatin), ...all.filter((t) => !isLatin(t))].slice(0, limit);
}

const numbers = (norm: string) => (norm.match(/\d+/g) ?? []).join(" ");

/** 0..1 closeness of two normalized Latin titles; 0 when either is in another script. */
function closeness(a: string, b: string): number {
  // eslint-disable-next-line no-control-regex
  if (a.length < 6 || b.length < 6 || /[^\x00-\x7f]/.test(a + b)) return 0;
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = a[i - 1] === b[j - 1] ? diagonal : 1 + Math.min(diagonal, above, row[j - 1]);
      diagonal = above;
    }
  }
  return 1 - row[b.length] / Math.max(a.length, b.length);
}

interface CardFit {
  score: number;
  episode: number;
  /** Both years were known and agreed. */
  dated: boolean;
  /** Could be the second half of a season whose first half we want. */
  maybeLater: boolean;
}

function assessCard(entry: AnimeEntry, card: EntryCard): CardFit | null {
  const type = card.type.trim().toLowerCase();
  const isMovie = /\bmovie\b|\bfilm\b/.test(type);
  if (entry.film ? /^tv(?:$|[\s_](?:series|short))/.test(type) : isMovie && entry.season > 0) return null;

  const dated = card.year > 0 && entry.year != null;
  const yearsApart = dated ? Math.abs(card.year - entry.year!) : 0;
  if (yearsApart > 1) return null;
  if (!dated && card.year > 0 && entry.minYear != null && card.year < entry.minYear - 1) return null;

  const names = entry.names.map(normalizeMatchTitle).filter(Boolean);
  const sameName = new Set(names.map(compact));
  const bases = new Set(entry.bases.map(compact));
  // One card for the whole season, where our catalog splits it: its episodes run on.
  const holdsWholeSeason = entry.part > 1 && card.eps >= entry.seasonEpisode;
  const unparted = new Set(names.map((n) => compact(n.replace(/\s+(?:part|cour)\s*\d+$/, ""))));
  const continues = entry.season > 1 || entry.part > 1;

  let score = 0;
  let episode = entry.episode;
  const offer = (s: number, ep = entry.episode) => {
    if (s > score) {
      score = s;
      episode = ep;
    }
  };

  for (const raw of card.titles) {
    const norm = normalizeMatchTitle(raw);
    if (!norm) continue;
    if (sameName.has(compact(norm))) offer(100);
    if (entry.film) {
      if (dated && yearsApart === 0 && names.some((n) => isSubtitleDrop(norm, n) || isSubtitleDrop(n, norm))) offer(50);
    } else {
      const label = parseEntryLabel(raw);
      if (!label.final && entry.season > 0 && bases.has(compact(label.base)) && (label.season ?? 1) === entry.season) {
        if ((label.part ?? 1) === entry.part) offer(80);
        else if (label.part == null && holdsWholeSeason) offer(50, entry.seasonEpisode);
      }
      if (label.bare && entry.part === 1 && label.bare.season === entry.season && bases.has(compact(label.bare.base))) offer(70);
      if (unparted.has(compact(norm))) {
        if (entry.part === 1) offer(90);
        else if (holdsWholeSeason) offer(50, entry.seasonEpisode);
      }
      // Only the very same year will do here: the parts of one show are often a year apart.
      if (continues && dated && yearsApart === 0 && NAMED_BY_YEAR.test(raw) && label.part == null && !label.final) {
        const sameShow = label.season != null ? label.season === entry.season && entry.part > 1 : true;
        if (sameShow && (bases.has(compact(label.base)) || unparted.has(compact(norm)))) offer(75);
      }
    }
    // Small spelling differences ("Ryuusui" / "Ryusui"), when the year agrees and no number differs.
    if (dated && score === 0) {
      for (const n of names) {
        const close = numbers(n) === numbers(norm) ? closeness(n, norm) : 0;
        if (close >= 0.88) offer(40 * close);
      }
    }
  }
  if (!score) return null;
  // Two halves in one year share a name, and only the second carries the year.
  const maybeLater = !entry.film && entry.part === 1 && NAMED_BY_YEAR.test(card.titles[0] ?? "");
  return { score: score + (dated ? 6 - yearsApart * 4 : 0) - (maybeLater ? 3 : 0), episode, dated, maybeLater };
}

export interface EntryPick<T> {
  card: T;
  /** The episode number to ask this card for. */
  episode: number;
  /** Named and dated as wanted: more search results can't turn up a better one. */
  sure: boolean;
}

/** The card that is the wanted season; null when none is, or when it's unsure. */
export function pickEntryCard<T extends EntryCard>(cards: readonly T[], entry: AnimeEntry): EntryPick<T> | null {
  const fits = cards
    .map((card) => ({ card, fit: assessCard(entry, card) }))
    .filter((f): f is { card: T; fit: CardFit } => f.fit != null)
    .sort((a, b) => b.fit.score - a.fit.score);
  const top = fits[0];
  if (!top) return null;
  // Same name, and no year to choose by: it could be the remake.
  if (!top.fit.dated && fits[1] && fits[1].fit.score === top.fit.score) return null;
  return { card: top.card, episode: top.fit.episode, sure: top.fit.dated && !top.fit.maybeLater && top.fit.score >= 80 };
}

/**
 * Run a site's searches side by side and settle on the wanted season: at once when one of them
 * brings a sure match, otherwise from everything they found together.
 */
export async function findEntryCard<T extends EntryCard & { sid: string }>(
  entry: AnimeEntry,
  queries: readonly string[],
  search: (query: string) => Promise<T[]>,
): Promise<EntryPick<T> | null> {
  const found = new Map<string, T>();
  let failure: unknown;
  const pick = () => pickEntryCard([...found.values()], entry);
  return new Promise((resolve, reject) => {
    let open = queries.length;
    if (!open) return resolve(null);
    for (const q of queries) {
      search(q)
        .then(
          (cards) => {
            for (const c of cards) if (!found.has(c.sid)) found.set(c.sid, c);
            const hit = pick();
            if (hit?.sure) resolve(hit);
          },
          (err) => void (failure ??= err),
        )
        .finally(() => {
          open -= 1;
          if (open) return;
          const hit = pick();
          // Nothing found while a search failed says nothing about the site's catalogue.
          if (!hit && failure) reject(failure);
          else resolve(hit);
        });
    }
  });
}
