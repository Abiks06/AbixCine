import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setNewLook } from "../stage/look";
import { findSettings, SECTION_NAMES, settingRow, settingsHere } from "./settingsIndex";

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => false, convertFileSrc: (p: string) => p, invoke: async () => undefined }));

const labels = (q: string) => findSettings(q).map((r) => r.label);

describe("findSettings", () => {
  it("puts a match on the name before one on another word for it", () => {
    expect(labels("background")).toEqual(["Background", "Background opacity"]);
    expect(labels("download q")[0]).toBe("Download quality");
    expect(labels("jellyfin")).toEqual(["External servers"]);
    expect(labels("subtitle size")).toContain("Font size");
  });
  it("finds nothing for a single letter or nonsense", () => {
    expect(labels("a")).toEqual([]);
    expect(labels("qwxz")).toEqual([]);
  });
});

describe.each(["old", "new"])("the index matches the Settings page, %s look", (look) => {
  const open = async (at: { pathname: string; hash?: string; state?: unknown }) => {
    const { Settings } = await import("../pages/Settings");
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [at] }, createElement(Settings))));
  };
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.replaceChildren();
    setNewLook(look === "new");
    await open({ pathname: "/settings" });
  });
  afterEach(() => setNewLook(false));

  it("finds every indexed setting on the page", () => {
    expect(settingsHere().filter((ref) => !settingRow(ref)).map((r) => r.label)).toEqual([]);
    const row = settingRow({ section: "subtitles", label: "Background" });
    expect(row?.querySelector("strong")?.textContent).toBe("Background");
  });

  it.each([
    ["diagnostics", "Playback cache", "DIV"], // the row, not its Clear button
    ["playback", "Reduce motion", "INPUT"],
  ])("opens %s at %s, marked and focused", async (section, label, tag) => {
    document.body.replaceChildren();
    Element.prototype.scrollIntoView = () => undefined;
    await open({ pathname: "/settings", hash: `#${section}`, state: { setting: label } });
    await act(async () => void (await new Promise((r) => setTimeout(r, 60))));
    expect(document.querySelector(".setting-found strong")?.textContent).toBe(label);
    expect(document.activeElement?.tagName).toBe(tag);
    expect(document.activeElement?.closest(".setting-found")).toBeTruthy();
  });

  it("indexes every setting on the page", () => {
    // Addon and plugin rows are the viewer's own, and About's row names the version.
    const rows = [...document.querySelectorAll(".setting-line strong")].filter((el) => !el.closest("#extensions, #about"));
    expect(rows.length).toBeGreaterThan(20);
    const known = new Set(settingsHere().map((r) => r.label));
    expect(rows.map((el) => el.textContent ?? "").filter((t) => !known.has(t))).toEqual([]);
    expect([...document.querySelectorAll(".set-body > section")].map((el) => el.id).filter((id) => !SECTION_NAMES[id])).toEqual([]);
  });
});
