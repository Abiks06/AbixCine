import type { Page, Route } from "@playwright/test";

/**
 * A catalogue the size and shape of the real ones: thousands of made-up films, series and anime with
 * genres, people, subjects and ratings, answering the questions the app puts to TMDB and AniList the
 * way those do. Always the same titles, so a test can count on them.
 */

/** Numbers that look random and never change. */
function dice(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const words = (s: string) => s.split(" ");
const FIRST = words("Silent Golden Broken Hidden Crimson Distant Burning Frozen Velvet Hollow Electric Forgotten Restless Midnight Paper Iron Scarlet Wandering Lucky Savage Gentle Endless Stolen Quiet Northern Painted Bitter Radiant Borrowed Secret Falling Little Marble Wild Lonely Copper Violet Final Early Crooked");
const SECOND = words("Harbor Signal Orchard Winter River Kingdom Garden Lantern Mirror Station Highway Letter Empire Shadow Island Season Engine Promise Carnival Witness Theory Canyon Parade Fortune Cathedral Machine Archive Horizon Tide Voyage Ember Frontier Waltz Cipher Bridge Comet Ransom Colony Meadow Verdict");
const NAMES = words("Ada Bo Carla Dev Elin Femi Greta Hugo Ines Jonas Kaya Liam Mara Noor Oskar Pia Ravi Sana Tomas Uma Viktor Wren Yara Zane");
const FAMILY = words("Achebe Brandt Castillo Dahl Eriksen Finch Gallo Haddad Ito Jensen Kovac Lima Moreau Novak Orlov Park Quinn Reyes Sato Turner");
const title = (i: number) => `${FIRST[i % 40]} ${SECOND[Math.floor(i / 40) % 40]}${i >= 1600 ? ` ${["Rising", "Returns", "Falls"][Math.floor(i / 1600) - 1]}` : ""}`;
const person = (i: number) => ({ id: 20_000 + i, name: `${NAMES[i % 24]} ${FAMILY[Math.floor(i / 24) % 20]}`, profile_path: `/face${i}.jpg` });

const GENRES: Record<number, string> = { 28: "Action", 12: "Adventure", 16: "Animation", 35: "Comedy", 80: "Crime", 99: "Documentary", 18: "Drama", 10751: "Family", 14: "Fantasy", 36: "History", 27: "Horror", 10402: "Music", 9648: "Mystery", 10749: "Romance", 878: "Science Fiction", 53: "Thriller", 10752: "War", 37: "Western", 10759: "Action & Adventure", 10764: "Reality", 10765: "Sci-Fi & Fantasy", 10768: "War & Politics" };
const FILM_GENRES = [18, 18, 18, 35, 35, 28, 53, 53, 10749, 80, 12, 27, 878, 10751, 14, 9648, 16, 99, 36, 10752, 37, 10402];
const SHOW_GENRES = [18, 18, 18, 35, 35, 80, 10765, 9648, 10759, 16, 99, 10751, 10768, 10764, 37];
const SUBJECTS = ["time travel", "heist", "dystopia", "serial killer", "space travel", "coming of age", "revenge", "artificial intelligence (a.i.)", "small town", "undercover", "haunted house", "chess", "survival", "courtroom", "road trip", "spy", "vampire", "boxing", "journalism", "pirate", "new york city", "based on novel or book"].map((name, i) => ({ id: 400 + i, name }));
const ANIME_GENRES = words("Action Adventure Comedy Drama Fantasy Horror Mecha Music Mystery Psychological Romance Sci-Fi Slice_of_Life Sports Supernatural Thriller").map((g) => g.replaceAll("_", " "));
const TAGS = ["Time Manipulation", "Found Family", "School", "Tragedy", "Magic", "Detective", "Robots", "Idol", "Cooking", "Samurai"];
const STUDIOS = ["Bones", "Lumen Works", "Kitsune", "Blue Garden", "Studio Ame", "Hoshi", "Paper Crane", "Ninth Floor"].map((name, i) => ({ id: 700 + i, name }));
const DAY = 86_400_000;
const isoDaysAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);

export interface Title {
  id: number;
  kind: "movie" | "tv";
  name: string;
  date: string;
  genres: number[];
  subjects: number[];
  maker: number;
  cast: number[];
  saga?: number;
  rating: number;
  votes: number;
  popularity: number;
  lang: string;
  country: string;
}
function titles(kind: "movie" | "tv", n: number, from: number): Title[] {
  const roll = dice(from);
  const pool = kind === "movie" ? FILM_GENRES : SHOW_GENRES;
  const PLACES = [["en", "US"], ["en", "US"], ["en", "US"], ["en", "GB"], ["en", "US"], ["ko", "KR"], ["es", "ES"], ["fr", "FR"], ["en", "NG"], ["ja", "JP"]];
  return Array.from({ length: n }, (_, i) => {
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(roll() * xs.length)];
    // A few are well known, most are not; the better known ones tend to be better liked.
    const fame = roll() ** 3;
    const days = Math.floor(roll() ** 2.2 * 60 * 365);
    const [lang, country] = pick(PLACES);
    return {
      id: from + i,
      kind,
      name: title((i * 7 + (kind === "tv" ? 1603 : 0)) % 4800),
      date: isoDaysAgo(days),
      genres: [...new Set(Array.from({ length: 1 + Math.floor(roll() * 3) }, () => pick(pool)))],
      subjects: [...new Set(Array.from({ length: 3 }, () => pick(SUBJECTS).id))],
      maker: Math.floor(roll() ** 1.6 * 160),
      cast: [...new Set(Array.from({ length: 5 }, () => 160 + Math.floor(roll() ** 1.4 * 300)))],
      ...(kind === "movie" && i % 12 < 5 && i < 900 ? { saga: 900 + Math.floor(i / 12) } : {}),
      rating: Math.round((5 + roll() * 2.4 + fame * 1.6) * 10) / 10,
      votes: Math.floor(20 + fame * 24_000 + roll() * 900),
      popularity: Math.round((fame * 300 + Math.max(0, 200 - days) * roll() + roll() * 20) * 10) / 10,
      lang,
      country,
    };
  });
}

interface Anime { id: number; name: string; genres: string[]; tags: string[]; studio: { id: number; name: string }; score: number; popularity: number; days: number; episodes: number }
function animes(n: number): Anime[] {
  const roll = dice(77);
  return Array.from({ length: n }, (_, i) => {
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(roll() * xs.length)];
    const fame = roll() ** 3;
    return {
      id: 50_000 + i,
      name: `${SECOND[i % 40]} no ${FIRST[Math.floor(i / 40) % 40]}`,
      genres: [...new Set(Array.from({ length: 2 + Math.floor(roll() * 3) }, () => pick(ANIME_GENRES)))],
      tags: [...new Set(Array.from({ length: 3 }, () => pick(TAGS)))],
      studio: pick(STUDIOS),
      score: Math.round(55 + roll() * 22 + fame * 14),
      popularity: Math.floor(1500 + fame * 400_000 + roll() * 9000),
      days: Math.floor(roll() ** 2 * 25 * 365),
      episodes: 12 + Math.floor(roll() * 3) * 6,
    };
  });
}

export const FILMS = titles("movie", 2400, 10_000);
export const SHOWS = titles("tv", 1200, 30_000);
export const ANIME = animes(900);
const byId = new Map([...FILMS, ...SHOWS].map((t) => [`${t.kind}:${t.id}`, t]));

const rawOf = (t: Title) => ({
  id: t.id, media_type: t.kind, overview: `${t.name} follows two people who can't agree on what happened that night, and a town that would rather not talk about it.`,
  ...(t.kind === "movie" ? { title: t.name, original_title: t.name, release_date: t.date } : { name: t.name, original_name: t.name, first_air_date: t.date, origin_country: [t.country] }),
  genre_ids: t.genres, vote_average: t.rating, vote_count: t.votes, popularity: t.popularity, original_language: t.lang,
  poster_path: `/p${t.id}.jpg`, backdrop_path: `/b${t.id}.jpg`,
});
const by = (sort = "popularity.desc") => {
  const [what, way] = sort.split(".");
  const value = (t: Title) => (what === "vote_average" ? t.rating : what === "vote_count" ? t.votes : /date/.test(what) ? Date.parse(t.date) : t.popularity);
  return (a: Title, b: Title) => (way === "asc" ? value(a) - value(b) : value(b) - value(a)) || a.id - b.id;
};
const page = (xs: readonly Title[], nr = 1) => ({ page: nr, total_pages: Math.ceil(xs.length / 20), total_results: xs.length, results: xs.slice((nr - 1) * 20, nr * 20).map(rawOf) });
const alike = (t: Title) =>
  (t.kind === "movie" ? FILMS : SHOWS)
    .filter((o) => o !== t)
    .map((o) => ({ o, s: o.genres.filter((g) => t.genres.includes(g)).length * 2 + o.subjects.filter((g) => t.subjects.includes(g)).length * 2 + (o.saga && o.saga === t.saga ? 9 : 0) + o.popularity / 150 + o.rating / 5 }))
    .sort((a, b) => b.s - a.s || a.o.id - b.o.id)
    .map((x) => x.o);

function discover(all: readonly Title[], q: URLSearchParams) {
  const some = (name: string, has: (id: number) => boolean) => {
    const v = q.get(name);
    return !v || (v.includes("|") ? v.split("|").some((x) => has(Number(x))) : v.split(",").every((x) => has(Number(x))));
  };
  const num = (name: string, or: number) => Number(q.get(name) ?? or);
  const dates = ["primary_release_date", "first_air_date", "release_date"];
  return all
    .filter((t) =>
      some("with_genres", (g) => t.genres.includes(g)) && some("with_keywords", (k) => t.subjects.includes(k)) &&
      t.votes >= num("vote_count.gte", 0) && t.votes <= num("vote_count.lte", Infinity) && t.rating >= num("vote_average.gte", 0) &&
      (q.get("with_original_language") ?? t.lang) === t.lang && (q.get("with_origin_country") ?? t.country) === t.country &&
      (!q.get("with_watch_providers") || t.id % 3 === Number(q.get("with_watch_providers")) % 3) &&
      dates.every((d) => t.date >= (q.get(`${d}.gte`) ?? "") && t.date <= (q.get(`${d}.lte`) ?? "9")))
    .sort(by(q.get("sort_by") ?? undefined));
}

function tmdb(url: URL): unknown {
  const path = url.pathname.replace(/^\/3/, "");
  const q = url.searchParams;
  const nr = Number(q.get("page") ?? 1);
  const one = path.match(/^\/(movie|tv)\/(\d+)$/);
  if (one) {
    const t = byId.get(`${one[1]}:${one[2]}`);
    if (!t) return null;
    const cast = t.cast.map((i, order) => ({ ...person(i), character: `Part ${order + 1}`, order }));
    return {
      ...rawOf(t), genres: t.genres.map((id) => ({ id, name: GENRES[id] })), status: "Released", tagline: "", runtime: t.kind === "movie" ? 84 + (t.id % 70) : undefined, external_ids: {},
      credits: { cast, crew: [{ ...person(t.maker), job: "Director", department: "Directing" }] }, created_by: t.kind === "tv" ? [person(t.maker)] : undefined,
      aggregate_credits: { cast: cast.map((c) => ({ ...c, roles: [{ character: c.character, episode_count: 8 }], total_episode_count: 8 })), crew: [] },
      keywords: { [t.kind === "movie" ? "keywords" : "results"]: t.subjects.map((id) => SUBJECTS.find((s) => s.id === id)) },
      recommendations: { results: alike(t).slice(0, 20).map(rawOf) }, similar: { results: [] }, images: { logos: [] }, videos: { results: [] }, release_dates: { results: [] }, content_ratings: { results: [] },
      seasons: t.kind === "tv" ? [{ season_number: 1, episode_count: 10, name: "Season 1", air_date: t.date }] : undefined, number_of_episodes: 10,
      belongs_to_collection: t.saga ? { id: t.saga, name: `${title(t.saga - 900)} Collection` } : null,
    };
  }
  const who = path.match(/^\/person\/(\d+)$/);
  if (who) {
    const i = Number(who[1]) - 20_000;
    const all = [...FILMS, ...SHOWS];
    return {
      ...person(i), known_for_department: i < 160 ? "Directing" : "Acting", biography: "",
      combined_credits: {
        cast: all.filter((t) => t.cast.includes(i)).map((t) => ({ ...rawOf(t), character: "Someone", order: 1, episode_count: 8 })),
        crew: all.filter((t) => t.maker === i).map((t) => ({ ...rawOf(t), job: t.kind === "movie" ? "Director" : "Creator", department: "Directing" })),
      },
    };
  }
  const saga = path.match(/^\/collection\/(\d+)$/);
  if (saga) return { id: Number(saga[1]), name: `${title(Number(saga[1]) - 900)} Collection`, parts: FILMS.filter((t) => t.saga === Number(saga[1])).map(rawOf) };
  if (path.startsWith("/watch/providers")) return { results: [{ provider_id: 8, provider_name: "Netflix", display_priority: 1 }, { provider_id: 9, provider_name: "Showmax", display_priority: 2 }, { provider_id: 10, provider_name: "Prime Video", display_priority: 3 }, { provider_id: 11, provider_name: "Apple TV", display_priority: 4 }] };
  if (path === "/search/multi") return page([...FILMS, ...SHOWS].filter((t) => t.name.toLowerCase().includes((q.get("query") ?? "").toLowerCase())).sort(by()));
  const all = /\/tv\b/.test(path) ? SHOWS : /\/all\b/.test(path) ? [...FILMS, ...SHOWS] : FILMS;
  if (path.startsWith("/discover/")) return page(discover(all, q), nr);
  if (path.startsWith("/trending/") || /now_playing|on_the_air/.test(path)) return page(all.filter((t) => t.date > isoDaysAgo(path.endsWith("day") ? 120 : 200)).sort(by()), nr);
  if (path.endsWith("/popular")) return page([...all].sort(by()), nr);
  if (path.endsWith("/top_rated")) return page(all.filter((t) => t.votes > 800).sort(by("vote_average.desc")), nr);
  return { page: 1, total_pages: 1, results: [] };
}

const dateOf = (days: number) => {
  const d = new Date(Date.now() - days * DAY);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
};
const nodeOf = (a: Anime) => ({
  id: a.id, idMal: a.id, title: { romaji: a.name, english: a.name, native: null }, synonyms: [], description: `${a.name} is about friends who find a door that wasn't there yesterday.`, seasonYear: dateOf(a.days).year, startDate: dateOf(a.days),
  averageScore: a.score, genres: a.genres, coverImage: { extraLarge: `https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/c${a.id}.jpg`, color: "#3a5a8a" }, bannerImage: `https://s4.anilist.co/file/anilistcdn/media/anime/banner/${a.id}.jpg`,
  nextAiringEpisode: null, episodes: a.episodes, duration: 24, format: "TV", status: a.days < 80 ? "RELEASING" : "FINISHED", isAdult: false, popularity: a.popularity, trending: Math.round(a.popularity / (20 + a.days)), endDate: a.days < 80 ? null : dateOf(a.days - 80), relations: { edges: [] },
});

/** The arguments of one field, with the variables filled in. */
function args(text: string, vars: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [, name, value] of text.matchAll(/(\w+)\s*:\s*(\$\w+|\[[^\]]*\]|"[^"]*"|[\w.-]+)/g)) {
    const read = (v: string): unknown => (v.startsWith("$") ? vars[v.slice(1)] : v.startsWith('"') ? v.slice(1, -1) : /^-?\d+$/.test(v) ? Number(v) : v);
    out[name] = value.startsWith("[") ? value.slice(1, -1).split(",").map((v) => read(v.trim())).filter((v) => v !== "" && v != null) : read(value);
  }
  return out;
}
function animeList(x: Record<string, unknown>, size: number, nr: number) {
  const has = (v: unknown) => (Array.isArray(v) ? v.length > 0 : v != null);
  const sort = String(Array.isArray(x.sort) ? x.sort[0] : x.sort ?? "POPULARITY_DESC");
  const value = (a: Anime) => (/SCORE/.test(sort) ? a.score : /TRENDING/.test(sort) ? a.popularity / (20 + a.days) : /START_DATE/.test(sort) ? -a.days : a.popularity);
  return ANIME.filter((a) =>
    (!has(x.id_in) || (x.id_in as number[]).includes(a.id)) && (!has(x.genre) || a.genres.includes(x.genre as string)) &&
    (!has(x.genre_in) || a.genres.some((g) => (x.genre_in as string[]).includes(g))) && (!has(x.tag_in) || a.tags.some((g) => (x.tag_in as string[]).includes(g))) && (!has(x.tag) || a.tags.includes(x.tag as string)) &&
    (!has(x.startDate_greater) || dateOf(a.days).year * 10_000 >= Number(x.startDate_greater)) && (!has(x.startDate_lesser) || dateOf(a.days).year * 10_000 < Number(x.startDate_lesser)) &&
    a.score > Number(x.averageScore_greater ?? 0) && a.popularity > Number(x.popularity_greater ?? 0) && (!has(x.season) || a.days < 90) && (x.status !== "RELEASING" || a.days < 80))
    .sort((a, b) => value(b) - value(a) || a.id - b.id)
    .slice((nr - 1) * size, nr * size)
    .map(nodeOf);
}
function anilist({ query, variables = {} }: { query: string; variables?: Record<string, unknown> }) {
  const data: Record<string, unknown> = {};
  for (const [, name, outer, inner] of query.matchAll(/(?:(\w+)\s*:\s*)?\bPage\(([^)]*)\)\s*\{\s*(?:pageInfo\s*\{[^}]*\}\s*)?media\(([^)]*)\)/g)) {
    const p = args(outer, variables);
    data[name ?? "Page"] = { pageInfo: { hasNextPage: false }, media: animeList(args(inner, variables), Number(p.perPage ?? 30), Number(p.page ?? 1)) };
  }
  if (/\bMedia\(/.test(query)) {
    const a = ANIME.find((x) => x.id === variables.id);
    if (a) {
      const near = ANIME.filter((o) => o !== a).map((o) => ({ o, s: o.genres.filter((g) => a.genres.includes(g)).length + o.tags.filter((g) => a.tags.includes(g)).length + o.popularity / 2e5 })).sort((p, q) => q.s - p.s || p.o.id - q.o.id);
      data.Media = { ...nodeOf(a), studios: { nodes: [a.studio] }, tags: a.tags.map((name, id) => ({ id, name, rank: 90 - id })), staff: { edges: [] }, characters: { edges: [] }, recommendations: { nodes: near.slice(0, 18).map((x) => ({ rating: 9, mediaRecommendation: nodeOf(x.o) })) } };
    }
  }
  if (/\bStudio\(/.test(query)) data.Studio = { media: { nodes: ANIME.filter((a) => a.studio.id === variables.id).sort((a, b) => b.popularity - a.popularity).slice(0, 24).map(nodeOf) } };
  if (!Object.keys(data).length) data.Page = { pageInfo: { hasNextPage: false }, media: [], airingSchedules: [] };
  return { data };
}

const PIXEL = { contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaPj/HwAEhgKA7Zf4WQAAAABJRU5ErkJggg==", "base64") };

export interface Asked {
  /** Every catalogue request the app made, in order: `tmdb /discover/movie?…` or `anilist Page Page`. */
  asked: { to: "tmdb" | "anilist"; what: string; at: number }[];
  /** How long an answer takes. */
  delay: number;
  /** Nothing answers any more. */
  down: boolean;
}

/** Answers the app's catalogue requests from here. `picture` gives the artwork; one dot otherwise. */
export async function serveCatalogue(page: Page, over: Partial<Asked> & { picture?: (url: string) => { contentType: string; body: Buffer } } = {}): Promise<Asked> {
  const world: Asked = { asked: [], delay: 0, down: false, ...over };
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
  const answer = async (route: Route, to: "tmdb" | "anilist", what: string, body: () => unknown) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ headers, json: {} });
    if (world.down) return route.abort("internetdisconnected");
    world.asked.push({ to, what, at: Date.now() });
    if (world.delay) await new Promise((r) => setTimeout(r, world.delay));
    const found = body();
    return route.fulfill(found ? { headers, json: found } : { headers, status: 404, json: {} }).catch(() => {});
  };
  await page.route("https://api.themoviedb.org/3/**", (route) => {
    const url = new URL(route.request().url());
    return answer(route, "tmdb", url.pathname.slice(2) + url.search, () => tmdb(url));
  });
  // The same through the AbixCine server, for someone without a key of their own.
  await page.route(/^https:\/\/abixcine-api[^/]*\/tmdb\//, (route) => {
    const url = new URL(route.request().url());
    url.pathname = url.pathname.replace(/^\/tmdb/, "");
    return answer(route, "tmdb", url.pathname + url.search, () => tmdb(url));
  });
  await page.route("https://graphql.anilist.co/**", (route) => {
    const body = (route.request().postDataJSON() ?? { query: "" }) as { query: string; variables?: Record<string, unknown> };
    return answer(route, "anilist", [...body.query.matchAll(/\b(Page|Media|Studio|Staff)\(/g)].map((m) => m[1]).join(" "), () => anilist(body));
  });
  for (const from of ["https://image.tmdb.org/**", "https://s4.anilist.co/**"])
    await page.route(from, (route) => (world.down ? route.abort("internetdisconnected") : route.fulfill({ headers, ...(over.picture?.(route.request().url()) ?? PIXEL) })));
  return world;
}

/* ------------------------------------------------------------------ the people */

const NAME = (id: number) => ({ 28: "Action", 878: "Sci-Fi" })[id] ?? GENRES[id];
/** A title as the app keeps it in someone's history. */
export const mediaOf = (t: Title | Anime) =>
  "kind" in t
    ? { key: `tmdb:${t.kind}:${t.id}`, kind: t.kind, title: t.name, overview: "", genres: t.genres.map(NAME), year: Number(t.date.slice(0, 4)), releaseDate: t.date, rating: t.rating, poster: `https://image.tmdb.org/t/p/w500/p${t.id}.jpg`, backdrop: `https://image.tmdb.org/t/p/w1280/b${t.id}.jpg` }
    : { key: `anilist:${t.id}`, kind: "anime", title: t.name, overview: "", genres: t.genres, year: dateOf(t.days).year, rating: t.score / 10, poster: nodeOf(t).coverImage.extraLarge, backdrop: nodeOf(t).bannerImage, format: "TV" };
const known = <T extends Title | Anime>(xs: readonly T[]) => [...xs].filter((t) => ("kind" in t ? t.lang === "en" && t.rating > 6.4 : t.score > 68)).sort((a, b) => b.popularity - a.popularity);

/**
 * What the app finds in its storage for someone who has watched this many films, series and anime, the
 * latest first, and saved and rated some others.
 */
export function historyOf({ films = 0, shows = 0, anime = 0, going = 0, saved = 0, loved = 0, notForMe = 0 }) {
  const seen = [...known(FILMS).filter((_, i) => i % 3 === 0).slice(0, films), ...known(SHOWS).filter((_, i) => i % 3 === 0).slice(0, shows), ...known(ANIME).filter((_, i) => i % 3 === 0).slice(0, anime)];
  // Films, series and anime in turn, as someone would watch them.
  const order = seen.map((t, i) => ({ t, at: (i * 37) % seen.length })).sort((a, b) => a.at - b.at).map((x) => x.t);
  const entry = (t: Title | Anime, i: number) => {
    const film = "kind" in t && t.kind === "movie";
    const started = i < going;
    return { media: mediaOf(t), ...(film ? {} : { season: 1, episode: started ? 4 : 10 }), position: started ? 1200 : 0, duration: 5400, updatedAt: Date.now() - (i + 1) * 1.5 * DAY, ...(started ? {} : { finished: true }) };
  };
  const others = [...known(FILMS), ...known(SHOWS)].filter((t) => !seen.includes(t)).slice(40);
  const take = (n: number, from: number) => others.filter((_, i) => i % 5 === from).slice(0, n);
  return {
    "abx.progress.v1": Object.fromEntries(order.map((t, i) => [mediaOf(t).key, entry(t, i)])),
    "abx.watchlist.v1": take(saved, 1).map((t, i) => ({ media: mediaOf(t), addedAt: Date.now() - i * DAY })),
    "abx.ratings.v1": [...order.filter((_, i) => i >= going).slice(0, loved).map((t, i) => ({ media: mediaOf(t), rating: "love", at: Date.now() - i * 4 * DAY })), ...take(notForMe, 2).map((t) => ({ media: mediaOf(t), rating: "no", at: Date.now() - DAY }))],
  };
}
