import { describe, expect, it } from "vitest";
import type { DriveMatch } from "../lib/driveMatch";
import { detailOfOwnFile, isOwnFileLink } from "./ownFile";

const film = { key: "tmdb:movie:1", kind: "movie", title: "Film", genres: [], overview: "" } as unknown as DriveMatch;

describe("a link to a file on this PC", () => {
  it("is known by its server", () => {
    expect(["downloads", "local", "d", undefined].map(isOwnFileLink)).toEqual([true, true, false, false]);
  });

  it("needs no catalogue when it brings the title along, or the viewer chose one for the file", () => {
    expect(detailOfOwnFile("tmdb:movie:1", film, {})).toMatchObject({ key: "tmdb:movie:1", title: "Film", cast: [] });
    expect(detailOfOwnFile("tmdb:movie:1", undefined, { film })).toMatchObject({ title: "Film", related: [] });
  });

  it("doesn't take another title's details", () => {
    expect(detailOfOwnFile("tmdb:movie:2", film, { film })).toBeUndefined();
    expect(detailOfOwnFile("tmdb:movie:1", { key: "tmdb:movie:1" }, {})).toBeUndefined();
  });
});
