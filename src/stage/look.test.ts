import { afterEach, describe, expect, it } from "vitest";
import { newLook, setNewLook } from "./look";

afterEach(() => setNewLook(false));

describe("the new look's switch", () => {
  it("is off until someone turns it on", () => expect(newLook()).toBe(false));
  it("is kept outside the settings that follow the account to other devices", () => {
    setNewLook(true);
    expect(newLook()).toBe(true);
    expect(localStorage.getItem("abx.newLook.v1")).toBe("1");
    expect(localStorage.getItem("abx.settings.v1") ?? "").not.toMatch(/newLook/i);
  });
});
