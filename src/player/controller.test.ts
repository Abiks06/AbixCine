import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getSettings } from "../lib/settings";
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
