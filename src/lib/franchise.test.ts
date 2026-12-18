import { describe, expect, it } from "vitest";
import { quickTracks } from "../components/player/QuickMenu";
import { pickNextTitle } from "./franchise";
import type { Media } from "./types";

const film = (id: number, releaseDate?: string): Media => ({ key: `tmdb:movie:${id}`, kind: "movie", title: `Film ${id}`, genres: [], releaseDate }) as unknown as Media;
const TODAY = "2026-12-18";
const none = () => false;

describe("pickNextTitle", () => {
  const parts = [film(1, "2001-01-01"), film(2, "2003-01-01"), film(3, "2005-01-01"), film(4, "2030-01-01")];

  it("offers the part after this one", () => {
    expect(pickNextTitle({ key: "tmdb:movie:1" }, parts, none, TODAY)).toMatchObject({ media: { key: "tmdb:movie:2" }, why: "series" });
  });

  it("skips parts already watched, and never goes backwards", () => {
    expect(pickNextTitle({ key: "tmdb:movie:1" }, parts, (k) => k === "tmdb:movie:2", TODAY)?.media.key).toBe("tmdb:movie:3");
    expect(pickNextTitle({ key: "tmdb:movie:3" }, parts, none, TODAY)).toBeNull();
  });

  it("falls back to a released, unwatched recommendation", () => {
    const related = [film(8, "2031-01-01"), film(9, "2010-01-01"), film(10, "2011-01-01")];
    expect(pickNextTitle({ key: "tmdb:movie:3", related }, parts, (k) => k === "tmdb:movie:9", TODAY)).toMatchObject({ media: { key: "tmdb:movie:10" }, why: "similar" });
  });

  it("has nothing to offer without parts or recommendations", () => {
    expect(pickNextTitle({ key: "tmdb:movie:1" }, undefined, none, TODAY)).toBeNull();
  });
});

describe("quickTracks", () => {
  const tracks = Array.from({ length: 9 }, (_, i) => ({ id: i }));
  it("keeps the chosen track in a shortened list", () => {
    expect(quickTracks(tracks, 8, 3).map((t) => t.id)).toEqual([0, 1, 8]);
    expect(quickTracks(tracks, 1, 3).map((t) => t.id)).toEqual([0, 1, 2]);
    expect(quickTracks(tracks, null, 3).map((t) => t.id)).toEqual([0, 1, 2]);
  });
});
