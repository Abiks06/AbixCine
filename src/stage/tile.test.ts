import { expect, it, vi } from "vitest";

vi.mock("@fontsource-variable/host-grotesk/files/host-grotesk-latin-wght-normal.woff2?url", () => ({ default: "x.woff2" }));
const { linesOf } = await import("./tile");
const fits = (s: string) => s.length <= 12;

it("writes a name on two lines at most and never past the edge", () => {
  expect(linesOf("Heat", fits)).toEqual(["Heat"]);
  expect(linesOf("The Quiet Harbor", fits)).toEqual(["The Quiet", "Harbor"]);
  expect(linesOf("The Further Adventures of Somebody", fits)).toEqual(["The Further", "Adventures…"]);
  expect(linesOf("Supercalifragilistic", fits)).toEqual(["Supercalifr…"]);
  for (const name of ["A Very Unexpectedly Long One Of These", "Mississippi Mississippi Mississippi"]) {
    const lines = linesOf(name, fits);
    expect(lines.length).toBeLessThanOrEqual(2);
    expect(lines.every(fits)).toBe(true);
  }
});
