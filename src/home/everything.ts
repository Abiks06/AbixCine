import { ANIME_FEEDS, loadAnimeFeed } from "../lib/anilist";
import { distinctTitles } from "../lib/homeRows";
import { FEEDS, genrePage, hasTmdb, loadFeed, tmdbGenreId } from "../lib/tmdb";
import type { Media } from "../lib/types";
import { showable } from "../lib/useHome";
import { WALL_MAX } from "../wall/layout";

/**
 * Every title "See all" can show: what Home already has, and once Home is idle, the lists the Films,
 * Series and Anime pages open with, which those pages then find ready.
 */
const STALE_MS = 6 * 3_600_000;
/** Something for every taste, when the lists above aren't enough. */
const GENRES = [["Comedy", "movie"], ["Animation", "tv"], ["Horror", "movie"], ["Documentary", "tv"], ["Romance", "movie"], ["Comedy", "tv"], ["Family", "movie"], ["Fantasy", "movie"]] as const;

let more: Media[] = [];
let fetched = -Infinity;
let running = false;
const listeners = new Set<() => void>();

export const moreTitles = () => more;
export function onMoreTitles(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** The titles to show, theirs first, each of them once. */
export function everything(own: readonly Media[], extra: readonly Media[], turnedAway: ReadonlySet<string>): Media[] {
  return distinctTitles([...own, ...extra].filter((m) => !turnedAway.has(m.key)), WALL_MAX);
}

function lists(): (() => Promise<Media[]>)[] {
  const anime = [ANIME_FEEDS[0], ANIME_FEEDS[2]].map((f) => () => loadAnimeFeed(f));
  if (!hasTmdb()) return anime;
  const out: (() => Promise<Media[]>)[] = [];
  for (let i = 0; i < Math.max(FEEDS.movie.length, FEEDS.tv.length); i++) {
    for (const f of [FEEDS.movie[i], FEEDS.tv[i]]) if (f) out.push(() => loadFeed(f));
    if (anime[i]) out.push(anime[i]);
  }
  for (const [genre, kind] of GENRES) {
    const id = tmdbGenreId(genre, kind);
    if (id != null) out.push(() => genrePage(kind, id, "featured", 1));
  }
  return out;
}

const idle = () => new Promise<void>((go) => ("requestIdleCallback" in window ? window.requestIdleCallback(() => go(), { timeout: 3000 }) : setTimeout(go, 300)));

/** Fetch lists, one at a time and only while nothing else is going on, until there are enough titles. */
export async function gatherMore(enough: (extra: Media[]) => boolean): Promise<void> {
  if (running || Date.now() - fetched < STALE_MS) return;
  running = true;
  const next: Media[] = [];
  let answered = false;
  try {
    for (const load of lists()) {
      if (enough(next)) break;
      await idle();
      const got = await load().catch(() => [] as Media[]);
      answered ||= got.length > 0;
      next.push(...got.filter(showable));
    }
  } finally {
    running = false;
  }
  if (!answered && !enough(next)) return; // offline, or refused: the next visit tries again
  fetched = Date.now();
  more = next;
  listeners.forEach((fn) => fn());
}
