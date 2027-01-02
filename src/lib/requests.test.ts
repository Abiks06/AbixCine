import { expect, it } from "vitest";
import { countRequest, waitFor } from "./requests";

it("says how long until a catalogue may be asked again, each for itself", () => {
  const t = 1_000_000;
  expect(waitFor("tmdb", 3, t)).toBe(0);
  for (const ms of [0, 10_000, 20_000]) countRequest("tmdb", t + ms);
  expect(waitFor("tmdb", 4, t + 21_000)).toBe(0);
  expect(waitFor("anilist", 1, t + 21_000)).toBe(0);
  // The first of the three has to be a minute old.
  expect(waitFor("tmdb", 3, t + 21_000)).toBe(39_000);
  expect(waitFor("tmdb", 2, t + 21_000)).toBe(49_000);
  expect(waitFor("tmdb", 3, t + 60_000)).toBe(0);
});
