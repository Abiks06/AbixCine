import { describe, expect, it } from "vitest";
import { quickPlace } from "./QuickMenu";

describe("where a quick menu opens", () => {
  const bar = { right: 1424, width: 1408 };
  it("sits over its button and grows out of it", () => {
    const p = quickPlace(bar, { left: 1000, width: 40 });
    expect(p.right).toBe(1424 - 1020 - 170);
    expect(p.originX).toBe(170);
  });
  it("stays inside the bar near its end, still growing out of the button", () => {
    const p = quickPlace(bar, { left: 1290, width: 60 });
    expect(p.right).toBe(0);
    expect(p.originX).toBe(340 - (1424 - 1320));
  });
  it("fits a bar narrower than the menu", () => {
    expect(quickPlace({ right: 316, width: 300 }, { left: 100, width: 40 }).right).toBe(0);
  });
});
