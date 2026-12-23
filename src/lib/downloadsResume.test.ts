import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  invoke: (cmd: string, args?: unknown) => invoke(cmd, args),
  convertFileSrc: (p: string) => p,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));

const paused = { id: "j1", status: "paused", stage: "Paused (app restarted)", title: "Show", percent: 40 };
let snapshot: Record<string, unknown>;
const resumes = () => invoke.mock.calls.filter(([cmd]) => cmd === "download_resume_interrupted");

async function start() {
  const { updateSettings } = await import("./settings");
  updateSettings({ downloadsPath: "C:/Downloads" });
  const downloads = await import("./downloads");
  await downloads.initDownloads();
  return downloads;
}

describe("downloads interrupted by closing the app", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    snapshot = { root: "C:/Downloads", jobs: [paused], items: [] };
    invoke.mockReset().mockImplementation(async (cmd: string) => {
      if (cmd === "download_init_root") return snapshot;
      if (cmd === "download_resume_interrupted") return { ...snapshot, jobs: [{ ...paused, status: "queued", stage: "Queued" }] };
      return null;
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("go on once, shortly after start-up", async () => {
    const d = await start();
    expect(resumes()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(resumes()).toEqual([["download_resume_interrupted", { ids: null }]]);
    expect(d.getDownloadJobs()[0].status).toBe("queued");
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(resumes()).toHaveLength(1);
  });

  it("wait for a connection when the app starts offline", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(resumes()).toHaveLength(0);
    online.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(resumes()).toHaveLength(1);
  });

  it("go on after the folder was moved, and also when the move failed", async () => {
    const d = await start();
    await vi.advanceTimersByTimeAsync(5_000);
    invoke.mockClear();
    const usual = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (cmd: string) =>
      cmd === "download_migrate_root" ? { snapshot: { ...snapshot, root: "D:/New" }, movedFiles: 1, migrated: true } : usual(cmd));
    await d.migrateDownloadsFolder("D:/New", true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(resumes()).toHaveLength(1);
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "download_migrate_root") throw "The folder couldn't be moved";
      return usual(cmd);
    });
    await expect(d.migrateDownloadsFolder("E:/New", true)).rejects.toBeTruthy();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(resumes()).toHaveLength(2);
  });

  it("don't resume when the list couldn't be read, and say so", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "download_init_root") throw "The download list can't be read right now (index.json: in use). Nothing was changed.";
      return null;
    });
    const toasts = vi.fn();
    vi.doMock("./toast", () => ({ toast: toasts }));
    await start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(resumes()).toHaveLength(0);
    expect(toasts).toHaveBeenCalledWith(expect.stringContaining("can't be read"), expect.anything());
    vi.doUnmock("./toast");
  });
});
