import { afterEach, describe, expect, it, vi } from "vitest";
import { getSettings } from "../lib/settings";
import { jellyfinProvider } from "./jellyfin";

const decodes = vi.hoisted(() => ({ hd: true, uhd: true }));
vi.mock("../lib/hevcSupport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/hevcSupport")>()),
  canDecodeHevc: (q?: number) => ((q ?? 0) > 1440 ? decodes.uhd : decodes.hd),
}));

const settings = () => ({ ...getSettings(), jellyfin: { enabled: true, url: "http://localhost:8096", apiKey: "k" } });

async function streams(video: Record<string, unknown>, width = 3840, height = 2160) {
  vi.stubGlobal("fetch", async () => Response.json({
    Items: [{ Id: "i1", Name: "Test Film", ProductionYear: 2020, Width: width, Height: height, MediaSources: [{ Id: "s1", MediaStreams: [{ Type: "Video", ...video }] }] }],
  }));
  const media = { key: "tmdb:movie:1", kind: "movie" as const, title: "Test Film", year: 2020, overview: "", genres: [] };
  return jellyfinProvider.find({ media }, settings(), new AbortController().signal);
}

afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(decodes, { hd: true, uhd: true });
});

describe("4K from Jellyfin", () => {
  it("is sent untouched when this PC can decode it, with the server's own conversion behind it", async () => {
    const [first, second, ...rest] = await streams({ Codec: "hevc", VideoRangeType: "HDR10" });
    expect(first.url).toContain("VideoCodec=hevc,h264&SegmentContainer=mp4");
    expect(first.quality).toBe(2160);
    expect(second.url).toContain("VideoCodec=h264&MaxHeight=1080");
    expect(second.quality).toBe(1080);
    expect(rest).toEqual([]);
  });
  it("is converted by the server when it can't be decoded here", async () => {
    decodes.uhd = false;
    const found = await streams({ Codec: "hevc" });
    expect(found.map((c) => /VideoCodec=[^&]+/.exec(c.url)?.[0])).toEqual(["VideoCodec=h264"]);
  });
  it("is converted when it is Dolby Vision with no ordinary picture underneath", async () => {
    expect((await streams({ Codec: "hevc", VideoRangeType: "DOVI" }))[0].url).toContain("VideoCodec=h264&");
    expect((await streams({ Codec: "hevc", VideoRangeType: "DOVIWithHDR10" }))[0].url).toContain("VideoCodec=hevc,h264");
  });
  it("offers one stream for 1080p HEVC and for H.264", async () => {
    expect((await streams({ Codec: "hevc" }, 1920, 1080)).map((c) => c.url.includes("hevc,h264"))).toEqual([true]);
    expect((await streams({ Codec: "h264" })).map((c) => c.url.includes("VideoCodec=h264&"))).toEqual([true]);
  });
});
