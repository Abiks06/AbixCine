import { describe, expect, it } from "vitest";
import { cellFor } from "./trickplay";

describe("cellFor", () => {
  const l = { intervalSec: 10, cols: 10, rows: 10, width: 192, height: 108 };
  it("finds the nearest picture on the right sheet", () => {
    expect(cellFor(0, l)).toEqual({ sheet: 0, x: 0, y: 0, n: 0 });
    expect(cellFor(34, l)).toEqual({ sheet: 0, x: 3 * 192, y: 0, n: 3 });
    expect(cellFor(125, l)).toMatchObject({ sheet: 0, x: 3 * 192, y: 108, n: 13 });
    expect(cellFor(1000, l)).toMatchObject({ sheet: 1, x: 0, y: 0, n: 100 });
  });
});
