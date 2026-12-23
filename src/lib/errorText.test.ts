import { describe, expect, it } from "vitest";
import { couldNot, plainReason } from "./errorText";

describe("error messages for viewers", () => {
  it("translates system errors, in any language", () => {
    expect(plainReason("Der Datenträger ist voll. (os error 112)")).toMatch(/free space/);
    expect(plainReason("The file couldn't be deleted (is it open somewhere?): … (os error 32)")).toMatch(/another program/);
    expect(plainReason(new Error("Access is denied. (os error 5)"))).toMatch(/allow/);
    expect(plainReason(new TypeError("Failed to fetch"))).toBe("the connection failed");
  });

  it("keeps messages written for viewers and hides the rest", () => {
    expect(plainReason("Choose a Downloads folder in Settings first.")).toBe("Choose a Downloads folder in Settings first.");
    expect(plainReason(new Error("Cannot read properties of undefined (reading 'id')"))).toBe("");
    expect(plainReason({ code: 5 })).toBe("");
    expect(couldNot("pause the download", new Error("x is not a function"))).toBe("Couldn't pause the download. Try again in a moment.");
  });
});
