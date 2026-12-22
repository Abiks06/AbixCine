import { useMemo, useSyncExternalStore } from "react";
import type { Media } from "./types";

/**
 * What the viewer thought of a title: "Loved it" or "Not for me". Everything else the
 * recommendations know is inferred from what was played; this is the one thing they are told.
 * Kept on this device, next to the "Not interested" list.
 */
export type Rating = "love" | "no";

export interface RatingRecord {
  /** Enough of the title to recommend from it without asking the catalog again. */
  media: Media;
  rating: Rating;
  at: number;
}

/** The viewer's own verdicts, in the shape lib/recommend.ts takes them. */
export interface TasteSignals {
  loved: readonly { media: Media; at: number }[];
  disliked: readonly Media[];
}

const KEY = "abx.ratings.v1";
const MAX = 500;
const listeners = new Set<() => void>();

function load(): RatingRecord[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (r): r is RatingRecord =>
        typeof r?.media?.key === "string" && typeof r.media.title === "string" && Array.isArray(r.media.genres) && (r.rating === "love" || r.rating === "no") && Number.isFinite(r.at),
    );
  } catch {
    return [];
  }
}

let records: RatingRecord[] = load();

const slim = (m: Media): Media => ({
  key: m.key,
  kind: m.kind,
  title: m.title,
  overview: "",
  genres: m.genres.slice(0, 5),
  ...(m.originalTitle ? { originalTitle: m.originalTitle } : {}),
  ...(m.originalLanguage ? { originalLanguage: m.originalLanguage } : {}),
  ...(m.year ? { year: m.year } : {}),
  ...(m.format ? { format: m.format } : {}),
  ...(m.poster ? { poster: m.poster } : {}),
  ...(m.backdrop ? { backdrop: m.backdrop } : {}),
  ...(m.rating ? { rating: m.rating } : {}),
});

function commit(next: RatingRecord[]) {
  records = next.slice(0, MAX);
  try {
    localStorage.setItem(KEY, JSON.stringify(records));
  } catch {
    /* storage full: the rating still counts until the app closes */
  }
  listeners.forEach((l) => l());
}

/** Rate a title, or take the rating back with null. `aliases`: other keys the same title goes by. */
export function setRating(media: Media, rating: Rating | null, aliases: readonly (string | undefined)[] = []) {
  const same = new Set([media.key, ...aliases]);
  const others = records.filter((r) => !same.has(r.media.key));
  commit(rating ? [{ media: slim(media), rating, at: Date.now() }, ...others] : others);
}

export const getRating = (...keys: (string | undefined)[]): Rating | undefined => records.find((r) => keys.includes(r.media.key))?.rating;

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => void listeners.delete(cb);
};

export function useRating(...keys: (string | undefined)[]): Rating | undefined {
  return useSyncExternalStore(subscribe, () => getRating(...keys));
}

export const signalsFrom = (rs: readonly RatingRecord[]): TasteSignals => ({
  loved: rs.filter((r) => r.rating === "love").map(({ media, at }) => ({ media, at })),
  disliked: rs.filter((r) => r.rating === "no").map((r) => r.media),
});

export function useTasteSignals(): TasteSignals {
  const rs = useSyncExternalStore(subscribe, () => records);
  return useMemo(() => signalsFrom(rs), [rs]);
}
