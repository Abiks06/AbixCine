import type { Lane } from "./taste";
import { tmdbGenreName } from "./tmdb";

/** The page listing everything in a genre, for a title from either catalog. */
export function genreHref(mediaKey: string, genre: string): string | undefined {
  if (mediaKey.startsWith("anilist:")) return `/anime?genre=${encodeURIComponent(genre)}`;
  const kind = mediaKey.startsWith("tmdb:movie:") ? "movie" : mediaKey.startsWith("tmdb:tv:") ? "tv" : undefined;
  const name = kind && tmdbGenreName(genre, kind);
  return name ? `/${kind === "movie" ? "movies" : "series"}?genre=${encodeURIComponent(name)}` : undefined;
}

/** The genres that can be browsed. */
export const GENRES: Record<Lane, string[]> = {
  film: ["Action", "Adventure", "Animation", "Comedy", "Crime", "Documentary", "Drama", "Family", "Fantasy", "History", "Horror", "Music", "Mystery", "Romance", "Sci-Fi", "Thriller", "War", "Western"],
  series: ["Action & Adventure", "Animation", "Comedy", "Crime", "Documentary", "Drama", "Family", "Mystery", "Sci-Fi & Fantasy", "War & Politics", "Western"],
  anime: ["Action", "Adventure", "Comedy", "Drama", "Fantasy", "Horror", "Mecha", "Music", "Mystery", "Psychological", "Romance", "Sci-Fi", "Slice of Life", "Sports", "Supernatural", "Thriller"],
};

/** Whether two catalogues mean the same: "Action & Adventure" is "Action". */
export const sameGenre = (tile: string, taste: string) => {
  const a = tile.toLowerCase();
  const b = taste.toLowerCase();
  return a === b || a.split(" & ").includes(b) || b.split(" & ").includes(a);
};

/** These genres with the ones they like most in front. */
export function theirsFirst(names: readonly string[], liked: readonly string[]): { name: string; theirs: boolean }[] {
  const rank = (g: string) => {
    const i = liked.findIndex((t) => sameGenre(g, t));
    return i < 0 ? 99 : i;
  };
  return [...names].sort((a, b) => rank(a) - rank(b)).map((name) => ({ name, theirs: rank(name) < 99 }));
}
