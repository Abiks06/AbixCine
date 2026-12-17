import { describe, expect, it } from "vitest";
import { regionFrom } from "./region";

describe("regionFrom", () => {
  it("takes the locale's region subtag wherever it sits", () => {
    expect(regionFrom(["en-GB"], "Europe/London")).toBe("GB");
    expect(regionFrom(["zh-Hant-TW"])).toBe("TW");
  });

  it("trusts the time zone over a stock en-US locale or a bare language", () => {
    expect(regionFrom(["en-US", "en"], "Africa/Lagos")).toBe("NG");
    expect(regionFrom(["en"], "Africa/Accra")).toBe("GH");
    expect(regionFrom(["fr-FR"], "Africa/Lagos")).toBe("FR");
  });

  it("falls back to the US when nothing says otherwise", () => {
    expect(regionFrom(["en"], "America/New_York")).toBe("US");
    expect(regionFrom([], undefined)).toBe("US");
  });
});
