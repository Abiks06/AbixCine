import { describe, expect, it } from "vitest";
import { estimateDownloadSize, wontFit } from "./downloadSize";

const GB = 1e9;

describe("estimateDownloadSize", () => {
  it("trusts the server's own size, unless it is the size of a playlist", () => {
    expect(estimateDownloadSize({ quality: 1080, runtime: 120, fileBytes: 8 * GB })).toEqual({ bytes: 8 * GB, exact: true });
    expect(estimateDownloadSize({ quality: 1080, runtime: 120, fileBytes: 40_000 })?.exact).toBe(false);
  });

  it("goes by episodes already saved at that quality", () => {
    const saved = [{ quality: 1080, fileSize: 1 * GB }, { quality: 1080, fileSize: 2 * GB }, { quality: 720, fileSize: 0.4 * GB }, { quality: 1080, fileSize: null }];
    expect(estimateDownloadSize({ quality: 1080, runtime: 45, saved })).toEqual({ bytes: 1.5 * GB, exact: false });
  });

  it("otherwise works it out from the runtime, bigger for better pictures", () => {
    const at = (quality: number) => estimateDownloadSize({ quality, runtime: 120 })!.bytes;
    expect(at(1080) / GB).toBeCloseTo(3.6);
    expect(at(2160)).toBeGreaterThan(at(1080));
    expect(at(1080)).toBeGreaterThan(at(720));
    expect(estimateDownloadSize({ quality: 1080 })).toBeUndefined();
    expect(estimateDownloadSize({ quality: 1080, runtime: 0 })).toBeUndefined();
  });

  it("warns before a drive is left with nothing", () => {
    const size = { bytes: 4 * GB, exact: false };
    expect(wontFit(size, 4.5 * GB)).toBe(true);
    expect(wontFit(size, 6 * GB)).toBe(false);
    expect(wontFit(size, undefined)).toBe(false);
    expect(wontFit(undefined, 1)).toBe(false);
    expect(wontFit(size, 0)).toBe(true);
  });
});
