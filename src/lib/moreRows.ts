import type { AnimeList } from "./anilist";
import { GENRES, sameGenre } from "./genre";
import { Names } from "./homeRows";
import { isUnreleasedMedia } from "./normalizer";
import type { ProgressEntry } from "./progress";
import type { TasteSignals } from "./ratings";
import { type Affinity, selectRecommendationSeeds, type TasteProfile } from "./recommend";
import { LANES, laneOf, type Lane, mixByTaste, type Taste } from "./taste";
import { tmdbGenreId } from "./tmdb";
import type { Media, MediaDetail } from "./types";

/**
 * The rows under Home's own eight. Every row is a reason to show some titles ("Because you finished
 * Arrival", "Well-rated films from the 1990s"). `reasonsFor` lists the reasons there are for this
 * viewer, `nextReason` says which comes next, and `fillRow` makes its row, or none when too little
 * of it is good. The list is long but it ends, and so does Home. Nothing here asks the network.
 */

/** What a row is like. Two of the same are never one under the other. */
export type ReasonSort = "because" | "people" | "studio" | "saga" | "subject" | "genre" | "era" | "language" | "service" | "local" | "chart";

/** Lists Home has loaded anyway. */
export type Held = "newFilms" | "newSeries" | "popularFilms" | "popularSeries" | "topFilms" | "season" | "topAnime" | "hotFilms" | "hotSeries" | "hotAnime";

/** Where titles come from. Each is one request, or none for a list Home already has. */
export type Ask =
  | { from: "like"; key: string }
  | { from: "person"; as: "director" | "actor"; source: "tmdb" | "anilist"; id: number; name: string; role?: string }
  | { from: "studio"; id: number; name: string }
  | { from: "saga"; id: number }
  | { from: "list"; kind: "movie" | "tv"; params: Record<string, string | number> }
  | { from: "service"; kind: "movie" | "tv"; id: number }
  | { from: "country"; kind: "movie" | "tv"; code: string }
  | { from: "anime"; list: AnimeList }
  | { from: "held"; list: Held };

export interface Reason {
  id: string;
  sort: ReasonSort;
  /** The row's name. */
  title: string;
  /** What it is made of, when that is one kind of thing. */
  lane?: Lane;
  /** How good a reason it is for this viewer: about 1 for the best, 0.1 for the last. */
  strength: number;
  asks: Ask[];
  /** Nothing rated lower. */
  floor: number;
  /** Fewer good titles than this and there is no row. */
  min: number;
}

export interface ReasonsInput {
  progress: ProgressEntry[];
  watchlist: { media: Media; addedAt: number }[];
  signals: TasteSignals;
  profile: TasteProfile;
  /** The details loaded so far, of titles they watched, loved or saved. */
  details: readonly MediaDetail[];
  taste: Taste;
  /** Films and series can be asked for. */
  tmdb: boolean;
  /** The streaming services of their country, the largest first, and the one they chose themselves. */
  services?: readonly { id: number; name: string }[];
  service?: number;
  country?: { code: string; name: string };
  now?: number;
}

export const MORE_ROW_MAX = 14;
const ROW_MIN = 6;
const SEEDS = 30;
const SAVED_SEEDS = 8;
const PEOPLE = 14;
const SUBJECTS = 16;

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** A name too long for a row's own name is cut at a word. */
const short = (s: string, max = 44) => (s.length <= max ? s : `${s.slice(0, max).replace(/[\s,:;–-]+\S*$/, "")}…`);

/** What several titles of a genre are called. */
const MANY: Record<string, string> = {
  Animation: "animated films", Comedy: "comedies", Documentary: "documentaries", Drama: "dramas", History: "historical films", Music: "films about music",
  Mystery: "mysteries", Romance: "romances", Thriller: "thrillers", Western: "westerns",
};
export function genreWords(genres: readonly string[], lane: Lane): string {
  const many = lane === "film" ? "films" : lane === "series" ? "series" : "anime";
  if (lane === "film" && genres.length === 1 && MANY[genres[0]]) return MANY[genres[0]];
  if (lane === "series" && genres.length === 1) {
    if (genres[0] === "War & Politics") return "series about war and politics";
    if (genres[0] === "Animation") return "animated series";
    if (genres[0] === "Documentary") return "documentary series";
  }
  const names = genres.map((g) => g.toLowerCase().replace(" & ", " and "));
  return `${names.join(" and ")} ${many}`;
}

/** Subjects that make no row: places, and words about how it was made or who is in it rather than its story. */
const NO_SUBJECT = /,|\d|\b(?:cast|protagonist|cgi|city|york|los angeles|london|paris|tokyo|california)$|^(?:based on|woman|women|female|male|live action|remake|sequel|cartoon|adult|lgbt|cult|independent|primarily|post.?credit|miniseries|anthology|reboot|spin.?off|heterosexual|cgi|seinen|shounen|shoujo|josei|kids|new york|london|paris)\b/i;
/** "time travel" → "Time travel stories", which reads well for anything a story can be about. */
export function subjectName(keyword: string): string | undefined {
  const name = keyword.replace(/\s*\(.*?\)/g, "").trim().toLowerCase();
  return name.length < 3 || name.length > 28 || NO_SUBJECT.test(name) ? undefined : `${sentence(name)} stories`;
}

/** "the United Kingdom", but "Nigeria". */
const withArticle = (country: string) => (/^(?:United|Netherlands|Philippines|Bahamas|Maldives|.* (?:Republic|Islands)$)/.test(country) ? `the ${country}` : country);

const KNOWN_LANGUAGES = ["ko", "es", "fr", "ja", "hi", "it", "de", "da", "tr"];
/** English names, since the sentence around them is English. */
const languageName = (code: string) => {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
};

/** Catalogue genres that are programmes to have on, not titles to choose. */
const NOT_A_PICK = /^(?:news|talk|reality|soap|kids|tv movie)$/i;

const POPULAR = { film: 300, series: 150 };
const films = (params: Record<string, string | number>): Ask => ({ from: "list", kind: "movie", params });
const series = (params: Record<string, string | number>): Ask => ({ from: "list", kind: "tv", params });
/** What many people watch, and what many people watched and liked. */
const popular = (lane: "film" | "series", x: Record<string, string | number> = {}) => (lane === "film" ? films : series)({ ...x, sort_by: "popularity.desc", "vote_count.gte": POPULAR[lane], "vote_average.gte": 6 });
const liked = (lane: "film" | "series", x: Record<string, string | number> = {}, votes = POPULAR[lane]) => (lane === "film" ? films : series)({ ...x, sort_by: "vote_count.desc", "vote_count.gte": votes, "vote_average.gte": 7.2 });
const anime = (list: AnimeList): Ask => ({ from: "anime", list });
const years = (lane: "film" | "series", from: number, to: number) => {
  const date = lane === "film" ? "primary_release_date" : "first_air_date";
  return { [`${date}.gte`]: `${from}-01-01`, [`${date}.lte`]: `${to}-12-31` };
};

/** Every reason to show this viewer something, the strongest first. */
export function reasonsFor(x: ReasonsInput): Reason[] {
  const out: Reason[] = [];
  const add = (r: Omit<Reason, "floor" | "min"> & Partial<Pick<Reason, "floor" | "min">>) => {
    if (r.asks.length) out.push({ floor: 6, min: ROW_MIN, ...r });
  };
  const { profile, taste, tmdb } = x;
  const askable = (m: Media) => tmdb || !m.key.startsWith("tmdb:");

  /* ------------------------------------------------ titles like one they know */
  const byKey = new Map(x.progress.map((p) => [p.media.key, p]));
  const loved = new Set(x.signals.loved.map((l) => l.media.key));
  const because = (m: Media) => {
    const p = byKey.get(m.key);
    const what = loved.has(m.key) ? "loved" : !p ? "saved" : p.finished || p.caughtUp ? "finished" : "started";
    return `Because you ${what} ${short(m.title)}`;
  };
  const seeds = selectRecommendationSeeds(x.progress, [], "all", x.now, SEEDS, x.signals);
  seeds.filter(askable).forEach((m, i) => add({ id: `because-${m.key}`, sort: "because", title: because(m), lane: laneOf(m), strength: Math.max(0.3, 1 - i * 0.03), asks: [{ from: "like", key: m.key }] }));
  const seeded = new Set(seeds.map((m) => m.key));
  [...x.watchlist]
    .sort((a, b) => b.addedAt - a.addedAt)
    .filter((w) => askable(w.media) && !seeded.has(w.media.key) && !byKey.has(w.media.key) && !isUnreleasedMedia(w.media, new Date(x.now ?? Date.now())))
    .slice(0, SAVED_SEEDS)
    .forEach((w, i) => add({ id: `because-${w.media.key}`, sort: "because", title: because(w.media), lane: laneOf(w.media), strength: 0.62 - i * 0.04, asks: [{ from: "like", key: w.media.key }] }));

  /* ------------------------------------------- who made them, and who is in them */
  const top = (list: readonly Affinity[], n: number) => list.filter((a) => a.id != null && (tmdb || a.source === "anilist")).slice(0, n);
  const most = (list: readonly Affinity[]) => list[0]?.weight || 1;
  /** One of their titles this person, studio or subject belongs to. */
  const from = (has: (d: MediaDetail) => boolean | undefined) => x.details.find(has)?.title;
  const again = (a: Affinity) => Math.min(0.4, (a.seedCount - 1) * 0.16);
  top(profile.directors, PEOPLE).forEach((a, i) => {
    const title = from((d) => d.crew.some((c) => c.id === a.id));
    const did = a.role === "Created by" ? "created" : "made";
    add({
      id: `director-${a.name}`, sort: "people",
      title: title && title.length <= 26 ? `More from ${a.name}, who ${did} ${title}` : `More from ${a.name}`,
      strength: 0.5 + again(a) + (a.weight / most(profile.directors)) * 0.12 - i * 0.02,
      asks: [{ from: "person", as: "director", source: a.source!, id: a.id!, name: a.name, role: a.role }],
    });
  });
  // One film says little about whom they like to watch; two do.
  top(profile.actors.filter((a) => a.seedCount >= 2), 10).forEach((a, i) =>
    add({ id: `actor-${a.name}`, sort: "people", title: `More with ${a.name}`, strength: 0.44 + again(a) - i * 0.02, floor: 6.2, asks: [{ from: "person", as: "actor", source: a.source!, id: a.id!, name: a.name }] }),
  );
  top(profile.studios, 8).forEach((a, i) => {
    const title = from((d) => d.studioIds?.some((s) => s.id === a.id));
    add({ id: `studio-${a.name}`, sort: "studio", lane: "anime", title: title ? `From ${a.name}, the studio behind ${short(title, 30)}` : `From ${a.name}`, strength: 0.5 + again(a) + (a.weight / most(profile.studios)) * 0.12 - i * 0.03, asks: [{ from: "studio", id: a.id!, name: a.name }] });
  });
  if (tmdb) {
    const sagas = new Map<number, string>();
    for (const d of x.details) if (d.collectionId && d.collection && (byKey.has(d.key) || loved.has(d.key))) sagas.set(d.collectionId, d.collection);
    [...sagas].forEach(([id, name], i) => add({ id: `saga-${id}`, sort: "saga", lane: "film", title: `${name.replace(/\s*(?:\(?collection\)?|- collection)$/i, "")} films you haven't seen`, strength: 0.72 - i * 0.05, floor: 5, min: 3, asks: [{ from: "saga", id }] }));
  }

  /* -------------------------------------------------- what their titles are about */
  let n = 0;
  for (const k of profile.keywords) {
    const name = subjectName(k.name);
    if (!name || n >= SUBJECTS || (k.source === "tmdb" && (!tmdb || k.id == null))) continue;
    const title = from((d) => d.keywords?.some((w) => w.name.toLowerCase() === k.name.toLowerCase()));
    add({
      id: `subject-${k.key}`, sort: "subject", ...(k.source === "anilist" ? { lane: "anime" as const } : {}),
      title: title && title.length <= 30 ? `${name}, like ${title}` : name,
      strength: 0.4 + again(k) + (k.weight / most(profile.keywords)) * 0.12 - n * 0.015,
      asks: k.source === "anilist" ? [anime({ tag: k.name, sort: "POPULARITY_DESC" })] : [liked("film", { with_keywords: k.id! }, 200), liked("series", { with_keywords: k.id! }, 80)],
    });
    n++;
  }

  /* --------------------------------------------------- genres, for them and for all */
  /** How much they like it, next to what they like most: 0 to 1. */
  const likes = (genre: string) => Math.max(0, ...profile.genres.filter((g) => sameGenre(genre, g.genre)).map((g) => g.weight / (profile.genres[0].weight || 1)));
  const list = (lane: Lane, genres: readonly string[], best: boolean): Ask | undefined => {
    if (lane === "anime") return anime({ genres: [...genres], sort: best ? "SCORE_DESC" : "POPULARITY_DESC" });
    const ids = genres.map((g) => tmdbGenreId(g, lane === "film" ? "movie" : "tv"));
    if (!tmdb || ids.some((id) => id == null) || new Set(ids).size < ids.length) return undefined;
    return (best ? liked : popular)(lane, { with_genres: ids.join(",") });
  };
  const share = (lane: Lane) => taste.share[lane];
  for (const lane of LANES) {
    const mine = GENRES[lane].map((g) => ({ g, w: likes(g) })).filter((t) => t.w > 0.15).sort((a, b) => b.w - a.w);
    // Two genres they like, in one title.
    let pairs = 0;
    for (let i = 0; i < Math.min(4, mine.length); i++)
      for (let j = i + 1; j < Math.min(5, mine.length); j++) {
        const ask = list(lane, [mine[i].g, mine[j].g], false);
        if (!ask) continue;
        add({ id: `mix-${lane}-${mine[i].g}-${mine[j].g}`, sort: "genre", lane, title: `${sentence(genreWords([mine[i].g, mine[j].g], lane))} for you`, strength: 0.34 + (mine[i].w + mine[j].w) * 0.13 + share(lane) * 0.14 - pairs++ * 0.03, asks: [ask] });
      }
    for (const g of GENRES[lane]) {
      const words = genreWords([g], lane);
      const w = likes(g);
      const best = list(lane, [g], true);
      const most = list(lane, [g], false);
      if (best) add({ id: `best-${lane}-${g}`, sort: "genre", lane, title: w > 0.3 ? `Well-rated ${words} you haven't seen` : `Well-rated ${words}`, strength: 0.18 + w * 0.34, floor: 7, asks: [best] });
      if (most) add({ id: `popular-${lane}-${g}`, sort: "genre", lane, title: `Popular ${words}`, strength: 0.2 + w * 0.26, asks: [most] });
    }
  }

  /* ------------------------------------------------------- what everyone watches */
  const held = (id: string, list: Held, title: string, lane: Lane, strength: number, floor = 6) => add({ id, sort: "chart", lane, title, strength, floor, asks: [{ from: "held", list }] });
  if (tmdb) {
    held("new-films", "newFilms", "New films", "film", 0.52, 5.5);
    held("popular-films", "popularFilms", "Popular films", "film", 0.48);
    held("new-series", "newSeries", "New series", "series", 0.51, 5.5);
    held("popular-series", "popularSeries", "Popular series", "series", 0.47);
    held("trending-films", "hotFilms", "Trending films", "film", 0.5);
    held("trending-series", "hotSeries", "Trending series", "series", 0.49);
    held("top-films", "topFilms", "Top rated films", "film", 0.45, 7);
    add({ id: "top-series", sort: "chart", lane: "series", title: "Top rated series", strength: 0.44, floor: 7, asks: [liked("series")] });
  }
  held("season", "season", "Anime airing this season", "anime", 0.62);
  held("trending-anime", "hotAnime", "Trending anime", "anime", 0.5);
  held("top-anime", "topAnime", "Highest rated anime", "anime", 0.45, 7);
  add({ id: "popular-anime", sort: "chart", lane: "anime", title: "All-time popular anime", strength: 0.43, asks: [anime({ sort: "POPULARITY_DESC" })] });

  /* ---------------------------------------------------- years, places, services */
  const year = new Date(x.now ?? Date.now()).getFullYear();
  const now = Math.floor(year / 10) * 10;
  for (const [i, from] of [now - 10, now - 20, now - 30, now - 40, now - 50].entries()) {
    const era = `the ${from}s`;
    const own = (profile.decades.get(from) ?? 0) * 0.3;
    if (tmdb) add({ id: `era-film-${from}`, sort: "era", lane: "film", title: `Well-rated films from ${era}`, strength: 0.36 - i * 0.035 + own, floor: 7, asks: [liked("film", years("film", from, from + 9))] });
    if (tmdb && i < 4) add({ id: `era-series-${from}`, sort: "era", lane: "series", title: `Well-rated series from ${era}`, strength: 0.33 - i * 0.05 + own, floor: 7, asks: [liked("series", years("series", from, from + 9))] });
    if (i < 3) add({ id: `era-anime-${from}`, sort: "era", lane: "anime", title: `Well-rated anime from ${era}`, strength: 0.31 - i * 0.05 + own, floor: 7, asks: [anime({ sort: "POPULARITY_DESC", score: 75, from, to: from + 9 })] });
  }
  if (tmdb) {
    add({ id: "era-classics", sort: "era", lane: "film", title: `Classic films from before ${now - 50}`, strength: 0.16, floor: 7, asks: [liked("film", years("film", 1900, now - 51))] });
    const spoken = [...profile.languages].filter(([l, s]) => l !== "en" && s > 0.08).map(([l]) => l);
    [...new Set([...spoken, ...KNOWN_LANGUAGES])].forEach((code, i) => {
      // Japanese series are mostly anime, which has rows of its own.
      const also = { with_original_language: code, ...(code === "ja" ? { without_genres: 16 } : {}) };
      add({ id: `language-${code}`, sort: "language", title: `Films and series in ${languageName(code)}`, strength: 0.3 - i * 0.014 + (profile.languages.get(code) ?? 0) * 0.5, floor: 6.5, asks: [liked("film", also, 200), liked("series", also, 60)] });
    });
    const services = [...(x.services ?? [])].sort((a, b) => Number(b.id === x.service) - Number(a.id === x.service)).slice(0, 5);
    services.forEach((s, i) => add({ id: `service-${s.id}`, sort: "service", title: `Popular on ${s.name}`, strength: 0.42 - i * 0.05 + (s.id === x.service ? 0.15 : 0), asks: [{ from: "service", kind: "movie", id: s.id }, { from: "service", kind: "tv", id: s.id }] }));
    if (x.country && x.country.code !== "US")
      add({ id: "local", sort: "local", title: `Films and series from ${withArticle(x.country.name)}`, strength: 0.41, floor: 5.5, asks: [{ from: "country", kind: "movie", code: x.country.code }, { from: "country", kind: "tv", code: x.country.code }] });
  }

  // The same reason twice: the stronger one.
  const best = new Map<string, Reason>();
  for (const r of out) if (!best.has(r.id) || best.get(r.id)!.strength < r.strength) best.set(r.id, r);
  return [...best.values()].sort((a, b) => b.strength - a.strength);
}

/** How strongly a lane that is behind its share comes forward. */
const PULL = 0.45;
/** A sort seen two rows ago. */
const SOON = 0.22;
/** A sort with many rows left is used along the way: kept for last, nothing could go between them. */
const MANY_LEFT = 0.3;

export interface Shown {
  sort: ReasonSort;
  /** The kinds of its titles. */
  lanes: readonly Lane[];
}

/**
 * The reason for the next row: the strongest, with films, series and anime in the mix they are
 * watched in, and never the sort of the row right above. None when only that sort is left.
 */
export function nextReason(left: readonly Reason[], above: readonly Shown[], taste: Taste): Reason | undefined {
  const last = above.at(-1)?.sort;
  const before = above.at(-2)?.sort;
  const count: Record<Lane, number> = { film: 0, series: 0, anime: 0 };
  for (const s of above) for (const l of s.lanes) count[l] += 1 / s.lanes.length;
  const all = count.film + count.series + count.anime;
  const rest = new Map<ReasonSort, number>();
  for (const r of left) rest.set(r.sort, (rest.get(r.sort) ?? 0) + 1);
  let found: Reason | undefined;
  let most = -Infinity;
  for (const r of left) {
    if (r.sort === last) continue;
    const behind = r.lane ? (taste.share[r.lane] - (count[r.lane] + taste.share[r.lane]) / (all + 1)) * PULL : 0;
    const score = r.strength + behind + (rest.get(r.sort)! / left.length) * MANY_LEFT - (r.sort === before ? SOON : 0);
    if (score > most) [found, most] = [r, score];
  }
  return found;
}

/** Worth a place: out, with a picture, and rated well enough by enough people to have a rating. */
export function isGood(m: Media, floor: number, now = Date.now()): boolean {
  return Boolean(m.poster || m.backdrop) && (m.rating ?? 0) >= floor && !isUnreleasedMedia(m, new Date(now)) && !m.genres.some((g) => NOT_A_PICK.test(g));
}

/**
 * The titles of one row, best for this viewer first, or none when there are too few good ones.
 * `pools` holds the answers to its asks in the order of the source, which counts for something: a
 * list starts with its best.
 */
export function fillRow(r: Reason, pools: readonly (readonly Media[])[], x: { taken: (m: Media) => boolean; fit: (m: Media) => number; taste: Taste; now?: number }): Media[] {
  const own = new Names();
  const ranked = pools.map((pool) =>
    pool
      .filter((m) => {
        if (own.has(m) || (r.lane && laneOf(m) !== r.lane) || !isGood(m, r.floor, x.now) || x.taken(m)) return false;
        own.add(m);
        return true;
      })
      .map((m, i) => ({ m, s: x.fit(m) - i * 0.04 }))
      .sort((a, b) => b.s - a.s)
      .map(({ m }) => m),
  );
  const lanes: Partial<Record<Lane, Media[]>> = {};
  for (const m of ranked.flat()) (lanes[laneOf(m)] ??= []).push(m);
  const mixed = pools.length > 1 ? mixByTaste(lanes, x.taste, MORE_ROW_MAX) : (ranked[0] ?? []).slice(0, MORE_ROW_MAX);
  return mixed.length < r.min ? [] : mixed;
}

/** Whether asking for more of the same can help: lists go on, a person's work doesn't. */
export const goesOn = (r: Reason) => r.asks.every((a) => a.from === "list" || a.from === "anime");
