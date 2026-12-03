import { afterEach, describe, expect, it } from "vitest";
import { isSourceEnabled, toggleSource, updateSettings } from "./settings";

const EXTRAS = ["vidsrccc", "vidsrcto", "2embed", "multiembed", "vidsrcrip"];

afterEach(() => updateSettings({ disabledSources: [], enabledExtras: EXTRAS }));

describe("toggleSource for extra servers", () => {
  it("switching one extra off leaves the others on", () => {
    updateSettings({ disabledSources: [], enabledExtras: undefined });
    toggleSource("2embed", false, true);
    expect(isSourceEnabled("2embed")).toBe(false);
    for (const id of EXTRAS.filter((x) => x !== "2embed")) expect(isSourceEnabled(id)).toBe(true);
  });

  it("switches an extra back on", () => {
    toggleSource("multiembed", false, true);
    toggleSource("multiembed", true, true);
    expect(isSourceEnabled("multiembed")).toBe(true);
  });
});
