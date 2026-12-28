// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MediaDetail } from "./types";

type Cand = { providerId: string; providerName: string; label: string; url: string; kind: string; quality: number; probe: { ok: boolean; quality: number; latencyMs: number } };

/** What each episode's search finds; a missing one is still searching. */
const h = vi.hoisted(() => ({
  found: new Map<number, unknown[]>(),
  started: [] as Record<string, unknown>[],
  asked: [] as number[],
  online: true,
  back: null as null | (() => void),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  convertFileSrc: (p: string) => p,
  invoke: (cmd: string, args?: { root?: string; req?: Record<string, unknown> }) => {
    if (cmd === "download_init_root") return Promise.resolve({ root: args?.root, jobs: [], items: [] });
    if (cmd === "download_start") {
      h.started.push(args!.req!);
      return Promise.resolve({ ...args!.req, id: `dl_${h.started.length}`, status: "queued", percent: 0, bytesDownloaded: 0, speedBps: 0 });
    }
    return Promise.resolve(null);
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: () => Promise.resolve(() => undefined) }));
vi.mock("./connectivity", async (orig) => ({
  ...(await orig<object>()),
  isKnownOffline: () => !h.online,
  checkReachable: () => Promise.resolve(h.online),
  waitForReachable: () => new Promise<boolean>((r) => (h.back = () => r(true))),
}));
vi.mock("../sources/session", () => ({
  acquireSession: (req: { episode: number }) => {
    h.asked.push(req.episode);
    const snap = { get busy() { return !h.found.has(req.episode); }, get candidates() { return h.found.get(req.episode) ?? []; }, lanes: [], pick: undefined };
    return { retain() {}, release() {}, start() {}, checkAll() {}, getSnapshot: () => snap, subscribe: () => () => undefined };
  },
}));

import {
  __closeAppForTest,
  __getBatchSnapshotForTest,
  cancelBatchDownloads,
  dismissUnavailable,
  getUnavailableEpisodes,
  installSeasonQueue,
  queueSeasonDownloads,
  retryUnavailable,
  unavailableKey,
} from "./batchDownload";
import { __setDownloadsStateForTest, initDownloads } from "./downloads";
import { __forgetSavedSignature, loadSeasonQueue } from "./seasonQueueStore";
import { updateSettings } from "./settings";

const show = {
  key: "tmdb:tv:1", canonicalKey: "tmdb:tv:1", kind: "tv", title: "Silo", year: 2023, overview: "", genres: [], cast: [{ name: "Somebody" }], crew: [], related: [],
  seasons: [{ number: 1, name: "Season 1", episodeCount: 4 }],
} as unknown as MediaDetail;
const eps = [1, 2, 3, 4].map((number) => ({ season: 1, number, title: `Part ${number}`, airDate: "2023-05-05" }));
const cand = (quality: number): Cand => ({ providerId: "vix", providerName: "Vix", label: "Vix", url: `https://cdn.example/${quality}.mp4`, kind: "file", quality, probe: { ok: true, quality, latencyMs: 100 } });
const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(async () => {
  localStorage.clear();
  __forgetSavedSignature();
  h.found.clear();
  h.started.length = 0;
  h.asked.length = 0;
  h.online = true;
  updateSettings({ downloadsPath: "C:\\Vault", downloadQuality: 1080, downloadQualityPolicy: "strict" });
  __setDownloadsStateForTest({ jobs: [], items: [], missing: [] });
  await initDownloads();
});
afterEach(() => {
  __closeAppForTest();
});

describe("a season being queued", () => {
  it("goes on after the app was closed, in the resolution asked for then", async () => {
    installSeasonQueue(0);
    h.found.set(1, [cand(1080)]);
    await queueSeasonDownloads(show, 1, eps, undefined, 4, [], [], 720, "mkv", "strict");
    // The first download of a run loads code first, which takes longer on a busy PC.
    await vi.waitFor(() => expect(h.started).toHaveLength(1), 5000);
    await settle();
    // Episode 1 is with the engine (the test's server has no 720p to refuse); 2 is being looked for.
    expect(loadSeasonQueue().waiting.map((o) => o.episode.number)).toEqual([2, 3, 4]);

    __closeAppForTest();
    __forgetSavedSignature();
    updateSettings({ downloadQuality: 2160, downloadFormat: "mp4", downloadQualityPolicy: "best" });
    for (const n of [2, 3, 4]) h.found.set(n, [cand(720)]);
    h.started.length = 0;
    installSeasonQueue(0);
    await settle();
    expect(h.started.map((r) => [r.episode, r.preferredQuality, r.preferredFormat, r.qualityPolicy])).toEqual([
      [2, 720, "mkv", "strict"],
      [3, 720, "mkv", "strict"],
      [4, 720, "mkv", "strict"],
    ]);
    expect(loadSeasonQueue().waiting).toEqual([]);
  });

  it("doesn't download again what was saved or started meanwhile", async () => {
    installSeasonQueue(0);
    await queueSeasonDownloads(show, 1, eps, undefined, 4, [], [], 720);
    await settle();
    __closeAppForTest();
    __forgetSavedSignature();
    for (const n of [1, 2, 3, 4]) h.found.set(n, [cand(720)]);
    __setDownloadsStateForTest({
      items: [{ id: "a", canonicalKey: "tmdb:tv:1", mediaKey: "tmdb:tv:1", isFilm: false, season: 1, episode: 1, subtitlePaths: [] }] as never,
      jobs: [{ id: "b", canonicalKey: "tmdb:tv:1", mediaKey: "tmdb:tv:1", isFilm: false, season: 1, episode: 2, status: "paused" }] as never,
    });
    installSeasonQueue(0);
    await settle();
    expect(h.started.map((r) => r.episode)).toEqual([3, 4]);
  });

  it("keeps its resolution when the setting changes halfway", async () => {
    installSeasonQueue(0);
    h.found.set(1, [cand(1080)]);
    await queueSeasonDownloads(show, 1, eps.slice(0, 2), undefined, 4, [], []);
    updateSettings({ downloadQuality: 720 });
    h.found.set(2, [cand(1080)]);
    await settle();
    expect(h.started.map((r) => r.preferredQuality)).toEqual([1080, 1080]);
  });
});

describe("episodes no server has", () => {
  it("stay on a list, also after a restart, and can be tried again", async () => {
    installSeasonQueue(0);
    for (const n of [1, 2, 3, 4]) h.found.set(n, n === 3 ? [] : [cand(1080)]);
    await queueSeasonDownloads(show, 1, eps, undefined, 4, [], [], 1080);
    await settle();
    expect(getUnavailableEpisodes().map((u) => [u.title, u.episode.number, u.preferredQuality])).toEqual([["Silo", 3, 1080]]);

    __closeAppForTest();
    __forgetSavedSignature();
    installSeasonQueue(0);
    expect(getUnavailableEpisodes()).toHaveLength(1);
    h.found.set(3, [cand(1080)]);
    h.started.length = 0;
    expect(await retryUnavailable([unavailableKey(getUnavailableEpisodes()[0])])).toBe(1);
    await settle();
    expect(h.started.map((r) => r.episode)).toEqual([3]);
    expect(getUnavailableEpisodes()).toEqual([]);
  });

  it("go when dismissed", async () => {
    installSeasonQueue(0);
    h.found.set(1, []);
    await queueSeasonDownloads(show, 1, eps.slice(0, 1), undefined, 4, [], [], 1080);
    await settle();
    dismissUnavailable();
    expect(loadSeasonQueue().unavailable).toEqual([]);
  });
});

describe("without a connection", () => {
  it("waits, and then goes on, instead of calling every episode unavailable", async () => {
    installSeasonQueue(0);
    h.online = false;
    for (const n of [1, 2]) h.found.set(n, [cand(1080)]);
    await queueSeasonDownloads(show, 1, eps.slice(0, 2), undefined, 4, [], [], 1080);
    await settle();
    expect(h.asked).toEqual([]);
    expect(__getBatchSnapshotForTest().offline).toBe(true);
    h.online = true;
    h.back?.();
    await settle();
    expect(h.started.map((r) => r.episode)).toEqual([1, 2]);
    expect(getUnavailableEpisodes()).toEqual([]);
  });

  it("can be stopped while it waits", async () => {
    installSeasonQueue(0);
    h.online = false;
    await queueSeasonDownloads(show, 1, eps, undefined, 4, [], [], 1080);
    await settle();
    expect(cancelBatchDownloads({ silent: true })).toBe(true);
    expect(loadSeasonQueue().waiting).toEqual([]);
  });
});
