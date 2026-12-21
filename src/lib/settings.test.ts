import { afterEach, describe, expect, it } from "vitest";
import { applyRemoteSettings, getSettings, isSourceEnabled, toggleSource, updateSettings } from "./settings";

afterEach(() => updateSettings({ disabledSources: [] }));

describe("server switches", () => {
  it("switching one server off leaves the others on, and it can come back", () => {
    toggleSource("vidnest", false);
    expect(isSourceEnabled("vidnest")).toBe(false);
    expect(isSourceEnabled("vidfast")).toBe(true);
    toggleSource("vidnest", true);
    expect(isSourceEnabled("vidnest")).toBe(true);
  });

  it("turns a saved 480p choice into 720p", () => {
    applyRemoteSettings({ preferredQuality: 480, downloadQuality: 480 });
    expect([getSettings().preferredQuality, getSettings().downloadQuality]).toEqual([720, 720]);
    updateSettings({ preferredQuality: 1080, downloadQuality: undefined });
    expect(getSettings().preferredQuality).toBe(1080);
  });

  it("forgets removed servers that an older version still lists, and keeps Hexa off for whoever switched it off", () => {
    applyRemoteSettings({ disabledSources: ["2embed", "animeheaven", "hexa", "vidnest"], enabledExtras: ["vidsrcto"] });
    expect([...getSettings().disabledSources].sort()).toEqual(["hexa-direct", "vidnest"]);
    expect("enabledExtras" in getSettings()).toBe(false);
  });
});
