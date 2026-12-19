import { beforeEach, describe, expect, it } from "vitest";
import { STILL_WATCHING_AFTER, autoStreak, autoplayHeld, noteAutoAdvance, noteUserInput } from "./stillWatching";

describe("still watching", () => {
  beforeEach(() => noteUserInput());

  it("asks only after the set number of unattended autoplays", () => {
    for (let i = 0; i < STILL_WATCHING_AFTER - 1; i++) {
      noteAutoAdvance();
      expect(autoplayHeld()).toBe(false);
    }
    noteAutoAdvance();
    expect(autoplayHeld()).toBe(true);
    expect(autoStreak()).toBe(STILL_WATCHING_AFTER);
  });

  it("any input resets the streak", () => {
    for (let i = 0; i < STILL_WATCHING_AFTER; i++) noteAutoAdvance();
    noteUserInput();
    expect(autoplayHeld()).toBe(false);
    expect(autoStreak()).toBe(0);
  });
});
