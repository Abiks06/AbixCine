import { describe, expect, it } from "vitest";
import { convertFurther, levelFor, mayNeedConversion, nextRemoteToken, wasCutShort, type RemoteProbe } from "./remoteMedia";
import { proxyUrl } from "../sources/native";

const probe = (over: Partial<RemoteProbe> = {}): RemoteProbe => ({ plays: false, videoCodec: "h264", durationSec: 5400, audio: [], ...over });

describe("which online files are looked into first", () => {
  it("trusts the addon and the file name", () => {
    expect(mayNeedConversion({ url: "https://a.b/x.mp4", notWebReady: true })).toBe(true);
    expect(mayNeedConversion({ url: "https://a.b/x.mp4", hevc: true })).toBe(true);
    expect(mayNeedConversion({ url: "https://a.b/Home%20Video.mkv?t=1" })).toBe(true);
    expect(mayNeedConversion({ url: "https://a.b/play/123", label: "Home.Video.2160p.mkv [12 GB]" })).toBe(true);
  });
  it("sees the real address behind the proxy", () => {
    expect(mayNeedConversion({ url: proxyUrl("https://a.b/film.mkv", { referer: "https://a.b/" }) })).toBe(true);
    expect(mayNeedConversion({ url: proxyUrl("https://a.b/film.mp4") })).toBe(false);
  });
  it("leaves ordinary files alone, whatever words they hold", () => {
    expect(mayNeedConversion({ url: "https://a.b/film.mp4" })).toBe(false);
    expect(mayNeedConversion({ url: "https://a.tsunami.com/video/7" })).toBe(false);
    expect(mayNeedConversion({ url: "https://a.b/%zz.mp4" })).toBe(false);
  });
});

describe("how much is converted", () => {
  it("does the least that plays", () => {
    expect(levelFor(probe({ plays: true }), true, false, 0)).toBe(0);
    expect(levelFor(probe(), true, false, 0)).toBe(1);
    expect(levelFor(probe({ videoCodec: "hevc" }), true, false, 0)).toBe(1);
    expect(levelFor(probe({ videoCodec: "hevc" }), false, false, 0)).toBe(2);
    expect(levelFor(probe({ plays: true, videoCodec: "hevc" }), false, false, 0)).toBe(2);
  });
  it("repacks a playable file to reach another audio track", () => {
    expect(levelFor(probe({ plays: true }), true, true, 0)).toBe(1);
  });
  it("opens the file as it is when nothing could be read from it", () => {
    expect(levelFor(null, true, false, 0)).toBe(0);
    expect(levelFor(null, true, false, 1)).toBe(1);
  });
  it("goes further once per level, then gives up", () => {
    expect(convertFurther(0, "h264")).toBe(1);
    expect(convertFurther(0, undefined)).toBe(1);
    expect(convertFurther(0, "hevc")).toBe(2);
    expect(convertFurther(1, "hevc")).toBe(2);
    expect(convertFurther(1, "h264")).toBeNull();
    expect(convertFurther(2, "hevc")).toBeNull();
  });
  it("doesn't repack a picture no browser shows", () => {
    for (const codec of ["mpeg4", "mpeg2video", "vc1"]) expect(convertFurther(0, codec)).toBeNull();
    for (const codec of ["h264", "vp9", "av1"]) expect(convertFurther(0, codec)).toBe(1);
  });
});

it("tells a cut connection from the end of the film", () => {
  expect(wasCutShort(1200, 5400)).toBe(true);
  expect(wasCutShort(5392, 5400)).toBe(false);
  expect(wasCutShort(100, 0)).toBe(false);
});

it("names every conversion higher than the last", () => {
  const a = nextRemoteToken();
  expect(nextRemoteToken()).toBeGreaterThan(a);
});
