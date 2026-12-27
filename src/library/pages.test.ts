// @vitest-environment happy-dom
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const base = { mediaKey: "tmdb:tv:1", canonicalKey: "tmdb:tv:1", title: "Show", mediaKind: "tv", isFilm: false, season: 1, providerId: "p", providerName: "P" };
const saved = (n: number, more = {}) => ({ ...base, id: `e${n}`, episode: n, filePath: `D:\\dl\\e${n}.mp4`, fileSize: 10, downloadedAt: n, subtitlePaths: [], ...more });
const job = (id: string, status: string, more = {}) => ({ ...base, id, episode: 3, status, percent: 10, bytesDownloaded: 1, totalBytes: 10, speedBps: 1, createdAt: 1, ...more });

const disk = { root: "D:\\dl", jobs: [] as object[], items: [] as object[], rootMissing: false };
const calls: string[] = [];
let progress: (ev: { payload: unknown }) => void = () => {};
const artRenders = vi.fn();
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, cb: typeof progress) => {
    if (/progress/.test(name)) progress = cb;
    return () => {};
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  convertFileSrc: (p: string) => p,
  invoke: async (cmd: string, args?: { id?: string }) => {
    calls.push(args?.id ? `${cmd} ${args.id}` : cmd);
    if (cmd === "scan_library") return [];
    return cmd.startsWith("download_") ? disk : undefined;
  },
}));
vi.mock("../components/Art", () => ({
  Art: () => {
    artRenders();
    return null;
  },
}));

let root: Root;
let host: HTMLElement;
async function show(page: ComponentType, at: string) {
  const { configureDownloadsRoot, initDownloads } = await import("../lib/downloads");
  await initDownloads();
  await configureDownloadsRoot("D:\\dl");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [at] }, createElement(page))));
}
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim() === name)!;
const press = (name: string) => act(async () => button(name).click());
const section = (name: string) => host.querySelector(`section[aria-label="${name}"]`);

beforeEach(() => {
  vi.resetModules();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  localStorage.setItem("abx.settings.v1", JSON.stringify({ downloadsPath: "D:\\dl" }));
  Object.assign(disk, { jobs: [], items: [], rootMissing: false });
  calls.length = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("Downloads", () => {
  it("puts each download where it belongs, and calls only what is saved finished", async () => {
    Object.assign(disk, {
      items: [saved(1), saved(2)],
      jobs: [job("a", "downloading"), job("b", "failed", { episode: 4, error: "The server stopped answering." }), job("c", "awaitingQuality", { episode: 5, requestedQuality: 2160, availableQuality: 1080 }), job("d", "paused", { episode: 6 })],
    });
    await show((await import("./Downloads")).Downloads, "/library?tab=downloads");
    expect(section("Didn't finish")!.textContent).toContain("The server stopped answering.");
    expect(section("Needs your answer")!.textContent).toContain("You asked for 4K. This server only has 1080p.");
    expect(section("Paused")!.textContent).toContain("Episode 6");
    expect(section("Finished")!.textContent).toContain("2 episodes");
    // Nothing is taken at another resolution unless they say so.
    expect(calls.filter((c) => /start|resume|quality/.test(c))).toEqual([]);
  });

  it("asks before it cancels", async () => {
    disk.jobs = [job("a", "downloading")];
    await show((await import("./Downloads")).Downloads, "/library?tab=downloads");
    await press("Cancel Show Episode 3");
    expect(calls).not.toContain("download_cancel a");
    await press("Cancel download");
    expect(calls).toContain("download_cancel a");
  });
});

describe("On this PC", () => {
  it("isn't redrawn by a download's progress", async () => {
    Object.assign(disk, { items: [saved(1), saved(2)], jobs: [job("a", "downloading")] });
    await show((await import("../pages/Library")).Library, "/library?tab=offline");
    expect(host.querySelectorAll(".lc")).toHaveLength(1);
    expect(host.querySelector(".lc")!.textContent).toContain("2 episodes");
    const before = artRenders.mock.calls.length;
    for (const percent of [40, 55, 70]) await act(async () => progress({ payload: job("a", "downloading", { percent }) }));
    expect(artRenders.mock.calls.length).toBe(before);
  });

  it("opens a title in place, with its episodes, and closes it with Escape", async () => {
    disk.items = [saved(2, { episodeTitle: "Two" }), saved(1, { episodeTitle: "One" })];
    await show((await import("../pages/Library")).Library, "/library?tab=offline");
    await act(async () => host.querySelector<HTMLElement>(".lc-hit")!.click());
    expect([...host.querySelectorAll(".lo-ep strong")].map((x) => x.textContent)).toEqual(["One", "Two"]);
    await act(async () => host.querySelector(".lo")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(host.querySelector(".lo")).toBeNull();
  });

  it("says which files are gone, and doesn't offer to play them", async () => {
    disk.items = [saved(1), saved(2, { missing: true })];
    await show((await import("../pages/Library")).Library, "/library?tab=offline");
    expect(host.querySelector(".notice")!.textContent).toContain("1 saved file can't be found.");
    expect(host.querySelector(".lc")!.textContent).toContain("1 episode");
  });

  it("doesn't call the files lost when the whole folder is away", async () => {
    Object.assign(disk, { items: [saved(1, { missing: true })], rootMissing: true });
    await show((await import("../pages/Library")).Library, "/library?tab=offline");
    expect(host.querySelector(".notice")!.textContent).toContain("Your downloads folder isn't there.");
    expect(button("Forget it")).toBeUndefined();
  });
});
