import { describe, expect, it } from "vitest";
import { toRestore, type StoredCopy } from "./libraryCopy";

const copy = (store: string, owner = ""): StoredCopy => ({ store, owner, json: "{}" });

describe("toRestore", () => {
  it("brings back a guest's library and this PC's own data", () => {
    const copies = [copy("abx.progress.v1"), copy("abx.watchlist.v1"), copy("abx.collections.v1", "u1")];
    expect(toRestore(copies, () => false)).toEqual(copies);
  });
  it("leaves an account's history to its own sign-in", () => {
    expect(toRestore([copy("abx.progress.v1", "u1"), copy("abx.watchlist.v1", "u1")], () => false)).toEqual([]);
  });
  it("never overwrites what is here, nor writes keys it doesn't know", () => {
    expect(toRestore([copy("abx.progress.v1"), copy("abx.auth.v1")], (k) => k === "abx.progress.v1")).toEqual([]);
  });
});
