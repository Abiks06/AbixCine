import { useEffect, useMemo, useState } from "react";
import { anilistStaff, anilistStudio, discoverAnime } from "./anilist";
import { getDetail } from "./catalog";
import { useFreshness } from "./fresh";
import { useProgressStore } from "./progress";
import {
  buildTasteProfile,
  selectRecommendationSeeds,
  type Affinity,
  type DiscoverPool,
  type PersonPool,
  type SeedRelated,
  type TasteProfile,
} from "./recommend";
import { useTasteSignals } from "./ratings";
import { laneOf, useTaste, type Lane } from "./taste";
import { actingCredits, authoredCredits } from "./credits";
import { hasTmdb, tmdbCollection, tmdbDiscover, tmdbGenreId, tmdbPerson } from "./tmdb";
import { isFilm, type Media, type MediaDetail } from "./types";
import { useAsync } from "./useAsync";
import { useWatchlist } from "./watchlist";

/** An affinity this strong (a finished, recent watch) counts as a full-strength signal. */
const FULL_WEIGHT = 1.6;
const ANILIST_GENRES = new Set([
  "Action", "Adventure", "Comedy", "Drama", "Ecchi", "Fantasy", "Horror", "Mahou Shoujo", "Mecha", "Music", "Mystery",
  "Psychological", "Romance", "Sci-Fi", "Slice of Life", "Sports", "Supernatural", "Thriller",
]);

/** Someone, a studio or a run of films, to turn into titles. */
export type Lookup =
  | { kind: "director" | "actor"; source: "tmdb" | "anilist"; id: number; name: string; role?: string; weight: number }
  | { kind: "studio"; id: number; name: string; weight: number }
  | { kind: "collection"; id: number };

type DiscoverPlan = { kind: "theme" | "gems"; label: string; genre?: string; affinity: number } & (
  | { catalog: "tmdb"; type: "movie" | "tv"; params: Record<string, string | number> }
  | { catalog: "anilist"; genres?: string[]; tags?: string[]; sort: "SCORE_DESC" | "POPULARITY_DESC" }
);

export type RowPool = DiscoverPool & { kind: "theme" | "gems" };

const weightOf = (a: Affinity) => Math.min(1, a.weight / FULL_WEIGHT);
const titleCase = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase());
const lookupSig = (l?: Lookup) => (l ? `${l.kind}:${"source" in l ? l.source : ""}:${l.id}` : "");

function personLookup(a: Affinity | undefined, kind: "director" | "actor", tmdbOk: boolean): Lookup | undefined {
  if (!a?.id || !a.source || (a.source === "tmdb" && !tmdbOk)) return undefined;
  return { kind, source: a.source, id: a.id, name: a.name, role: a.role, weight: weightOf(a) };
}

/** Which two people / studio / franchise lookups are worth their requests for this viewer. */
function planLookups(profile: TasteProfile, seedDetails: readonly MediaDetail[], finishedKeys: ReadonlySet<string>, lens: "all" | Lane, tmdbOk: boolean) {
  const director = personLookup(profile.directors[0], "director", tmdbOk);
  const studioAff = profile.studios[0];
  const studio: Lookup | undefined = studioAff?.id ? { kind: "studio", id: studioAff.id, name: studioAff.name, weight: weightOf(studioAff) } : undefined;
  const preferStudio = studio && (lens === "anime" || !director || studioAff.weight > (profile.directors[0]?.weight ?? 0));
  const primary = preferStudio ? studio : (director ?? studio);

  const franchise =
    tmdbOk && (lens === "all" || lens === "film")
      ? seedDetails.find((d) => isFilm(d) && d.key.startsWith("tmdb:") && d.collectionId && finishedKeys.has(d.key))
      : undefined;
  const actorAff = profile.actors.find((a) => a.seedCount >= 2) ?? profile.actors[0];
  const secondary: Lookup | undefined = franchise?.collectionId
    ? { kind: "collection", id: franchise.collectionId }
    : personLookup(actorAff, "actor", tmdbOk);
  return { primary, secondary };
}

/** A theme row and a hidden-gems row for the lane the viewer watches most. */
function planDiscovers(profile: TasteProfile, lane: Lane, tmdbOk: boolean): DiscoverPlan[] {
  const [g1, g2] = profile.topGenres;
  const out: DiscoverPlan[] = [];
  if (lane === "anime" || !tmdbOk) {
    const tags = profile.keywords.filter((k) => k.source === "anilist").slice(0, 2);
    const genres = profile.topGenres.filter((g) => ANILIST_GENRES.has(g));
    if (tags.length) out.push({ kind: "theme", catalog: "anilist", tags: tags.map((t) => t.name), sort: "POPULARITY_DESC", label: tags[0].name, genre: genres[0], affinity: weightOf(tags[0]) });
    else if (genres.length >= 2) out.push({ kind: "theme", catalog: "anilist", genres: genres.slice(0, 2), sort: "POPULARITY_DESC", label: genres[0], genre: genres[1], affinity: 0.5 });
    if (genres[0]) out.push({ kind: "gems", catalog: "anilist", genres: [genres[0]], sort: "SCORE_DESC", label: "Hidden gems", genre: genres[0], affinity: 0.4 });
    return out;
  }
  const type = lane === "film" ? "movie" : "tv";
  const minVotes = type === "movie" ? 80 : 40;
  const kws = profile.keywords.filter((k) => k.source === "tmdb" && k.id != null).slice(0, 2);
  const id1 = g1 ? tmdbGenreId(g1, type) : undefined;
  const id2 = g2 ? tmdbGenreId(g2, type) : undefined;
  if (kws.length) {
    out.push({
      kind: "theme",
      catalog: "tmdb",
      type,
      params: { with_keywords: kws.map((k) => k.id).join("|"), sort_by: "popularity.desc", "vote_count.gte": minVotes, "vote_average.gte": 6.4 },
      label: titleCase(kws[0].name),
      genre: g1,
      affinity: weightOf(kws[0]),
    });
  } else if (id1 && id2 && id1 !== id2) {
    out.push({ kind: "theme", catalog: "tmdb", type, params: { with_genres: `${id1},${id2}`, sort_by: "popularity.desc", "vote_count.gte": minVotes }, label: g1, genre: g2, affinity: 0.5 });
  }
  if (id1) {
    out.push({
      kind: "gems",
      catalog: "tmdb",
      type,
      params: { with_genres: id1, sort_by: "vote_average.desc", "vote_average.gte": 7.6, "vote_count.gte": type === "movie" ? 200 : 100, "vote_count.lte": 6000 },
      label: "Hidden gems",
      genre: g1,
      affinity: 0.4,
    });
  }
  return out;
}

export async function runLookup(l: Lookup | undefined): Promise<{ person?: PersonPool; collection?: { name: string; parts: Media[] } } | null> {
  if (!l) return null;
  if (l.kind === "collection") {
    const c = await tmdbCollection(l.id);
    return c ? { collection: { name: c.name, parts: c.parts } } : null;
  }
  if (l.kind === "studio") {
    const items = await anilistStudio(l.id);
    return { person: { kind: "studio", name: l.name, weight: l.weight, items } };
  }
  const detail = l.source === "tmdb" ? await tmdbPerson(l.id, l.name) : await anilistStaff(l.id, l.name);
  const credits = detail?.credits ?? [];
  let items: Media[];
  if (l.source === "anilist") {
    if (l.kind === "actor") items = credits.filter((c) => /^Voice/.test(c.role ?? ""));
    else {
      // Their own series, not shows where they storyboarded an episode or two.
      const led = credits.filter((c) => (c.role ?? "").split(" · ").some((r) => /^((Chief )?Director|Original Creator|Series Composition)$/.test(r.trim())));
      items = led.length >= 4 ? led : credits.filter((c) => !/^Voice/.test(c.role ?? "") && !/\((ep|eps|episode)/i.test(c.role ?? ""));
    }
  } else {
    items = l.kind === "director" ? authoredCredits(credits, l.role === "Created by") : actingCredits(credits);
  }
  return { person: { kind: l.kind, name: l.name, role: l.role, weight: l.weight, items } };
}

async function runDiscover(p: DiscoverPlan): Promise<RowPool> {
  const items =
    p.catalog === "tmdb"
      ? await tmdbDiscover(p.type, p.params).catch(() => [] as Media[])
      : await discoverAnime({ genres: p.genres, tags: p.tags, sort: p.sort }).catch(() => [] as Media[]);
  return { kind: p.kind, label: p.label, genre: p.genre, affinity: p.affinity, items };
}

/**
 * True once the element given to the returned ref has come within `margin` of the viewport
 * (it stays true). A callback ref, so an element that mounts later is still observed.
 */
export function useNearViewport<T extends Element>(margin = "600px") {
  const [el, setEl] = useState<T | null>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (near || !el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNear(true);
          io.disconnect();
        }
      },
      { rootMargin: margin },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [el, near, margin]);
  return [setEl, near] as const;
}

/**
 * Everything the personal rows and picks need, for one lens. Requests per load stay within
 * nine uncached calls: up to five seed details, two people / studio / franchise lookups and two
 * discover queries. The second lookup and the discover queries wait for `extras` (the rows below
 * the fold coming near the viewport).
 */
export function useRecommendations(lens: "all" | Lane, extras: boolean) {
  const fresh = useFreshness();
  const store = useProgressStore();
  const watchlist = useWatchlist();
  const taste = useTaste();
  const progress = useMemo(() => Object.values(store), [store]);
  const signals = useTasteSignals();
  const tmdbOk = hasTmdb();

  const seeds = useMemo(() => selectRecommendationSeeds(progress, watchlist, lens, undefined, undefined, signals), [progress, watchlist, lens, signals]);
  const seedSig = seeds.map((s) => s.key).join("|");

  const details = useAsync(
    async (): Promise<{ seed: Media; detail: MediaDetail }[]> => {
      const res = await Promise.allSettled(seeds.map((seed) => getDetail(seed.key).then((detail) => ({ seed, detail }))));
      return res.filter((r): r is PromiseFulfilledResult<{ seed: Media; detail: MediaDetail }> => r.status === "fulfilled").map((r) => r.value);
    },
    [seedSig, fresh],
    { keepPrevious: true },
  );

  const seedDetails = useMemo(
    // Keyed by the seed's own key so its watch history lines up with the detail.
    () => (details.data ?? []).map(({ seed, detail }) => (detail.key === seed.key ? detail : { ...detail, key: seed.key })),
    [details.data],
  );
  const seedRelated: SeedRelated[] = useMemo(
    () => (details.data ?? []).filter((x) => x.detail.related.length > 0).map(({ seed, detail }) => ({ source: seed, items: detail.related })),
    [details.data],
  );

  const finishedKeys = useMemo(() => new Set(progress.filter((p) => p.finished).map((p) => p.media.key)), [progress]);
  const profile = useMemo(
    () => buildTasteProfile(progress, watchlist, seedDetails, new Map(seedDetails.map((d) => [d.key, d])), { signals }),
    [progress, watchlist, seedDetails, signals],
  );
  const plan = useMemo(() => planLookups(profile, seedDetails, finishedKeys, lens, tmdbOk), [profile, seedDetails, finishedKeys, lens, tmdbOk]);
  const lane: Lane = lens !== "all" ? lens : seedDetails[0] ? laneOf(seedDetails[0]) : taste.order[0];
  const discovers = useMemo(() => planDiscovers(profile, lane, tmdbOk), [profile, lane, tmdbOk]);
  const discoverSig = JSON.stringify(discovers);

  const primarySig = lookupSig(plan.primary);
  const primary = useAsync(() => runLookup(plan.primary).catch(() => null).then((found) => ({ sig: primarySig, person: found?.person })), [primarySig, fresh], { keepPrevious: true });
  const secondary = useAsync(
    () => (extras ? runLookup(plan.secondary).catch(() => null) : Promise.resolve(null)),
    [extras, lookupSig(plan.secondary), fresh],
    { keepPrevious: true },
  );
  const pools = useAsync(
    () => (extras ? Promise.all(discovers.map(runDiscover)) : Promise.resolve([] as RowPool[])),
    [extras, discoverSig, fresh],
    { keepPrevious: true },
  );

  const personPools = useMemo(
    () => [primary.data?.person, secondary.data?.person].filter((p): p is PersonPool => Boolean(p?.items.length)),
    [primary.data, secondary.data],
  );
  /** Only what loads with the page, so picks at the top don't reshuffle when the lower rows load. */
  const eagerPersonPools = useMemo(() => (primary.data?.person?.items.length ? [primary.data.person] : []), [primary.data]);
  const discoverPools = useMemo(() => (pools.data ?? []).filter((p) => p.items.length), [pools.data]);

  return {
    progress,
    watchlist,
    signals,
    seeds,
    seedDetails,
    seedRelated,
    personPools,
    eagerPersonPools,
    discoverPools,
    collection: secondary.data?.collection ?? null,
    /** Seed details are still on their way (nothing to show yet). */
    loading: details.loading && !details.data,
    /** Everything the picks at the top are made from has answered. */
    picksReady: !(details.loading && !details.data) && primary.data?.sig === primarySig,
  };
}
