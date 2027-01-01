import { useCallback, useSyncExternalStore } from "react";
import { getDetail, peekDetail } from "../lib/catalog";
import { waitFor } from "../lib/requests";
import { isTmdbShared } from "../lib/tmdb";
import type { MediaDetail } from "../lib/types";

/** The little the new Home needs from a title's details. */
export interface Known {
  logo?: string;
  runtime?: number;
  seasons?: number;
  episodes?: number;
  trailer?: string;
  overview?: string;
}

const AT_ONCE = 4;
const KEEP = 400;
const RETRY_MS = 60_000;
/**
 * A minute's requests at which lettering waits: the title they are on, whose name is there in plain
 * type anyway, and sooner the titles around it. The rest is for the rows and for what they open.
 */
const MOST = { shared: 90, own: 800 };
const SPARE = { shared: 50, own: 600 };
/** An anime takes several requests, and AniList allows 30. */
const SPARE_ANIME = 18;
const known = new Map<string, Known>();
const failed = new Map<string, number>();
const listeners = new Map<string, Set<() => void>>();
const flying = new Set<string>();
let queue: string[] = [];
/** The title they are on. */
let first: string | undefined;
let later: ReturnType<typeof setTimeout> | undefined;

const trim = (d: MediaDetail): Known => ({ logo: d.logo, runtime: d.runtime, seasons: d.seasons?.length, episodes: d.episodeCount, trailer: d.trailerYouTubeId, overview: d.overview });

function keep(key: string, d: MediaDetail) {
  known.set(key, trim(d));
  if (known.size > KEEP) {
    // The oldest nobody is showing.
    for (const k of known.keys()) if (!listeners.has(k)) return void known.delete(k);
  }
}

const everyone = new Set<(key: string) => void>();
/** Hears of every title whose details arrive. */
export function onDetails(fn: (key: string) => void) {
  everyone.add(fn);
  return () => void everyone.delete(fn);
}
function tell(key: string) {
  listeners.get(key)?.forEach((fn) => fn());
  everyone.forEach((fn) => fn(key));
}

const waitOf = (key: string) =>
  key.startsWith("anilist:") ? waitFor("anilist", SPARE_ANIME) : waitFor("tmdb", (key === first ? MOST : SPARE)[isTmdbShared() ? "shared" : "own"]);

function drain() {
  clearTimeout(later);
  while (flying.size < AT_ONCE && queue.length) {
    const next = queue.findIndex((key) => !waitOf(key));
    if (next < 0) return void (later = setTimeout(drain, Math.min(...queue.map(waitOf)) + 20));
    const [key] = queue.splice(next, 1);
    flying.add(key);
    getDetail(key)
      .then((d) => {
        keep(key, d);
        tell(key);
      })
      .catch(() => void failed.set(key, Date.now()))
      .finally(() => {
        flying.delete(key);
        drain();
      });
  }
}

/**
 * Fetch these titles' details, the first ones first. Each call replaces what was still waiting: once
 * someone has moved on, the titles they passed are no longer worth asking for. With `also` the ones
 * waiting are the same people's neighbours still, and come after these.
 */
export function wantDetails(keys: readonly string[], also = false) {
  first = keys[0];
  queue = [...keys, ...(also ? queue : [])].filter((key) => {
    if (known.has(key) || flying.has(key) || Date.now() - (failed.get(key) ?? -Infinity) < RETRY_MS) return false;
    const have = peekDetail(key);
    if (have) {
      keep(key, have);
      tell(key);
    }
    return !have;
  });
  drain();
}

export const knownOf = (key: string) => known.get(key);

export const isWaiting = (key: string) => !known.has(key) && !failed.has(key);

export function useKnown(key: string): Known | undefined {
  const subscribe = useCallback(
    (fn: () => void) => {
      const set = listeners.get(key) ?? new Set();
      listeners.set(key, set.add(fn));
      return () => {
        set.delete(fn);
        if (!set.size && listeners.get(key) === set) listeners.delete(key);
      };
    },
    [key],
  );
  return useSyncExternalStore(subscribe, () => known.get(key));
}
