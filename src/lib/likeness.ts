import { crewJobs, leadJob } from "./credits";
import { normalizeGenres } from "./recommend";
import { baseTitle } from "./titleBase";
import type { Media, MediaDetail } from "./types";

/** A title from any list. The extra facts come with its details, and count when they are there. */
export type Likable = Media & Partial<Pick<MediaDetail, "crew" | "cast" | "collectionId" | "studioIds">>;

interface Traits {
  genres: Map<string, number>;
  genreWeight: number;
  makers: Set<string>;
  cast: Set<string>;
  saga: string;
  collectionId?: number;
}

/** What each thing two titles share is worth. Genres are the only one every title has. */
const GENRES = 7;
const FRANCHISE = 4;
const MAKER = 2.2;
const ACTOR = 0.9;
const YEARS = 0.7;
const TYPE = 0.5;
/** Anime beside live action looks out of place, whatever the genres say. */
const ANIME_APART = 2.5;

/** "Dune: Part Two" and "Dune" are one saga; so are the seasons of an anime. */
function sagaOf(m: Media): string {
  const whole = (m.kind === "anime" && baseTitle(m.title)) || m.title.toLowerCase();
  const name = whole.replace(/^(the|a|an) /, "");
  const start = name.split(/:| [-–—] |, | \d| part /)[0].trim();
  // Cut down to a word like "It" or "Her", a name says nothing.
  return start.length >= 4 ? start : name.trim();
}

function traitsOf(m: Likable, rarity: (genre: string) => number): Traits {
  const genres = new Map(normalizeGenres(m.genres).map((g) => [g.toLowerCase(), rarity(g.toLowerCase())]));
  const from = m.key.startsWith("anilist:") ? "anilist" : "tmdb";
  const makers = new Set<string>();
  const lead = leadJob(m);
  for (const c of m.crew ?? []) if (crewJobs(c).some((j) => lead.re.test(j))) makers.add(`${c.source ?? from}:${c.id ?? c.name}`);
  for (const s of m.studioIds ?? []) makers.add(`studio:${s.id}`);
  return {
    genres,
    genreWeight: [...genres.values()].reduce((a, b) => a + b, 0),
    makers,
    cast: new Set((m.cast ?? []).slice(0, 6).map((c) => `${c.source ?? from}:${c.id ?? c.name}`)),
    saga: sagaOf(m),
    collectionId: m.collectionId,
  };
}

const shared = (a: ReadonlySet<string>, b: ReadonlySet<string>) => {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n;
};

/**
 * How alike two titles are; higher is closer. It places titles on the wall and orders "More like
 * this". A genre few of `titles` have says more than one most of them share, so give it the whole set
 * being arranged. Each title is read once, which keeps comparing every pair of a few hundred quick.
 */
export function measureLikeness(titles: readonly Likable[]): (a: Likable, b: Likable) => number {
  const count = new Map<string, number>();
  for (const m of titles) for (const g of normalizeGenres(m.genres)) count.set(g.toLowerCase(), (count.get(g.toLowerCase()) ?? 0) + 1);
  const rarity = (g: string) => Math.log(1 + titles.length / (count.get(g) ?? 1));
  const known = new Map<Likable, Traits>();
  const read = (m: Likable) => {
    let t = known.get(m);
    if (!t) known.set(m, (t = traitsOf(m, rarity)));
    return t;
  };
  return (a, b) => {
    const x = read(a);
    const y = read(b);
    let both = 0;
    for (const [g, w] of x.genres) if (y.genres.has(g)) both += w;
    const either = x.genreWeight + y.genreWeight - both;
    let score = either > 0 ? (both / either) * GENRES : 0;
    const sameSaga = x.collectionId != null && y.collectionId != null ? x.collectionId === y.collectionId : x.saga === y.saga;
    if (sameSaga) score += FRANCHISE;
    if (shared(x.makers, y.makers)) score += MAKER;
    score += Math.min(3, shared(x.cast, y.cast)) * ACTOR;
    if ((a.kind === "anime") !== (b.kind === "anime")) score -= ANIME_APART;
    else if (a.kind === b.kind) score += TYPE;
    if (a.year && b.year) score += YEARS * Math.exp(-Math.abs(a.year - b.year) / 10);
    return score;
  };
}

/** The titles most like this one, best first. Between two as alike, the better rated one leads. */
export function mostAlike(of: Likable, among: readonly Likable[], max = 12): Likable[] {
  const like = measureLikeness([of, ...among]);
  const seen = new Set([of.key]);
  return among
    .filter((m) => !seen.has(m.key) && seen.add(m.key))
    .map((m) => ({ m, s: like(of, m) + (m.rating ?? 6) / 9 }))
    .sort((a, b) => b.s - a.s)
    .slice(0, max)
    .map((x) => x.m);
}
