import { describe, expect, it } from "vitest";
import { chapterKind, chapterTicks, chapterTitleAt, preferFileSkip, skipFromChapters, type Chapter } from "./chapters";

const ep: Chapter[] = [
  { startSec: 0, endSec: 95, title: "Prologue" },
  { startSec: 95, endSec: 185, title: "Opening" },
  { startSec: 185, endSec: 700, title: "Part A" },
  { startSec: 700, endSec: 1300, title: "Part B" },
  { startSec: 1300, endSec: 1390, title: "Ending" },
  { startSec: 1390, endSec: 1420, title: "Preview" },
];

describe("chapterKind", () => {
  it("reads the usual opening, ending, preview and recap names", () => {
    for (const t of ["Opening", "OP", "op 2", "Opening1", "Opening Song", "Intro", "Title Sequence", "OP_2"]) expect(chapterKind(t)).toBe("intro");
    for (const t of ["Ending", "ED", "ed2", "Ending Song", "End Credits", "Credits", "Outro", "Closing Credits"]) expect(chapterKind(t)).toBe("outro");
    for (const t of ["Preview", "Next Episode Preview", "Next Time"]) expect(chapterKind(t)).toBe("preview");
    for (const t of ["Recap", "Previously", "Previously on Arcane"]) expect(chapterKind(t)).toBe("recap");
  });

  it("leaves story chapters alone", () => {
    for (const t of ["Part A", "Prologue", "Chapter 3", "The Opening Gambit", "Introduction to Algebra", "Credits Roll Over Battle", "", null, undefined]) {
      expect(chapterKind(t)).toBeNull();
    }
  });
});

describe("skipFromChapters", () => {
  it("takes the opening and the ending as intro and credits", () => {
    expect(skipFromChapters(ep, 1420)).toEqual({ intro: [95, 185], outro: [1300, 1390] });
  });

  it("works out the length from the chapters when the duration isn't known yet", () => {
    expect(skipFromChapters(ep)).toEqual({ intro: [95, 185], outro: [1300, 1390] });
  });

  it("ignores a mislabelled chapter that is too long or in the wrong place", () => {
    const odd: Chapter[] = [
      { startSec: 0, endSec: 600, title: "Opening" }, // 10 min "opening"
      { startSec: 600, endSec: 700, title: "Credits" }, // credits halfway through
      { startSec: 700, endSec: 1400, title: "Part B" },
    ];
    expect(skipFromChapters(odd, 1400)).toEqual({});
  });

  it("returns nothing without chapters", () => {
    expect(skipFromChapters([], 1400)).toEqual({});
  });
});

describe("preferFileSkip", () => {
  it("uses the file's ranges first, per part", () => {
    expect(preferFileSkip({ intro: [95, 185] }, { intro: [90, 180], outro: [1290, 1380], source: "aniskip" })).toEqual({
      intro: [95, 185],
      outro: [1290, 1380],
      source: "aniskip",
    });
    expect(preferFileSkip({}, null)).toBeNull();
    expect(preferFileSkip({ outro: [1300, 1390] }, null)).toEqual({ intro: undefined, outro: [1300, 1390] });
  });
});

describe("chapterTitleAt / chapterTicks", () => {
  it("names the chapter under the pointer", () => {
    expect(chapterTitleAt(ep, 300)).toBe("Part A");
    expect(chapterTitleAt(ep, 1419)).toBe("Preview");
    expect(chapterTitleAt(ep, 5000)).toBeNull();
    expect(chapterTitleAt([{ startSec: 0, endSec: 10, title: "  " }], 5)).toBeNull();
  });

  it("marks chapter starts but not the one at the start or the very end", () => {
    expect(chapterTicks(ep, 1420)).toEqual([95, 185, 700, 1300, 1390]);
    expect(chapterTicks([{ startSec: 0, endSec: 1420 }], 1420)).toEqual([]);
    expect(chapterTicks(ep, 0)).toEqual([]);
  });
});
