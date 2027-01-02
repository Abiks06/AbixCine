import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ started: [] as { providerId: string }[], picked: [] as unknown[], page: null as unknown, wanted: [] as unknown[], told: [] as [string, unknown][], snap: { candidates: [] as unknown[], busy: true, lanes: [] as unknown[] }, heard: new Set<() => void>() }));

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, convertFileSrc: (p: string) => p, invoke: async (cmd: string, args: unknown) => (h.told.push([cmd, args]), null) }));
vi.mock("../sources/useSourceSession", () => ({ useSourceSession: () => ({ session: null, snap: h.page }) }));
vi.mock("../sources/session", () => ({
  acquireSession: () => ({ retain() {}, release() {}, start() {}, checkAll() {}, getSnapshot: () => h.snap, subscribe: (l: () => void) => (h.heard.add(l), () => h.heard.delete(l)) }),
}));
vi.mock("../lib/downloads", async (orig) => ({
  ...(await orig<typeof import("../lib/downloads")>()),
  startDownload: async (_: unknown, c: { providerId: string }, _d: unknown, _e: unknown, o: { preferredQuality: number; preferredFormat: string; picked?: boolean }) => (h.started.push(c), h.picked.push(!!o.picked), h.wanted.push([o.preferredQuality, o.preferredFormat]), null),
}));

import { __setDownloadsStateForTest } from "../lib/downloads";
import { updateSettings } from "../lib/settings";
import { DownloadMenu } from "./DownloadMenu";

const req = { media: { key: "tmdb:movie:1", kind: "movie", title: "Film", overview: "", genres: [] } } as never;
const uhd = { providerId: "vidcore", providerName: "VidCore", label: "", url: "https://x/1.m3u8", kind: "hls", probe: { ok: true, quality: 2160 } };
let root: Root;
let box: HTMLElement;

async function show() {
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  await act(async () => root.render(<DownloadMenu req={req} what="Film" />));
}
const press = (text: RegExp) => act(async () => [...box.querySelectorAll("button")].find((b) => text.test(b.textContent ?? ""))!.click());

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.started = [];
  h.picked = [];
  h.page = null;
  h.wanted = [];
  h.told = [];
  __setDownloadsStateForTest({ jobs: [], items: [] });
  h.snap = { candidates: [], busy: true, lanes: [] };
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

it("a download that is still looking for its server goes on when the page is left", async () => {
  await show();
  await press(/^Download/);
  expect(box.textContent).toContain("Finding");
  await act(async () => root.unmount());
  await show();
  expect(box.textContent).toContain("Finding");
  h.snap = { candidates: [uhd], busy: false, lanes: [] };
  await act(async () => [...h.heard].forEach((l) => l()));
  expect(h.started.map((c) => c.providerId)).toEqual(["vidcore"]);
  expect(box.textContent).not.toContain("Finding");
});

it("looking can be stopped", async () => {
  await show();
  await press(/^Download/);
  await press(/^Finding/);
  await press(/^Stop looking/);
  expect(box.textContent).not.toContain("Finding");
  h.snap = { candidates: [uhd], busy: false, lanes: [] };
  await act(async () => [...h.heard].forEach((l) => l()));
  expect(h.started).toEqual([]);
});

const job = { id: "j", canonicalKey: "tmdb:movie:1", mediaKey: "tmdb:movie:1", isFilm: true, title: "Film", providerId: "a", providerName: "A", url: "https://x/a.m3u8", status: "paused", percent: 40, bytesDownloaded: 9, speedBps: 0, preferredQuality: 2160, requestedQuality: 2160, preferredFormat: "mp4" };
const at = (q: number) => ({ ...uhd, probe: { ok: true, quality: q } });

it.each([2160, 1080, 720])("downloads in the size and format that were picked (%i)", async (quality) => {
  for (const format of ["mp4", "mkv"] as const) {
    updateSettings({ downloadQuality: quality, downloadFormat: format });
    h.snap = { candidates: [at(quality)], busy: false, lanes: [] };
    await show();
    await press(/^Download/);
    expect(h.wanted.pop()).toEqual([quality, format]);
    if (format === "mp4") await act(async () => root.unmount());
  }
});

it("only a server chosen from the list counts as picked by the viewer", async () => {
  updateSettings({ downloadQuality: 2160, downloadFormat: "mp4" });
  h.page = h.snap = { candidates: [at(2160), { ...at(2160), providerId: "vidfast", providerName: "VidFast", url: "https://x/2.m3u8" }], busy: false, lanes: [] };
  await show();
  await press(/^Download/);
  expect(h.picked).toEqual([false]);
  await act(async () => box.querySelector<HTMLElement>(".dl-split-caret")!.click());
  await press(/^Choose server manually/);
  await press(/^VidFast/);
  expect(h.started.at(-1)!.providerId).toBe("vidfast");
  expect(h.picked).toEqual([false, true]);
});

it("a choice changed on a paused download is applied to it", async () => {
  updateSettings({ downloadQuality: 2160, downloadFormat: "mp4" });
  __setDownloadsStateForTest({ jobs: [job] as never });
  await show();
  await press(/^Paused/);
  expect(box.textContent).not.toContain("Change this download");
  // Another format keeps what was fetched.
  await press(/^MKV/);
  await press(/^Change this download to 4K MKV/);
  expect(h.told.filter(([cmd]) => cmd === "download_set_format")).toEqual([["download_set_format", { id: "j", format: "mkv" }]]);
  expect(h.wanted).toEqual([]);
  // Another size is another download.
  h.snap = { candidates: [at(1080)], busy: false, lanes: [] };
  await press(/^1080p/);
  await press(/^Change this download to 1080p MKV/);
  expect(h.wanted).toEqual([[1080, "mkv"]]);
});

it("a saved copy can be had in another size or format", async () => {
  updateSettings({ downloadQuality: 1080, downloadFormat: "mp4" });
  __setDownloadsStateForTest({ items: [{ ...job, id: "s", quality: 1080, container: "mp4", filePath: "C:/v/Film.mp4", fileSize: 5, subtitlePaths: [] }] as never });
  await show();
  await press(/^Saved/);
  expect(box.textContent).not.toContain("Download again");
  h.snap = { candidates: [at(1080)], busy: false, lanes: [] };
  await press(/^MKV/);
  await press(/^Download again in 1080p MKV/);
  expect(h.wanted).toEqual([[1080, "mkv"]]);
});
