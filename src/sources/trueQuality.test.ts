import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSettings } from "../lib/settings";
import type { PlaybackRequest } from "../lib/types";
import { bitrateShortfall, hlsVariants, mp4Quality, STARVED, versionsToPlay } from "./hd";
import * as hevc from "../lib/hevcSupport";
import { recordPlayback, resetHealth } from "./health";
import { measureStreamDuration } from "./identity";
import { candKey, playCheck, probeCandidate, score } from "./registry";
import { SourceSession, type SessionDeps } from "./session";
import type { StreamCandidate } from "./types";

const req: PlaybackRequest = { media: { key: "tmdb:movie:1", kind: "movie", title: "T", overview: "", genres: [] } };
const cand = (id: string, extra: Partial<StreamCandidate> = {}): StreamCandidate => ({
  providerId: id, providerName: id, label: id, url: `https://${id}.example/master.m3u8`, kind: "hls", via: "direct", ...extra,
});
const row = (name: string, size: string, rate: number, codecs = "avc1.640028,mp4a.40.2") =>
  `#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=${rate},BANDWIDTH=${rate * 2},CODECS="${codecs}",RESOLUTION=${size}\n${name}.m3u8\n`;
const LADDER = `#EXTM3U\n${row("360", "640x360", 700_000)}${row("1080", "1920x1080", 5_000_000)}${row("720", "1280x720", 2_500_000)}`;

/** A host serving `master`, where the versions in `dead` are gone. Returns what was asked for. */
function host(master: string, dead: string[] = []) {
  const asked: string[] = [];
  const ts = new Uint8Array(1000);
  ts[0] = ts[188] = ts[376] = 0x47;
  vi.stubGlobal("fetch", async (url: string) => {
    const file = url.split("/").pop()!;
    asked.push(file);
    if (file === "master.m3u8") return new Response(master);
    const name = file.split(".")[0];
    if (dead.includes(name)) return new Response("", { status: 404 });
    return file.endsWith(".m3u8") ? new Response(`#EXTM3U\n#EXTINF:6,\n${name}.ts\n#EXT-X-ENDLIST\n`) : new Response(ts);
  });
  return asked;
}

beforeEach(() => resetHealth());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetHealth();
});

describe("checking the version that will play", () => {
  it("tests the 1080p one, not the first one listed", async () => {
    const asked = host(LADDER);
    expect(await playCheck(cand("a"))).toMatchObject({ ok: true, quality: 1080 });
    expect(asked).toEqual(["master.m3u8", "1080.m3u8", "1080.ts"]);
    asked.length = 0;
    expect(await measureStreamDuration(cand("a"))).toBe(6);
    expect(asked).toEqual(["master.m3u8", "1080.m3u8"]);
  });

  it("says how good the stream still is when its 1080p is dead, and fails it when all are", async () => {
    host(LADDER, ["1080"]);
    expect(await playCheck(cand("a"))).toMatchObject({ ok: true, quality: 720, worksUpTo: 720 });
    host(LADDER, ["360", "720", "1080"]);
    expect(await playCheck(cand("a"))).toEqual({ ok: false, error: "variant HTTP 404" });
  });

  it("keeps the full quality when a second copy of the 1080p version works", async () => {
    host(LADDER + row("1080b", "1920x1080", 4_000_000), ["1080b"]);
    const r = await playCheck(cand("a"));
    expect(r).toMatchObject({ ok: true, quality: 1080 });
    expect(r.worksUpTo).toBeUndefined();
  });

  it("follows the viewer's quality and what this PC decodes, and takes the first when no size is given", () => {
    const uhd = LADDER + row("2160", "3840x2160", 16_000_000, "hvc1.2.4.L153.B0");
    const first = (m: string, want: number, hevc = true) => versionsToPlay(hlsVariants(m), want, (codec) => hevc || !codec?.startsWith("hvc1"))[0]?.uri;
    expect(first(uhd, 1080)).toBe("1080.m3u8");
    expect(first(uhd, 720)).toBe("720.m3u8");
    expect(first(uhd, 2160)).toBe("2160.m3u8");
    expect(first(uhd, 2160, false)).toBe("1080.m3u8");
    expect(first("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nx.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\ny.m3u8\n", 1080)).toBe("x.m3u8");
  });
});

describe("versions this PC can't show", () => {
  it("don't count towards a stream's quality", async () => {
    vi.spyOn(hevc, "canDecodeHevc").mockReturnValue(false);
    host(LADDER + row("2160", "3840x2160", 16_000_000, "hvc1.2.4.L153.B0"));
    expect(await playCheck(cand("a"))).toMatchObject({ ok: true, quality: 1080 });
    vi.mocked(hevc.canDecodeHevc).mockReturnValue(true);
    expect(await playCheck(cand("a"))).toMatchObject({ ok: true, quality: 2160 });
    vi.restoreAllMocks();
  });
});

describe("a server chosen by hand", () => {
  it("isn't marked down for its bitrate", () => {
    // Recent plays count for a little less every millisecond: compare at one instant.
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const at = (thin?: number) => score({ ...cand("mine"), probe: { ok: true, latencyMs: 300, quality: 1080, ...(thin ? { thin } : {}) } }, 1080, 0, req).score!;
    expect(at(0.9)).toBeLessThan(at());
    recordPlayback(req, cand("mine"), true, { manual: true });
    expect(at(0.9)).toBe(at());
    vi.restoreAllMocks();
  });
});

describe("bitrate", () => {
  const thin = (size: string, rate: number, codecs?: string) => {
    const all = hlsVariants(`#EXTM3U\n${row("v", size, rate, codecs)}`);
    return bitrateShortfall(all[0], all);
  };

  it("spots a 1080p stream that is 1080p in name only, and leaves normal ones alone", () => {
    expect(thin("1920x1080", 900_000)).toBeGreaterThan(STARVED);
    expect(thin("1920x1080", 2_000_000)).toBeLessThan(0.4);
    expect(thin("1920x1080", 5_000_000)).toBeUndefined();
    expect(thin("1920x800", 5_000_000)).toBeUndefined();
    expect(thin("1280x720", 1_500_000)).toBeUndefined();
    // HEVC needs less for the same picture.
    expect(thin("1920x1080", 2_000_000, "hvc1.1.6.L120.90")).toBeUndefined();
  });

  it("doesn't believe placeholder numbers", () => {
    expect(thin("1920x1080", 1000)).toBeUndefined();
    const same = hlsVariants(`#EXTM3U\n${row("a", "1280x720", 800_000)}${row("b", "1920x1080", 800_000)}`);
    expect(bitrateShortfall(same[1], same)).toBeUndefined();
  });

  it("ranks a clean 1080p stream over a smeared one that answers much sooner", async () => {
    const checked = async (rate: number, lookupMs: number) => {
      host(`#EXTM3U\n${row("v", "1920x1080", rate)}`);
      const c = await probeCandidate(cand("a", { lookupMs }));
      return score({ ...c, probe: { ...c.probe!, latencyMs: 200 } }, 1080, 20, req);
    };
    const smeared = await checked(900_000, 100);
    const clean = await checked(5_000_000, 6000);
    expect(clean.score).toBeGreaterThan(smeared.score!);
    expect(smeared.why).toContain("low bitrate");
    expect(clean.why).not.toContain("low bitrate");
  });
});

/** The start of an MP4: a brand list that also says "avc1", then the picture's entry (or none). */
function mp4(width?: number, height?: number) {
  const b = new Uint8Array(300);
  const put = (at: number, s: string) => [...s].forEach((ch, i) => (b[at + i] = ch.charCodeAt(0)));
  put(4, "ftypisom");
  put(16, "isomiso2avc1mp41");
  if (width && height) {
    put(104, "avc1");
    b[115] = 1;
    b.set([width >> 8, width & 255, height >> 8, height & 255], 132);
  }
  return b;
}

describe("quality labels", () => {
  it("reads an MP4's real size instead of trusting its label", async () => {
    expect(mp4Quality(mp4(854, 480))).toBe(480);
    expect(mp4Quality(mp4(1920, 800))).toBe(1080);
    expect(mp4Quality(mp4())).toBeUndefined();
    vi.stubGlobal("fetch", async () => new Response(mp4(854, 480)));
    const file = cand("a", { kind: "file", url: "https://a.example/x.mp4", quality: 1080 });
    expect((await probeCandidate(file)).probe).toMatchObject({ ok: true, quality: 480 });
    vi.stubGlobal("fetch", async () => new Response(mp4()));
    expect((await probeCandidate(file)).probe).toMatchObject({ ok: true, quality: 1080 });
  });

  const session = (providerCands: StreamCandidate[], deps: Partial<SessionDeps> = {}) =>
    new SourceSession(req, {
      settings: getSettings(),
      providers: providerCands.map((c) => ({ id: c.providerId, name: c.providerId, category: "external" as const, priority: 24, isEnabled: () => true, find: async () => [c] })),
      probe: async (c) => ({ ...c, probe: { ok: true, latencyMs: 20, quality: c.quality } }),
      confirm: async () => ({ ok: true }),
      ...deps,
    });
  const settle = () => vi.advanceTimersByTimeAsync(1500);

  it("corrects a wrong label once the picture is seen, and knows better next time, whatever the link", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const liar = (token: number) => cand("vidrock", { url: `https://v.example/x.m3u8?t=${token}`, label: "Vidrock · A · 1080p", quality: 1080 });
    const honest = cand("cinejoy", { quality: 1080, lookupMs: 4000 });
    const one = session([liar(1)]);
    one.start(3);
    await settle();
    one.report(candKey(liar(1)), true, { quality: 480, onlySize: true });
    expect(one.get(candKey(liar(1)))?.probe?.quality).toBe(480);

    const two = session([liar(2), honest]);
    two.start(3);
    await settle();
    expect(two.getSnapshot().pick?.providerId).toBe("cinejoy");
    expect(two.get(candKey(liar(2)))?.probe?.quality).toBe(480);
    [one, two].forEach((s) => s.dispose());
  });

  it("doesn't take the version a stream merely started on for its real size, nor correct the viewer's own files", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const adaptive = cand("vidrock", { quality: 1080 });
    const own = cand("jellyfin", { quality: 1080 });
    const s = session([adaptive, own]);
    s.start(3);
    await settle();
    s.report(candKey(adaptive), true, { quality: 480, onlySize: false });
    s.report(candKey(own), true, { quality: 480, onlySize: true });
    expect(s.get(candKey(adaptive))?.probe?.quality).toBe(1080);
    expect(s.get(candKey(own))?.probe?.quality).toBe(1080);
    s.dispose();
  });

  it("moves on from a stream whose 1080p turns out dead, but still plays it when it is all there is", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const broken = cand("vidrock", { quality: 1080, lookupMs: 10 });
    const good = cand("cinejoy", { quality: 1080, lookupMs: 5000 });
    const deps: Partial<SessionDeps> = {
      probe: async (c) => ({ ...c, probe: { ok: true, latencyMs: 20, quality: 1080, qualities: [360, 720, 1080] } }),
      confirm: async (c) => (c.providerId === "vidrock" ? { ok: true, quality: 720, worksUpTo: 720 } : { ok: true }),
    };
    const both = session([broken, good], deps);
    both.start(3);
    await settle();
    expect(both.getSnapshot().pick?.providerId).toBe("cinejoy");
    const alone = session([broken], deps);
    alone.start(3);
    await settle();
    expect(alone.getSnapshot().pick?.probe).toMatchObject({ quality: 720, qualities: [360, 720], worksUpTo: 720 });
    [both, alone].forEach((s) => s.dispose());
  });
});
