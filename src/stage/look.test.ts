import { afterEach, describe, expect, it, vi } from "vitest";
import { howMuch, markLook, newLook, say, setHowMuch, setNewLook } from "./look";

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

describe("a copy made for trying it out", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    localStorage.clear();
  });
  const opened = async () => {
    vi.resetModules();
    return import("./look");
  };

  it("starts with the new look, and stays as someone leaves it", async () => {
    vi.stubEnv("VITE_NEW_LOOK", "1");
    const first = await opened();
    expect(first.newLook()).toBe(true);
    first.setNewLook(false);
    const second = await opened();
    expect(second.newLook()).toBe(false);
    second.setNewLook(true);
    expect((await opened()).newLook()).toBe(true);
  });
  it("leaves every other copy as it was", async () => {
    expect((await opened()).newLook()).toBe(false);
  });
});

describe("how much colour", () => {
  const root = document.documentElement;
  afterEach(() => {
    markLook(false, "/");
    localStorage.clear();
  });

  it("is full until someone chooses, and the choice stays on this PC, beside the old look's theme", async () => {
    expect(howMuch()).toBe("full");
    setHowMuch("glow");
    expect(localStorage.getItem("abx.colour.v1")).toBe("glow");
    expect(localStorage.getItem("abx.settings.v1") ?? "").not.toMatch(/glow/);
    vi.resetModules();
    expect((await import("./look")).howMuch()).toBe("glow");
    localStorage.setItem("abx.colour.v1", "purple");
    vi.resetModules();
    expect((await import("./look")).howMuch()).toBe("full");
    setHowMuch("full");
  });
  it("gives the old look and the player their theme back", () => {
    root.dataset.theme = "alabaster";
    markLook(true, "/library");
    expect([root.dataset.colour, root.dataset.mode]).toEqual(["full", "dark"]);
    markLook(true, "/watch/tmdb:movie:1");
    expect([root.dataset.colour, root.dataset.mode]).toEqual([undefined, "light"]);
    markLook(true, "/sign-in");
    expect([root.dataset.colour, root.dataset.mode]).toEqual(["tint", "dark"]);
    markLook(false, "/library");
    expect([root.dataset.colour, root.dataset.mode]).toEqual([undefined, "light"]);
    root.dataset.theme = "noir";
  });
});

describe("the look's mark on the page", () => {
  const marks = () => ["new-look", "over-picture"].filter((c) => document.documentElement.classList.contains(c));
  afterEach(() => markLook(false, "/"));

  it("says when a picture fills the window, so pop-ups take its colours", () => {
    for (const path of ["/", "/movies", "/search", "/title/tmdb:movie:1"]) {
      markLook(true, path);
      expect(marks(), path).toEqual(["new-look", "over-picture"]);
    }
    markLook(true, "/library");
    expect(marks()).toEqual(["new-look"]);
  });
  it("is off in the old look, and while something plays", () => {
    markLook(true, "/");
    markLook(true, "/watch/tmdb:movie:1");
    expect(marks()).toEqual([]);
    markLook(false, "/");
    expect(marks()).toEqual([]);
  });
  it("keeps the old look's words with the old look", () => {
    expect(say("TRANSFERS", "Downloading")).toBe("TRANSFERS");
    setNewLook(true);
    expect(say("TRANSFERS", "Downloading")).toBe("Downloading");
  });
});
