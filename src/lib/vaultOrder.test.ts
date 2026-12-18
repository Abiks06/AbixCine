import { describe, expect, it } from "vitest";
import type { DownloadedTitleGroup } from "./downloads";
import { sortForBinge, vaultShelf, type VaultWatchState } from "./vaultOrder";

const group = (title: string, latestAt: number): DownloadedTitleGroup =>
  ({ canonicalKey: title, media: { title } as never, entries: [], totalSize: 0, audioTags: [], isFilm: false, latestAt }) as DownloadedTitleGroup;

describe("sortForBinge", () => {
  it("puts shows in progress first, then unstarted saves, then finished ones", () => {
    const states: Record<string, VaultWatchState> = {
      Silo: { lastWatchedAt: 500, unwatched: 4, inProgress: false },
      "Re:ZERO": { lastWatchedAt: 900, unwatched: 10, inProgress: true },
      Chernobyl: { lastWatchedAt: 0, unwatched: 5, inProgress: false },
      Frieren: { lastWatchedAt: 0, unwatched: 3, inProgress: false },
      Dune: { lastWatchedAt: 950, unwatched: 0, inProgress: false },
    };
    const groups = [group("Dune", 1), group("Chernobyl", 10), group("Silo", 1), group("Frieren", 20), group("Re:ZERO", 1)];
    const order = sortForBinge(groups, (g) => states[g.media.title]).map((g) => g.media.title);
    expect(order).toEqual(["Re:ZERO", "Silo", "Frieren", "Chernobyl", "Dune"]);
  });

  it("classifies shelves", () => {
    expect(vaultShelf({ lastWatchedAt: 0, unwatched: 2, inProgress: false })).toBe(1);
    expect(vaultShelf({ lastWatchedAt: 5, unwatched: 0, inProgress: true })).toBe(0);
    expect(vaultShelf({ lastWatchedAt: 5, unwatched: 0, inProgress: false })).toBe(2);
  });
});
