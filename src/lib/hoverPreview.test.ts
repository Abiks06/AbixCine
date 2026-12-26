import { describe, expect, it } from "vitest";
import { computePreviewPosition, liftToFit } from "./hoverPreview";

describe("computePreviewPosition", () => {
  it("keeps clear of the window's edge and the top bar for top-left cards", () => {
    const pos = computePreviewPosition({ left: 20, top: 20, width: 170, height: 255 }, 1440, 900);
    expect(pos.left).toBe(16);
    expect(pos.top).toBe(68);
    expect(pos.width).toBe(404);
  });

  it("clamps right-edge and bottom-edge anchors inside the viewport", () => {
    const pos = computePreviewPosition({ left: 1320, top: 760, width: 170, height: 255 }, 1440, 900, {
      cardW: 404,
      cardH: 410,
    });
    expect(pos.left + pos.width).toBeLessThanOrEqual(1440 - 16);
    expect(pos.top + 410).toBeLessThanOrEqual(900 - 16);
    expect(pos.originX).toBe("right");
    expect(pos.originY).toBe("bottom");
  });

  it("shrinks popover cleanly on narrow viewports", () => {
    const pos = computePreviewPosition({ left: 80, top: 200, width: 200, height: 120 }, 420, 760);
    expect(pos.left).toBe(16);
    expect(pos.width).toBe(388);
  });
});

describe("liftToFit", () => {
  it("moves a card up by what would hang below the window, and no further than its top", () => {
    expect(liftToFit(100, 400, 900)).toBe(0);
    expect(liftToFit(169, 480, 600)).toBe(65);
    expect(liftToFit(169, 900, 600)).toBe(153);
  });
});
