import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  calls: [] as string[],
  started: [] as { subtitles: { url: string }[] }[],
  drive: true,
  listener: undefined as undefined | ((ev: { payload: unknown }) => void),
  toasts: [] as string[],
  job: {} as Record<string, unknown>,
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  convertFileSrc: (p: string) => p,
  invoke: async (cmd: string, args?: { req?: { subtitles: { url: string }[] }; source?: { providerId: string; providerName: string; url: string } }) => {
    h.calls.push(cmd);
    if (cmd === "download_init_root" && !h.drive) throw "The system cannot find the path specified. (os error 3)";
    if (cmd === "download_init_root" || cmd === "download_cancel_all") return { root: "C:/D", jobs: [], items: [] };
    if (cmd === "download_list") return { root: h.drive ? "C:/D" : null, jobs: [], items: [] };
    if (cmd === "download_start") {
      h.started.push(args!.req!);
      return { id: "new", status: "queued", title: "Show", providerId: "p1", url: "https://x/1.m3u8" };
    }
    if (cmd === "download_switch_source") return { ...h.job, ...args!.source, status: "queued", triedProviders: [] };
    return null;
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_: string, fn: (ev: { payload: unknown }) => void) => {
    h.listener = fn;
    return () => {};
  },
}));
vi.mock("./toast", () => ({ toast: (m: string) => h.toasts.push(m) }));
vi.mock("./catalog", async (orig) => ({ ...(await orig<typeof import("./catalog")>()), getDetail: async () => null }));
vi.mock("./subtitleProviders", () => ({
  searchOnlineSubtitles: async () => {
    h.calls.push("subtitle search");
    await new Promise((r) => setTimeout(r, 150));
    return [];
  },
  fetchAndParseSubtitle: async () => ({ raw: "" }),
}));
vi.mock("../sources/session", () => ({
  acquireSession: () => {
    const mk = (n: number) => ({
      providerId: `p${n}`,
      providerName: `S${n}`,
      url: `https://x/${n}.m3u8`,
      kind: "hls",
      probe: { ok: true, quality: 1080, qualities: [1080] },
    });
    const snap = { candidates: [1, 2, 3, 4, 5].map(mk), busy: false, lanes: [] };
    return { retain() {}, release() {}, start() {}, checkAll() {}, getSnapshot: () => snap, subscribe: () => () => {} };
  },
}));

const media = { key: "tmdb:movie:1", kind: "movie", title: "Film", overview: "", genres: [] };

async function open() {
  const { updateSettings } = await import("./settings");
  updateSettings({ downloadsPath: "C:/D", downloadQuality: 1080 });
  const d = await import("./downloads");
  await d.initDownloads();
  return d;
}

describe("downloads that go wrong", () => {
  beforeEach(() => {
    vi.resetModules();
    Object.assign(h, { calls: [], started: [], drive: true, listener: undefined, toasts: [], job: {} });
  });

  const fail = (error: string, id = "j") => {
    h.job = { id, title: "Film", canonicalKey: "k", mediaKey: "k", mediaKind: "movie", isFilm: true, ...h.job };
    const at = { providerId: "p1", providerName: "S1", url: "https://x/1.m3u8", ...h.job };
    h.listener!({ payload: { ...at, status: "queued" } });
    h.listener!({ payload: { ...at, status: "failed", error } });
  };
  const switches = () => h.calls.filter((c) => c === "download_switch_source").length;

  it("move to another server by themselves twice, not for ever", async () => {
    const d = await open();
    for (let i = 0; i < 6; i++) {
      const before = switches();
      fail("Failed converting");
      if (i < 2) {
        await vi.waitFor(() => expect(switches()).toBe(before + 1), 3000);
        await vi.waitFor(() => expect(d.getDownloadJobs()[0].status).toBe("queued"));
        const now = d.getDownloadJobs()[0];
        h.job = { ...now };
      } else await new Promise((r) => setTimeout(r, 60));
    }
    expect(switches()).toBe(2);
    // Each round left the servers that had already failed.
    expect(d.getDownloadJobs()[0].providerId).toBe("p3");
    expect(h.toasts.at(-1)).toContain("Download failed");
  });

  it("don't blame the server for a full disk", async () => {
    await open();
    fail("Disk full: free some space on the downloads drive, then retry");
    await new Promise((r) => setTimeout(r, 60));
    expect(switches()).toBe(0);
  });

  it("aren't queued when they were called off during the subtitle search", async () => {
    const d = await open();
    let off = false;
    const run = d.startDownload({ media } as never, { providerId: "p1", providerName: "S1", url: "https://x/1.m3u8", kind: "hls" } as never, undefined, undefined, {
      cancelled: () => off,
    });
    await vi.waitFor(() => expect(h.calls).toContain("subtitle search"), 3000);
    off = true;
    expect(await run).toBeNull();
    expect(h.calls).not.toContain("download_start");
  });

  it("save each subtitle once, however many servers list it", async () => {
    const d = await open();
    const subs = ["en", "es"].map((lang) => ({ url: `https://s/${lang}.vtt`, lang, label: lang, source: "stream" }));
    const cand = (n: number) => ({ providerId: `p${n}`, providerName: `S${n}`, url: `https://x/${n}.m3u8`, kind: "hls", subtitles: subs });
    await d.startDownload({ media } as never, cand(1) as never, undefined, undefined, { fallbacks: [cand(2), cand(3)] as never });
    expect(h.started[0].subtitles.map((s) => s.url)).toEqual(["https://s/en.vtt", "https://s/es.vtt"]);
  });

  it("the folder opens once its drive is plugged in", async () => {
    h.drive = false;
    const d = await open();
    expect(d.downloadsInitialized()).toBe(false);
    window.dispatchEvent(new Event("focus"));
    await new Promise((r) => setTimeout(r, 20));
    expect(d.downloadsInitialized()).toBe(false);
    h.drive = true;
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(d.downloadsInitialized()).toBe(true));
  });

  it("are found from the page of a sequel", async () => {
    const d = await open();
    const items = [{ id: "e1", canonicalKey: "anilist:1", mediaKey: "anilist:1", subtitlePaths: [] }];
    d.__setDownloadsStateForTest({ items: items as never, jobs: [] });
    const seen: number[] = [];
    const Page = ({ more }: { more?: readonly string[] }) => {
      seen.push(d.useDownloadsForMedia("anilist:2", undefined, more).items.length);
      return null;
    };
    const root = createRoot(document.createElement("div"));
    flushSync(() => root.render(createElement(Page)));
    flushSync(() => root.render(createElement(Page, { more: ["anilist:2", "anilist:1"] })));
    expect(seen).toEqual([0, 1]);
    root.unmount();
  });
});
