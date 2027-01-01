import { expect, it } from "vitest";
import { isKept, seedCache } from "./cache";

it("knows what is kept whatever the version of its format, and how old it is", () => {
  seedCache("tmdb:person:v4:12", { name: "x" }, 0);
  seedCache('tmdb:discover:v1:movie:{"page":2}', []);
  expect([isKept("tmdb:person", 12), isKept("tmdb:discover", 'movie:{"page":2}')]).toEqual([true, true]);
  expect([isKept("tmdb:person", 2), isKept("tmdb:person", "4:12"), isKept("tmdb:discover", '{"page":2}'), isKept("tmdb", 12)]).toEqual([false, false, false, false]);
});
