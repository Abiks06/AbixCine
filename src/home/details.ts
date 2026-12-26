import { useCallback, useSyncExternalStore } from "react";
import { getDetail, peekDetail } from "../lib/catalog";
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
const known = new Map<string, Known>();
const failed = new Map<string, number>();
const listeners = new Map<string, Set<() => void>>();
const flying = new Set<string>();
let queue: string[] = [];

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

function drain() {
  while (flying.size < AT_ONCE && queue.length) {
    const key = queue.shift()!;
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
 * someone has moved on, the titles they passed are no longer worth asking for.
 */
export function wantDetails(keys: readonly string[]) {
  queue = keys.filter((key) => {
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
