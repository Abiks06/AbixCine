import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  calls: [] as string[],
  started: [] as { root: string; picked: boolean; subtitles: { url: string }[] }[],
  switched: [] as { preferredQuality: number; picked: boolean; source: { providerId: string; url: string; quality?: number; subtitles: { url: string }[] } }[],
  /** The link a server gives when its page is captured again. */
  renewed: null as null | Record<string, unknown>,
  targets: [] as number[],
  found: [] as { url: string; lang: string; langName: string }[],
  onSearch: undefined as undefined | (() => void),
  moving: undefined as undefined | Promise<unknown>,
  drive: true,
  listener: undefined as undefined | ((ev: { payload: unknown }) => void),
  toasts: [] as string[],
  job: {} as Record<string, unknown>,
  /** What the search has, when it isn't the usual five. */
  snap: undefined as undefined | { candidates: unknown[]; busy: boolean; lanes: unknown[] },
  heard: new Set<() => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  convertFileSrc: (p: string) => p,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  invoke: async (cmd: string, args?: any) => {
    h.calls.push(cmd);
    if (cmd === "download_migrate_root") {
      if (args.newRoot === "D:/Busy") throw new Error("The folder is already being moved");
      await h.moving;
      return { snapshot: { root: args.newRoot, jobs: [], items: [] }, movedFiles: 1, migrated: true };
    }
    if (cmd === "download_init_root" && !h.drive) throw "The system cannot find the path specified. (os error 3)";
    if (cmd === "download_init_root" || cmd === "download_cancel_all") return { root: "C:/D", jobs: [], items: [] };
    if (cmd === "download_list") return { root: h.drive ? "C:/D" : null, jobs: [], items: [] };
    if (cmd === "download_start") {
      h.started.push(args!.req!);
      return { id: "new", status: "queued", title: "Show", providerId: "p1", url: "https://x/1.m3u8" };
    }
    if (cmd === "download_switch_source") {
      h.switched.push(args);
      const job = { ...h.job, ...args!.source, status: "queued", triedProviders: [] };
      h.listener?.({ payload: job });
      return job;
    }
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
    h.onSearch?.();
    await new Promise((r) => setTimeout(r, 150));
    return h.found;
  },
  fetchAndParseSubtitle: async () => ({ raw: "1\n00:00:01,000 --> 00:00:02,000\nHi\n", format: "srt" }),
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
    /** The server's new link joins the others, checked or not yet. */
    const put = (more: object) => {
      const now = h.snap?.candidates ?? [];
      h.snap = { candidates: [...now.filter((c) => (c as { url: string }).url !== h.renewed!.url), { ...h.renewed, ...more }], busy: false, lanes: [] };
      [...h.heard].forEach((l) => l());
    };
    return {
      refresh: async () => h.renewed,
      verify: async (key: string) => (h.calls.push(`check ${key}`), h.renewed && put({ probe: { ok: true, quality: 1080 } })),
      askServerAgain: async (id: string) => (h.calls.push(`ask ${id}`), h.renewed && put({})),
      retain() {}, release() {}, start() {}, checkAll() {}, getSnapshot: () => h.snap ?? snap, subscribe: (cb: () => void) => (h.heard.add(cb), () => h.heard.delete(cb)) };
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
    Object.assign(h, { calls: [], started: [], switched: [], found: [], onSearch: undefined, moving: undefined, drive: true, listener: undefined, toasts: [], job: {}, snap: undefined, renewed: null });
  });

  describe("another server", () => {
    const running = { id: "j", title: "Film", canonicalKey: "k", mediaKey: "k", mediaKind: "movie", isFilm: true, providerId: "p1", providerName: "S1", url: "https://x/1.m3u8", status: "downloading" };

    it("is looked for in the size that was asked for, with subtitles", async () => {
      const d = await open();
      h.found = [{ url: "https://subs/en.srt", lang: "en", langName: "English" }];
      const job = { ...running, requestedQuality: 2160, preferredQuality: 720 };
      h.listener!({ payload: job });
      expect(await d.switchDownloadToNextServer(job as never)).toBe(true);
      expect(h.switched).toHaveLength(1);
      expect(h.switched[0].preferredQuality).toBe(2160);
      expect(h.switched[0].source.subtitles.map((s) => s.url)).toContain("https://subs/en.srt");
    });

    it.each(["paused", "cancelled"])("isn't used when the download was %s meanwhile", async (status) => {
      const d = await open();
      h.listener!({ payload: running });
      h.onSearch = () => h.listener!({ payload: { ...running, status } });
      await d.switchDownloadToNextServer(running as never);
      expect(h.calls).toContain("subtitle search");
      expect(h.switched).toHaveLength(0);
      expect(h.toasts.some((t) => /Now downloading|No working backup/.test(t))).toBe(false);
    });

    it("is announced when the app chose it itself", async () => {
      const d = await open();
      const failed = { ...running, status: "failed" };
      h.job = failed;
      d.__setDownloadsStateForTest({ jobs: [failed] as never, items: [] });
      expect(await d.switchDownloadToNextServer(failed as never, { auto: true })).toBe(true);
      expect(h.toasts.some((t) => /^Switched “Film” to/.test(t))).toBe(true);
    });

    it("can still be chosen for a paused download", async () => {
      const d = await open();
      h.listener!({ payload: { ...running, status: "paused" } });
      expect(await d.switchDownloadToNextServer({ ...running, status: "paused" } as never)).toBe(true);
      expect(h.switched).toHaveLength(1);
    });
  });

  describe("in 4K", () => {
    const held = { id: "j", title: "Film", canonicalKey: "k", mediaKey: "k", mediaKind: "movie", isFilm: true, providerId: "p1", providerName: "S1", url: "https://x/1.m3u8", requestedQuality: 2160, preferredQuality: 2160, availableQuality: 1080, status: "awaitingQuality" };
    const at = (n: number, q: number) => ({ providerId: `p${n}`, providerName: `S${n}`, url: `https://x/${n}.m3u8`, kind: "hls", probe: { ok: true, quality: q } });
    const show = (candidates: unknown[], busy: boolean) => {
      h.snap = { candidates, busy, lanes: [] };
      [...h.heard].forEach((l) => l());
    };
    /** What the "take 1080p instead?" question is about. */
    const asked = async (d: typeof import("./downloads")) => {
      let ids: string[] = [];
      const root = createRoot(document.createElement("div"));
      const Probe = () => ((ids = d.useAwaitingQualityJobs().map((j) => j.id)), null);
      flushSync(() => root.render(createElement(Probe)));
      root.unmount();
      return ids;
    };

    it("a server that is slow to answer is waited for", async () => {
      const d = await open();
      vi.useFakeTimers();
      try {
        const run = d.switchDownloadToNextServer({ ...held, status: "failed" } as never, { auto: true });
        show([at(2, 1080)], true);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(h.switched).toHaveLength(0);
        show([at(2, 1080), at(3, 2160)], true);
        await vi.advanceTimersByTimeAsync(5000);
        expect(await run).toBe(true);
        expect(h.switched[0].source).toMatchObject({ providerId: "p3" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("the rest of the servers are asked before the viewer is offered less", async () => {
      const d = await open();
      h.snap = { candidates: [at(2, 1080)], busy: true, lanes: [] };
      h.job = held;
      h.listener!({ payload: { ...held, status: "downloading" } });
      h.listener!({ payload: held });
      await vi.waitFor(() => expect(h.heard.size).toBe(1), 3000);
      expect(await asked(d)).toEqual([]);
      show([at(2, 1080), at(3, 2160)], false);
      await vi.waitFor(() => expect(h.switched).toHaveLength(1), 3000);
      expect(h.switched[0].source).toMatchObject({ providerId: "p3" });
    });

    it.each(["awaitingQuality", "failed"])("nothing smaller is taken, and it is looked for only once (%s)", async (status) => {
      const d = await open();
      h.snap = { candidates: [at(2, 1080)], busy: false, lanes: [] };
      const end = { ...held, status, error: status === "failed" ? "Exact 4K unavailable (best found: 1080p)" : undefined };
      for (let i = 0; i < 2; i++) {
        h.listener!({ payload: { ...held, status: "downloading" } });
        h.listener!({ payload: end });
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(h.switched).toHaveLength(0);
      if (status === "failed") expect(h.toasts.filter((t) => /Download failed/.test(t))).toHaveLength(2);
      else expect(await asked(d)).toEqual(["j"]);
    });
  });

  describe("from the server the viewer picked", () => {
    const mine = { id: "j", title: "Film", canonicalKey: "k", mediaKey: "k", mediaKind: "movie", isFilm: true, providerId: "p1", providerName: "S1", url: "https://x/old.m3u8", requestedQuality: 1080, preferredQuality: 1080, picked: true, bytesDownloaded: 0, percent: 0 };
    const dropped = "Failed reading playlist: connection dropped mid-response (x): error decoding response body";
    const asked = async (d: typeof import("./downloads")) => {
      let ids: string[] = [];
      const root = createRoot(document.createElement("div"));
      const Probe = () => ((ids = d.useServerQuestions().map((j) => j.id)), null);
      flushSync(() => root.render(createElement(Probe)));
      root.unmount();
      return ids;
    };
    const ends = (more: Record<string, unknown>) => {
      h.job = { ...mine, ...more };
      h.listener!({ payload: { ...h.job, status: "downloading", error: undefined } });
      h.listener!({ payload: h.job });
    };
    const soon = () => new Promise((r) => setTimeout(r, 80));
    /** The server still gives the link that failed. */
    const sameLink = (via = "direct") => (h.snap = { candidates: [{ providerId: "p1", providerName: "S1", url: mine.url, pageUrl: "https://x/page", via, kind: "hls", probe: { ok: true, quality: 1080 } }, { providerId: "p2", providerName: "S2", url: "https://x/2.m3u8", kind: "hls", probe: { ok: true, quality: 1080 } }], busy: false, lanes: [] });

    it("the engine is told", async () => {
      const d = await open();
      const cand = { providerId: "p1", providerName: "S1", url: "https://x/1.m3u8", kind: "hls" };
      await d.startDownload({ media } as never, cand as never, undefined, undefined, { picked: true });
      await d.startDownload({ media } as never, cand as never);
      expect(h.started.map((s) => s.picked)).toEqual([true, false]);
    });

    it("a new link of the same server is tried before the viewer is asked", async () => {
      const d = await open();
      ends({ status: "failed", error: dropped });
      expect(await asked(d)).toEqual([]);
      await vi.waitFor(() => expect(h.switched).toHaveLength(1), 3000);
      expect(h.switched[0]).toMatchObject({ picked: true, source: { providerId: "p1", url: "https://x/1.m3u8" } });
      await soon();
      // That failed too: now it is for the viewer to say.
      ends({ status: "failed", error: dropped, url: "https://x/1.m3u8" });
      await soon();
      expect(h.switched).toHaveLength(1);
      expect(await asked(d)).toEqual(["j"]);
      expect(h.toasts).toEqual([]);
    });

    it("its page is captured again when it gives the link that failed", async () => {
      await open();
      sameLink("sniffed");
      h.renewed = { providerId: "p1", providerName: "S1", url: "https://x/new.m3u8", via: "sniffed", kind: "hls" };
      ends({ status: "failed", error: "Playlist HTTP 403" });
      await vi.waitFor(() => expect(h.switched).toHaveLength(1), 3000);
      expect(h.switched[0].source.url).toBe("https://x/new.m3u8");
    });

    it("a server without a page is asked for its stream again", async () => {
      await open();
      sameLink();
      h.renewed = { providerId: "p1", providerName: "S1", url: "https://x/new.m3u8", via: "direct", kind: "hls" };
      ends({ status: "failed", error: "Playlist HTTP 403" });
      await vi.waitFor(() => expect(h.switched).toHaveLength(1), 3000);
      expect(h.calls.filter((c) => /^(ask|check) /.test(c))).toEqual(["ask p1", "check https://x/new.m3u8"]);
      expect(h.switched[0].source.url).toBe("https://x/new.m3u8");
    });

    it("its page is opened ahead of the other servers' when it hasn't been yet", async () => {
      await open();
      h.snap = { candidates: [{ providerId: "p2", providerName: "S2", url: "https://x/p2", kind: "embed" }, { providerId: "p1", providerName: "S1", url: "https://x/page", pageUrl: "https://x/page", kind: "embed" }], busy: true, lanes: [] };
      h.renewed = { providerId: "p1", providerName: "S1", url: "https://x/new.m3u8", via: "sniffed", kind: "hls" };
      ends({ status: "failed", error: dropped });
      await vi.waitFor(() => expect(h.switched).toHaveLength(1), 4000);
      expect(h.calls.filter((c) => c.startsWith("check "))).toEqual(["check https://x/page"]);
      expect(h.switched[0].source.url).toBe("https://x/new.m3u8");
    });

    it("without a new link the viewer is asked, and no other server is used", async () => {
      const d = await open();
      sameLink();
      ends({ status: "failed", error: "Playlist HTTP 403" });
      await vi.waitFor(async () => expect(await asked(d)).toEqual(["j"]), 3000);
      expect(h.switched).toHaveLength(0);
      expect(h.calls).not.toContain("download_resume");
    });

    it.each([
      ["a part is saved, which a new link would throw away", { status: "failed", error: "Segment stalled", bytesDownloaded: 9e6, percent: 40 }],
      ["it doesn't have the exact size", { status: "failed", error: "Exact 1080p unavailable (best found: 720p)" }],
    ])("the viewer is asked at once when %s", async (_, end) => {
      const d = await open();
      ends(end);
      expect(await asked(d)).toEqual(["j"]);
      await soon();
      expect(h.switched).toHaveLength(0);
    });

    it("a smaller size there is no reason to look elsewhere unasked", async () => {
      await open();
      ends({ status: "awaitingQuality", availableQuality: 720 });
      await soon();
      expect(h.heard.size).toBe(0);
      expect(h.switched).toHaveLength(0);
    });

    it.each([
      "Disk full: free some space on the downloads drive, then retry",
      "Could not finalize DASH file: in use",
      "App handle unavailable for remux",
      "FFmpeg is required to save this stream as MP4 (source was MKV).",
      "Failed to start FFmpeg remux: not found",
    ])("trouble on this PC is not a question about the server, and doesn't change it: %s", async (error) => {
      const d = await open();
      ends({ status: "failed", error });
      expect(await asked(d)).toEqual([]);
      expect(h.toasts.at(-1)).toContain("Download failed");
      await soon();
      expect(h.switched).toHaveLength(0);
    });

    it("picking it again earns another new link", async () => {
      const d = await open();
      const fails = () => ends({ id: "new", status: "failed", error: dropped });
      fails();
      await vi.waitFor(() => expect(h.switched).toHaveLength(1), 3000);
      await soon();
      fails();
      await soon();
      expect(h.switched).toHaveLength(1);
      const cand = { providerId: "p1", providerName: "S1", url: mine.url, kind: "hls" };
      await d.startDownload({ media } as never, cand as never, undefined, undefined, { picked: true });
      fails();
      await vi.waitFor(() => expect(h.switched).toHaveLength(2), 3000);
    });

    it("what went wrong while getting a new link is kept in the log", async () => {
      const d = await open();
      h.snap = { get candidates(): unknown[] { throw new Error("boom"); }, busy: false, lanes: [] };
      const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
      ends({ status: "failed", error: dropped });
      await vi.waitFor(() => expect(h.calls).toContain("log_frontend_error"), 3000);
      expect(quiet.mock.calls[0][0]).toContain("no new link from p1: ");
      quiet.mockRestore();
      await soon();
      expect(await asked(d)).toEqual(["j"]);
    });

    it("another server is used once the viewer says so, and may then be left like any other", async () => {
      const d = await open();
      ends({ status: "failed", error: "Segment stalled", bytesDownloaded: 9e6 });
      expect(await d.switchDownloadToNextServer(d.getDownloadJobs()[0])).toBe(true);
      expect(h.switched[0]).toMatchObject({ picked: false, source: { providerId: "p2" } });
    });

    it.each([
      ["goes on with what is saved", "Segment stalled", 9e6, 0],
      ["gets a new link when the old one was refused", "Segment HTTP 403", 9e6, 1],
      ["gets a new link when nothing came", dropped, 0, 1],
    ])("trying it again %s", async (_, error, bytesDownloaded, links) => {
      const d = await open();
      d.__setDownloadsStateForTest({ jobs: [{ ...mine, status: "failed", error, bytesDownloaded }] as never, items: [] });
      await d.resumeDownload("j");
      expect(h.switched).toHaveLength(links);
      expect(h.calls.filter((c) => c === "download_resume")).toHaveLength(1 - links);
    });

    it("says what is wrong in plain words", async () => {
      const { serverTrouble } = await open();
      const say = (error: string) => serverTrouble({ ...mine, error } as never);
      expect([dropped, "Playlist HTTP 503", "Playlist HTTP 403", "Exact 1080p unavailable (best found: 720p)", "The server sent a file that isn't a playable video", "FFmpeg mp4 remux failed: Invalid data"].map(say)).toEqual([
        "S1 stopped answering",
        "S1 is too busy right now",
        "S1 refused the download",
        "S1 doesn't have it in 1080p",
        "S1 sent a file that doesn't play",
        "S1 couldn't deliver it",
      ]);
    });
  });

  it("start in the new folder when it is being moved", async () => {
    const d = await open();
    let arrived!: () => void;
    h.moving = new Promise<void>((r) => (arrived = r));
    let move: Promise<unknown> | undefined;
    // The move begins while the download is still looking for subtitles.
    h.onSearch = () => (move = d.migrateDownloadsFolder("D:/New", true));
    const cand = { providerId: "p1", providerName: "S1", url: "https://x/1.m3u8", kind: "hls" };
    const run = d.startDownload({ media } as never, cand as never);
    await vi.waitFor(() => expect(move).toBeDefined());
    // Asking for another move is refused, and changes nothing about the one under way.
    await expect(d.migrateDownloadsFolder("D:/Busy", true)).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 400));
    expect(h.started).toHaveLength(0);
    arrived();
    await run;
    expect(h.started.map((s) => s.root)).toEqual(["D:/New"]);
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
