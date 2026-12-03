import { describe, expect, it } from "vitest";
import { anilistCover } from "./Art";

const XL = "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx21-ELSYx3yMPcKM.jpg";

describe("anilistCover", () => {
  it("swaps the width segment of an AniList cover", () => {
    expect(anilistCover(XL, "medium")).toBe("https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/bx21-ELSYx3yMPcKM.jpg");
    expect(anilistCover(XL, "small")).toBe("https://s4.anilist.co/file/anilistcdn/media/anime/cover/small/bx21-ELSYx3yMPcKM.jpg");
    expect(anilistCover(anilistCover(XL, "small"), "large")).toBe(XL);
  });

  it("handles other CDN shards and manga covers", () => {
    expect(anilistCover("https://s1.anilist.co/file/anilistcdn/media/manga/cover/large/nx30002-7EzO7o21jzeF.jpg", "medium")).toBe(
      "https://s1.anilist.co/file/anilistcdn/media/manga/cover/medium/nx30002-7EzO7o21jzeF.jpg",
    );
  });

  it("leaves every other URL alone", () => {
    const tmdb = "https://image.tmdb.org/t/p/original/abc.jpg";
    const banner = "https://s4.anilist.co/file/anilistcdn/media/anime/banner/21-wf37VakJmZqs.jpg";
    expect(anilistCover(tmdb, "small")).toBe(tmdb);
    expect(anilistCover(banner, "small")).toBe(banner);
    expect(anilistCover(undefined, "small")).toBeUndefined();
  });
});
