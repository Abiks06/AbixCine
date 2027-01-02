import type { Page } from "@playwright/test";

/** What is there already: downloads under way, films on the disk, loose files, a new version. */
export interface Seed {
  jobs?: Record<string, unknown>[];
  items?: Record<string, unknown>[];
  files?: Record<string, unknown>[];
  update?: Record<string, unknown>;
}

/**
 * Stands in for the desktop side (the Rust commands) so the parts of the app that only exist there
 * can run: downloads, mostly. It answers like the real engine but does no work: a download moves
 * only when the test calls `progress`.
 */
export async function desktopShell(page: Page, seed: Seed = {}) {
  await page.addInitScript((seed) => {
    type Job = Record<string, unknown> & { id: string; status: string };
    const root = "C:\\Films";
    let jobs = (seed.jobs ?? []) as Job[];
    const calls: string[] = [];
    const callbacks = new Map<number, (data: unknown) => void>();
    const listeners = new Map<string, number[]>();
    let nextId = 1;

    const snapshot = () => ({ root, jobs: jobs.map((j) => ({ ...j })), items: seed.items ?? [] });
    const tell = (job: Job) => {
      for (const id of listeners.get("abx://download-progress") ?? []) callbacks.get(id)?.({ event: "abx://download-progress", id, payload: { ...job } });
    };
    const change = (id: string, patch: Partial<Job>) => {
      const job = jobs.find((j) => j.id === id);
      if (!job) throw new Error("Unknown download");
      Object.assign(job, patch, { updatedAt: Date.now() });
      if (job.status === "cancelled") jobs = jobs.filter((j) => j !== job);
      tell(job);
      return { ...job };
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const commands: Record<string, (args: any) => unknown> = {
      "plugin:event|listen": (a) => {
        listeners.set(a.event, [...(listeners.get(a.event) ?? []), a.handler]);
        return a.handler;
      },
      "plugin:event|unlisten": (a) => void listeners.set(a.event, (listeners.get(a.event) ?? []).filter((id) => id !== a.eventId)),
      "plugin:app|version": () => "0.0.0",
      library_copy_load: () => [],
      app_ready: () => ({ safeMode: false }),
      is_portable: () => false,
      "plugin:updater|check": () => seed.update ?? null,
      scan_library: () => ({ files: seed.files ?? [], errors: [] }),
      shield_stats: () => 0,
      get_window_fullscreen: () => false,
      set_window_fullscreen: (a) => a.fullscreen,
      http_fetch: async (a) => {
        const r = await fetch(a.url, { headers: a.headers, method: a.method, body: a.body });
        return { status: r.status, url: a.url, body: await r.text() };
      },
      local_media_status: () => ({ ok: true, size: 1000 }),
      probe_local_audio: () => [],
      download_default_dir: () => root,
      download_init_root: snapshot,
      download_list: snapshot,
      download_resume_interrupted: snapshot,
      download_start: ({ req }) => {
        const now = Date.now();
        const job = { ...req, id: `job-${nextId++}`, status: "downloading", bytesDownloaded: 0, speedBps: 0, percent: 0, createdAt: now, updatedAt: now } as Job;
        jobs = [job, ...jobs];
        return { ...job };
      },
      download_pause: (a) => change(a.id, { status: "paused", speedBps: 0 }),
      download_resume: (a) => change(a.id, { status: "downloading" }),
      download_cancel: (a) => void change(a.id, { status: "cancelled" }),
    };

    Object.assign(window, {
      isTauri: true,
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
        invoke: async (cmd: string, args: unknown) => {
          calls.push(cmd);
          return commands[cmd]?.(args) ?? null;
        },
        transformCallback: (cb: (data: unknown) => void) => {
          const id = nextId++;
          callbacks.set(id, cb);
          return id;
        },
        unregisterCallback: (id: number) => callbacks.delete(id),
        convertFileSrc: (path: string, protocol = "asset") => `http://${protocol}.localhost/${encodeURIComponent(path)}`,
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
      __shell: { calls, progress: (percent: number) => jobs.forEach((j) => j.status === "downloading" && change(j.id, { percent, bytesDownloaded: percent * 1e6, totalBytes: 1e8, speedBps: 2e6 })) },
    });
  }, seed);

  type Shell = { calls: string[]; progress(percent: number): void };
  const shell = <T>(fn: (s: Shell, arg: never) => T, arg?: unknown) =>
    page.evaluate(([src, a]) => (0, eval)(`(${src})`)((window as unknown as { __shell: Shell }).__shell, a), [fn.toString(), arg] as const) as Promise<T>;
  return {
    /** Every running download reaches this far. */
    progress: (percent: number) => shell((s, p) => s.progress(p), percent),
    /** The commands the app has sent, in order. */
    calls: () => shell((s) => s.calls),
  };
}
