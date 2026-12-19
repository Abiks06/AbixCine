import type { DownloadedTitleGroup, DownloadVaultSort } from "./downloads";
import { getEpisodesMap, isDone, RESUME_MIN_SEC } from "./progress";

/** Where a saved title stands for the person watching it. */
export interface VaultWatchState {
  /** When any saved episode (or the film) was last played; 0 if never. */
  lastWatchedAt: number;
  /** Saved episodes not yet watched to the end. */
  unwatched: number;
  /** An episode or the film was left part-way. */
  inProgress: boolean;
}

/** 0 = watching now, 1 = not started yet, 2 = finished. */
export type VaultShelf = 0 | 1 | 2;

export function vaultShelf(s: VaultWatchState): VaultShelf {
  if (s.lastWatchedAt === 0) return 1;
  if (s.inProgress || s.unwatched > 0) return 0;
  return 2;
}

export const VAULT_SHELF_LABEL: Record<VaultShelf, string> = {
  0: "Watching",
  1: "Not started",
  2: "Watched",
};

export function vaultWatchState(g: DownloadedTitleGroup): VaultWatchState {
  const aliasKeys = [g.media.key, ...g.entries.map((e) => e.mediaKey)];
  const map = getEpisodesMap(g.canonicalKey, aliasKeys);
  let lastWatchedAt = 0;
  let unwatched = 0;
  let inProgress = false;
  for (const entry of g.entries) {
    const ep = g.isFilm
      ? map.main
      : map[`s${entry.season ?? 1}:e${entry.episode ?? 1}`] ?? ((entry.season ?? 1) === 1 ? map[`s0:e${entry.episode ?? 1}`] : undefined);
    const watched = Boolean(ep && (ep.completed || isDone(ep.position, ep.duration)));
    if (ep) lastWatchedAt = Math.max(lastWatchedAt, ep.updatedAt || 0);
    if (!watched) unwatched += 1;
    if (ep && !watched && ep.position > RESUME_MIN_SEC) inProgress = true;
  }
  return { lastWatchedAt, unwatched, inProgress };
}

/**
 * Binge order: what you're in the middle of first (most recently watched on top), then what
 * you saved and haven't started (newest saves first), then what you've finished.
 */
export function sortForBinge(
  groups: DownloadedTitleGroup[],
  stateOf: (g: DownloadedTitleGroup) => VaultWatchState = vaultWatchState,
): DownloadedTitleGroup[] {
  const states = new Map(groups.map((g) => [g, stateOf(g)] as const));
  const shelf = (g: DownloadedTitleGroup) => vaultShelf(states.get(g)!);
  return [...groups].sort((a, b) => {
    const sa = shelf(a);
    const sb = shelf(b);
    if (sa !== sb) return sa - sb;
    if (sa === 1) return b.latestAt - a.latestAt || a.media.title.localeCompare(b.media.title);
    return states.get(b)!.lastWatchedAt - states.get(a)!.lastWatchedAt || a.media.title.localeCompare(b.media.title);
  });
}

const SORT_KEY = "abx.vault.sort.v1";
const SORTS: DownloadVaultSort[] = ["watching", "recent", "title", "year", "size", "quality"];

export function loadVaultSort(): DownloadVaultSort {
  try {
    const v = localStorage.getItem(SORT_KEY) as DownloadVaultSort | null;
    if (v && SORTS.includes(v)) return v;
  } catch {
    /* storage unavailable */
  }
  return "watching";
}

export function saveVaultSort(v: DownloadVaultSort) {
  try {
    localStorage.setItem(SORT_KEY, v);
  } catch {
    /* storage unavailable */
  }
}
