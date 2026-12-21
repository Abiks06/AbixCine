import { describe, expect, it } from "vitest";
import { namesHevc } from "./hevcSupport";

describe("namesHevc", () => {
  it("reads the codec out of a release name", () => {
    for (const n of ["Show.S01E02.1080p.WEB.x265-GRP.mkv", "Film (2024) [HEVC 10bit]", "Film H.265", "4K h265", "Show 1080p x 265"]) expect(namesHevc(n)).toBe(true);
    for (const n of ["Show.1080p.x264-GRP.mkv", "Film H.264", "Episode 265", "Rex 2650", "", undefined]) expect(namesHevc(n)).toBe(false);
  });
});
