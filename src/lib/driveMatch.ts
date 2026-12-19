import { useSyncExternalStore } from "react";
import { normTitle } from "./format";
import type { Media } from "./types";

/**
 * Titles the viewer chose for files on this PC that the app couldn't name, or named wrongly.
 * Keyed by the group the file's name puts it in (sources/local.ts `driveGroupOf`), so later
 * episodes of the same show follow without asking again.
 */
export type DriveMatch = Pick<Media, "key" | "kind" | "title" | "originalTitle" | "year" | "poster" | "backdrop" | "hue" | "format" | "genres" | "rating" | "overview">;

const KEY = "abx.driveMatch.v1";
const listeners = new Set<() => void>();

let matches: Record<string, DriveMatch> = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}") as Record<string, DriveMatch>;
    return Object.fromEntries(Object.entries(raw).filter(([, m]) => m?.key && m.title));
  } catch {
    return {};
  }
})();

const commit = (next: typeof matches) => {
  matches = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(matches));
  } catch {
    /* storage full: kept for this session */
  }
  listeners.forEach((l) => l());
};

export const getDriveMatches = () => matches;

export function setDriveMatch(groupId: string, m: Media & { canonicalKey?: string }) {
  const { key, kind, title, originalTitle, year, poster, backdrop, hue, format, genres, rating } = m;
  commit({ ...matches, [groupId]: { key: m.canonicalKey ?? key, kind, title, originalTitle, year, poster, backdrop, hue, format, genres: (genres ?? []).slice(0, 3), rating, overview: "" } });
}

export function clearDriveMatch(groupId: string) {
  const next = { ...matches };
  delete next[groupId];
  commit(next);
}

export function useDriveMatches() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => matches,
  );
}

/** Is this the title the viewer chose? A season of an anime has its own key but the same name. */
export function isMatchFor(m: DriveMatch, media: Pick<Media, "key" | "title" | "originalTitle"> & { canonicalKey?: string }): boolean {
  if (m.key === media.key || m.key === media.canonicalKey) return true;
  const mine = [m.title, m.originalTitle].filter(Boolean).map((t) => normTitle(t!));
  const prefix = (k: string) => k.split(":").slice(0, -1).join(":");
  // Same-named titles from one catalog are different titles (Dune 1984 and 2021), except for anime seasons.
  if (prefix(m.key) === prefix(media.key) && !m.key.startsWith("anilist:")) return false;
  return [media.title, media.originalTitle].some((t) => !!t && mine.includes(normTitle(t)));
}
