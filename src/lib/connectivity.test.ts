import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __setConnectivityFetcher,
  checkReachable,
  isKnownOffline,
  noteReachable,
  onReachabilityChange,
  PROBE_TIMEOUT_MS,
  waitForReachable,
} from "./connectivity";
import { badUrl, getHealth, lastPick, recordLookupFailure, recordPlayback, recordProbe, resetHealth } from "../sources/health";
import type { PlaybackRequest } from "./types";
import type { StreamCandidate } from "../sources/types";

const req: PlaybackRequest = { media: { key: "tmdb:tv:7", kind: "tv", title: "Test", overview: "", genres: [] }, season: 1, episode: 2 };
const cand: StreamCandidate = {
  providerId: "vidfast",
  providerName: "Vidfast",
  label: "Vidfast",
  url: "https://cdn.example/ep2.m3u8",
  kind: "hls",
  via: "direct",
  probe: { ok: true, latencyMs: 300 },
};

let onLine = true;
beforeEach(() => {
  onLine = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => onLine);
  resetHealth();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  __setConnectivityFetcher();
});

describe("checkReachable", () => {
  it("is false at once, without probing, when the OS reports no network", async () => {
    const fetcher = vi.fn(() => Promise.resolve({}));
    __setConnectivityFetcher(fetcher);
    onLine = false;
    expect(await checkReachable()).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
    expect(isKnownOffline()).toBe(true);
  });

  it("is true when any probe host answers, even if the other fails", async () => {
    __setConnectivityFetcher((url) => (url.includes("anilist") ? Promise.resolve({}) : Promise.reject(new TypeError("Failed to fetch"))));
    expect(await checkReachable()).toBe(true);
    expect(isKnownOffline()).toBe(false);
  });

  it("is false when every probe fails although the adapter is up (router lost its uplink)", async () => {
    __setConnectivityFetcher(() => Promise.reject(new TypeError("Failed to fetch")));
    expect(await checkReachable()).toBe(false);
    expect(isKnownOffline()).toBe(true);
  });

  it("sends opaque, credential-free probes so nothing about the viewer leaves the app", async () => {
    const fetcher = vi.fn((_url: string, _init: RequestInit) => Promise.resolve({}));
    __setConnectivityFetcher(fetcher);
    await checkReachable();
    const init = fetcher.mock.calls[0][1];
    expect(init).toMatchObject({ method: "HEAD", mode: "no-cors", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
  });

  it("counts a probe that never answers as a failure after the timeout", async () => {
    vi.useFakeTimers();
    __setConnectivityFetcher((_url, init) => new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new Error("aborted")))));
    const result = checkReachable();
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS + 10);
    expect(await result).toBe(false);
  });

  it("shares one probe between concurrent callers and reuses a fresh result", async () => {
    const fetcher = vi.fn(() => Promise.resolve({}));
    __setConnectivityFetcher(fetcher);
    await Promise.all([checkReachable(), checkReachable(), checkReachable()]);
    await checkReachable();
    expect(fetcher).toHaveBeenCalledTimes(2); // one call per probe host, once
  });

  it("notifies subscribers only when reachability changes", async () => {
    const seen: boolean[] = [];
    const off = onReachabilityChange((r) => seen.push(r));
    __setConnectivityFetcher(() => Promise.reject(new Error("down")));
    await checkReachable({ fresh: true });
    await checkReachable({ fresh: true });
    noteReachable();
    off();
    expect(seen).toEqual([false, true]);
  });
});

describe("waitForReachable", () => {
  it("resolves true once a re-check succeeds", async () => {
    vi.useFakeTimers();
    let up = false;
    __setConnectivityFetcher(() => (up ? Promise.resolve({}) : Promise.reject(new Error("down"))));
    const ctl = new AbortController();
    const done = waitForReachable(ctl.signal, [100]);
    await vi.advanceTimersByTimeAsync(250);
    up = true;
    await vi.advanceTimersByTimeAsync(150);
    expect(await done).toBe(true);
  });

  it("re-checks immediately on the OS online event", async () => {
    __setConnectivityFetcher(() => Promise.resolve({}));
    const ctl = new AbortController();
    const done = waitForReachable(ctl.signal, [60_000]);
    window.dispatchEvent(new Event("online"));
    expect(await done).toBe(true);
  });

  it("resolves false when aborted (the viewer left or picked another server)", async () => {
    __setConnectivityFetcher(() => Promise.reject(new Error("down")));
    const ctl = new AbortController();
    const done = waitForReachable(ctl.signal, [60_000]);
    ctl.abort();
    expect(await done).toBe(false);
  });
});

describe("server health while the viewer is offline", () => {
  it("keeps the show's server, its stream URL and its record when playback dies offline", async () => {
    recordPlayback(req, cand, true, { manual: true });
    const before = getHealth("vidfast");

    onLine = false;
    recordPlayback(req, cand, false);
    recordProbe({ ...cand, probe: { ok: false, latencyMs: 0, error: "network" } });
    recordLookupFailure("vidfast", 9000);

    onLine = true;
    __setConnectivityFetcher(() => Promise.resolve({}));
    noteReachable();
    expect(lastPick(req)).toMatchObject({ providerId: "vidfast", manual: true });
    expect(badUrl(cand.url)).toBe(false);
    expect(getHealth("vidfast").fail).toBe(before.fail);
    expect(getHealth("vidfast").streak ?? 0).toBe(0);
  });

  it("still blames the server when the connection is fine", async () => {
    __setConnectivityFetcher(() => Promise.resolve({}));
    await checkReachable({ fresh: true });
    recordPlayback(req, cand, true);
    recordPlayback(req, cand, false);
    expect(badUrl(cand.url)).toBe(true);
    expect(getHealth("vidfast").streak).toBe(1);
    expect(lastPick(req)).toBeUndefined();
  });

  it("ignores failures after a failed reachability probe even when the adapter reports online", async () => {
    __setConnectivityFetcher(() => Promise.reject(new Error("down")));
    await checkReachable({ fresh: true });
    recordLookupFailure("vidfast", 5000);
    expect(getHealth("vidfast").fail).toBe(0);
  });
});
