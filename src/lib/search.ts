import { searchAnime } from "./anilist";
import { normTitle } from "./format";
import { searchTmdb, searchTmdbPeople, type PersonHit } from "./tmdb";
import type { Media } from "./types";
import { isFilm } from "./types";

/** "dune 2021" → { text: "dune", year: 2021 }. A number that can't be a release year ("Blade Runner 2049") stays in the text. */
export function parseQuery(q: string): { text: string; year?: number } {
  const m = q.trim().match(/^(.*\S)\s+\(?((?:19|20)\d{2})\)?$/);
  if (!m) return { text: q.trim() };
  const year = Number(m[2]);
  return year <= new Date().getFullYear() + 2 ? { text: m[1], year } : { text: q.trim() };
}

/** One typo is forgiven in words long enough for it to be a typo rather than another word. */
function near(a: string, b: string) {
  if (a === b) return true;
  if (a.length < 5 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (a.length < b.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

/** How well one title answers one query: exact > starts with > every word > partial > near miss. */
function textScore(t: string, nq: string) {
  if (!nq) return 0;
  if (t === nq) return 100;
  if (t.startsWith(nq)) return 75 - Math.min(20, (t.length - nq.length) / 2);
  const qw = nq.split(" "), tw = t.split(" ");
  if (qw.every((w) => t.includes(w))) return 55;
  if (t.includes(nq)) return 40;
  // Each word of the query starts, or nearly spells, a word of the title ("jujutu kaisen").
  if (qw.every((w) => tw.some((x) => x.startsWith(w) || near(x, w)))) return 46;
  // The query merely contains a short title ("Kaisen" inside "jujutu kaisen"): a weak lead.
  if (t.length >= 4 && nq.includes(t)) return 20;
  return 0;
}

/** The words of a title by their letters and digits alone: "Spider-Man" is spider, man and "M*A*S*H" four of one letter. */
const bareWords = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f'’`]/g, "")
    .replace(/&/g, " and ")
    .split(/\s+/)
    .filter((w) => !/^(the|a|an)$/.test(w))
    .flatMap((w) => w.split(/[^\p{L}\p{N}\p{M}]+/u))
    .filter(Boolean);

/**
 * The word at which `typed` can be read straight across the gaps between words, or -1. It has to
 * end where a word does, unless it is long enough not to be chance ("her" isn't in "He Returns").
 */
function readAcross(words: readonly string[], typed: string): number {
  return words.findIndex((_, i) => {
    let run = "";
    for (let j = i; j < words.length && run.length < typed.length; j++) run += words[j];
    return run === typed || (typed.length >= 5 && run.startsWith(typed));
  });
}

/** textScore, where spaces, hyphens and other marks make no difference: "spiderman" is "Spider-Man". */
function titleScore(title: string, query: string) {
  const t = normTitle(title), nq = normTitle(query);
  const spelled = textScore(t, nq);
  const words = bareWords(title), typed = bareWords(query).join("");
  if (!nq || !typed) return spelled;
  const whole = words.join("");
  if (whole === typed) return 100;
  if (readAcross(words, typed) === 0) return Math.max(spelled, 75 - Math.min(20, (whole.length - typed.length) / 2));
  if (nq.split(" ").every((w) => t.includes(w) || readAcross(words, w) >= 0)) return Math.max(spelled, 55);
  return spelled;
}

/**
 * How many people it takes, in each catalog's own count: up to `few` a rating says little, from
 * `many` on everybody knows the title. TMDB counts votes; AniList counts everyone who has it on
 * their list, which is far more, so the two numbers can't be compared as they are.
 */
const TMDB_VOTES = { few: 25, many: 20_000 };
const ANILIST_MEMBERS = { few: 2_000, many: 300_000 };
/** The rating a title is taken to have until enough people have voted. */
const USUAL_RATING = 6;
/** Less than what an exact title is ahead of one that only starts the same. */
const FAME_LIFT = 16;

/** What people think of it and how many know it. Without a count: the rating as it is, and a middling lift. */
function standing(m: Media) {
  const rating = m.rating ?? USUAL_RATING, n = m.voteCount;
  if (n == null) return rating * 1.2 + FAME_LIFT / 2;
  const { few, many } = m.key.startsWith("anilist:") ? ANILIST_MEMBERS : TMDB_VOTES;
  const fame = Math.min(1, Math.max(0, Math.log(n / few) / Math.log(many / few)));
  return ((rating * n + USUAL_RATING * few) / (n + few)) * 1.2 + fame * FAME_LIFT;
}

/**
 * Series and anime get a small nudge over spin-off movies with the same name, so typing
 * "Jujutsu Kaisen" shows the show first and "Jujutsu Kaisen 0" still finds the film.
 * A year in the query lifts the release from that year.
 */
function relevance(m: Media, q: string, position: number) {
  const { text: stripped, year } = parseQuery(q);
  let text = 0;
  for (const t of [m.title, m.originalTitle]) if (t) for (const f of new Set([q, stripped])) text = Math.max(text, titleScore(t, f));
  const wantsMovie = /\b(movie|film)\b/i.test(q);
  const kind = isFilm(m) ? (wantsMovie ? 8 : 0) : wantsMovie ? 0 : 8;
  const quality = standing(m) + (m.poster ? 3 : -10);
  const when = year && m.year ? (m.year === year ? 30 : Math.abs(m.year - year) === 1 ? 8 : -6) : 0;
  return text + kind + quality + when - position * 0.8;
}

/** Recent searches, so retyping, backspacing or reopening the palette answers instantly. */
const TTL = 10 * 60_000;
const MAX = 40;
const memo = new Map<string, { at: number; value: Media[] }>();
const inflight = new Map<string, Promise<Media[]>>();

/** A cached answer for this exact query, if there is a fresh one (no request made). */
export function peekSearch(term: string): Media[] | undefined {
  const hit = memo.get(term.trim().toLowerCase());
  return hit && Date.now() - hit.at < TTL ? hit.value : undefined;
}

/** Both catalogs for one piece of text, ranked against the query the viewer actually typed. */
/** Every catalog that was asked failed, or the ones that answered found nothing while another failed. */
export class SearchUnavailableError extends Error {
  constructor() {
    super("The catalogs couldn't be reached");
    this.name = "SearchUnavailableError";
  }
}

async function fetchBoth(text: string, term: string): Promise<Media[]> {
  const [ra, rb] = await Promise.allSettled([searchTmdb(text), searchAnime(text)]);
  const a = ra.status === "fulfilled" ? ra.value : [];
  const b = rb.status === "fulfilled" ? rb.value : [];
  // An empty answer only means "nothing by that name" if every catalog really answered. A rate
  // limit or a dropped connection used to show up as "No results" for titles that exist.
  if (!a.length && !b.length && (ra.status === "rejected" || rb.status === "rejected")) throw new SearchUnavailableError();
  const aniTitles = new Set(b.flatMap((m) => [normTitle(m.title), m.originalTitle ? normTitle(m.originalTitle) : ""]).filter(Boolean));
  // AniList films by title -> years, so a TMDB anime film (kind "movie") collapses into its AniList
  // twin while a same-titled live-action film from another year survives.
  const aniFilmYears = new Map<string, number[]>();
  for (const m of b) {
    if (!isFilm(m)) continue;
    for (const t of [m.title, m.originalTitle]) {
      if (!t) continue;
      const k = normTitle(t);
      aniFilmYears.set(k, [...(aniFilmYears.get(k) ?? []), m.year ?? 0]);
    }
  }
  const sameAniFilm = (m: Media) =>
    isFilm(m)
    && [m.title, m.originalTitle].some((t) =>
      !!t && (aniFilmYears.get(normTitle(t)) ?? []).some((y) => !y || !m.year || Math.abs(y - m.year) <= 1),
    );
  // TMDB lists anime too; keep its entry only when AniList didn't return the same show or film.
  const tmdb = a.filter(
    (m) => !((m.kind === "anime" && (aniTitles.has(normTitle(m.title)) || aniTitles.has(normTitle(m.originalTitle ?? "")))) || sameAniFilm(m)),
  );
  const scored = [...tmdb.map((m, i) => ({ m, s: relevance(m, term, i) })), ...b.map((m, i) => ({ m, s: relevance(m, term, i) }))];
  return scored.sort((x, y) => y.s - x.s).map((x) => x.m);
}

/**
 * The catalogs match whole words, so one typo ("jujutu kaisen") returns nothing at all.
 * Second chances: the longest words on their own, or the start of a single word. Whatever
 * comes back is kept only if its title still resembles what was typed.
 */
function looserQueries(text: string): string[] {
  const words = normTitle(text).split(" ").filter(Boolean);
  if (words.length > 1) return [...words].filter((w) => w.length >= 4).sort((x, y) => y.length - x.length).slice(0, 2);
  const w = words[0] ?? "";
  return w.length >= 5 ? [w.slice(0, Math.max(3, w.length - 2))] : [];
}

function resembles(m: Media, text: string) {
  return [m.title, m.originalTitle].some((t) => !!t && titleScore(t, text) > 0);
}

/** Search both catalogs at once and merge by relevance. Anime appears once, from AniList. */
export function searchAll(term: string): Promise<Media[]> {
  const id = term.trim().toLowerCase();
  const hit = peekSearch(id);
  if (hit) return Promise.resolve(hit);
  const running = inflight.get(id);
  if (running) return running;

  const { text } = parseQuery(term);
  const p = fetchBoth(text, term)
    .then(async (found) => {
      let value = found;
      for (const q of value.length ? [] : looserQueries(text)) {
        value = (await fetchBoth(q, term)).filter((m) => resembles(m, text));
        if (value.length) break;
      }
      // Don't remember an empty answer: it may just be a catalog that was briefly unreachable.
      if (value.length) {
        memo.set(id, { at: Date.now(), value });
        if (memo.size > MAX) {
          const oldest = memo.keys().next();
          if (!oldest.done) memo.delete(oldest.value);
        }
      }
      return value;
    })
    .finally(() => inflight.delete(id));
  inflight.set(id, p);
  return p;
}

/**
 * People whose name answers the query, best match first. A photo is required: without one it is
 * nearly always a one-credit namesake, and "Dune" shouldn't list people called Dune.
 */
export function rankPeople(hits: readonly PersonHit[], q: string, max = 6): PersonHit[] {
  const nq = normTitle(q);
  return hits
    .map((p) => ({ p, s: textScore(normTitle(p.name), nq) }))
    .filter(({ p, s }) => s >= 46 && !!p.photo && p.knownFor.length > 0)
    .sort((a, b) => b.s + Math.log2(1 + b.p.popularity) * 6 - (a.s + Math.log2(1 + a.p.popularity) * 6))
    .slice(0, max)
    .map(({ p }) => p);
}

/** Actors, directors and writers by name. A failure is an empty list: titles are the main answer. */
export const searchPeople = (term: string): Promise<PersonHit[]> => {
  const { text } = parseQuery(term);
  return searchTmdbPeople(text).then((hits) => rankPeople(hits, text)).catch(() => []);
};

/** The query is this person's name (or its start), so they belong above any title. */
export const isPersonQuery = (p: PersonHit | undefined, q: string) => {
  const nq = normTitle(q);
  return !!p && nq.includes(" ") && normTitle(p.name).startsWith(nq);
};

/** Split a title around the part that matches the query, for highlighting. */
export function matchParts(title: string, q: string): [string, string, string] | null {
  const needle = parseQuery(q).text.toLowerCase();
  if (needle.length < 2) return null;
  const i = title.toLowerCase().indexOf(needle);
  return i < 0 ? null : [title.slice(0, i), title.slice(i, i + needle.length), title.slice(i + needle.length)];
}
