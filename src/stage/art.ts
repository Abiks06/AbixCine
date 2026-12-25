import { hueOf } from "../components/Art";
import { resolveAnimeIds } from "../lib/animeMapping";
import { hasTmdb, tmdbDetail } from "../lib/tmdb";
import { isFilm, type Media } from "../lib/types";
import { plainPicture, sourcesFor } from "./pictures";
import type { Shot } from "./stage";

/** Longer than this and AniList's own banner goes up instead. */
const WAIT_MS = 900;

/**
 * AniList has wide banners and tall covers, nothing that fills a window. TMDB usually has the same
 * anime with a proper backdrop, and the app already knows which entry is which.
 */
async function animeBackdrop(m: Media): Promise<string | undefined> {
  if (m.kind !== "anime" || !hasTmdb() || /image\.tmdb\.org/.test(m.backdrop ?? "")) return undefined;
  const ids = await resolveAnimeIds({ anilistId: m.anilistId ?? (Number(m.key.match(/^anilist:(\d+)$/)?.[1]) || undefined), malId: m.malId });
  if (!ids.tmdbId) return undefined;
  const kind = ids.tmdbKind ?? (isFilm(m) ? "movie" : "tv");
  return (await tmdbDetail(`tmdb:${kind}:${ids.tmdbId}`)).backdrop;
}

export function shotFor(m: Media): Shot {
  return {
    key: m.key,
    sources: async () => {
      const better = await Promise.race([
        animeBackdrop(m).catch(() => undefined),
        new Promise<undefined>((r) => setTimeout(r, WAIT_MS)),
      ]);
      return sourcesFor(better ? { backdrop: better, poster: m.poster } : m);
    },
    blank: () => plainPicture(hueOf(m)),
  };
}
