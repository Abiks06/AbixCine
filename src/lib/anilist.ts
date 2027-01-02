import { whenAnimeMappingsHydrated } from "./animeMapping";
import { cached, cacheReady, peekCache, seedCache } from "./cache";
import { buildAnilistCrew } from "./credits";
import { fetchTimed } from "./fetchTimed";
import { stripHtml } from "./format";
import { rankHotAnime, type AnimeHotSignal, type HotEntry } from "./hot";
import {
  isNextAiringInFuture,
  isUnreleasedMedia,
  normalizeEpisodes,
  reconcileAnimeSeasons,
  resolveAnilistEpisodeCount,
  type RawAnilistNode,
  type ReconciledSeasons,
} from "./normalizer";
import { createIdBatch } from "./idBatch";
import { countRequest } from "./requests";
import { createLanes } from "./lanes";
import { baseTitle } from "./titleBase";
import type { Episode, Media, MediaDetail, PersonCredit, PersonDetail } from "./types";

export { baseTitle };

// AniList's public GraphQL API needs no key. It allows 30 requests a minute (its x-ratelimit-limit
// header, December 2026; 90 before that), and refuses bursts sooner.
const API = "https://graphql.anilist.co";
const HOUR = 3600_000;

/** Transport-level in-flight deduplication for identical GraphQL queries. */
const inflightGql = new Map<string, Promise<unknown>>();
/** A dozen at the same moment gets some of them refused (HTTP 429). */
const inGqlLane = createLanes(5);
/** Told to slow down (429): until then nothing is asked, since every extra request only makes it longer. */
let pausedUntil = 0;
/** Waits up to this long are sat out; a longer one is reported, so nobody stares at an empty page. */
const PAUSE_WORTH_WAITING_MS = 5_000;
const DEFAULT_PAUSE_MS = 30_000;
const LONGEST_PAUSE_MS = 90_000;

async function waitOutPause(): Promise<void> {
  const left = pausedUntil - Date.now();
  if (left <= 0) return;
  if (left > PAUSE_WORTH_WAITING_MS) throw new Error(`AniList is busy right now. Try again in ${Math.ceil(left / 1000)} seconds.`);
  await new Promise((r) => setTimeout(r, left));
}

interface AnilistRelationNode {
  id: number;
  format?: string | null;
  relations?: { edges?: { relationType?: string | null; node?: AnilistRelationNode | null }[] | null } | null;
}

interface AnilistMediaItem extends RawAnilistNode {
  isAdult?: boolean | null;
  description?: string | null;
  averageScore?: number | null;
  popularity?: number | null;
  genres?: string[] | null;
  coverImage?: { extraLarge?: string | null; color?: string | null } | null;
  bannerImage?: string | null;
  nextAiringEpisode?: { episode: number; airingAt: number } | null;
  relations?: { edges?: { relationType?: string | null; node?: { id: number; format?: string | null } | null }[] | null } | null;
}

interface AnilistDetailItem extends AnilistMediaItem {
  trailer?: { id?: string; site?: string } | null;
  source?: string | null;
  season?: string | null;
  endDate?: { year?: number | null; month?: number | null; day?: number | null } | null;
  streamingEpisodes?: { title?: string; thumbnail?: string }[] | null;
  studios?: { nodes?: { id?: number | null; name?: string | null }[] | null } | null;
  tags?: { id?: number | null; name?: string | null; rank?: number | null; isMediaSpoiler?: boolean | null; isGeneralSpoiler?: boolean | null }[] | null;
  staff?: {
    edges?: { role?: string | null; node?: { id?: number | null; name?: { full?: string | null } | null; image?: { medium?: string | null } | null } | null }[] | null;
  } | null;
  characters?: {
    edges?: {
      role?: string | null;
      node?: { name?: { full?: string | null } | null; image?: { medium?: string | null } | null } | null;
      voiceActors?: { id?: number | null; name?: { full?: string | null } | null; image?: { medium?: string | null } | null }[] | null;
    }[] | null;
  } | null;
  recommendations?: { nodes?: { rating?: number | null; mediaRecommendation?: AnilistMediaItem | null }[] | null } | null;
}

interface AniZipEpisode {
  title?: { en?: string; "x-jat"?: string };
  overview?: string;
  summary?: string;
  image?: string;
  runtime?: number;
  length?: number;
  airDate?: string;
  airdate?: string;
  airDateUtc?: string;
}

/** Pick the earliest valid `YYYY-MM-DD` date across multiple catalog date fields (e.g. AniDB vs delayed TVDB). */
export function pickEarliestIsoDate(...dates: (string | null | undefined)[]): string | undefined {
  const valid = dates
    .map((d) => (typeof d === "string" ? d.trim().slice(0, 10) : ""))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  return valid[0];
}

async function gql<T = unknown>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const sig = `${query.replace(/\s+/g, " ").trim()}|${JSON.stringify(variables)}`;
  const existing = inflightGql.get(sig);
  if (existing) return existing as Promise<T>;

  const req = inGqlLane(async () => {
    for (let attempt = 0; ; attempt++) {
      await waitOutPause();
      countRequest("anilist");
      const res = await fetchTimed(
        API,
        {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ query, variables }),
        },
        "AniList",
      );
      if (res.status === 429) {
        const ra = Number(res.headers.get("retry-after"));
        // Without a time, one short wait first: it may only have been too many at once.
        const pause = Number.isFinite(ra) && ra > 0 ? ra * 1000 : attempt === 0 ? 1200 : DEFAULT_PAUSE_MS;
        pausedUntil = Math.max(pausedUntil, Date.now() + Math.min(LONGEST_PAUSE_MS, pause));
        if (attempt === 0) continue;
      }
      if (res.status >= 500 && attempt === 0) {
        await new Promise((r) => setTimeout(r, 1200));
        continue;
      }
      if (!res.ok) throw new Error(`AniList ${res.status}`);
      const j = await res.json();
      if (j.errors) throw new Error(j.errors[0]?.message ?? "AniList error");
      return j.data as T;
    }
  }).finally(() => inflightGql.delete(sig));

  inflightGql.set(sig, req);
  return req;
}

const FIELDS = `id idMal title { romaji english native } synonyms description(asHtml: false) seasonYear startDate { year month day } averageScore genres
  coverImage { extraLarge color } bannerImage nextAiringEpisode { episode airingAt } episodes duration format status isAdult`;

const isoDate = (d?: { year?: number | null; month?: number | null; day?: number | null } | null) =>
  d?.year ? `${d.year}-${String(d.month ?? 1).padStart(2, "0")}-${String(d.day ?? 1).padStart(2, "0")}` : undefined;

function toMedia(m: AnilistMediaItem): Media {
  const title = m.title?.english || m.title?.romaji || "Untitled";
  const originalTitle = m.title?.romaji ?? undefined;
  const known = new Set(
    [title, originalTitle].filter((s): s is string => Boolean(s)).map((s) => s.trim().toLowerCase()),
  );
  const synonyms = [...new Set(
    [m.title?.native, ...(m.synonyms ?? [])]
      .filter((s): s is string => typeof s === "string" && s.trim().length > 1)
      .map((s) => s.trim())
      .filter((s) => !known.has(s.toLowerCase())),
  )];
  return {
    key: `anilist:${m.id}`,
    kind: "anime",
    anilistId: m.id,
    malId: m.idMal ?? undefined,
    title,
    originalTitle,
    ...(synonyms.length ? { synonyms } : {}),
    overview: stripHtml(m.description ?? ""),
    year: m.seasonYear ?? m.startDate?.year ?? undefined,
    releaseDate: isoDate(m.startDate),
    status: m.status ?? undefined,
    rating: m.averageScore ? m.averageScore / 10 : undefined,
    voteCount: m.popularity ?? undefined,
    poster: m.coverImage?.extraLarge ?? undefined,
    backdrop: m.bannerImage ?? undefined,
    genres: m.genres ?? [],
    color: m.coverImage?.color ?? undefined,
    ...(m.episodes ? { episodeCount: m.episodes } : {}),
    ...(m.duration ? { runtime: m.duration } : {}),
    ...(m.nextAiringEpisode && typeof m.nextAiringEpisode.airingAt === "number"
      ? { nextAiring: { episode: m.nextAiringEpisode.episode, at: m.nextAiringEpisode.airingAt * 1000 } }
      : {}),
    ...(m.format ? { format: m.format } : {}),
  };
}

export const ANIME_FEEDS = [
  { id: "trending", title: "Trending now", sort: "TRENDING_DESC" },
  { id: "season", title: "Airing this season", sort: "POPULARITY_DESC", airing: true },
  { id: "popular", title: "All-time popular", sort: "POPULARITY_DESC" },
  { id: "top", title: "Highest rated", sort: "SCORE_DESC" },
] as const;

function currentSeason() {
  const d = new Date();
  const m = d.getMonth();
  const season = m < 3 ? "WINTER" : m < 6 ? "SPRING" : m < 9 ? "SUMMER" : "FALL";
  return { season, year: d.getFullYear() };
}

export function peekAnimeFeed(f: (typeof ANIME_FEEDS)[number]): Media[] | undefined {
  return peekCache<Media[]>(`anilist:feed:v3:${f.id}`, 3 * HOUR);
}

export async function loadAnimeFeed(f: (typeof ANIME_FEEDS)[number], _i?: number): Promise<Media[]> {
  const airing = "airing" in f && f.airing;
  return cached(`anilist:feed:v3:${f.id}`, 3 * HOUR, async () => {
    const { season, year } = currentSeason();
    if (airing) {
      let failure: unknown;
      const none = (e: unknown) => {
        failure = e;
        return { Page: { media: [] as AnilistMediaItem[] } };
      };
      const [seasonal, releasing] = await Promise.all([
        gql<{ Page?: { media?: AnilistMediaItem[] } }>(
          `query($sort:[MediaSort],$season:MediaSeason,$year:Int){ Page(perPage:36){ media(type:ANIME,sort:$sort,status_not_in:[NOT_YET_RELEASED,CANCELLED],isAdult:false,season:$season,seasonYear:$year){ ${FIELDS} } } }`,
          { sort: [f.sort], season, year },
        ).catch(none),
        gql<{ Page?: { media?: AnilistMediaItem[] } }>(
          `query{ Page(perPage:30){ media(type:ANIME,status:RELEASING,sort:[TRENDING_DESC,POPULARITY_DESC],isAdult:false){ ${FIELDS} } } }`,
        ).catch(none),
      ]);
      const seen = new Set<string>();
      const merged: Media[] = [];
      for (const raw of [...(seasonal.Page?.media ?? []), ...(releasing.Page?.media ?? [])]) {
        const item = toMedia(raw);
        if (isUnreleasedMedia(item) || seen.has(item.key)) continue;
        seen.add(item.key);
        merged.push(item);
      }
      // An empty shelf because nothing answered must not be remembered for hours.
      if (!merged.length && failure) throw failure;
      return merged;
    }
    const d = await gql<{ Page?: { media?: AnilistMediaItem[] } }>(
      `query($sort:[MediaSort]){ Page(perPage:36){ media(type:ANIME,sort:$sort,status_not_in:[NOT_YET_RELEASED,CANCELLED],isAdult:false){ ${FIELDS} } } }`,
      { sort: [f.sort] },
    );
    return (d.Page?.media ?? []).map(toMedia).filter((m) => !isUnreleasedMedia(m));
  });
}

/** Formats that can link seasons or specials across a franchise graph. */
const SEASON_FORMATS = new Set(["TV", "TV_SHORT", "ONA", "OVA", "SPECIAL"]);
const MAINLINE_SEARCH_FORMATS = new Set(["TV", "ONA"]);
const isSeasonLink = (rel: string, format?: string | null) =>
  (rel === "SEQUEL" || rel === "PREQUEL" || rel === "SIDE_STORY") && !!format && SEASON_FORMATS.has(format);

/**
 * Search, with every series' seasons folded into one result. Seasons are joined when AniList
 * links them as prequel/sequel within the results, or share a base title; the earliest mainline
 * entry stands for the show and seasonCount reflects reconciled playable seasons (cours folded).
 */
export async function searchAnime(q: string): Promise<Media[]> {
  const cleanQ = q.trim().toLowerCase();
  if (!cleanQ) return [];
  return cached(`anilist:search:v3:${cleanQ}`, 30 * 60_000, async () => {
    const d = await gql<{ Page?: { media?: AnilistMediaItem[] } }>(
      `query($q:String){ Page(perPage:25){ media(type:ANIME,search:$q,isAdult:false,sort:SEARCH_MATCH){ ${FIELDS} popularity nextAiringEpisode { episode } relations { edges { relationType node { id format } } } } } }`,
      { q: q.trim() },
    );
    const list: AnilistMediaItem[] = d.Page?.media ?? [];
    await whenAnimeMappingsHydrated();
    const parent = new Map<number, number>(list.map((m) => [m.id, m.id]));
    const find = (x: number): number => {
      const p = parent.get(x);
      if (p == null || p === x) return x;
      const root = find(p);
      parent.set(x, root);
      return root;
    };
    const union = (a: number, b: number) => parent.set(find(a), find(b));
    const byBase = new Map<string, number>();
    for (const m of list) {
      if (!m.format || !MAINLINE_SEARCH_FORMATS.has(m.format)) continue;
      for (const e of m.relations?.edges ?? []) {
        if (e.node && parent.has(e.node.id) && (e.relationType === "SEQUEL" || e.relationType === "PREQUEL") && e.node.format && MAINLINE_SEARCH_FORMATS.has(e.node.format)) {
          union(m.id, e.node.id);
        }
      }
      const base = baseTitle(m.title?.english || m.title?.romaji || "");
      if (!base) continue;
      const existingBase = byBase.get(base);
      if (existingBase != null) union(m.id, existingBase);
      else byBase.set(base, m.id);
    }
    const order = (m: AnilistMediaItem) => (m.startDate?.year ?? m.seasonYear ?? 9999) * 12 + (m.startDate?.month ?? 0);
    const groups = new Map<number, AnilistMediaItem[]>();
    for (const m of list) {
      const root = m.format && MAINLINE_SEARCH_FORMATS.has(m.format) ? find(m.id) : m.id;
      groups.set(root, [...(groups.get(root) ?? []), m]);
    }
    const seen = new Set<number>();
    const out: Media[] = [];
    for (const m of list) {
      const root = m.format && MAINLINE_SEARCH_FORMATS.has(m.format) ? find(m.id) : m.id;
      if (seen.has(root)) continue;
      seen.add(root);
      const members = groups.get(root) ?? [m];
      const airedMembers = members.filter((x) => resolveAnilistEpisodeCount(x) > 0);
      const pool = airedMembers.length > 0 ? airedMembers : members;
      const first = [...pool].sort((x, y) => order(x) - order(y))[0];
      const reconciled = reconcileAnimeSeasons(members);
      // Propagate active airing sequel status & nextAiring onto the folded franchise card.
      const airingMember = [...members]
        .filter((x) => x.nextAiringEpisode && typeof x.nextAiringEpisode.airingAt === "number")
        .sort((a, b) => (a.nextAiringEpisode!.airingAt) - (b.nextAiringEpisode!.airingAt))[0];
      const releasingMember = members.find((x) => x.status === "RELEASING") ?? airingMember;
      const firstMedia = toMedia(first);
      out.push({
        ...firstMedia,
        ...(releasingMember ? { status: releasingMember.status ?? "RELEASING" } : {}),
        ...(airingMember?.nextAiringEpisode
          ? {
              nextAiring: {
                episode: airingMember.nextAiringEpisode.episode,
                at: airingMember.nextAiringEpisode.airingAt * 1000,
              },
            }
          : {}),
        seasonCount: reconciled.seasons.length > 1 ? reconciled.seasons.length : undefined,
      });
    }
    return out;
  });
}

export interface AnimeSeason {
  key: string;
  id: number;
  malId?: number;
  title: string;
  episodes?: number;
  year?: number;
  /** "Season 2" style label in airing order. */
  label: string;
}

const REL_DEPTH = `relations { edges { relationType node { id format REL } } }`;
const relQuery = (depth: number) => {
  let q = "";
  for (let i = 0; i < depth; i++) q = REL_DEPTH.replace("REL", q);
  return q;
};

const FRANCHISE_CACHE_PREFIX = "anilist:franchise:v3:";
const STREAMING_EPS_CACHE_PREFIX = "anilist:streaming-eps:v1:";
const AIRING_REFRESH_COOLDOWN_MS = 2 * 60_000;

// Home asks about several shows at once (its slides, the recommendations): one at a time, that was
// some twenty requests on its own.
const relationsByIds = createIdBatch(async (ids) => {
  const d = await gql<{ Page?: { media?: AnilistRelationNode[] } }>(
    `query($ids:[Int]){ Page(perPage:50){ media(id_in:$ids,type:ANIME){ id format ${relQuery(4)} } } }`,
    { ids },
  );
  return d.Page?.media ?? [];
});
const franchiseNodesByIds = createIdBatch(async (ids) => {
  const d = await gql<{ Page?: { media?: RawAnilistNode[] } }>(
    `query($ids:[Int]){ Page(perPage:50){ media(id_in:$ids,type:ANIME){ id idMal format status episodes duration seasonYear startDate { year month day } title { romaji english native } synonyms nextAiringEpisode { episode airingAt } } } }`,
    { ids },
  );
  return d.Page?.media ?? [];
});

/**
 * Fetch raw franchise nodes for an AniList entry and seed the cache for every discovered
 * member ID so switching seasons or opening a sequel entry never re-queries the graph.
 */
export async function animeFranchiseNodes(key: string): Promise<RawAnilistNode[]> {
  const start = Number(key.split(":")[1]);
  if (!start || !Number.isFinite(start)) return [];

  await cacheReady();
  return cached(
    `${FRANCHISE_CACHE_PREFIX}${start}`,
    24 * HOUR,
    async () => {
      const ids = new Set<number>([start]);
      let frontier = [start];
      for (let round = 0; round < 6 && frontier.length; round++) {
        const rows = await relationsByIds(frontier);
        const next: number[] = [];
        const walk = (node: AnilistRelationNode) => {
          for (const e of node.relations?.edges ?? []) {
            if (!e.relationType || !e.node || !isSeasonLink(e.relationType, e.node.format)) continue;
            if (!ids.has(e.node.id)) {
              ids.add(e.node.id);
              next.push(e.node.id);
            }
            walk(e.node);
          }
        };
        for (const m of rows) walk(m);
        frontier = next;
        if (ids.size > 40) break;
      }
      const nodes: RawAnilistNode[] = (await franchiseNodesByIds([...ids])).filter(
        (m) => (m.format && SEASON_FORMATS.has(m.format)) || m.id === start,
      );
      const now = Date.now();
      for (const m of nodes) {
        seedCache(`${FRANCHISE_CACHE_PREFIX}${m.id}`, nodes, now);
      }
      return nodes;
    },
    (nodes, cachedAt) => {
      const now = Date.now();
      if (now - cachedAt < AIRING_REFRESH_COOLDOWN_MS) return false;
      return nodes.some((n) => typeof n.nextAiringEpisode?.airingAt === "number" && n.nextAiringEpisode.airingAt * 1000 <= now);
    },
  );
}

export interface AnilistAiringBatchNode {
  id: number;
  status?: string | null;
  format?: string | null;
  episodes?: number | null;
  nextAiringEpisode?: { episode: number; airingAt: number } | null;
  relations?: { edges?: { relationType?: string | null; node?: AnilistAiringBatchNode | null }[] | null } | null;
}

/** The seasons that follow an entry. A film or special in between isn't one. */
export function sequelsOf(n: AnilistAiringBatchNode): AnilistAiringBatchNode[] {
  return (n.relations?.edges ?? []).flatMap((e) =>
    e.relationType === "SEQUEL" && e.node && (!e.node.format || ["TV", "ONA", "TV_SHORT"].includes(e.node.format)) ? [e.node] : [],
  );
}

/** One question reaches two seasons further; the longest shows need a few. */
const SEQUEL_ROUNDS = 6;

/**
 * Like `fetchAnilistAiringBatch`, with every season that follows. Shows whose chain goes on past
 * what one question returns are asked about again, together, from where it stopped.
 */
export async function fetchAnilistAiringChains(ids: number[]): Promise<AnilistAiringBatchNode[]> {
  const roots = await fetchAnilistAiringBatch(ids);
  const known = new Map(roots.map((n) => [n.id, n]));
  /** Seasons not yet asked what follows them. */
  const openEnds = (n: AnilistAiringBatchNode, path: number[] = []): AnilistAiringBatchNode[] =>
    path.includes(n.id) ? [] : n.relations ? sequelsOf(n).flatMap((s) => openEnds(s, [...path, n.id])) : [n];
  for (let round = 0; round < SEQUEL_ROUNDS; round++) {
    const ends = roots.flatMap((r) => openEnds(r));
    if (!ends.length) break;
    // What the first question found still counts when a later one fails.
    const more = await fetchAnilistAiringBatch(ends.map((n) => n.id).filter((id) => !known.has(id))).catch(() => []);
    for (const n of more) known.set(n.id, n);
    for (const end of ends) end.relations = known.get(end.id)?.relations ?? { edges: [] };
  }
  return roots;
}

/** Batch-fetch airing status & next episode timestamps for up to 50 AniList IDs per GraphQL call. */
export async function fetchAnilistAiringBatch(ids: number[]): Promise<AnilistAiringBatchNode[]> {
  const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
  const out: AnilistAiringBatchNode[] = [];
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    const d = await gql<{ Page?: { media?: AnilistAiringBatchNode[] } }>(
      `query($ids:[Int]){ Page(perPage:50){ media(id_in:$ids,type:ANIME){ id status episodes nextAiringEpisode { episode airingAt }
        relations { edges { relationType node { id status format episodes nextAiringEpisode { episode airingAt }
          relations { edges { relationType node { id status format episodes nextAiringEpisode { episode airingAt } } } } } } } } } }`,
      { ids: chunk },
    );
    for (const m of d.Page?.media ?? []) out.push(m);
  }
  return out;
}

/** What one AniList entry (a season, or half of one) is called, and its year. */
export function anilistEntryNames(id: number): Promise<{ names: string[]; year?: number }> {
  return cached(`anilist:names:v1:${id}`, 14 * 24 * HOUR, async () => {
    const d = await gql<{ Media?: Pick<RawAnilistNode, "title" | "seasonYear" | "startDate"> | null }>(
      `query($id:Int){ Media(id:$id,type:ANIME){ id title { romaji english } seasonYear startDate { year } } }`,
      { id },
    );
    const m = d.Media;
    const names = [m?.title?.romaji, m?.title?.english].filter((t): t is string => !!t);
    return { names, year: m?.seasonYear ?? m?.startDate?.year ?? undefined };
  });
}

/**
 * Reconcile an AniList franchise into canonical seasons (with cours folded, Specials separated,
 * and unaired/TBA entries excluded from the primary selector).
 */
export async function reconcileAnilistFranchise(key: string): Promise<ReconciledSeasons> {
  const nodes = await animeFranchiseNodes(key);
  await whenAnimeMappingsHydrated();
  return reconcileAnimeSeasons(nodes, key);
}

/**
 * Every playable mainline season of the series an AniList entry belongs to, in airing order,
 * with split cours folded and unaired/special entries excluded from the mainline count.
 */
export async function animeSeasons(key: string): Promise<AnimeSeason[]> {
  const reconciled = await reconcileAnilistFranchise(key);
  return reconciled.seasons.map((s) => ({
    key: s.key ?? key,
    id: s.anilistId ?? Number((s.key ?? key).split(":")[1]),
    malId: s.malId,
    title: s.cours?.[0]?.title ?? s.name,
    episodes: s.episodeCount,
    year: s.year,
    label: s.name,
  }));
}

const titleCase = (s: string) => s.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

export async function anilistDetail(key: string): Promise<MediaDetail> {
  const id = Number(key.split(":")[1]);
  if (!id || !Number.isFinite(id)) throw new Error(`Invalid AniList key: ${key}`);

  return cached(
    `anilist:detail:v7:${id}`,
    3 * HOUR,
    async () => {
      const d = await gql<{ Media?: AnilistDetailItem }>(
        `query($id:Int){ Media(id:$id,type:ANIME){ ${FIELDS} nextAiringEpisode { episode airingAt }
        trailer { id site }
        source season seasonYear endDate { year month day } popularity
        streamingEpisodes { title thumbnail }
        studios(isMain:true){ nodes { id name } }
        tags { id name rank isMediaSpoiler isGeneralSpoiler }
        staff(perPage:25,sort:[RELEVANCE,ROLE]){ edges { role node { id name { full } image { medium } } } }
        characters(perPage:16,sort:[ROLE,RELEVANCE]){ edges { role node { name { full } image { medium } } voiceActors(language:JAPANESE,sort:RELEVANCE){ id name { full } image { medium } } } }
        recommendations(perPage:18,sort:RATING_DESC){ nodes { rating mediaRecommendation { ${FIELDS} } } } } }`,
        { id },
      );
      const m = d.Media;
      if (!m) throw new Error(`AniList entry ${id} not found`);

      if (Array.isArray(m.streamingEpisodes)) {
        seedCache(`${STREAMING_EPS_CACHE_PREFIX}${id}`, m.streamingEpisodes);
      }

      const epCount = resolveAnilistEpisodeCount(m);
      const studioIds = (m.studios?.nodes ?? [])
        .filter((n): n is { id: number; name: string } => typeof n?.id === "number" && Boolean(n.name))
        .map((n) => ({ id: n.id, name: n.name }));
      const keywords = (m.tags ?? [])
        .filter((t): t is NonNullable<typeof t> & { name: string } => Boolean(t?.name) && !t?.isMediaSpoiler && !t?.isGeneralSpoiler && (t?.rank ?? 0) >= 60)
        .sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0))
        .slice(0, 12)
        .map((t) => ({ ...(t.id != null ? { id: t.id } : {}), name: t.name }));

      return {
        ...toMedia(m),
        runtime: m.duration ?? undefined,
        status: m.status ?? undefined,
        episodeCount: epCount > 0 ? epCount : undefined,
        nextAiring:
          m.nextAiringEpisode && typeof m.nextAiringEpisode.airingAt === "number"
            ? { episode: m.nextAiringEpisode.episode, at: m.nextAiringEpisode.airingAt * 1000 }
            : undefined,
        trailerYouTubeId: m.trailer?.site === "youtube" ? m.trailer.id : undefined,
        cast: (m.characters?.edges ?? [])
          .filter((e): e is typeof e & { node: { name: { full: string }; image?: { medium?: string | null } | null } } => Boolean(e?.node?.name?.full))
          .map((e) => ({
            ...(e.voiceActors?.[0]?.id != null ? { id: e.voiceActors[0].id } : {}),
            source: "anilist" as const,
            name: e.node.name.full,
            character: e.role ? e.role[0] + e.role.slice(1).toLowerCase() : undefined,
            photo: e.node.image?.medium ?? undefined,
            actor: e.voiceActors?.[0]?.name?.full ?? undefined,
            actorPhoto: e.voiceActors?.[0]?.image?.medium ?? undefined,
          })),
        crew: buildAnilistCrew(m.staff?.edges),
        companies: (m.studios?.nodes ?? []).map((n) => n.name).filter((n): n is string => Boolean(n)),
        ...(studioIds.length ? { studioIds } : {}),
        ...(keywords.length ? { keywords } : {}),
        endDate: isoDate(m.endDate),
        source: m.source ? titleCase(m.source) : undefined,
        seasonLabel: m.season && m.seasonYear ? `${titleCase(m.season)} ${m.seasonYear}` : undefined,
        format: m.format ? (m.format.length <= 3 ? m.format : titleCase(m.format)) : undefined,
        originalLanguage: "ja",
        fetchedAt: Date.now(),
        related: (m.recommendations?.nodes ?? [])
          // Recommendations the community voted down are worse than none.
          .filter((n) => (n.rating ?? 0) >= 0)
          .map((n) => n.mediaRecommendation)
          .filter((r): r is AnilistMediaItem => Boolean(r) && !r?.isAdult)
          .map(toMedia),
      };
    },
    (det, cachedAt) => {
      const now = Date.now();
      if (now - cachedAt < AIRING_REFRESH_COOLDOWN_MS) return false;
      return Boolean(det.nextAiring && !isNextAiringInFuture(det.nextAiring, new Date(now)));
    },
  );
}

/** What there is of an episode list when a source for it didn't answer. */
class UnfinishedEpisodes extends Error {
  constructor(readonly rows: Episode[]) {
    super("episode data incomplete");
  }
}

/**
 * Per-episode titles, stills, synopses and air dates for an AniList entry. ani.zip maps AniList
 * ids to TheTVDB episode data; AniList's own streaming-episode thumbnails fill in when it has none.
 */
export async function animeEpisodes(key: string, seasonNumber = 1, expectedCount?: number, defaultRuntime?: number): Promise<Episode[]> {
  const id = Number(key.split(":")[1]);
  if (!id || !Number.isFinite(id)) return [];
  const rawList = await cached(`anilist:episodes:v3:${id}`, 12 * HOUR, async () => {
    const byNo = new Map<number, Episode>();
    let failed = false;
    try {
      const res = await fetchTimed(`https://api.ani.zip/mappings?anilist_id=${id}`, {}, "ani.zip", 12_000);
      if (!res.ok && res.status !== 404) failed = true;
      if (res.ok) {
        const j: { episodes?: Record<string, AniZipEpisode> } = await res.json();
        for (const [k, e] of Object.entries(j.episodes ?? {})) {
          const n = Number(k);
          if (!Number.isInteger(n) || n < 1) continue; // skip specials ("S1")
          byNo.set(n, {
            season: 1,
            number: n,
            title: e.title?.en || e.title?.["x-jat"] || `Episode ${n}`,
            overview: e.overview || e.summary || undefined,
            still: e.image || undefined,
            runtime: e.runtime || e.length || undefined,
            airDate: pickEarliestIsoDate(e.airdate, e.airDate, e.airDateUtc),
          });
        }
      }
    } catch {
      failed = true; // fall through to AniList
    }
    if (![...byNo.values()].some((e) => e.still)) {
      try {
        await cacheReady();
        let streaming = peekCache<{ title?: string; thumbnail?: string }[]>(`${STREAMING_EPS_CACHE_PREFIX}${id}`, 12 * HOUR);
        if (!streaming) {
          const d = await gql<{ Media?: { streamingEpisodes?: { title?: string; thumbnail?: string }[] } }>(`query($id:Int){ Media(id:$id){ streamingEpisodes { title thumbnail } } }`, { id });
          streaming = d.Media?.streamingEpisodes ?? [];
          seedCache(`${STREAMING_EPS_CACHE_PREFIX}${id}`, streaming);
        }
        for (const s of streaming ?? []) {
          const m = String(s.title ?? "").match(/Episode\s+(\d+)\s*[-:]\s*(.*)/i);
          if (!m) continue;
          const n = Number(m[1]);
          const prev = byNo.get(n);
          byNo.set(n, {
            season: 1,
            number: n,
            title: prev?.title && !/^Episode \d+$/.test(prev.title) ? prev.title : m[2] || `Episode ${n}`,
            overview: prev?.overview,
            still: s.thumbnail || prev?.still,
            runtime: prev?.runtime,
            airDate: prev?.airDate,
          });
        }
      } catch {
        failed = true;
      }
    }
    const rows = [...byNo.values()].sort((a, b) => a.number - b.number);
    // Shown now, but not remembered: for half a day the show would have had no titles or stills.
    if (failed) throw new UnfinishedEpisodes(rows);
    return rows;
  }).catch((e: unknown): Episode[] => (e instanceof UnfinishedEpisodes ? e.rows : []));

  return normalizeEpisodes(rawList, seasonNumber, expectedCount, defaultRuntime, { key });
}

/** Fetch an AniList staff member or voice actor profile and filmography. */
export async function anilistStaff(id: number, fallbackName?: string): Promise<PersonDetail | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  try {
    return await cached(`anilist:staff:v3:${id}`, 6 * HOUR, async () => {
      interface StaffRes {
        Staff?: {
          id?: number;
          name?: { full?: string | null; native?: string | null } | null;
          image?: { large?: string | null } | null;
          description?: string | null;
          homeTown?: string | null;
          primaryOccupations?: (string | null)[] | null;
          dateOfBirth?: { year?: number | null; month?: number | null; day?: number | null } | null;
          staffMedia?: {
            edges?: { staffRole?: string | null; node?: (AnilistMediaItem & { popularity?: number | null }) | null }[] | null;
          } | null;
          characterMedia?: {
            edges?: { characters?: ({ name?: { full?: string | null } | null } | null)[] | null; node?: (AnilistMediaItem & { popularity?: number | null }) | null }[] | null;
          } | null;
        } | null;
      }
      const d = await gql<StaffRes>(
        `query($id:Int){ Staff(id:$id){
          id name { full native } image { large } description(asHtml:false) homeTown primaryOccupations
          dateOfBirth { year month day }
          staffMedia(sort:POPULARITY_DESC,perPage:20){ edges { staffRole node { ${FIELDS} popularity } } }
          characterMedia(sort:POPULARITY_DESC,perPage:20){ edges { characters { name { full } } node { ${FIELDS} popularity } } }
        } }`,
        { id },
      );
      const s = d?.Staff;
      if (!s) return null;

      const byKey = new Map<string, { credit: PersonCredit; score: number }>();
      const pushNode = (node: (AnilistMediaItem & { popularity?: number | null }) | null | undefined, roleText?: string | null, isJob = false) => {
        if (!node || node.isAdult) return;
        const media = toMedia(node);
        const cleanRole = roleText?.trim() || undefined;
        const score = (node.popularity ?? 0) + (media.rating ?? 0) * 50;
        const prev = byKey.get(media.key);
        if (prev) {
          if (cleanRole && (!prev.credit.role || !prev.credit.role.includes(cleanRole))) {
            prev.credit.role = prev.credit.role ? `${prev.credit.role} · ${cleanRole}` : cleanRole;
          }
          if (isJob && cleanRole && !prev.credit.jobs?.includes(cleanRole)) prev.credit.jobs = [...(prev.credit.jobs ?? []), cleanRole];
          prev.score = Math.max(prev.score, score);
        } else {
          byKey.set(media.key, {
            credit: { ...media, ...(cleanRole ? { role: cleanRole, ...(isJob ? { jobs: [cleanRole] } : {}) } : {}) },
            score,
          });
        }
      };

      for (const e of s.staffMedia?.edges ?? []) pushNode(e?.node, e?.staffRole, true);
      for (const e of s.characterMedia?.edges ?? []) {
        const charNames = (e?.characters ?? []).map((c) => c?.name?.full).filter(Boolean).slice(0, 2).join(", ");
        pushNode(e?.node, charNames ? `Voice · ${charNames}` : "Voice");
      }

      const credits = [...byKey.values()]
        .sort((a, b) => b.score - a.score)
        .slice(0, 32)
        .map((x) => x.credit);

      const dob = s.dateOfBirth?.year ? isoDate(s.dateOfBirth) : undefined;
      return {
        id: s.id ?? id,
        source: "anilist",
        name: s.name?.full || fallbackName || "Staff",
        photo: s.image?.large ?? undefined,
        knownFor: (s.primaryOccupations ?? []).filter((x): x is string => Boolean(x)).slice(0, 2).join(" · ") || undefined,
        biography: stripHtml(s.description ?? "") || undefined,
        birthday: dob,
        placeOfBirth: s.homeTown ?? undefined,
        credits,
      };
    });
  } catch {
    return fallbackName ? { id, source: "anilist", name: fallbackName, credits: [] } : null;
  }
}

/**
 * Well-rated, released anime matching genres and/or tags, for "theme" recommendation rows.
 * Cached for six hours.
 */
export async function discoverAnime(opts: { genres?: string[]; tags?: string[]; sort?: "SCORE_DESC" | "POPULARITY_DESC" }): Promise<Media[]> {
  const genres = opts.genres?.filter(Boolean).slice(0, 3);
  const tags = opts.tags?.filter(Boolean).slice(0, 3);
  if (!genres?.length && !tags?.length) return [];
  const sort = opts.sort ?? "SCORE_DESC";
  return cached(`anilist:discover:v1:${JSON.stringify({ genres, tags, sort })}`, 6 * HOUR, async () => {
    const d = await gql<{ Page?: { media?: AnilistMediaItem[] } }>(
      `query($genres:[String],$tags:[String],$sort:[MediaSort]){ Page(perPage:24){ media(type:ANIME,genre_in:$genres,tag_in:$tags,averageScore_greater:68,popularity_greater:5000,status_not_in:[NOT_YET_RELEASED,CANCELLED],isAdult:false,sort:$sort){ ${FIELDS} } } }`,
      { genres: genres?.length ? genres : null, tags: tags?.length ? tags : null, sort: [sort] },
    );
    return (d.Page?.media ?? []).map(toMedia).filter((m) => !isUnreleasedMedia(m));
  });
}

/** A list of released anime: in all of these genres, about `tag`, scored at least `score`, from these years. */
export interface AnimeList {
  genres?: string[];
  tag?: string;
  sort: "SCORE_DESC" | "POPULARITY_DESC";
  score?: number;
  from?: number;
  to?: number;
  page?: number;
}

const listKey = (l: AnimeList) => `anilist:list:v1:${JSON.stringify(l)}`;
/** Whether this list is at hand, so that showing it costs no request. */
export const hasAnimeList = (l: AnimeList) => Boolean(peekCache(listKey(l), 6 * HOUR));

/** Up to four lists in one request: AniList counts requests, not lists. Each is kept for six hours. */
export async function animeLists(lists: readonly AnimeList[]): Promise<Media[][]> {
  await cacheReady();
  const wanted = lists.slice(0, 4);
  const missing = wanted.filter((l) => !hasAnimeList(l));
  let answer: Promise<Media[][]> | undefined;
  const ask = () => {
    const one = (l: AnimeList, i: number) => {
      const genre = l.genres?.at(-1);
      const only = [
        genre && `genre:${JSON.stringify(genre)}`,
        // Only titles that are really about it: the weakest mention counts otherwise.
        l.tag && `tag:${JSON.stringify(l.tag)},minimumTagRank:60`,
        l.from && `startDate_greater:${l.from}0000`,
        l.to && `startDate_lesser:${l.to + 1}0000`,
        `averageScore_greater:${(l.score ?? 62) - 1}`,
        // For the best, scored by enough people to mean something.
        `popularity_greater:${l.sort === "SCORE_DESC" ? 20000 : 5000}`,
      ];
      return `l${i}:Page(page:${l.page ?? 1},perPage:${l.genres?.[1] ? 50 : 30}){ media(type:ANIME,${only.filter(Boolean).join(",")},status_not_in:[NOT_YET_RELEASED,CANCELLED],isAdult:false,sort:[${l.sort}]){ ${FIELDS} } }`;
    };
    return gql<Record<string, { media?: AnilistMediaItem[] } | undefined>>(`query{ ${missing.map(one).join(" ")} }`).then((d) =>
      // AniList takes one genre or any of several. All of several is for us to see to.
      missing.map((l, i) => (d[`l${i}`]?.media ?? []).map(toMedia).filter((m) => !isUnreleasedMedia(m) && (l.genres ?? []).every((g) => m.genres.includes(g)))),
    );
  };
  return Promise.all(wanted.map((l) => cached(listKey(l), 6 * HOUR, async () => (await (answer ??= ask()))[missing.indexOf(l)] ?? [])));
}

/** One page of a whole genre, or of every genre, for browsing past the few titles the shelves happen to hold. */
export async function animeGenrePage(genre: string | undefined, sort: "featured" | "rating" | "year" | "title", page: number): Promise<Media[]> {
  const order = { featured: "POPULARITY_DESC", rating: "SCORE_DESC", year: "START_DATE_DESC", title: "TITLE_ENGLISH" }[sort];
  return cached(`anilist:genre:v1:${genre ?? ""}:${sort}:${page}`, 3 * HOUR, async () => {
    const d = await gql<{ Page?: { media?: AnilistMediaItem[] } }>(
      `query(${genre ? "$genre:String," : ""}$sort:[MediaSort],$page:Int){ Page(page:$page,perPage:30){ media(type:ANIME,${genre ? "genre:$genre," : ""}popularity_greater:2000,status_not_in:[NOT_YET_RELEASED,CANCELLED],isAdult:false,sort:$sort){ ${FIELDS} } } }`,
      { ...(genre ? { genre } : {}), sort: [order], page },
    );
    return (d.Page?.media ?? []).map(toMedia).filter((m) => !isUnreleasedMedia(m));
  });
}

/** A studio's main productions, most popular first. Cached for six hours. */
export async function anilistStudio(studioId: number): Promise<Media[]> {
  if (!Number.isInteger(studioId) || studioId <= 0) return [];
  return cached(`anilist:studio:v2:${studioId}`, 6 * HOUR, async () => {
    const d = await gql<{ Studio?: { media?: { nodes?: AnilistMediaItem[] | null } | null } | null }>(
      `query($id:Int){ Studio(id:$id){ media(sort:POPULARITY_DESC,perPage:24,isMain:true){ nodes { ${FIELDS} } } } }`,
      { id: studioId },
    );
    return (d.Studio?.media?.nodes ?? []).filter((m) => !m.isAdult).map(toMedia).filter((m) => !isUnreleasedMedia(m));
  });
}

const HOT_TTL = 30 * 60_000;
const HOT_KEY = "anilist:hot:v1";

export function peekHotAnime(): HotEntry[] | undefined {
  return peekCache<HotEntry[]>(HOT_KEY, HOT_TTL);
}

/** The hottest anime right now, ranked (see hot.ts). One request, cached for 30 minutes. */
export async function loadHotAnime(): Promise<HotEntry[]> {
  return cached(HOT_KEY, HOT_TTL, async () => {
    const d = await gql<{ Page?: { media?: (AnilistMediaItem & { trending?: number | null; popularity?: number | null; endDate?: { year?: number | null; month?: number | null; day?: number | null } | null })[] } }>(
      `query{ Page(perPage:50){ media(type:ANIME,sort:[TRENDING_DESC],status_in:[RELEASING,FINISHED],isAdult:false){ ${FIELDS} trending popularity endDate { year month day } } } }`,
    );
    const signals: AnimeHotSignal[] = (d.Page?.media ?? []).map((m) => ({ media: toMedia(m), trending: m.trending ?? 0, popularity: m.popularity ?? undefined, endDate: isoDate(m.endDate) }));
    const ranked = rankHotAnime(signals);
    if (!ranked.length) throw new Error("AniList hot chart came back empty");
    return ranked;
  });
}
