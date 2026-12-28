import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({
  portable: false,
  installed: 0,
  installFails: false,
  resumed: 0,
  found: 0,
}));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: async (cmd: string) => (cmd === "is_portable" ? app.portable : undefined),
}));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: async () => {} }));
vi.mock("@tauri-apps/plugin-updater", () => ({
  check: async () => {
    app.found++;
    return {
      version: "9.9.9",
      download: async () => {},
      install: async () => {
        app.installed++;
        if (app.installFails) throw new Error("Access is denied. (os error 5)");
      },
    };
  },
}));
vi.mock("./downloads", () => ({ resumeInterruptedDownloads: async () => void app.resumed++ }));

/** As the app's own links do it in Edge: the address changes and no event tells (happy-dom sends one). */
const go = (hash: string) => history.pushState(null, "", hash);
window.addEventListener("hashchange", (e) => e.stopImmediatePropagation());
const fresh = async () => {
  vi.resetModules();
  return import("./updater");
};

describe("what is new", () => {
  it("is the first line that says something, without its markup", async () => {
    const { firstNote } = await fresh();
    expect(firstNote("## What's new\r\n\r\n- **Faster start**: see [the list](https://x.test/a), or `Ctrl+K`\n- More")).toBe("Faster start: see the list, or Ctrl+K");
    expect(firstNote("1. ~~Old~~ New")).toBe("Old New");
    expect(firstNote("# Only a heading")).toBe("");
    expect(firstNote(undefined)).toBe("");
  });
});

describe("installing an update", () => {
  beforeEach(() => {
    Object.assign(app, { portable: false, installed: 0, installFails: false, resumed: 0, found: 0 });
    go("#/");
  });

  it("waits until the film that is playing has been left", async () => {
    const u = await fresh();
    await u.checkForUpdates();
    go("#/watch/tmdb:movie:1");
    await u.installUpdate();
    expect(app.installed).toBe(0);
    // Asking again must not throw the downloaded update away.
    await u.checkForUpdates();
    expect(app.found).toBe(1);
    go("#/watch/tmdb:movie:2");
    expect(app.installed).toBe(0);
    go("#/");
    await vi.waitFor(() => expect(app.installed).toBe(1), { timeout: 3000 });
  });

  it("carries on with the downloads when the installer didn't start", async () => {
    const u = await fresh();
    app.installFails = true;
    await u.checkForUpdates();
    await u.installUpdate();
    await vi.waitFor(() => expect(app.resumed).toBe(1));
  });
});
