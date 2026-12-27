import type { DownloadVaultSort } from "./downloads";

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

const SORT_KEY = "abx.vault.sort.v1";
const SORTS: DownloadVaultSort[] = ["watching", "recent", "title", "year", "size"];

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
