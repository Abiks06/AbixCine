import { anilistDetail, animeEpisodes, animeFranchiseNodes, fetchAnilistAiringBatch } from "./anilist";
import { whenAnimeMappingsHydrated } from "./animeMapping";
import { fillSavedArt, findOfflineDetail, findOfflineSeasonEpisodes } from "./downloads";
import {
  checkEpisodeAvailability,
  clampEpisode,
  clampSeason,
  effectiveAiredCount,
  isFutureIsoDate,
  isNextAiringInFuture,
  isTheatricalOnly,
  isUnairedEpisode,
  isUnreleasedMedia,
  normalizeEpisodes,
  normalizeTmdbSeasons,
  parseSeasonEpisodeParams,
  placeInFranchise,
  reconcileAnimeSeasons,
  resolveAnilistEpisodeCount,
  resolveNextEpisode,
  resolvePlaybackRequest,
  stitchCourEpisodes,
  todayIso,
  type EpisodeAvailability,
  type NextEpisodeTarget,
  type RawAnilistNode,
} from "./normalizer";
import { tmdbDetail, tmdbSeason } from "./tmdb";
import type { CanonicalSeason, Episode, Media, MediaDetail } from "./types";
import { isFilm } from "./types";

export {
  checkEpisodeAvailability,
  clampEpisode,
  clampSeason,
  effectiveAiredCount,
  isFutureIsoDate,
  isNextAiringInFuture,
  isTheatricalOnly,
  isUnairedEpisode,
  isUnreleasedMedia,
  normalizeEpisodes,
  normalizeTmdbSeasons,
  parseSeasonEpisodeParams,
  reconcileAnimeSeasons,
  resolveNextEpisode,
  resolvePlaybackRequest,
  stitchCourEpisodes,
  todayIso,
  type EpisodeAvailability,
  type NextEpisodeTarget,
};

const inflightDetail = new Map<string, Promise<MediaDetail>>();
const inflightSeasonEps = new Map<string, Promise<Episode[]>>();
const detailMem = new Map<string, MediaDetail>();

/** Synchronously return an already-fetched `MediaDetail` record when available in memory. */
export function peekDetail(key: string): MediaDetail | undefined {
  const cleanKey = key.trim();
  const hit = detailMem.get(cleanKey);
  if (hit) {
    detailMem.delete(cleanKey);
    detailMem.set(cleanKey, hit);
  }
  return hit;
}

function rememberDetail(key: string, detail: MediaDetail) {
  detailMem.set(key, detail);
  if (detail.key && detail.key !== key) detailMem.set(detail.key, detail);
  while (detailMem.size > 300) {
    const oldest = detailMem.keys().next();
    if (oldest.done) break;
    detailMem.delete(oldest.value);
  }
}

function mergeFresherBaseNode(nodes: RawAnilistNode[], base: MediaDetail): RawAnilistNode[] {
  if (base.anilistId == null) return nodes;
  const nowMs = Date.now();
  return nodes.map((n) => {
    if (n.id !== base.anilistId) return n;
    const baseNextAtSec = base.nextAiring ? Math.floor(base.nextAiring.at / 1000) : undefined;
    const nodeNext = n.nextAiringEpisode;
    const nodeNextPassed = Boolean(nodeNext && typeof nodeNext.airingAt === "number" && nodeNext.airingAt * 1000 <= nowMs);
    const baseStrictlyNewer = Boolean(
      base.nextAiring &&
        (!nodeNext ||
          base.nextAiring.episode > nodeNext.episode ||
          (baseNextAtSec != null && (nodeNext.airingAt ?? 0) < baseNextAtSec)),
    );
    const baseFinishedWhileNodeStale = Boolean(base.status === "FINISHED" && (n.status !== "FINISHED" || nodeNextPassed));
    if (!baseStrictlyNewer && !nodeNextPassed && !baseFinishedWhileNodeStale) return n;

    return {
      ...n,
      ...(base.status ? { status: base.status } : {}),
      ...(base.nextAiring
        ? { nextAiringEpisode: { episode: base.nextAiring.episode, airingAt: baseNextAtSec } }
        : baseFinishedWhileNodeStale || (nodeNextPassed && !base.nextAiring)
          ? { nextAiringEpisode: null }
          : {}),
    };
  });
}

async function reconcileTmdbAnimeAiring(det: MediaDetail): Promise<MediaDetail> {
  if (det.kind !== "anime" || !det.seasons?.length) return det;
  const candidateSeasons = det.seasons.filter(
    (s) =>
      (s.anilistId != null || s.cours?.some((c) => c.anilistId != null)) &&
      (s.status === "airing" ||
        s.plannedEpisodeCount != null ||
        Boolean(det.nextEpisode && det.nextEpisode.season === s.number) ||
        /returning|production|airing/i.test(det.status ?? "")),
  );
  if (!candidateSeasons.length) return det;

  const ids = [
    ...new Set(
      candidateSeasons.flatMap((s) => [
        ...(s.anilistId != null ? [s.anilistId] : []),
        ...(s.cours?.map((c) => c.anilistId).filter((id): id is number => id != null) ?? []),
      ]),
    ),
  ];
  if (!ids.length) return det;

  const nodes = await fetchAnilistAiringBatch(ids).catch(() => []);
  if (!nodes.length) return det;

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const now = new Date();
  const nowMs = now.getTime();
  let nextAiringFromAnilist: Media["nextAiring"] | undefined;
  let updatedAny = false;

  const updatedSeasons = det.seasons.map((s) => {
    if (!candidateSeasons.some((cs) => cs.number === s.number)) return s;

    let anilistAired = 0;
    let seasonNextAiring: Media["nextAiring"] | undefined;
    let updatedCours = s.cours;

    if (s.cours?.length) {
      let running = 0;
      updatedCours = s.cours.map((c) => {
        const node = c.anilistId != null ? byId.get(c.anilistId) : undefined;
        const cAired = node
          ? resolveAnilistEpisodeCount(
              {
                id: node.id,
                status: node.status,
                episodes: node.episodes,
                nextAiringEpisode: node.nextAiringEpisode ?? undefined,
              },
              now,
            )
          : c.episodeCount;
        const effectiveCourCount = Math.max(c.episodeCount, cAired);
        const startEpisode = running + 1;
        const endEpisode = running + effectiveCourCount;
        running = endEpisode;
        if (
          node?.nextAiringEpisode &&
          typeof node.nextAiringEpisode.airingAt === "number" &&
          node.nextAiringEpisode.airingAt * 1000 > nowMs &&
          !seasonNextAiring
        ) {
          seasonNextAiring = {
            season: s.number,
            episode: startEpisode + node.nextAiringEpisode.episode - 1,
            at: node.nextAiringEpisode.airingAt * 1000,
            dateOnly: false,
          };
        }
        return { ...c, startEpisode, endEpisode, episodeCount: effectiveCourCount };
      });
      anilistAired = running;
    } else if (s.anilistId != null) {
      const node = byId.get(s.anilistId);
      if (node) {
        anilistAired = resolveAnilistEpisodeCount(
          {
            id: node.id,
            status: node.status,
            episodes: node.episodes,
            nextAiringEpisode: node.nextAiringEpisode ?? undefined,
          },
          now,
        );
        if (
          node.nextAiringEpisode &&
          typeof node.nextAiringEpisode.airingAt === "number" &&
          node.nextAiringEpisode.airingAt * 1000 > nowMs
        ) {
          seasonNextAiring = {
            season: s.number,
            episode: node.nextAiringEpisode.episode,
            at: node.nextAiringEpisode.airingAt * 1000,
            dateOnly: false,
          };
        }
      }
    }

    if (seasonNextAiring && (!nextAiringFromAnilist || seasonNextAiring.at < nextAiringFromAnilist.at)) {
      nextAiringFromAnilist = seasonNextAiring;
    }

    if (anilistAired <= 0) return s;

    const promotedCount = Math.max(s.episodeCount, anilistAired);
    if (promotedCount !== s.episodeCount || !s.airedCountVerified) {
      updatedAny = true;
    }
    return {
      ...s,
      episodeCount: promotedCount,
      ...(s.plannedEpisodeCount != null && promotedCount < s.plannedEpisodeCount
        ? { plannedEpisodeCount: s.plannedEpisodeCount }
        : { plannedEpisodeCount: undefined }),
      airedCountVerified: true,
      ...(updatedCours ? { cours: updatedCours } : {}),
    };
  });

  if (!updatedAny && !nextAiringFromAnilist) return det;

  const activeSeason = updatedSeasons.find((s) => s.number === (det.initialSeason ?? updatedSeasons[0]?.number));
  const clearedStaleNextEp =
    det.nextEpisode &&
    updatedSeasons.some((s) => s.number === det.nextEpisode!.season && det.nextEpisode!.episode <= s.episodeCount)
      ? undefined
      : det.nextEpisode;
  const staleExistingNextAiring =
    det.nextAiring &&
    updatedSeasons.some(
      (s) =>
        (det.nextAiring!.season == null || det.nextAiring!.season === s.number) &&
        det.nextAiring!.episode <= s.episodeCount,
    );

  return {
    ...det,
    seasons: updatedSeasons,
    ...(activeSeason ? { episodeCount: activeSeason.episodeCount } : {}),
    nextEpisode: clearedStaleNextEp,
    nextAiring: nextAiringFromAnilist ?? (staleExistingNextAiring ? undefined : det.nextAiring),
  };
}

/**
 * Route a media key to whichever catalog owns it and return a canonical, normalized
 * `MediaDetail` with reconciled `seasons`, `specials`, and `upcomingSeasons`.
 */
export function getDetail(key: string): Promise<MediaDetail> {
  const cleanKey = key.trim();
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    const offline = findOfflineDetail(cleanKey);
    if (offline) {
      rememberDetail(cleanKey, offline);
      return Promise.resolve(offline);
    }
  }
  const existing = inflightDetail.get(cleanKey);
  if (existing) return existing;

  const p = (async (): Promise<MediaDetail> => {
    if (cleanKey.startsWith("anilist:")) {
      const [base, franchiseNodes] = await Promise.all([
        anilistDetail(cleanKey),
        // Asked again once before giving up (see below).
        animeFranchiseNodes(cleanKey)
          .catch(() => new Promise((r) => setTimeout(r, 1500)).then(() => animeFranchiseNodes(cleanKey)))
          .catch((e: unknown) => e),
      ]);

      // Movies stay standalone without season pickers.
      if (base.format?.toUpperCase() === "MOVIE" || base.kind === "movie") {
        return {
          ...base,
          canonicalKey: base.key,
        };
      }

      // Without its other seasons this would pass for a one-season show: "Resume S3 E4" would open
      // season 1, and be saved there. Saying it didn't load is better; the page offers another try.
      if (!Array.isArray(franchiseNodes)) throw franchiseNodes;

      const fallbackNode: RawAnilistNode = {
        id: base.anilistId ?? Number(cleanKey.split(":")[1]),
        idMal: base.malId,
        format: base.format?.toUpperCase() ?? "TV",
        status: base.status,
        episodes: base.episodeCount,
        duration: base.runtime,
        seasonYear: base.year,
        title: { english: base.title, romaji: base.originalTitle ?? base.title },
      };

      const nodes = franchiseNodes.length > 0 ? mergeFresherBaseNode(franchiseNodes, base) : [fallbackNode];
      // Which parts make up one season comes from the id tables, still being read on a cold start.
      await whenAnimeMappingsHydrated();
      const reconciled = reconcileAnimeSeasons(nodes, cleanKey);
      const totalMainlineEps = reconciled.seasons.reduce((sum, s) => sum + s.episodeCount, 0);
      const activeSeason = clampSeason(
        {
          seasons: reconciled.seasons,
          specials: reconciled.specials,
          initialSeason: reconciled.initialSeason,
        },
        reconciled.initialSeason,
      );

      const nowMs = Date.now();
      // Propagate live future airing node (even from a sequel season/cour when opened on canonical S1).
      const airingNodes = nodes
        .filter((n) => n.nextAiringEpisode && typeof n.nextAiringEpisode.airingAt === "number" && n.nextAiringEpisode.airingAt * 1000 > nowMs)
        .sort((a, b) => (a.nextAiringEpisode!.airingAt ?? 0) - (b.nextAiringEpisode!.airingAt ?? 0));
      const places = new Map(airingNodes.map((n) => [n, placeInFranchise(nodes, n.id, cleanKey)]));
      // A special that is airing has no place among the seasons: its "episode 2" isn't theirs.
      const airingNode = airingNodes.find((n) => places.get(n)) ?? (reconciled.seasons.length ? undefined : airingNodes[0]);
      let propagatedNextAiring =
        base.nextAiring && isNextAiringInFuture(base.nextAiring, new Date(nowMs)) ? base.nextAiring : undefined;
      if (airingNode?.nextAiringEpisode && typeof airingNode.nextAiringEpisode.airingAt === "number") {
        // Also for a season that hasn't started: "E1" alone would pass for an episode long seen.
        const place = places.get(airingNode);
        propagatedNextAiring = {
          episode: airingNode.nextAiringEpisode.episode + (place?.before ?? 0),
          ...(place ? { season: place.season } : {}),
          at: airingNode.nextAiringEpisode.airingAt * 1000,
        };
      }
      const releasingNode = nodes.find((n) => n.status === "RELEASING") ?? airingNodes[0];

      return {
        ...base,
        nextAiring: propagatedNextAiring,
        ...(releasingNode?.status ? { status: releasingNode.status } : {}),
        seasons: reconciled.seasons.length > 0 ? reconciled.seasons : undefined,
        specials: reconciled.specials.length > 0 ? reconciled.specials : undefined,
        upcomingSeasons: reconciled.upcomingSeasons.length > 0 ? reconciled.upcomingSeasons : undefined,
        canonicalKey: reconciled.canonicalKey ?? base.key,
        initialSeason: reconciled.initialSeason,
        episodeCount: activeSeason?.episodeCount ?? (reconciled.upcomingSeasons.length > 0 ? undefined : base.episodeCount),
        totalEpisodes: totalMainlineEps > 0 ? totalMainlineEps : (reconciled.upcomingSeasons.length > 0 ? undefined : base.episodeCount),
      };
    }

    const det = await tmdbDetail(cleanKey);
    return reconcileTmdbAnimeAiring(det);
  })()
    .then((res) => {
      rememberDetail(cleanKey, res);
      fillSavedArt(res);
      return res;
    })
    .catch((err) => {
      const offline = findOfflineDetail(cleanKey);
      if (offline) {
        rememberDetail(cleanKey, offline);
        return offline;
      }
      throw err;
    })
    .finally(() => inflightDetail.delete(cleanKey));

  inflightDetail.set(cleanKey, p);
  return p;
}

/**
 * Load normalized episodes for a canonical season (or Specials `season === 0`) of a title.
 * Never throws on out-of-bounds or empty seasons; returns `[]` safely.
 */
export async function getSeasonEpisodes(
  detailOrKey: MediaDetail | string,
  requestedSeason?: number | null,
): Promise<Episode[]> {
  const detail = typeof detailOrKey === "string" ? await getDetail(detailOrKey).catch(() => null) : detailOrKey;
  if (!detail || isFilm(detail)) return [];

  // Determine the target canonical season. If a specific season number was requested, check if it exists
  // in playable `seasons` or `specials`; otherwise fall back via `clampSeason`.
  const allPlayable: CanonicalSeason[] = [
    ...(detail.seasons ?? []),
    ...(detail.specials ?? []),
  ].filter((s) => s.episodeCount > 0);

  let targetSeason: CanonicalSeason | undefined;
  if (requestedSeason != null && Number.isInteger(requestedSeason)) {
    targetSeason = allPlayable.find((s) => s.number === requestedSeason);
    // If the caller asked for an invalid/empty season index, clamp to a valid season if available.
    if (!targetSeason) {
      targetSeason = clampSeason(detail, requestedSeason);
    }
  } else {
    targetSeason = clampSeason(detail, detail.initialSeason);
  }

  if (!targetSeason) {
    // Standalone single-entry anime without a seasons array
    if (detail.key.startsWith("anilist:") && detail.episodeCount && detail.episodeCount > 0) {
      return animeEpisodes(detail.key, 1, detail.episodeCount, detail.runtime).catch(() =>
        findOfflineSeasonEpisodes(detail.canonicalKey ?? detail.key, 1),
      );
    }
    return findOfflineSeasonEpisodes(detail.canonicalKey ?? detail.key, requestedSeason ?? 1);
  }

  const seasonObj = targetSeason;
  const dedupKey = `${detail.canonicalKey ?? detail.key}:s${seasonObj.number}`;
  const running = inflightSeasonEps.get(dedupKey);
  if (running) return running;

  const task = (async (): Promise<Episode[]> => {
    const fallbackEps = findOfflineSeasonEpisodes(detail.canonicalKey ?? detail.key, seasonObj.number);
    if (typeof navigator !== "undefined" && navigator.onLine === false && fallbackEps.length > 0) {
      return fallbackEps;
    }
    if (detail.key.startsWith("tmdb:")) {
      const eps = await tmdbSeason(detail.key, seasonObj.number).catch(() => null);
      if (!eps?.length) return fallbackEps;
      return normalizeEpisodes(eps, seasonObj.number, undefined, detail.runtime, {
        key: detail.key,
      });
    }

    // AniList season (single cour or stitched multi-cour)
    const cours = seasonObj.cours ?? [
      {
        key: seasonObj.key ?? detail.key,
        anilistId: seasonObj.anilistId ?? detail.anilistId,
        malId: seasonObj.malId ?? detail.malId,
        title: seasonObj.name,
        startEpisode: 1,
        endEpisode: seasonObj.episodeCount,
        episodeCount: seasonObj.episodeCount,
        year: seasonObj.year,
      },
    ];

    const entries = await Promise.all(
      cours.map(async (c) => {
        const eps = await animeEpisodes(c.key, seasonObj.number, c.episodeCount, detail.runtime).catch(
          (): Episode[] => [],
        );
        return [c.key, eps] as const;
      }),
    );

    const stitched = stitchCourEpisodes(seasonObj, new Map(entries), detail.runtime);
    return stitched.length ? stitched : fallbackEps;
  })().finally(() => inflightSeasonEps.delete(dedupKey));

  inflightSeasonEps.set(dedupKey, task);
  return task;
}

export const encodeKey = (k: string) => encodeURIComponent(k);
export const decodeKey = (k: string) => {
  try {
    return decodeURIComponent(k);
  } catch {
    return k;
  }
};
