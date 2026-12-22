import { beforeEach, describe, expect, it } from "vitest";
import { levelForHeight, loadShowQuality, saveShowQuality } from "./showQuality";

const L = (...hs: number[]) => hs.map((height) => ({ height }));

describe("picture size per show", () => {
  beforeEach(() => localStorage.clear());

  it("remembers a pick, forgets it on Auto, and ignores films", () => {
    saveShowQuality("tmdb:tv:1", 720);
    expect(loadShowQuality("tmdb:tv:1")).toBe(720);
    expect(loadShowQuality("tmdb:tv:2")).toBeUndefined();
    saveShowQuality("tmdb:tv:1", undefined);
    expect(loadShowQuality("tmdb:tv:1")).toBeUndefined();
    saveShowQuality(undefined, 720);
    expect(localStorage.getItem("abx.showQuality")).toBe("{}");
  });

  it("shrugs off damaged storage", () => {
    localStorage.setItem("abx.showQuality", JSON.stringify({ a: "big", b: 9 }));
    expect(loadShowQuality("a")).toBeUndefined();
    expect(loadShowQuality("b")).toBeUndefined();
    localStorage.setItem("abx.showQuality", "nope");
    expect(loadShowQuality("a")).toBeUndefined();
  });

  it("keeps the most recent 200 shows", () => {
    for (let i = 0; i < 205; i++) saveShowQuality(`s${i}`, 720);
    expect(loadShowQuality("s0")).toBeUndefined();
    expect(loadShowQuality("s204")).toBe(720);
  });

  it("finds the nearest version that isn't bigger", () => {
    expect(levelForHeight(L(360, 720, 1080), 720)).toBe(1);
    expect(levelForHeight(L(1080, 534, 800), 1080)).toBe(0);
    // A wide film: 1080 on one server is 800 on the next.
    expect(levelForHeight(L(360, 536, 800), 1080)).toBe(2);
    expect(levelForHeight(L(720, 1088), 1080)).toBe(1);
    // Two at one height: the higher bitrate is listed later.
    expect(levelForHeight(L(720, 720, 1080), 720)).toBe(1);
  });

  it("leaves it to Auto when nothing answers the pick", () => {
    expect(levelForHeight(L(1080, 2160), 720)).toBe(-1);
    expect(levelForHeight(L(720), 720)).toBe(-1);
    expect(levelForHeight(L(720, 1080), undefined)).toBe(-1);
    // Heights the player can't decode come in as 0, and dead versions are capped.
    expect(levelForHeight(L(0, 0), 720)).toBe(-1);
    expect(levelForHeight(L(720, 1080), 1080, 720)).toBe(0);
  });
});
