import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSettings, updateSettings } from "../lib/settings";
import { candKey } from "../sources/registry";
import { invalidateSessions, SourceSession } from "../sources/session";
import type { SourceProvider, StreamCandidate } from "../sources/types";

const net = vi.hoisted(() => ({ up: true, back: null as null | ((ok: boolean) => void) }));
vi.mock("../lib/connectivity", async (original) => ({
  ...(await original<typeof import("../lib/connectivity")>()),
  browserSaysOffline: () => !net.up,
  isKnownOffline: () => !net.up,
  checkReachable: () => Promise.resolve(net.up),
  waitForReachable: (signal: AbortSignal) =>
    new Promise<boolean>((r) => {
      net.back = r;
      signal.addEventListener("abort", () => r(false));
    }),
}));
/** What went into startup.log. */
const told = vi.hoisted(() => [] as string[]);
vi.mock("../lib/startup", async (original) => ({ ...(await original<typeof import("../lib/startup")>()), logPlayback: (line: string) => void told.push(line) }));
const fx = vi.hoisted(() => ({ set: vi.fn(() => true), on: false }));
vi.mock("../lib/audioFx", () => ({
  loadAudioFx: () => ({ night: fx.on, dialogue: false }),
  saveAudioFx: vi.fn(),
  setAudioFx: fx.set,
  hasAudioFx: () => fx.on,
  releaseAudioFx: vi.fn(),
  resumeAudioFx: vi.fn(),
  dropAudioContext: vi.fn(),
}));

const pcPart = vi.hoisted(() => ({ invoke: vi.fn(), hd: true, uhd: true, failed: vi.fn() }));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: pcPart.invoke,
  convertFileSrc: (path: string) => `local:${path}`,
}));
vi.mock("../lib/hevcSupport", async (original) => ({
  ...(await original<typeof import("../lib/hevcSupport")>()),
  canDecodeHevc: (height?: number) => (height && height > 1440 ? pcPart.uhd : pcPart.hd),
  noteHevcFailed: pcPart.failed,
}));

import { PlayerController } from "./controller";

/** As much of a <video> as playing a plain file takes. */
class FakeVideo extends EventTarget {
  currentTime = 0;
  duration = NaN;
  readyState = 0;
  paused = true;
  ended = false;
  seeking = false;
  volume = 1;
  muted = false;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  videoWidth = 1920;
  videoHeight = 1080;
  crossOrigin = "";
  error: { code: number } | null = null;
  textTracks = Object.assign(new EventTarget(), { length: 0 });
  buffered = { length: 0, start: () => 0, end: () => 0 };
  /** For a second element: pictures decoded, seconds loaded, and from where. */
  frames = 0;
  loaded = 0;
  from = 0;
  getVideoPlaybackQuality = () => ({ totalVideoFrames: Math.round(this.frames), droppedVideoFrames: 0 });
  #src: string | null = null;
  get src() {
    return this.#src ?? "";
  }
  set src(v: string) {
    this.#src = v;
  }
  get currentSrc() {
    return this.src;
  }
  getAttribute() {
    return this.#src;
  }
  removeAttribute() {
    this.#src = null;
  }
  load() {
    this.currentTime = 0;
    this.duration = NaN;
    this.readyState = 0;
  }
  play() {
    if (this.paused) {
      this.paused = false;
      this.dispatchEvent(new Event("play"));
    }
    return Promise.resolve();
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
  say(...types: string[]) {
    for (const t of types) this.dispatchEvent(new Event(t));
  }
  /** The file opened, and its first frame is on screen. */
  start(duration = 6000) {
    this.duration = duration;
    this.readyState = 4;
    this.say("durationchange", "loadedmetadata");
    if (!this.paused) this.say("playing");
  }
  /** Moved to a spot that isn't loaded, or loaded up to `sec` past it. */
  jump(to: number, sec = 0) {
    this.currentTime = to;
    this.readyState = sec ? 4 : 1;
    this.has(sec ? to : 0, sec ? to + sec : 60);
    this.say("seeking");
    if (sec) this.say("seeked", "canplay");
  }
  has(from: number, to: number) {
    this.buffered = { length: 1, start: () => from, end: () => to };
    this.say("progress");
  }
  breaks(code = 4) {
    this.error = { code };
    this.say("error");
  }
}

const server = (n: string, more: Partial<StreamCandidate> = {}): StreamCandidate =>
  ({ providerId: n, providerName: n.toUpperCase(), label: n, url: `https://${n}.test/film.mp4`, kind: "file", via: "direct", probe: { ok: true, latencyMs: 50 }, ...more }) as StreamCandidate;

function setup(list: StreamCandidate[], init: Partial<ConstructorParameters<typeof PlayerController>[1]> = {}) {
  let candidates = list;
  const listeners = new Set<() => void>();
  const key = (c: StreamCandidate) => (c.via === "sniffed" ? c.pageUrl! : c.url);
  const session = {
    subscribe: (f: () => void) => (listeners.add(f), () => listeners.delete(f)),
    getSnapshot: () => ({ candidates, pick: candidates[0] }),
    get: (k: string) => candidates.find((c) => key(c) === k),
    choose: vi.fn(),
    report: vi.fn(),
    verify: vi.fn((k: string) => Promise.resolve(candidates.find((c) => key(c) === k) ?? null)),
    refresh: vi.fn(() => Promise.resolve(null)),
    hasBackup: vi.fn((k: string) => candidates.some((c) => key(c) !== k && c.probe?.ok && c.kind !== "embed")),
    failover: vi.fn((dead: string) => Promise.resolve(candidates.find((c) => key(c) !== dead) ?? null) as Promise<StreamCandidate | null>),
  };
  const notify = vi.fn();
  const onProgress = vi.fn();
  const onFinished = vi.fn();
  const pc = new PlayerController(session as unknown as SourceSession, { notify, onProgress, onFinished, ...init });
  const video = new FakeVideo();
  const put = (v: FakeVideo | null) => pc.setVideo(v as unknown as HTMLVideoElement | null);
  put(video);
  const change = (next: StreamCandidate[]) => {
    candidates = next;
    listeners.forEach((f) => f());
  };
  return { pc, video, put, session, notify, onProgress, onFinished, change };
}
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("a saved HEVC file", () => {
  const saved = (ext: string, more: Partial<StreamCandidate> = {}) =>
    server("downloads", { localPath: `D:/Film.${ext}`, url: `D:/Film.${ext}`, localWebReady: true, localVideoCodec: "hevc", quality: 2160, probe: { ok: true, latencyMs: 0 }, ...more });
  /** What each copy was asked for; every one is ready at once. */
  const copies = () => pcPart.invoke.mock.calls.filter(([cmd]) => cmd === "prepare_local_media").map(([, args]) => ({ remux: !!args.forceRemux, h264: !!args.transcodeHevc }));
  beforeEach(() => {
    Object.assign(pcPart, { hd: true, uhd: true });
    pcPart.failed.mockClear();
    pcPart.invoke.mockReset().mockImplementation((cmd: string) => (cmd === "prepare_local_media" ? Promise.resolve({ url: `copy${copies().length}.mp4`, isHls: false }) : Promise.reject(new Error("not here"))));
  });
  const open = async (c: StreamCandidate) => {
    const { pc, video } = setup([c]);
    stop = pc.mount();
    await settle();
    return { pc, video };
  };
  /** It plays its sound, but no frame is ever drawn. */
  const staysBlack = async (video: FakeVideo) => {
    Object.assign(video, { getVideoPlaybackQuality: () => ({ totalVideoFrames: 0 }) });
    video.start();
    for (let i = 0; i < 30; i++) {
      video.currentTime += 1;
      video.say("timeupdate");
    }
    await settle();
  };

  it("in 4K is converted when this PC only decodes smaller HEVC", async () => {
    pcPart.uhd = false;
    await open(saved("mp4"));
    expect(copies()).toEqual([{ remux: false, h264: true }]);
  });

  it("in 1080p plays as it is on that PC", async () => {
    pcPart.uhd = false;
    const { video } = await open(saved("mp4", { quality: 1080 }));
    expect(copies()).toEqual([]);
    expect(video.src).toContain("D:/Film.mp4");
  });

  it("is converted after an MP4 stayed black, and stays converted", async () => {
    const { pc, video } = await open(saved("mp4"));
    expect(video.src).toContain("D:/Film.mp4");
    await staysBlack(video);
    expect(copies()).toEqual([{ remux: true, h264: true }]);
    expect(pcPart.failed).toHaveBeenCalledWith(2160);
    pc.reopen();
    await settle();
    expect(copies()[1].h264).toBe(true);
  });

  it("in an MKV is only repacked first: the WebView may just not open HEVC there", async () => {
    const { video } = await open(saved("mkv"));
    await staysBlack(video);
    expect(copies()).toEqual([{ remux: true, h264: false }]);
    expect(pcPart.failed).not.toHaveBeenCalled();
    await staysBlack(video);
    expect(copies()[1]).toEqual({ remux: true, h264: true });
    expect(pcPart.failed).toHaveBeenCalledWith(2160);
  });

  it("of an unknown format is converted without blaming HEVC", async () => {
    const { video } = await open(saved("mp4", { localVideoCodec: undefined }));
    await staysBlack(video);
    expect(copies()).toEqual([{ remux: true, h264: true }]);
    expect(pcPart.failed).not.toHaveBeenCalled();
  });
});

/** The player with the real session, on two Debrid streams: both know a stream by the same key. */
describe("Debrid streams, opened when they are needed", () => {
  afterEach(() => invalidateSessions());

  it("play, are reported, and give way to the next one when they die", async () => {
    const unlocked: string[] = [];
    const locked = (n: number): StreamCandidate => ({ ...server("stremio"), url: `debrid:${n}`, lockKey: `debrid:${n}`, locked: true, quality: 1080, probe: undefined });
    const stremio: SourceProvider = {
      id: "stremio",
      name: "Stremio",
      category: "external",
      priority: 22,
      isEnabled: () => true,
      find: async () => [locked(1), locked(2)],
      unlock: async (c) => {
        unlocked.push(c.lockKey!);
        return { ...c, locked: false, url: `https://rd.test/${c.lockKey!.slice(7)}.mp4` };
      },
    };
    const check = async (c: StreamCandidate): Promise<StreamCandidate> => ({ ...c, probe: { ok: true, latencyMs: 10, quality: 1080 } });
    const session = new SourceSession(
      { media: { key: "tmdb:movie:1", kind: "movie", title: "Film", overview: "", genres: [] } },
      { providers: [stremio], settings: getSettings(), probe: check, capture: check, confirm: async () => ({ ok: true }) },
    );
    session.start(3);
    await vi.advanceTimersByTimeAsync(3000);
    const pick = session.getSnapshot().pick!;
    expect(pick.url).toBe("https://rd.test/1.mp4");

    // As the Watch page opens it.
    const pc = new PlayerController(session, { source: candKey(pick), notify: vi.fn() } as unknown as ConstructorParameters<typeof PlayerController>[1]);
    const video = new FakeVideo();
    pc.setVideo(video as unknown as HTMLVideoElement);
    stop = pc.mount();
    await settle();
    expect(video.src).toContain("rd.test/1.mp4");
    expect(pc.snap.sourceKey).toBe("debrid:1");
    const report = vi.spyOn(session, "report");
    video.start();
    video.currentTime = 20;
    video.say("timeupdate");
    await vi.advanceTimersByTimeAsync(5000);
    expect(report).toHaveBeenCalledWith("debrid:1", true, expect.anything());

    video.breaks();
    await vi.advanceTimersByTimeAsync(5000);
    expect(session.get("debrid:1")?.probe?.ok).toBe(false);
    expect(unlocked).toEqual(["debrid:1", "debrid:2"]);
    expect(pc.snap.sourceKey).toBe("debrid:2");
    expect(video.src).toContain("rd.test/2.mp4");
  });
});

let stop: (() => void) | undefined;
const mounted = (...args: Parameters<typeof setup>) => {
  const t = setup(...args);
  stop = t.pc.mount();
  return t;
};

beforeEach(() => {
  // performance too: the freeze and start-up watches read it, and it is not faked by default.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  net.up = true;
  fx.on = false;
  fx.set.mockClear();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
});

describe("PlayerController", () => {
  it("opens the stream, goes to the viewer's spot and tells the session it plays", async () => {
    const { pc, video, session } = mounted([server("a")], { startAt: 600 });
    await settle();
    expect(video.src).toContain("a.test");
    expect(pc.snap.phase).toBe("loading");
    video.start();
    expect(video.currentTime).toBe(600);
    expect(pc.snap).toMatchObject({ phase: "playing", paused: false, duration: 6000 });
    expect(session.report).toHaveBeenCalledWith("https://a.test/film.mp4", true, expect.objectContaining({ quality: 1080, durationSec: 6000 }));
    video.say("playing");
    expect(session.report).toHaveBeenCalledTimes(1);
  });

  it("starts again after React's trial unmount", async () => {
    const { pc, video } = setup([server("a")]);
    pc.mount()();
    stop = pc.mount();
    await settle();
    video.start();
    expect(pc.snap.phase).toBe("playing");
  });

  it("moves to another server at the same spot, and stays paused if the viewer had paused", async () => {
    const { pc, video, session } = mounted([server("a"), server("b")]);
    await settle();
    video.start();
    video.currentTime = 1234;
    pc.pause();
    video.breaks();
    expect(pc.snap.phase).toBe("recovering");
    await settle();
    expect(session.report).toHaveBeenCalledWith("https://a.test/film.mp4", false, expect.anything());
    expect(pc.snap.sourceKey).toBe("https://b.test/film.mp4");
    video.start();
    expect(video.currentTime).toBe(1234);
    expect(video.paused).toBe(true);
    // Ready, and waiting for the viewer: no spinner, and nobody gives up on it.
    expect(pc.snap.phase).toBe("idle");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(session.failover).toHaveBeenCalledTimes(1);
    pc.play();
    video.say("playing");
    expect(pc.snap).toMatchObject({ phase: "playing", paused: false });
  });

  describe("when the server stops answering while the film is paused", () => {
    const A = "https://a.test/film.mp4";
    const B = "https://b.test/film.mp4";
    const pausedAt = async (list: StreamCandidate[]) => {
      const t = mounted(list);
      await settle();
      t.video.start();
      t.video.has(0, 60);
      t.pc.pause();
      return t;
    };

    it("moves to another one at the spot the viewer went to, and stays paused", async () => {
      const { pc, video, session } = await pausedAt([server("a"), server("b")]);
      video.jump(2000);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(session.report).toHaveBeenCalledWith(A, false, expect.anything());
      expect(pc.snap.sourceKey).toBe(B);
      video.start();
      expect(video).toMatchObject({ currentTime: 2000, paused: true });
    });

    it("notices when the pause came while it was already waiting", async () => {
      const { pc, video } = mounted([server("a"), server("b")]);
      await settle();
      video.start();
      video.readyState = 2;
      video.say("waiting");
      pc.pause();
      await vi.advanceTimersByTimeAsync(31_000);
      expect(pc.snap.sourceKey).toBe(B);
    });

    it("leaves a server alone that is slow but sending, that has the spot, or that has only to skip a gap", async () => {
      const { pc, video, session } = await pausedAt([server("a"), server("b")]);
      video.jump(2000);
      for (let sec = 60; sec < 66; sec++) {
        await vi.advanceTimersByTimeAsync(20_000);
        video.has(0, sec + 1);
      }
      video.jump(2100, 30);
      await vi.advanceTimersByTimeAsync(120_000);
      // Film on both sides of a hole: it is there, and playing steps over it.
      video.jump(2200);
      video.has(2201, 2240);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(session.failover).not.toHaveBeenCalled();
      expect(pc.snap.sourceKey).toBe(A);
    });

    it("keeps waiting while there is nowhere else to go, and moves once there is", async () => {
      const dead = server("b", { probe: { ok: false, latencyMs: 0 } });
      const { pc, video, session, change } = await pausedAt([server("a"), dead]);
      video.jump(2000);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(session.failover).not.toHaveBeenCalled();
      expect(pc.snap.failure).toBeNull();
      change([pc.snap.source!, server("b")]);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(pc.snap.sourceKey).toBe(B);
    });

    it("blames nobody when it is the viewer's own connection", async () => {
      const { pc, video, session } = await pausedAt([server("a"), server("b")]);
      video.jump(2000);
      net.up = false;
      await vi.advanceTimersByTimeAsync(31_000);
      expect(pc.snap).toMatchObject({ phase: "offline", sourceKey: A });
      net.up = true;
      net.back!(true);
      await settle();
      video.start();
      expect(video).toMatchObject({ currentTime: 2000, paused: true });
      expect(session.failover).not.toHaveBeenCalled();
    });

    it("leaves a film alone that stopped at its end, and files on this PC", async () => {
      const { video, session } = await pausedAt([server("a"), server("b")]);
      Object.assign(video, { ended: true, readyState: 2, currentTime: 6000 });
      video.say("pause");
      await vi.advanceTimersByTimeAsync(120_000);
      stop!();
      const saved = await pausedAt([server("a", { localPath: "D:/Film.mp4", url: "D:/Film.mp4", localWebReady: true }), server("b")]);
      saved.video.jump(2000);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(session.failover).not.toHaveBeenCalled();
      expect(saved.session.failover).not.toHaveBeenCalled();
    });

    it("gives it the usual time again from the moment the viewer presses play", async () => {
      const { pc, video, session } = await pausedAt([server("a"), server("b")]);
      video.jump(2000);
      await vi.advanceTimersByTimeAsync(10_000);
      pc.play();
      video.say("waiting");
      await vi.advanceTimersByTimeAsync(14_000);
      expect(session.failover).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2000);
      expect(session.failover).toHaveBeenCalledTimes(1);
    });

    it("counts the silence from before the film ran out", async () => {
      const { pc, video, session } = await pausedAt([server("a"), server("b")]);
      pc.play();
      const asked = performance.now();
      pc.attach!.silentFor = () => performance.now() - asked;
      /** Plays on: a clock that stands still is another kind of trouble. */
      const plays = async (sec: number) => {
        for (let i = 0; i < sec * 2; i++) {
          video.currentTime += 0.5;
          await vi.advanceTimersByTimeAsync(500);
        }
      };
      await plays(10);
      const starve = () => {
        video.readyState = 2;
        video.say("waiting");
      };
      starve();
      await vi.advanceTimersByTimeAsync(4000);
      expect(session.failover).not.toHaveBeenCalled();
      // An answer after all.
      video.readyState = 4;
      video.say("canplay", "playing");
      await plays(20);
      expect(session.failover).not.toHaveBeenCalled();
      // Silent for longer than it may be: only a last moment, not 15 more seconds.
      starve();
      await vi.advanceTimersByTimeAsync(2900);
      expect(session.failover).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(session.failover).toHaveBeenCalledTimes(1);
    });

    it("shows the film's own picture again once the other server has it, before play is pressed", async () => {
      const { pc, video } = await pausedAt([server("a"), server("b")]);
      expect(pc.snap.still).toBe(false);
      video.jump(2000);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(pc.snap.still).toBe(false);
      video.start();
      // Still on its way to the spot: the frame that is there now is another one.
      video.seeking = true;
      video.say("loadeddata");
      expect(pc.snap.still).toBe(false);
      video.seeking = false;
      video.say("seeked");
      expect(pc.snap).toMatchObject({ phase: "idle", still: true });
    });
  });

  it("says so when nothing else plays, and Retry on a server leaves that behind", async () => {
    const { pc, video, session } = mounted([server("a")]);
    await settle();
    video.breaks();
    await settle();
    expect(pc.snap).toMatchObject({ phase: "fatal", failure: { server: "A" } });
    session.get = () => server("a", { probe: { ok: false, latencyMs: 0 } });
    session.verify.mockResolvedValue(server("a"));
    expect(await pc.switchServer("https://a.test/film.mp4")).toBe(true);
    await settle();
    video.start();
    expect(pc.snap).toMatchObject({ phase: "playing", failure: null });
  });

  it("blames nobody while the viewer is offline, and picks up where it stopped", async () => {
    const { pc, video, session } = mounted([server("a"), server("b")]);
    await settle();
    video.start();
    video.currentTime = 300;
    net.up = false;
    video.breaks(2);
    await settle();
    expect(pc.snap).toMatchObject({ phase: "offline", resumeAt: 300 });
    // What is left in the buffer going on for a moment doesn't mean the connection is back.
    video.say("playing");
    expect(pc.snap.phase).toBe("offline");
    net.back!(true);
    await settle();
    video.start();
    expect(pc.snap).toMatchObject({ phase: "playing", sourceKey: "https://a.test/film.mp4" });
    expect(video.currentTime).toBe(300);
    expect(session.failover).not.toHaveBeenCalled();
  });

  it("lets the server the viewer picks win over a search that is still running", async () => {
    const { pc, video, session } = mounted([server("a"), server("b"), server("c")]);
    let found!: (c: StreamCandidate) => void;
    session.failover.mockReturnValue(new Promise((r) => (found = r)));
    await settle();
    video.breaks();
    await settle();
    await pc.switchServer("https://c.test/film.mp4");
    found(server("b"));
    await settle();
    expect(pc.snap.sourceKey).toBe("https://c.test/film.mp4");
    expect(video.src).toContain("c.test");
  });

  it("ignores a stream that fails after it was replaced", async () => {
    const { pc, session } = mounted([server("a"), server("b")]);
    await settle();
    const old = pc.run;
    await pc.switchServer("https://b.test/film.mp4");
    pc.failover("stalled", old);
    await settle();
    expect(session.failover).not.toHaveBeenCalled();
    expect(pc.snap.phase).toBe("loading");
  });

  it("gives up on a stream that never starts, but not on one the viewer paused first", async () => {
    const first = mounted([server("a"), server("b")]);
    await vi.advanceTimersByTimeAsync(21_000);
    expect(first.session.failover).toHaveBeenCalledTimes(1);
    stop!();
    const second = mounted([server("a"), server("b")]);
    await settle();
    second.pc.pause();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(second.session.failover).not.toHaveBeenCalled();
    expect(second.pc.snap.phase).toBe("idle");
  });

  it("keeps a renewed link paused at the same spot", async () => {
    const a = server("a", { via: "sniffed", pageUrl: "https://a.test/page" });
    const { pc, video, change } = mounted([a]);
    await settle();
    video.start();
    video.currentTime = 900;
    pc.pause();
    change([{ ...a, url: "https://a.test/film.mp4?token=2" }]);
    await settle();
    expect(video.src).toContain("token=2");
    video.start();
    expect(video.currentTime).toBe(900);
    expect(video.paused).toBe(true);
  });

  it("saves the last seconds however the viewer leaves", async () => {
    const { video, put, onProgress } = mounted([server("a")]);
    await settle();
    video.start();
    video.currentTime = 777;
    onProgress.mockClear();
    put(null);
    expect(onProgress).toHaveBeenCalledWith(777, 6000);
  });

  it("doesn't save a spot for a stream that never played", async () => {
    const { video, put, onProgress } = mounted([server("a")], { startAt: 600 });
    await settle();
    video.duration = 6000;
    put(null);
    expect(onProgress).not.toHaveBeenCalled();
  });

  it("finishes once, and plays on when the viewer seeks back", async () => {
    const { pc, video, onProgress, onFinished } = mounted([server("a")]);
    await settle();
    video.start();
    video.say("ended");
    expect(onProgress).toHaveBeenLastCalledWith(6000, 6000);
    expect(onFinished).toHaveBeenCalledTimes(1);
    expect(pc.snap.phase).toBe("ended");
    video.say("seeking");
    expect(pc.snap.phase).toBe("playing");
  });

  it("doesn't take a server that answered for a backup when the session wouldn't move to it", () => {
    const { pc, session } = setup([server("a"), server("b")]);
    expect(pc.backupReady()).toBe(true);
    session.hasBackup.mockReturnValue(false); // the same stream under another name, or a link that ran out
    expect(pc.backupReady()).toBe(false);
  });

  it("replaces a frozen video element, and starts counting afresh on another server", async () => {
    const { pc, video, put } = mounted([server("a"), server("b")]);
    await settle();
    video.start();
    video.currentTime = 50;
    /** The clock stands still until the controller asks for a new element, or moves on. */
    const freeze = async () => {
      const { videoGen, sourceKey } = pc.snap;
      for (let i = 0; i < 60 && pc.snap.videoGen === videoGen && pc.snap.sourceKey === sourceKey; i++) await vi.advanceTimersByTimeAsync(500);
      await settle();
    };
    await freeze();
    expect(pc.snap).toMatchObject({ videoGen: 1, sourceKey: "https://a.test/film.mp4" });
    // Nothing opens again on the frozen element: the page is about to replace it, and it lets go then.
    expect(pc.snap.phase).toBe("loading");
    const load = vi.spyOn(video, "load");
    await settle();
    expect(load).not.toHaveBeenCalled();
    const second = new FakeVideo();
    put(null);
    expect(video.src).toBe("");
    put(second);
    await settle();
    second.start();
    expect(second.currentTime).toBe(50);
    await freeze();
    expect(pc.snap.sourceKey).toBe("https://b.test/film.mp4");
    second.start();
    await freeze();
    // B froze for the first time: it gets its rebuild too, instead of paying for A.
    expect(pc.snap).toMatchObject({ videoGen: 2, sourceKey: "https://b.test/film.mp4" });
  });

  it("applies volume, speed and effects in one go, to every new element too", async () => {
    fx.on = true;
    const { pc, video, put } = mounted([server("a")]);
    await settle();
    fx.set.mockClear();
    pc.setVolume(1.5);
    expect(fx.set).toHaveBeenCalledTimes(1);
    expect(fx.set).toHaveBeenLastCalledWith(video, { night: true, dialogue: false, boost: 1.5 });
    pc.setSpeed(1.5);
    const next = new FakeVideo();
    put(null);
    put(next);
    expect(next).toMatchObject({ playbackRate: 1.5, defaultPlaybackRate: 1.5, volume: 1 });
    expect(fx.set).toHaveBeenLastCalledWith(next, { night: true, dialogue: false, boost: 1.5 });
  });

  it("brings back the last audible volume when unmuting a slider dragged to zero", () => {
    const { pc } = mounted([server("a")]);
    pc.setVolume(0.6);
    pc.setVolume(0);
    pc.toggleMute();
    expect(pc.snap).toMatchObject({ vol: 0.6, muted: false });
  });

  it("only turns a muted film down, too low to hear: really muted, it would stop for a second at unmuting", () => {
    fx.on = true;
    const { pc, video } = mounted([server("a")]);
    const hushed = () => {
      expect(video.muted).toBe(false);
      expect(video.volume).toBeGreaterThan(0);
      expect(video.volume).toBeLessThan(1e-5);
    };
    pc.setVolume(1.5);
    pc.toggleMute();
    hushed();
    expect(pc.snap).toMatchObject({ vol: 1.5, muted: true });
    expect(fx.set).toHaveBeenLastCalledWith(video, expect.objectContaining({ boost: 1 }));
    pc.toggleMute();
    expect(video).toMatchObject({ volume: 1, muted: false });
    expect(fx.set).toHaveBeenLastCalledWith(video, expect.objectContaining({ boost: 1.5 }));
    pc.setVolume(0);
    hushed();
    expect(pc.snap).toMatchObject({ vol: 0, muted: false });
    pc.setVolume(0.3);
    expect(video).toMatchObject({ volume: 0.3, muted: false });
  });

  it("really mutes in a browser that nobody has clicked in yet, which would refuse to start the film otherwise", () => {
    const active = { hasBeenActive: false };
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator) as Navigator, { userActivation: active }));
    try {
      const { pc, video } = mounted([server("a")]);
      pc.setVolume(0.8);
      pc.toggleMute();
      expect(video).toMatchObject({ volume: 0.8, muted: true });
      active.hasBeenActive = true;
      pc.setSpeed(1.25);
      expect(video.muted).toBe(false);
      expect(video.volume).toBeLessThan(1e-5);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("follows a web player through its messages", async () => {
    const { pc, onProgress, onFinished } = mounted([server("w", { kind: "embed", via: "embed", url: "https://w.test/e/1", startParam: "t" })], { startAt: 90 });
    expect(pc.snap.embedSrc).toBe("https://w.test/e/1?t=90");
    const post = (data: unknown) => window.dispatchEvent(new MessageEvent("message", { data }));
    post({ event: "time", time: 100, duration: 1400 });
    expect(pc.snap).toMatchObject({ phase: "playing", paused: false, duration: 1400 });
    expect(pc.playhead.get()).toBe(100);
    await vi.advanceTimersByTimeAsync(5000);
    expect(onProgress).toHaveBeenLastCalledWith(100, 1400);
    post({ event: "ended" });
    expect(onProgress).toHaveBeenLastCalledWith(1400, 1400);
    expect(onFinished).toHaveBeenCalledTimes(1);
  });
});

describe("moving over to 4K that turned up later", () => {
  const SD = "https://a.test/film.mp4";
  const UHD = "https://b.test/film.mp4";
  const uhd = (more: Partial<StreamCandidate> = {}) => server("b", { quality: 2160, probe: { ok: true, latencyMs: 50, quality: 2160 }, ...more });
  beforeEach(() => updateSettings({ preferredQuality: 2160 }));
  afterEach(() => updateSettings({ preferredQuality: 1080 }));

  /** A player with a 1080p film on, and the page's part: it makes the second element and changes the two over. */
  function playing(better: StreamCandidate | undefined = uhd(), init: Parameters<typeof setup>[1] = {}) {
    const t = mounted([server("a"), better ?? uhd()], init);
    const found = { now: better as StreamCandidate | undefined };
    Object.assign(t.session, {
      better4k: vi.fn(() => found.now),
      reject4k: vi.fn(() => (found.now = undefined)),
      byHand: vi.fn(() => false),
      easeOff: vi.fn(),
      carrySubtitles: vi.fn(),
    });
    const session = t.session as typeof t.session & Record<"better4k" | "reject4k" | "byHand" | "easeOff" | "carrySubtitles", ReturnType<typeof vi.fn>>;
    /** The elements on the page, by React's key. */
    const page = new Map<number, FakeVideo>([[0, t.video]]);
    const film = () => page.get(t.pc.snap.videoGen)!;
    /** How the new stream behaves: seconds loaded per second, pictures decoded per second, its size and length. */
    const line = { loads: 6, fps: 24, width: 3840, height: 2160, length: 6000, opens: true };
    const spare = { film: 40 };
    let second: FakeVideo | undefined;
    const render = () => {
      const { videoGen, standby } = t.pc.snap;
      for (const [key, el] of [...page]) {
        if (key === videoGen || (standby && key === videoGen + 1)) continue;
        page.delete(key);
        if (t.pc.video.current === (el as unknown)) t.put(null);
        else t.pc.setStandby(null);
      }
      if (standby && !page.has(videoGen + 1)) {
        second = new FakeVideo();
        second.videoWidth = second.videoHeight = 0;
        page.set(videoGen + 1, second);
        t.pc.setStandby(second as unknown as HTMLVideoElement);
      }
      if (t.pc.video.current !== (film() as unknown)) t.put(film());
    };
    /** Let `sec` seconds go by: what plays moves on, and the new stream loads. */
    const watch = async (sec: number) => {
      for (let i = 0; i < sec * 20; i++) {
        render();
        for (const el of page.values()) {
          if (!el.paused && el.readyState >= 3) {
            el.currentTime += 0.05 * el.playbackRate;
            el.frames += line.fps / 20;
          }
        }
        const f = film();
        f.buffered = { length: 1, start: () => 0, end: () => f.currentTime + spare.film };
        if (second && page.get(t.pc.snap.videoGen + 1) === second && second.src && line.opens) {
          if (second.readyState === 0) {
            Object.assign(second, { duration: line.length, readyState: 4, videoWidth: line.width, videoHeight: line.height });
            second.say("loadedmetadata");
            second.from = second.currentTime;
          }
          second.loaded += line.loads / 20;
          const { from, loaded } = second;
          second.buffered = { length: 1, start: () => from, end: () => from + loaded };
        }
        await vi.advanceTimersByTimeAsync(50);
      }
      render();
    };
    const begin = async () => {
      await settle();
      t.video.start();
      t.video.currentTime = 1000;
      t.video.say("timeupdate");
    };
    return { ...t, session, watch, begin, film, line, spare, second: () => second };
  }

  it("goes over by itself at the same spot, with the viewer's speed and sound", async () => {
    const t = playing();
    await t.begin();
    t.pc.setVolume(0.5);
    t.pc.setSpeed(1.25);
    const waited = vi.fn();
    t.pc.store.subscribe(() => t.pc.snap.phase !== "playing" && waited());
    await t.watch(8);
    expect(t.pc.snap).toMatchObject({ sourceKey: UHD, phase: "playing", paused: false, videoHeight: 2160, standby: false });
    expect(t.film()).toBe(t.second());
    expect(t.film()).toMatchObject({ paused: false, muted: false, volume: 0.5, playbackRate: 1.25 });
    // Eight seconds at 1.25 further on, to within the two frames nobody notices.
    expect(Math.abs(t.film().currentTime - (1000 + 8 * 1.25))).toBeLessThan(0.1);
    expect(t.video.src).toBe("");
    expect(waited).not.toHaveBeenCalled();
    expect(t.session.report).toHaveBeenLastCalledWith(UHD, true, expect.objectContaining({ quality: 2160 }));
    // Nobody chose this server by hand, and the subtitles that came with the old one go along.
    expect(t.session.choose).not.toHaveBeenCalled();
    expect(t.session.carrySubtitles).toHaveBeenCalledWith(SD, UHD);
    expect(t.notify).not.toHaveBeenCalledWith(expect.stringContaining("pick it under Servers"));
  });

  it("is silent and unseen until then, and the film never waits for it", async () => {
    const t = playing();
    await t.begin();
    await t.watch(2);
    expect(t.pc.snap).toMatchObject({ sourceKey: SD, standby: true });
    expect(t.second()).toMatchObject({ muted: true });
    expect(t.film()).toBe(t.video);
    expect(t.video).toMatchObject({ paused: false, muted: false });
  });

  it("stays silent for a viewer who muted the film", async () => {
    const t = playing();
    await t.begin();
    t.pc.toggleMute();
    await t.watch(8);
    expect(t.film()).toBe(t.second());
    expect(t.pc.snap).toMatchObject({ sourceKey: UHD, muted: true });
    expect(t.film().volume).toBeLessThan(1e-5);
  });

  it("stays paused, on the same picture, when the film is paused", async () => {
    const t = playing();
    await t.begin();
    t.pc.pause();
    await t.watch(8);
    expect(t.pc.snap).toMatchObject({ sourceKey: UHD, paused: true });
    expect(t.film()).toMatchObject({ paused: true, currentTime: 1000 });
  });

  it("does it once per film", async () => {
    const t = playing();
    await t.begin();
    await t.watch(8);
    expect(t.pc.snap.sourceKey).toBe(UHD);
    t.session.better4k.mockReturnValue(server("c", { quality: 2160 }));
    await t.watch(30);
    expect(t.pc.snap).toMatchObject({ sourceKey: UHD, standby: false, offer4k: null });
  });

  it("does nothing near the end, or for someone who picked a smaller size", async () => {
    const t = playing();
    await t.begin();
    t.video.currentTime = 5800;
    await t.watch(8);
    expect(t.pc.snap).toMatchObject({ sourceKey: SD, standby: false, offer4k: null });
    t.video.currentTime = 1000;
    t.pc.pinnedHeight = 1080;
    await t.watch(8);
    expect(t.pc.snap).toMatchObject({ sourceKey: SD, standby: false, offer4k: null });
  });

  it("does nothing for a viewer who doesn't ask for 4K", async () => {
    updateSettings({ preferredQuality: 1080 });
    const t = playing();
    await t.begin();
    await t.watch(8);
    expect(t.pc.snap).toMatchObject({ sourceKey: SD, standby: false, offer4k: null });
    expect(t.session.better4k).not.toHaveBeenCalled();
    expect(t.session.easeOff).not.toHaveBeenCalled();
  });

  it("offers one button, and only that, when the viewer chose the server", async () => {
    const t = playing();
    t.session.byHand.mockReturnValue(true);
    await t.begin();
    await t.watch(5);
    expect(t.pc.snap).toMatchObject({ sourceKey: SD, standby: false, offer4k: { key: UHD, name: "B" } });
    await t.watch(20);
    expect(t.pc.snap.offer4k).toBeNull();
    await t.watch(20);
    expect(t.pc.snap.offer4k).toBeNull();
  });

  it("changes when the button is pressed, without taking it for a choice of server", async () => {
    const t = playing(uhd({ url: "https://b.test/film.mpd", kind: "dash" }));
    await t.begin();
    await t.watch(2);
    expect(t.pc.snap).toMatchObject({ standby: false, offer4k: { name: "B" } });
    t.pc.take4k();
    await settle();
    expect(t.pc.snap).toMatchObject({ sourceKey: "https://b.test/film.mpd", offer4k: null });
    expect(t.session.choose).not.toHaveBeenCalled();
  });

  it.each([
    ["too slow for its size", { loads: 1.2 }],
    ["more than this PC can decode", { fps: 4 }],
    ["not 4K after all", { width: 1920, height: 1080 }],
    ["silent", { opens: false }],
  ])("leaves the film alone when the 4K stream is %s", async (_why, how) => {
    const t = playing();
    Object.assign(t.line, how);
    await t.begin();
    const before = { run: t.pc.run, src: t.video.src };
    await t.watch(40);
    expect(t.session.reject4k).toHaveBeenCalledWith(UHD);
    expect(t.pc.snap).toMatchObject({ sourceKey: SD, phase: "playing", paused: false, standby: false, videoGen: 0 });
    expect({ run: t.pc.run, src: t.video.src }).toEqual(before);
    expect(t.session.report).toHaveBeenCalledTimes(1);
    expect(t.second()!.src).toBe("");
  });

  it("offers another cut of the film instead of going over to it", async () => {
    const t = playing();
    t.line.length = 6300;
    told.length = 0;
    await t.begin();
    await t.watch(5);
    // The film plays on, and alive.rs takes a line that begins with "playback failed" for its end.
    expect(told.filter((l) => l.includes("4K beside the film"))).toEqual([expect.stringMatching(/^playback tried /)]);
    expect(t.pc.snap).toMatchObject({ sourceKey: SD, standby: false, offer4k: { key: UHD } });
  });

  it("waits until the film has enough in hand, and gives way when it runs short", async () => {
    const t = playing();
    t.spare.film = 2;
    await t.begin();
    await t.watch(5);
    expect(t.pc.snap.standby).toBe(false);
    expect(t.session.easeOff).toHaveBeenLastCalledWith(true);
    t.spare.film = 40;
    await t.watch(1);
    expect(t.pc.snap.standby).toBe(true);
    expect(t.session.easeOff).toHaveBeenLastCalledWith(false);
    t.spare.film = 2;
    await t.watch(1);
    expect(t.pc.snap).toMatchObject({ sourceKey: SD, standby: false });
    // Not the stream's fault.
    expect(t.session.reject4k).not.toHaveBeenCalled();
  });

  it("goes back to the stream that played when the 4K one can't keep up after all", async () => {
    const t = playing();
    await t.begin();
    await t.watch(8);
    expect(t.pc.snap.sourceKey).toBe(UHD);
    t.film().readyState = 2;
    t.film().say("waiting");
    await t.watch(3.5);
    expect(t.session.failover).toHaveBeenCalledWith(UHD, expect.anything(), SD);
    expect(t.pc.snap.sourceKey).toBe(SD);
    t.film().start();
    expect(t.film().currentTime).toBeGreaterThan(1000);
    await t.watch(40);
    expect(t.pc.snap).toMatchObject({ sourceKey: SD, standby: false });
  });

  it("keeps subtitles that only the old stream has: no change by itself then", async () => {
    const t = playing();
    await t.begin();
    t.pc.text.choose({ id: "hls-0", label: "English", lang: "en", origin: "hls", hlsIndex: 0 }, undefined);
    await t.watch(8);
    expect(t.pc.snap).toMatchObject({ sourceKey: SD, standby: false, offer4k: { key: UHD } });
  });
});
