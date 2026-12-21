import { afterEach, describe, expect, it, vi } from "vitest";
import { namesHevc } from "./hevcSupport";

describe("4K HEVC", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("stops believing the browser once a picture stayed black", async () => {
    const can = await load(/hvc1/, true);
    const { noteHevcFailed } = await import("./hevcSupport");
    noteHevcFailed(2160);
    expect([can(2160), can(1080)]).toEqual([false, true]);
    noteHevcFailed(1080);
    expect(can(1080)).toBe(false);
  });
  const load = async (types: RegExp, uhd: boolean | null) => {
    vi.resetModules();
    vi.stubGlobal("MediaSource", { isTypeSupported: (t: string) => types.test(t) });
    vi.stubGlobal("navigator", uhd == null ? {} : { mediaCapabilities: { decodingInfo: () => Promise.resolve({ supported: uhd }) } });
    return (await import("./hevcSupport")).canDecodeHevc;
  };
  it("is a question of its own", async () => {
    const can = await load(/hvc1\.1\./, true);
    expect(can()).toBe(true);
    expect(can(1080)).toBe(true);
    expect(can(2160)).toBe(false);
  });
  it("believes the browser when it says the chip can't manage the size", async () => {
    const can = await load(/hvc1/, false);
    can(2160);
    await Promise.resolve();
    await Promise.resolve();
    expect(can(2160)).toBe(false);
    expect(can(1080)).toBe(true);
  });
  it("works where the browser can't be asked", async () => {
    expect((await load(/hvc1/, null))(2160)).toBe(true);
  });
});

describe("namesHevc", () => {
  it("reads the codec out of a release name", () => {
    for (const n of ["Show.S01E02.1080p.WEB.x265-GRP.mkv", "Film (2024) [HEVC 10bit]", "Film H.265", "4K h265", "Show 1080p x 265"]) expect(namesHevc(n)).toBe(true);
    for (const n of ["Show.1080p.x264-GRP.mkv", "Film H.264", "Episode 265", "Rex 2650", "", undefined]) expect(namesHevc(n)).toBe(false);
  });
});
