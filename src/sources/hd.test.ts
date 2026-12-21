import { describe, expect, it } from "vitest";
import { boardRows } from "../components/SourceBoard";
import { pickHlsStart } from "./hd";
import type { SessionSnapshot } from "./session";
import type { StreamCandidate } from "./types";

const rung = (width: number, height: number, bitrate: number) => ({ width, height, bitrate, maxBitrate: bitrate });

describe("adaptive start", () => {
  const ladder = [rung(640, 360, 600), rung(854, 480, 1200), rung(1280, 720, 2800), rung(1920, 1080, 5000)];
  it("starts within the preferred quality and stays in HD", () => {
    expect(pickHlsStart(ladder, 1080)).toEqual({ start: 3, floorBitrate: 2800 });
    expect(pickHlsStart(ladder, 720)).toEqual({ start: 2, floorBitrate: 2800 });
  });
  it("goes above the preference rather than below HD", () => {
    expect(pickHlsStart([rung(854, 480, 1200), rung(1920, 1080, 5000)], 720)).toEqual({ start: 1, floorBitrate: 5000 });
  });
  it("knows a wide film's 720p by its width", () => {
    expect(pickHlsStart([rung(854, 358, 900), rung(1280, 536, 2500)], 1080)).toEqual({ start: 1, floorBitrate: 2500 });
  });
  it("doesn't start on a 4K rung this PC can't decode", () => {
    const uhd = [{ ...rung(1920, 1080, 6000), videoCodec: "avc1.640028" }, { ...rung(3840, 2160, 18000), videoCodec: "hvc1.2.4.L153.B0" }];
    expect(pickHlsStart(uhd, 2160).start).toBe(1);
    expect(pickHlsStart(uhd, 2160, (codec) => !codec?.startsWith("hvc1")).start).toBe(0);
  });
  it("sets no floor when the stream has no HD, only HD, or no sizes", () => {
    expect(pickHlsStart(ladder.slice(0, 2), 1080)).toEqual({ start: 1, floorBitrate: 0 });
    expect(pickHlsStart(ladder.slice(2), 1080)).toEqual({ start: 1, floorBitrate: 0 });
    expect(pickHlsStart([{ bitrate: 1 }, { bitrate: 2 }], 1080)).toEqual({ start: -1, floorBitrate: 0 });
  });
});

describe("server list", () => {
  const cand = (id: string, quality: number): StreamCandidate => ({
    providerId: id, providerName: id, label: id, url: `https://${id}.example/a.m3u8`, kind: "hls", via: "direct", probe: { ok: true, latencyMs: 100, quality },
  });
  const snap = (candidates: StreamCandidate[]) =>
    ({ candidates, checking: new Set(), verifying: new Set(), lanes: candidates.map((c) => ({ providerId: c.providerId, name: c.providerId, status: "found" })) }) as unknown as SessionSnapshot;
  it("hides SD streams while there is HD, except the one playing", () => {
    const list = [cand("hd", 1080), cand("sd", 480)];
    expect(boardRows(snap(list)).map((r) => r.name)).toEqual(["hd"]);
    expect(boardRows(snap(list), "https://sd.example/a.m3u8").map((r) => r.name)).toEqual(["hd", "sd"]);
  });
  it("lists SD when it is all there is", () => {
    expect(boardRows(snap([cand("sd", 480)])).map((r) => r.name)).toEqual(["sd"]);
  });
});
