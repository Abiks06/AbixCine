import { resolveTmdbEpisode } from "../lib/animeMapping";
import { isFilm, type PlaybackRequest } from "../lib/types";

/**
 * The same request in TMDB's numbering, for servers that look a title up by its TMDB id.
 *
 * AniList files every season, and often every half of one, as a show of its own, so an AniList
 * page's "season 2, episode 3" is not TMDB's: Frieren's second season runs on as season 1,
 * episodes 29 and up there. Asked for the raw numbers, a TMDB server plays another episode, or has
 * none. Requests that already use TMDB's numbering, films, and anything the mapping doesn't know
 * come back unchanged.
 */
export async function tmdbRequest(req: PlaybackRequest, signal?: AbortSignal): Promise<PlaybackRequest> {
  if (!req.media.key.startsWith("anilist:") || isFilm(req.media)) return req;
  const hit = await resolveTmdbEpisode(req, signal).catch(() => null);
  if (!hit) return req;
  return { ...req, season: hit.season, episode: hit.episode, media: { ...req.media, tmdbId: hit.tmdbId } };
}
