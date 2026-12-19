import { describe, expect, it } from "vitest";
import { fitPopoverAlign } from "./popoverAlign";

describe("fitPopoverAlign", () => {
  it("keeps the preferred side when it fits", () => {
    expect(fitPopoverAlign({ left: 700, right: 800 }, 1200, 276, "right")).toBe("right");
    expect(fitPopoverAlign({ left: 20, right: 120 }, 1200, 276, "left")).toBe("left");
  });

  it("flips a right-aligned popover whose button wrapped to the left edge", () => {
    expect(fitPopoverAlign({ left: 16, right: 110 }, 600, 276, "right")).toBe("left");
  });

  it("flips a left-aligned popover near the right edge", () => {
    expect(fitPopoverAlign({ left: 1000, right: 1100 }, 1200, 276, "left")).toBe("right");
  });

  it("with no room either way, takes the roomier side", () => {
    expect(fitPopoverAlign({ left: 40, right: 200 }, 300, 276, "right")).toBe("left");
    expect(fitPopoverAlign({ left: 200, right: 280 }, 300, 276, "left")).toBe("right");
  });
});
