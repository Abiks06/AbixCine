import { tmdbGenreName } from "./tmdb";

/** The page listing everything in a genre, for a title from either catalog. */
export function genreHref(mediaKey: string, genre: string): string | undefined {
  if (mediaKey.startsWith("anilist:")) return `/anime?genre=${encodeURIComponent(genre)}`;
  const kind = mediaKey.startsWith("tmdb:movie:") ? "movie" : mediaKey.startsWith("tmdb:tv:") ? "tv" : undefined;
  const name = kind && tmdbGenreName(genre, kind);
  return name ? `/${kind === "movie" ? "movies" : "series"}?genre=${encodeURIComponent(name)}` : undefined;
}
