import { beforeEach, describe, expect, it } from "vitest";
import { loadVaultSort, saveVaultSort, vaultShelf } from "./vaultOrder";

describe("vaultOrder", () => {
  beforeEach(() => localStorage.clear());

  it("knows what is being watched, waiting, and finished", () => {
    expect(vaultShelf({ lastWatchedAt: 0, unwatched: 2, inProgress: false })).toBe(1);
    expect(vaultShelf({ lastWatchedAt: 5, unwatched: 0, inProgress: true })).toBe(0);
    expect(vaultShelf({ lastWatchedAt: 5, unwatched: 0, inProgress: false })).toBe(2);
  });

  it("remembers the order, and starts over from one that is gone", () => {
    saveVaultSort("year");
    expect(loadVaultSort()).toBe("year");
    localStorage.setItem("abx.vault.sort.v1", "quality");
    expect(loadVaultSort()).toBe("watching");
  });
});
