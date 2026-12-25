import { describe, expect, it } from "vitest";
import type { DownloadedEntry } from "./downloads";
import { localPrewarmRoute, pickLocalPrewarm, prewarmSettled } from "./localPrewarm";

const entry = (over: Partial<DownloadedEntry>): DownloadedEntry => ({
  id: "x",
  mediaKey: "tmdb:tv:1",
  canonicalKey: "tmdb:tv:1",
  title: "Show",
  mediaKind: "tv",
  isFilm: false,
  season: 1,
  episode: 6,
  providerId: "p",
  providerName: "P",
  filePath: "D:/Downloads/Show/S01E06.mkv",
  fileSize: 1,
  subtitlePaths: [],
  downloadedAt: 1,
  ...over,
});

const always = () => true;
const never = () => false;

describe("pickLocalPrewarm", () => {
  it("has nothing to prepare for a web-ready file the player opens directly", () => {
    expect(pickLocalPrewarm([entry({ webReady: true, videoCodec: "h264" })], never)).toBeNull();
  });

  it("prepares a file that needs re-packaging, without converting H.264", () => {
    expect(pickLocalPrewarm([entry({ webReady: false, videoCodec: "h264" })], never)).toEqual({
      path: "D:/Downloads/Show/S01E06.mkv",
      transcodeHevc: false,
    });
  });

  it("converts HEVC only when this WebView can't decode it", () => {
    const hevc = entry({ webReady: true, videoCodec: "hevc" });
    expect(pickLocalPrewarm([hevc], always)).toBeNull();
    expect(pickLocalPrewarm([hevc], never)).toEqual({ path: hevc.filePath, transcodeHevc: true });
  });

  it("asks about the size of the copy it picked", () => {
    const upTo1080 = (height?: number) => (height ?? 0) <= 1440;
    const hevc = entry({ webReady: true, videoCodec: "hevc", quality: 2160 });
    expect(pickLocalPrewarm([hevc], upTo1080)).toEqual({ path: hevc.filePath, transcodeHevc: true });
    expect(pickLocalPrewarm([{ ...hevc, quality: 1080 }], upTo1080)).toBeNull();
  });

  it("asks for conversion when the codec isn't known yet, as the player does", () => {
    expect(pickLocalPrewarm([entry({})], never)?.transcodeHevc).toBe(true);
    expect(pickLocalPrewarm([entry({})], always)?.transcodeHevc).toBe(false);
  });

  it("picks the best quality copy, then the newest", () => {
    const pick = pickLocalPrewarm(
      [
        entry({ filePath: "a.mkv", quality: 720, downloadedAt: 9 }),
        entry({ filePath: "b.mkv", quality: 1080, downloadedAt: 1 }),
        entry({ filePath: "c.mkv", quality: 1080, downloadedAt: 5 }),
      ],
      always,
    );
    expect(pick?.path).toBe("c.mkv");
  });

  it("returns null with no entries", () => {
    expect(pickLocalPrewarm([], always)).toBeNull();
  });
});

describe("pre-warm retry and route", () => {
  it("stops asking once a copy is ready or warming, retries after skipped or failed", () => {
    expect(prewarmSettled("ready")).toBe(true);
    expect(prewarmSettled("warming")).toBe(true);
    expect(prewarmSettled("skipped")).toBe(false);
    expect(prewarmSettled(null)).toBe(false);
  });

  it("names the route Next lands on", () => {
    expect(localPrewarmRoute("anilist:2", 1)).toBe("anilist:2||1|");
    expect(localPrewarmRoute("tmdb:movie:5", undefined)).toBe("tmdb:movie:5|||");
    expect(localPrewarmRoute("tmdb:tv:7", 3, 2)).not.toBe(localPrewarmRoute("tmdb:tv:7", 3, 1));
    expect(localPrewarmRoute("anilist:2", 1, undefined, "dub")).not.toBe(localPrewarmRoute("anilist:2", 1, undefined, "sub"));
  });
});
