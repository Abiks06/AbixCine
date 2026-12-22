import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";

const saved = (n: number) => ({ id: `e${n}`, mediaKey: "tmdb:tv:1", canonicalKey: "tmdb:tv:1", title: "Show", mediaKind: "tv", isFilm: false, season: 1, episode: n, filePath: `D:\\dl\\e${n}.mp4`, fileSize: 10, webReady: true, providerId: "p", providerName: "P", createdAt: n, subtitlePaths: [] });
const running = { id: "j1", mediaKey: "tmdb:tv:1", canonicalKey: "tmdb:tv:1", title: "Show", mediaKind: "tv", isFilm: false, season: 1, episode: 3, providerId: "p", providerName: "P", status: "downloading", percent: 10, bytesDownloaded: 1, speedBps: 1 };

let progress: (ev: { payload: unknown }) => void = () => {};
const artRenders = vi.fn();
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_name: string, cb: typeof progress) => {
    progress = cb;
    return () => {};
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  convertFileSrc: (p: string) => p,
  invoke: async (cmd: string) =>
    cmd.startsWith("download_") ? { root: "D:\\dl", jobs: [running], items: [saved(1), saved(2)] } : undefined,
}));
vi.mock("./Art", () => ({
  Art: () => {
    artRenders();
    return null;
  },
}));

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.setItem("abx.settings.v1", JSON.stringify({ downloadsPath: "D:\\dl" }));
});

it("a progress tick redraws the transfer, not the saved titles", async () => {
  const { DownloadsVault } = await import("./DownloadsVault");
  const { configureDownloadsRoot, initDownloads } = await import("../lib/downloads");
  await initDownloads();
  await configureDownloadsRoot("D:\\dl");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(DownloadsVault))));
  expect(host.textContent).toContain("TRANSFERS · 1");
  expect(host.querySelectorAll(".dlv-card")).toHaveLength(1);
  const before = artRenders.mock.calls.length;

  for (const percent of [40, 55, 70]) await act(async () => progress({ payload: { ...running, percent } }));
  expect(host.textContent).toContain("70%");
  expect(artRenders.mock.calls.length).toBe(before);

  // The last job leaving takes the transfers list with it.
  await act(async () => progress({ payload: { ...running, status: "cancelled" } }));
  expect(host.textContent).not.toContain("TRANSFERS");
  await act(async () => root.unmount());
});
