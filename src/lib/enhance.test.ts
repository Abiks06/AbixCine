import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enhanceModeFrom, fullCost, hasRoomFor2x, resetWebgl2Probe, startEnhancer, startsFull, type EnhancerOptions } from "./enhance";
import { ENLARGE, LAYERS, layerShader } from "./upscale/doubler";

class FakeEventTarget {
  private listeners = new Map<string, Set<EventListener>>();

  addEventListener(type: string, fn: EventListener, opts?: AddEventListenerOptions | boolean) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    if (typeof opts === "object" && opts?.once) {
      const wrapped: EventListener = (e) => {
        this.removeEventListener(type, wrapped);
        fn(e);
      };
      this.listeners.get(type)!.add(wrapped);
    } else {
      this.listeners.get(type)!.add(fn);
    }
  }

  removeEventListener(type: string, fn: EventListener) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev: { type: string; [k: string]: unknown }) {
    const set = this.listeners.get(ev.type);
    if (!set) return true;
    for (const fn of [...set]) fn(ev as unknown as Event);
    return true;
  }

  listenerCount(type: string) {
    return this.listeners.get(type)?.size ?? 0;
  }
}

function makeFakeVideo(opts: { readyState?: number; width?: number; height?: number } = {}) {
  const target = new FakeEventTarget();
  let nextRvfcId = 1;
  const rvfcCallbacks = new Map<number, VideoFrameRequestCallback>();
  const video = {
    readyState: opts.readyState ?? 4,
    videoWidth: opts.width ?? 1280,
    videoHeight: opts.height ?? 720,
    currentTime: 10,
    playbackRate: 1,
    paused: false,
    seeking: false,
    crossOrigin: null as string | null,
    src: "",
    currentSrc: "",
    /** What the browser counts: every frame of the film that came by, shown to the page or not. */
    quality: { totalVideoFrames: 0, droppedVideoFrames: 0 },
    getVideoPlaybackQuality: () => ({ ...video.quality }),
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    listenerCount: target.listenerCount.bind(target),
    requestVideoFrameCallback: vi.fn((cb: VideoFrameRequestCallback) => {
      const id = nextRvfcId++;
      rvfcCallbacks.set(id, cb);
      return id;
    }),
    cancelVideoFrameCallback: vi.fn((id: number) => {
      rvfcCallbacks.delete(id);
    }),
    stepFrame(mediaTime = 10.04) {
      const entries = [...rvfcCallbacks.entries()];
      rvfcCallbacks.clear();
      for (const [, cb] of entries) {
        cb(performance.now(), {
          mediaTime,
          presentedFrames: 1,
          expectedDisplayTime: performance.now() + 16,
          width: video.videoWidth,
          height: video.videoHeight,
          presentationTime: performance.now(),
        });
      }
    },
    activeCallbackCount: () => rvfcCallbacks.size,
  };
  return video as unknown as HTMLVideoElement & {
    quality: { totalVideoFrames: number; droppedVideoFrames: number };
    listenerCount(type: string): number;
    stepFrame(mediaTime?: number): void;
    activeCallbackCount(): number;
    dispatchEvent(ev: { type: string; [k: string]: unknown }): boolean;
  };
}

function makeWebGL2Canvas(opts: { throwSecurityOnUpload?: boolean; failUploads?: number } = {}) {
  let uploadFailuresLeft = opts.failUploads ?? 0;
  const target = new FakeEventTarget();
  let contextLost = false;
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    CLAMP_TO_EDGE: 0x812f,
    LINEAR: 0x2601,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    TEXTURE0: 0x84c0,
    TRIANGLES: 0x0004,
    MAX_TEXTURE_SIZE: 0x0d33,
    createShader: vi.fn(() => ({})),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    getShaderInfoLog: vi.fn(() => ""),
    deleteShader: vi.fn(),
    createProgram: vi.fn(() => ({})),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    getProgramInfoLog: vi.fn(() => ""),
    deleteProgram: vi.fn(),
    createVertexArray: vi.fn(() => ({})),
    deleteVertexArray: vi.fn(),
    createTexture: vi.fn(() => ({})),
    deleteTexture: vi.fn(),
    bindTexture: vi.fn(),
    texParameteri: vi.fn(),
    getUniformLocation: vi.fn(() => ({})),
    getParameter: vi.fn(() => 4096),
    viewport: vi.fn(),
    texImage2D: vi.fn(() => {
      if (opts.throwSecurityOnUpload) {
        const err = new Error("Tainted canvas may not be loaded");
        err.name = "SecurityError";
        throw err;
      }
      if (uploadFailuresLeft > 0) {
        uploadFailuresLeft--;
        throw new Error("The video element has no frame");
      }
    }),
    isContextLost: vi.fn(() => contextLost),
    useProgram: vi.fn(),
    bindVertexArray: vi.fn(),
    activeTexture: vi.fn(),
    uniform1i: vi.fn(),
    uniform2f: vi.fn(),
    uniform1f: vi.fn(),
    uniform4f: vi.fn(),
    drawArrays: vi.fn(),
  };

  const parent = {
    getBoundingClientRect: () => ({ width: 1920, height: 1080 }),
  };

  const canvas = {
    width: 0,
    height: 0,
    parentElement: parent,
    getContext: vi.fn((kind: string) => (kind === "webgl2" ? gl : null)),
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    loseContext() {
      contextLost = true;
      target.dispatchEvent({ type: "webglcontextlost", preventDefault: vi.fn() });
    },
    gl,
  };
  return canvas as unknown as HTMLCanvasElement & {
    loseContext(): void;
    gl: typeof gl;
  };
}

/** The app keeps one graphics device per session: each test's own is taken away after it. */
const gpus: { lose: () => void }[] = [];

/** A graphics chip that takes `ms` per frame. */
function makeGpu(opts: { ms?: number; max?: number; half?: boolean; brokenHalf?: boolean; brokenFull?: boolean; brokenLight?: boolean } = {}) {
  vi.stubGlobal("GPUBufferUsage", { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, QUERY_RESOLVE: 512 });
  vi.stubGlobal("GPUTextureUsage", { COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 });
  vi.stubGlobal("GPUMapMode", { READ: 1 });
  let lost!: (v: unknown) => void;
  const made: { label?: string; format?: string; size?: number[]; destroy: ReturnType<typeof vi.fn> }[] = [];
  const own = <T extends object>(desc: { label?: string; format?: string; size?: unknown }, more: T) => {
    const it = { label: desc.label, format: desc.format, size: Array.isArray(desc.size) ? desc.size : undefined, destroy: vi.fn(), ...more };
    made.push(it);
    return it;
  };
  /** Passes of the frame being recorded, by pipeline name. */
  let passes: string[] = [];
  const pipeline = (desc: { label?: string }) => ({ name: desc.label, getBindGroupLayout: () => ({}) });
  // Plain functions: thousands of these are made, and vitest keeps every vi.fn.
  const nothing = () => {};
  const pass = () => ({ setPipeline: (p: { name: string }) => passes.push(p.name), setBindGroup: nothing, draw: nothing, dispatchWorkgroups: nothing, end: nothing });
  const copy = vi.fn();
  const gpu = {
    ms: opts.ms ?? 5,
    /** The shaders of the network's layers that compiled. */
    layers: [] as string[],
    /** Each frame read from the video: what of it, and how large. */
    copy,
    read: () => ({ from: copy.mock.lastCall?.[0].origin, size: copy.mock.lastCall?.[2] }),
    made,
    /** What the last frame ran. */
    frame: [] as string[],
    readbacks: 0,
    submit: vi.fn(() => {
      gpu.frame = passes;
    }),
    /** Set to hold frames back: the chip is still busy with them. */
    work: null as null | (() => Promise<void>),
    lose: () => lost({}),
    left: () => made.filter((m) => !m.destroy.mock.calls.length),
  };
  const device = {
    limits: { maxTextureDimension2D: opts.max ?? 8192 },
    features: new Set(["timestamp-query", ...(opts.half ? ["shader-f16"] : [])]),
    lost: new Promise((r) => (lost = r)),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    createShaderModule: (desc: { code: string }) => desc,
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    createRenderPipelineAsync: async (desc: { label?: string }) => {
      if (opts.brokenLight) throw new Error("pipeline failed");
      return pipeline(desc);
    },
    createComputePipelineAsync: async (desc: { label?: string; compute: { module: { code: string } } }) => {
      const { code } = desc.compute.module;
      if (opts.brokenFull || (opts.brokenHalf && code.includes("enable f16"))) throw new Error("pipeline failed");
      gpu.layers.push(code);
      return pipeline(desc);
    },
    createQuerySet: () => own({ label: "times" }, {}),
    createTexture: (desc: { size: [number, number, number] }) => own(desc, { width: desc.size[0], height: desc.size[1], createView: () => ({}) }),
    createBuffer: (desc: { label?: string }) =>
      own(desc, { mapAsync: async () => {}, unmap: () => {}, getMappedRange: () => new BigUint64Array([0n, BigInt(Math.round(gpu.ms * 1e6))]).buffer }),
    createCommandEncoder: () => {
      passes = [];
      return { beginComputePass: pass, beginRenderPass: pass, resolveQuerySet: nothing, copyBufferToBuffer: () => gpu.readbacks++, finish: () => ({}) };
    },
    queue: { writeBuffer: vi.fn(), copyExternalImageToTexture: copy, submit: gpu.submit, onSubmittedWorkDone: () => gpu.work?.() ?? Promise.resolve() },
  };
  vi.stubGlobal("navigator", {
    gpu: { getPreferredCanvasFormat: () => "bgra8unorm", requestAdapter: async () => ({ features: device.features, limits: device.limits, requestDevice: async () => device }) },
  });
  gpus.push(gpu);
  return gpu;
}

/** `box` is the window's size, and can change. */
function makeGpuCanvas(width = 1920, height = 1080) {
  const box = { width, height };
  const gl = makeWebGL2Canvas();
  /** The canvas's size each time it was configured: at 0×0 the chip refuses its next picture. */
  const configuredAt: number[][] = [];
  const context = { configure: () => configuredAt.push([canvas.width, canvas.height]), unconfigure: vi.fn(), getCurrentTexture: () => ({ createView: () => ({}) }) };
  const canvas = Object.assign(gl, {
    configuredAt,
    box,
    parentElement: { getBoundingClientRect: () => box },
    getContext: vi.fn((kind: string) => (kind === "webgpu" ? context : gl.gl)),
  });
  return canvas as unknown as HTMLCanvasElement & { gl: (typeof gl)["gl"]; configuredAt: number[][]; box: { width: number; height: number } };
}

/** Long enough for the full level's shaders to be "compiled" (its file is loaded on demand). */
const settle = async (until: () => boolean) => {
  for (let i = 0; i < 200 && !until(); i++) await new Promise((r) => setTimeout(r, 5));
};

beforeEach(() => {
  resetWebgl2Probe();
  vi.stubGlobal("window", {
    devicePixelRatio: 1,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: FrameRequestCallback) => globalThis.setTimeout(() => cb(performance.now()), 16) as unknown as number,
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
  });
  vi.stubGlobal("document", {
    hidden: false,
    createElement: (tag: string) => (tag === "canvas" ? makeWebGL2Canvas() : {}),
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("navigator", {});
});

afterEach(async () => {
  for (const gpu of gpus.splice(0)) gpu.lose();
  await Promise.resolve();
  vi.unstubAllGlobals();
});

describe("video upscaler lifecycle & hardware fallback", () => {
  it("aborts cleanly during video readiness wait without leaving orphaned listeners", async () => {
    const video = makeFakeVideo({ readyState: 0, width: 0, height: 0 });
    const canvas = makeWebGL2Canvas();
    const ac = new AbortController();

    const promise = startEnhancer(video, canvas, "anime", { signal: ac.signal });
    expect(video.listenerCount("loadeddata")).toBe(1);
    expect(video.listenerCount("resize")).toBe(1);

    ac.abort();
    await expect(promise).rejects.toThrow(/Aborted/);
    expect(video.listenerCount("loadeddata")).toBe(0);
    expect(video.listenerCount("resize")).toBe(0);
    expect(video.activeCallbackCount()).toBe(0);
  });

  it("syncs canvas and shader uniforms when adaptive stream resolution changes mid-playback", async () => {
    const video = makeFakeVideo({ readyState: 4, width: 854, height: 480 });
    const canvas = makeWebGL2Canvas();

    const enh = await startEnhancer(video, canvas, "anime");
    expect(video.crossOrigin).toBe("anonymous");
    expect(enh.stats().backend).toBe("webgl2");
    expect(canvas.gl.uniform2f).toHaveBeenLastCalledWith(expect.anything(), 1 / 854, 1 / 480);

    // Simulate HLS adaptive level switch from 480p to 900p
    Object.assign(video, { videoWidth: 1600, videoHeight: 900 });
    video.dispatchEvent({ type: "resize" });
    expect(canvas.gl.uniform2f).toHaveBeenLastCalledWith(expect.anything(), 1 / 1600, 1 / 900);

    enh.stop();
    expect(video.activeCallbackCount()).toBe(0);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it("never leaves a wiped canvas over the video: a size change repaints, or waits for a frame", async () => {
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const canvas = makeWebGL2Canvas();
    const onShow = vi.fn();
    const enh = await startEnhancer(video, canvas, "anime", { onShow });
    const before = [canvas.width, canvas.height];
    const draws = canvas.gl.drawArrays.mock.calls.length;

    // The new size is known before its first frame is: the old picture has to stay up.
    Object.assign(video, { videoWidth: 1600, videoHeight: 900, readyState: 1 });
    video.dispatchEvent({ type: "resize" });
    expect([canvas.width, canvas.height]).toEqual(before);
    expect(canvas.gl.drawArrays.mock.calls.length).toBe(draws);

    Object.assign(video, { readyState: 4 });
    video.stepFrame(10.1);
    expect(canvas.width).toBe(1920);
    expect(canvas.gl.drawArrays.mock.calls.length).toBeGreaterThan(draws);
    expect(onShow.mock.calls).toEqual([[true]]);

    // A size this GPU can't take: hand the picture back instead of covering it.
    Object.assign(video, { videoWidth: 99_999, videoHeight: 99_999 });
    video.stepFrame(10.2);
    expect(onShow.mock.calls).toEqual([[true], [false]]);
    enh.stop();
  });

  it("rejects immediately on CORS-tainted video frames so native video stays visible", async () => {
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const canvas = makeWebGL2Canvas({ throwSecurityOnUpload: true });

    await expect(startEnhancer(video, canvas, "film")).rejects.toThrow(/server doesn't let apps read/);
  });

  it("retries a first upload that fails for want of a decoded frame instead of falling back", async () => {
    // Right after a resume seek the element can briefly have no frame; that is not a CORS problem.
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const canvas = makeWebGL2Canvas({ failUploads: 2 });

    const enh = await startEnhancer(video, canvas, "anime");
    expect(enh.stats().backend).toBe("webgl2");
    expect(canvas.gl.texImage2D.mock.calls.length).toBeGreaterThanOrEqual(3);
    enh.stop();
  });

  it("still gives up when uploads keep failing, with the generic message", async () => {
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const canvas = makeWebGL2Canvas({ failUploads: 99 });

    await expect(startEnhancer(video, canvas, "anime")).rejects.toThrow(/can't be read/);
  });

  it("detects runtime WebGL context loss, tears down the shader canvas, and invokes onFallback", async () => {
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const canvas = makeWebGL2Canvas();
    const onFallback = vi.fn();

    const enh = await startEnhancer(video, canvas, "anime", { onFallback });
    expect(video.activeCallbackCount()).toBe(1);

    canvas.loseContext();
    expect(onFallback).toHaveBeenCalledWith(expect.stringMatching(/driver restarted/), true);
    expect(video.activeCallbackCount()).toBe(0);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);

    enh.stop();
  });

  it("prevents overlapping timestamp query buffer writes under MAX_INFLIGHT=2 and frees the chain's textures on rebuild/stop", async () => {
    const gpu = makeGpu();
    const finish: (() => void)[] = [];
    gpu.work = () => new Promise<void>((r) => finish.push(r));
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const enh = await startEnhancer(video, makeGpuCanvas(), "anime");
    // Frame 1 was submitted on startup and isn't finished yet.
    expect(gpu.readbacks).toBe(1);
    // Frame 2 must NOT write to the timestamp buffers while frame 1's readback is pending.
    video.stepFrame(10.04);
    expect(gpu.readbacks).toBe(1);

    // The stream changes size while both are STILL in flight: what they use is freed only once they finish.
    const first = gpu.made.filter((m) => m.size);
    expect(first.length).toBeGreaterThan(1);
    Object.assign(video, { videoWidth: 1600, videoHeight: 900 });
    video.dispatchEvent({ type: "resize" });
    for (const t of first) expect(t.destroy).not.toHaveBeenCalled();
    gpu.work = null;
    for (const done of finish) done();
    await new Promise((r) => setTimeout(r, 10));
    for (const t of first) expect(t.destroy).toHaveBeenCalled();

    enh.stop();
    await new Promise((r) => setTimeout(r, 10));
    expect(gpu.left()).toEqual([]);
    gpu.lose();
  });

  describe("while the film is popped out into its own small window", () => {
    /** What is drawn goes to a canvas nobody can see then. `drawn` counts the frames. */
    const pausesWhilePopped = async (video: ReturnType<typeof makeFakeVideo>, drawn: () => number, stop: () => void) => {
      const pip = document as unknown as { pictureInPictureElement: unknown };
      const step = async (at: number) => {
        video.stepFrame(at);
        await new Promise((r) => setTimeout(r, 0));
      };
      await step(10.04);
      const before = drawn();
      expect(before).toBeGreaterThan(0);

      pip.pictureInPictureElement = video;
      for (let i = 2; i < 12; i++) await step(10 + i * 0.04);
      expect(drawn()).toBe(before);
      // It goes on listening for frames, or it would never come back.
      expect(video.activeCallbackCount()).toBe(1);

      // Back in the player, perhaps paused: the frame it is on now, without waiting for the next.
      pip.pictureInPictureElement = null;
      video.dispatchEvent({ type: "leavepictureinpicture" });
      expect(drawn()).toBe(before + 1);
      await step(10.6);
      expect(drawn()).toBe(before + 2);

      // Another video popped out is no reason to stop drawing this one.
      pip.pictureInPictureElement = {};
      await step(10.64);
      expect(drawn()).toBe(before + 3);
      stop();
      expect(video.listenerCount("leavepictureinpicture")).toBe(0);
    };

    it("does no work on WebGL2, and shows the current frame when it is back", async () => {
      const video = makeFakeVideo();
      const canvas = makeWebGL2Canvas();
      const enh = await startEnhancer(video, canvas, "anime");
      await pausesWhilePopped(video, () => canvas.gl.drawArrays.mock.calls.length, enh.stop);
    });

    it("does no work on WebGPU, and shows the current frame when it is back", async () => {
      const gpu = makeGpu();
      const video = makeFakeVideo();
      const enh = await startEnhancer(video, makeGpuCanvas(), "anime");
      expect(enh.stats().backend).toBe("webgpu");
      await settle(() => enh.stats().level === "full"); // its first picture is drawn on the spot, and isn't what is counted here
      await pausesWhilePopped(video, () => gpu.submit.mock.calls.length, enh.stop);
      gpu.lose();
    });
  });

  it("cleans up shaders and rejects gracefully if WebGL2 createProgram or createTexture returns null", async () => {
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const canvas = makeWebGL2Canvas();
    canvas.gl.createProgram = vi.fn(() => null as unknown as WebGLProgram);

    await expect(startEnhancer(video, canvas, "anime")).rejects.toThrow(/Failed to allocate WebGL2 program/i);
    expect(canvas.gl.deleteShader).toHaveBeenCalledTimes(2);

    const canvas2 = makeWebGL2Canvas();
    canvas2.gl.createTexture = vi.fn(() => null as unknown as WebGLTexture);
    await expect(startEnhancer(video, canvas2, "anime")).rejects.toThrow(/Failed to allocate WebGL2 resources/i);
    expect(canvas2.gl.deleteVertexArray).toHaveBeenCalledTimes(1);
    expect(canvas2.gl.deleteProgram).toHaveBeenCalledTimes(1);
  });
});

describe("the two levels of the picture chain", () => {
  const start = async (gpu: ReturnType<typeof makeGpu>, size: [number, number], screen: [number, number], opts: EnhancerOptions = {}) => {
    const video = makeFakeVideo({ width: size[0], height: size[1] });
    const canvas = makeGpuCanvas(...screen);
    const enh = await startEnhancer(video, canvas, "film", opts);
    return { video, canvas, enh, end: () => (enh.stop(), gpu.lose()) };
  };
  const names = (gpu: ReturnType<typeof makeGpu>) => gpu.frame.map((n) => n.replace("upscale ", "")).join(" ");

  it("shows the light level at once, and the full one for a small source as soon as it is compiled", async () => {
    const gpu = makeGpu();
    const onLevel = vi.fn();
    const { enh, canvas, end } = await start(gpu, [1280, 720], [1920, 1080], { onLevel });
    expect(enh.stats().level).toBe("light");
    expect(names(gpu)).toBe("easu sharpen");
    expect(gpu.made.find((m) => m.size)?.format).toBe("rgba8unorm");
    await settle(() => onLevel.mock.calls.length > 0);
    expect(enh.stats().level).toBe("full");
    expect(names(gpu)).toBe("layer 0 layer 1 layer 2 layer 3 layer 4 layer 5 layer 6 layer 7 enlarge sharpen");
    // Drawn at the size it is shown at, so nothing stretches it afterwards.
    expect([canvas.width, canvas.height]).toEqual([1920, 1080]);
    end();
  });

  it("runs the network in 16-bit numbers where the chip has them, and as usual where that fails", async () => {
    for (const [chip, half] of [[{ half: true }, true], [{}, false], [{ half: true, brokenHalf: true }, false]] as const) {
      const gpu = makeGpu(chip);
      const { enh, end } = await start(gpu, [854, 480], [2560, 1440]);
      await settle(() => enh.stats().level === "full");
      expect(enh.stats().level).toBe("full");
      expect(gpu.layers).toHaveLength(LAYERS + 1);
      for (const code of gpu.layers) expect(code.startsWith("enable f16;")).toBe(half);
      end();
    }
  });

  it("says that the level changed only once it has", async () => {
    const gpu = makeGpu();
    const seen: unknown[] = [];
    let enh: Awaited<ReturnType<typeof startEnhancer>> | null = null;
    const started = await start(gpu, [1280, 720], [1920, 1080], { onLevel: (level) => seen.push([level, enh?.stats().level]) });
    enh = started.enh;
    // Compiled while the video has no frame to paint: the light chain goes on until it does.
    Object.assign(started.video, { readyState: 1 });
    await settle(() => gpu.layers.length > LAYERS);
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual([]);
    Object.assign(started.video, { readyState: 4 });
    started.video.stepFrame(10.04);
    expect(seen).toEqual([["full", "full"]]);
    started.end();
  });

  it("frees everything when the chip refuses a frame", async () => {
    const gpu = makeGpu();
    const onFallback = vi.fn();
    const { enh, video, end } = await start(gpu, [1280, 720], [1920, 1080], { startLight: true, onFallback });
    await new Promise((r) => setTimeout(r, 20));
    gpu.submit.mockImplementationOnce(() => {
      throw new Error("refused");
    });
    video.stepFrame(10.04);
    expect(onFallback).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("graphics chip"), true);
    await new Promise((r) => setTimeout(r, 20));
    expect(gpu.left()).toEqual([]);
    enh.stop();
    end();
  });

  it("can start again on the canvas it used before", async () => {
    const gpu = makeGpu();
    const { enh, video, canvas, end } = await start(gpu, [1280, 720], [1920, 1080]);
    enh.stop();
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    (await startEnhancer(video, canvas, "film", { profile: "locked" })).stop();
    expect(canvas.configuredAt).toEqual([[1920, 1080], [1920, 1080]]);
    end();
  });

  it("leaves a video alone that already fills the window, until it has something to enlarge", async () => {
    // And one that is too large for the chip, even where it is stretched.
    for (const [size, max, fit] of [[[1920, 1080], 8192, "contain"], [[3840, 2160], 8192, "cover"], [[3840, 800], 2048, "fill"]] as const) {
      const gpu = makeGpu({ max });
      const onShow = vi.fn();
      const { enh, video, canvas, end } = await start(gpu, [...size], [1920, 1080], { profile: "locked", fit, onShow });
      await new Promise((r) => setTimeout(r, 50));
      expect(enh.stats().level).toBe("fit");
      expect(gpu.copy).not.toHaveBeenCalled();
      expect(gpu.submit).not.toHaveBeenCalled();
      expect(gpu.made.filter((m) => m.size && (m.size as number[]).length)).toEqual([]);
      expect(video.activeCallbackCount()).toBe(0);
      expect(onShow).not.toHaveBeenCalledWith(true);

      // Full screen, say. And back.
      Object.assign(canvas.box, { width: 5000, height: 2812 });
      video.dispatchEvent({ type: "resize" });
      const upscales = size[0] <= max;
      expect(enh.stats().level).toBe(upscales ? "full" : "fit");
      expect(onShow.mock.calls).toEqual(upscales ? [[true]] : []);
      expect(video.activeCallbackCount()).toBe(upscales ? 1 : 0);
      Object.assign(canvas.box, { width: 1920, height: 1080 });
      video.dispatchEvent({ type: "resize" });
      expect(onShow.mock.calls).toEqual(upscales ? [[true], [false]] : []);
      const drawn = gpu.submit.mock.calls.length;
      video.stepFrame(10.04);
      expect(gpu.submit.mock.calls.length).toBe(drawn);
      expect(video.activeCallbackCount()).toBe(0);
      await new Promise((r) => setTimeout(r, 10));
      expect(gpu.left().filter((m) => m.size)).toEqual([]);
      end();
    }
  });

  it("draws every view at the screen's own pixels, and only the part of the video that is seen", async () => {
    const gpu = makeGpu();
    // A 16:9 video in a 2.4:1 window.
    const { enh, canvas, end } = await start(gpu, [1280, 720], [2400, 1000], { fit: "cover" });
    await settle(() => enh.stats().level === "full");
    expect([canvas.width, canvas.height]).toEqual([2400, 1000]);
    expect(gpu.read()).toEqual({ from: [0, 93], size: [1280, 534] });
    enh.setFit("fill");
    expect([canvas.width, canvas.height]).toEqual([2400, 1000]);
    expect(gpu.read()).toEqual({ from: [0, 0], size: [1280, 720] });
    enh.setFit("contain");
    expect([canvas.width, canvas.height]).toEqual([1778, 1000]);
    expect(gpu.read()).toEqual({ from: [0, 0], size: [1280, 720] });
    const drawn = gpu.submit.mock.calls.length;
    enh.setFit("contain");
    expect(gpu.submit.mock.calls.length).toBe(drawn);
    expect(enh.stats().level).toBe("full");
    end();
  });

  it("does the same on WebGL2", async () => {
    vi.stubGlobal("navigator", {});
    const video = makeFakeVideo({ width: 1280, height: 720 });
    const canvas = makeGpuCanvas(2400, 1000);
    const onShow = vi.fn();
    const enh = await startEnhancer(video, canvas, "film", { fit: "cover", onShow });
    const part = () => canvas.gl.uniform4f.mock.lastCall?.slice(1);
    expect([canvas.width, canvas.height]).toEqual([2400, 1000]);
    expect(part()).toEqual([0, 93 / 720, 1, 534 / 720]);
    enh.setFit("contain");
    expect([canvas.width, canvas.height]).toEqual([1778, 1000]);
    expect(part()).toEqual([0, 0, 1, 1]);

    Object.assign(canvas.box, { width: 1280, height: 720 });
    video.dispatchEvent({ type: "resize" });
    video.stepFrame(10.04);
    expect(onShow.mock.calls).toEqual([[true], [false]]);
    expect(enh.stats().level).toBe("fit");
    expect(video.activeCallbackCount()).toBe(0);
    Object.assign(canvas.box, { width: 1920, height: 1080 });
    video.dispatchEvent({ type: "resize" });
    expect(onShow).toHaveBeenLastCalledWith(true);
    expect(video.activeCallbackCount()).toBe(1);
    enh.stop();
  });

  it("gives 1080p the full level at once only when it isn't asked to ease off", async () => {
    for (const [profile, level] of [["adaptive", "light"], ["locked", "full"]] as const) {
      const gpu = makeGpu();
      const { enh, end } = await start(gpu, [1920, 1080], [2560, 1440], { profile });
      await settle(() => gpu.layers.length > LAYERS);
      await new Promise((r) => setTimeout(r, 20));
      expect(enh.stats().level).toBe(level);
      end();
    }
  });

  it("begins light after a break, whatever the source", async () => {
    const gpu = makeGpu();
    const { enh, end } = await start(gpu, [1280, 720], [1920, 1080], { startLight: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(enh.stats().level).toBe("light");
    end();
  });

  it("stays on the light level when the driver can't compile the full one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const limits of [{ brokenFull: true }, { brokenFull: true, half: true }]) {
      const gpu = makeGpu(limits);
      const onFallback = vi.fn();
      const { enh, video, end } = await start(gpu, [1280, 720], [1920, 1080], { profile: "locked", onFallback });
      await new Promise((r) => setTimeout(r, 50));
      const drawn = gpu.submit.mock.calls.length;
      video.stepFrame(10.04);
      expect(gpu.submit.mock.calls.length).toBe(drawn + 1);
      expect(enh.stats().level).toBe("light");
      expect(onFallback).not.toHaveBeenCalled();
      end();
    }
  });

  it("sharpens on WebGL2 when WebGPU can't compile anything", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const gpu = makeGpu({ brokenLight: true });
    const { enh, end } = await start(gpu, [1280, 720], [1920, 1080]);
    expect(enh.stats().backend).toBe("webgl2");
    end();
  });

  describe("while it plays", () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ["performance"] }));
    afterEach(() => void vi.useRealTimers());

    /** Plays `seconds` of the film on time, showing the share `shown` of its frames. */
    const play = async (video: ReturnType<typeof makeFakeVideo>, seconds: number, { fps = 24, shown = 1 } = {}) => {
      for (let i = 0; i < seconds * fps; i++) {
        vi.advanceTimersByTime(1000 / fps / video.playbackRate);
        video.currentTime += 1 / fps;
        video.quality.totalVideoFrames++;
        if (Math.floor((i + 1) * shown) === Math.floor(i * shown)) continue;
        video.stepFrame(video.currentTime);
        for (let k = 0; k < 8; k++) await Promise.resolve();
      }
    };

    it("takes the full level for 1080p once the chip has shown room for it", async () => {
      const gpu = makeGpu({ ms: 4.5 });
      const onLevel = vi.fn();
      const { enh, video, end } = await start(gpu, [1920, 1080], [2880, 1620], { onLevel });
      await new Promise((r) => setTimeout(r, 50));
      await play(video, 25);
      expect(onLevel).toHaveBeenCalledTimes(1);
      expect(enh.stats().level).toBe("full");
      end();
    });

    it("isn't put off by a chip that slows down when it has little to do", async () => {
      const gpu = makeGpu();
      let frame = 0;
      Object.defineProperty(gpu, "ms", { get: () => (frame++ % 6 ? 10.5 : 4.8) }); // much as timed in the app: 4.7 to 9.7 ms
      const { enh, video, end } = await start(gpu, [1920, 1080], [2880, 1620]);
      await new Promise((r) => setTimeout(r, 50));
      await play(video, 25, { shown: 0.95 }); // nor by a frame missed now and then
      expect(enh.stats().level).toBe("full");
      end();
    });

    it("leaves a 60 fps film on the light level when the full one wouldn't fit between its frames", async () => {
      const gpu = makeGpu({ ms: 4.5 });
      const { enh, video, end } = await start(gpu, [1920, 1080], [2880, 1620]);
      await new Promise((r) => setTimeout(r, 50));
      await play(video, 40, { fps: 60 });
      expect(enh.stats().level).toBe("light");
      end();
    });

    it("steps down to light and stays there, then stops when even that is too much", async () => {
      const gpu = makeGpu({ ms: 60 });
      const onLevel = vi.fn();
      const onTooMuch = vi.fn();
      const { enh, video, end } = await start(gpu, [1280, 720], [1920, 1080], { onLevel, onTooMuch });
      await settle(() => enh.stats().level === "full");
      onLevel.mockClear();
      await play(video, 12);
      expect(onLevel.mock.calls.map((c) => c[0])).toEqual(["light"]);

      // Plenty of room now, but the full level failed at this size: no going back and forth.
      gpu.ms = 1;
      await play(video, 60);
      expect(enh.stats().level).toBe("light");
      expect(onLevel).toHaveBeenCalledTimes(1);
      // A much smaller picture is another matter.
      Object.assign(video, { videoWidth: 854, videoHeight: 480 });
      video.dispatchEvent({ type: "resize" });
      await play(video, 25);
      expect(enh.stats().level).toBe("full");
      Object.assign(video, { videoWidth: 1280, videoHeight: 720 });
      video.dispatchEvent({ type: "resize" });
      expect(enh.stats().level).toBe("light");

      gpu.ms = 60;
      await play(video, 20);
      expect(onTooMuch).toHaveBeenCalledTimes(1);
      expect(video.activeCallbackCount()).toBe(0);
      end();
    });

    it("rides out one bad moment, and stops when frames stay missing", async () => {
      const gpu = makeGpu({ ms: 8 });
      const onTooMuch = vi.fn();
      const { video, end } = await start(gpu, [1920, 1080], [2880, 1620], { onTooMuch });
      // A bad stretch every time, but never two in a row: between them it is paused, or jumps.
      await play(video, 12);
      for (const meanwhile of [
        () => play(video, 9),
        () => video.dispatchEvent({ type: "seeked" }),
        async () => {
          Object.assign(video, { paused: true });
          video.dispatchEvent({ type: "seeked" });
          for (let k = 0; k < 8; k++) await Promise.resolve();
          Object.assign(video, { paused: false });
        },
      ]) {
        video.dispatchEvent({ type: "seeked" }); // so that the stretch is exactly one the governor judges
        await play(video, 3.2, { shown: 0.5 });
        await meanwhile();
        await play(video, 3.2, { shown: 0.5 });
        expect(onTooMuch).not.toHaveBeenCalled();
        await play(video, 9);
      }
      await play(video, 12, { shown: 0.5 });
      expect(onTooMuch).toHaveBeenCalledTimes(1);
      end();
    });

    it("notices missed frames whatever the film's own rate is", async () => {
      // The page is told of 7 in 10 of a 60 fps film's frames even with nothing else to do.
      for (const [fps, fine] of [[24, 0.9], [25, 0.9], [30, 0.9], [50, 0.7], [60, 0.7]]) {
        const gpu = makeGpu({ ms: 14 });
        const onTooMuch = vi.fn();
        const { enh, video, end } = await start(gpu, [1920, 1080], [2880, 1620], { onTooMuch });
        await play(video, 30, { fps, shown: fine });
        expect(enh.stats().level).toBe("light");
        expect(onTooMuch).not.toHaveBeenCalled();
        await play(video, 12, { fps, shown: 0.5 });
        expect(onTooMuch).toHaveBeenCalledTimes(1);
        end();
      }
    });

    it("gives the full level up at double speed when it loses frames, and takes it back at normal speed", async () => {
      // Missed by the page, or by the video itself.
      for (const trouble of ["missed", "lost"]) {
        const gpu = makeGpu({ ms: 4.5, half: true });
        const { enh, video, end } = await start(gpu, [1280, 720], [2880, 1620]);
        await settle(() => enh.stats().level === "full");
        const speed = (playbackRate: number) => {
          video.playbackRate = playbackRate;
          video.dispatchEvent({ type: "ratechange" });
        };
        speed(2);
        await play(video, 30, { shown: 0.75 });
        expect(enh.stats().level).toBe("full");
        if (trouble === "missed") await play(video, 30, { shown: 0.5 });
        else
          for (let i = 0; i < 30; i++) {
            video.quality.droppedVideoFrames += 6;
            await play(video, 1, { shown: 0.75 });
          }
        expect(enh.stats().level).toBe("light");
        speed(1);
        await play(video, 25);
        expect(enh.stats().level).toBe("full");
        end();
      }
    });

    it("doesn't take the frames that the browser keeps to itself for missed ones", async () => {
      // 25 fps at 1.5 times the speed: 78% of them, as timed with an idle chip.
      const gpu = makeGpu({ ms: 4.5, half: true });
      const { enh, video, end } = await start(gpu, [1280, 720], [2880, 1620]);
      await settle(() => enh.stats().level === "full");
      video.playbackRate = 1.5;
      video.dispatchEvent({ type: "ratechange" });
      await play(video, 60, { fps: 25, shown: 0.78 });
      expect(enh.stats().level).toBe("full");
      await play(video, 30, { fps: 25, shown: 0.6 });
      expect(enh.stats().level).toBe("light");
      end();
    });

    describe("after the full level failed", () => {
      /** A 1080p film on the full level, which another program then takes the chip from. */
      const failing = async () => {
        const gpu = makeGpu({ ms: 4.5, half: true });
        const { enh, video, end } = await start(gpu, [1920, 1080], [2880, 1620]);
        await settle(() => gpu.layers.length > LAYERS);
        await play(video, 20);
        const fail = async () => {
          expect(enh.stats().level).toBe("full");
          gpu.ms = 60;
          await play(video, 11);
          expect(enh.stats().level).toBe("light");
          gpu.ms = 4.5;
        };
        /** It is left alone for so long, then tried again. */
        const waits = async (minutes: number) => {
          vi.advanceTimersByTime((minutes - 1) * 60_000);
          await play(video, 10);
          expect(enh.stats().level).toBe("light");
          vi.advanceTimersByTime(60_000);
          await play(video, 4);
          expect(enh.stats().level).toBe("full");
        };
        return { video, fail, waits, end };
      };

      it("tries it again some minutes later, and waits longer each time", async () => {
        const { fail, waits, end } = await failing();
        for (const minutes of [3, 6, 12]) {
          await fail();
          await waits(minutes);
        }
        end();
      });

      it("starts over at a slower speed", async () => {
        const { video, fail, waits, end } = await failing();
        await fail();
        await waits(3);
        await fail();
        for (const rate of [2, 1]) {
          video.playbackRate = rate;
          video.dispatchEvent({ type: "ratechange" });
        }
        await play(video, 17);
        await fail();
        await waits(3);
        end();
      });

      it("starts over when it ran well for ten minutes", async () => {
        const { fail, waits, end } = await failing();
        await fail();
        await waits(3);
        vi.advanceTimersByTime(10 * 60_000);
        await fail();
        await waits(3);
        await fail();
        await waits(6);
        end();
      });
    });

    it("goes by what it measured at this size only", async () => {
      // Little to do in a small window, far more at full screen: too much for the full level of a 60 fps film.
      const gpu = makeGpu({ ms: 0.6 });
      const { enh, video, canvas, end } = await start(gpu, [1920, 1080], [2200, 1238]);
      await settle(() => gpu.layers.length > LAYERS);
      await play(video, 7, { fps: 60, shown: 0.7 });
      expect(enh.stats().level).toBe("light");
      gpu.ms = 4.5;
      Object.assign(canvas.box, { width: 2880, height: 1620 });
      video.dispatchEvent({ type: "resize" });
      await play(video, 40, { fps: 60, shown: 0.7 });
      expect(enh.stats().level).toBe("light");
      end();
    });

    it("goes on at double speed while it shows as many frames as the film has at normal speed", async () => {
      const gpu = makeGpu({ ms: 8 });
      const onTooMuch = vi.fn();
      const { enh, video, end } = await start(gpu, [1920, 1080], [2880, 1620], { onTooMuch });
      video.playbackRate = 2;
      await play(video, 60, { shown: 0.5 });
      expect(onTooMuch).not.toHaveBeenCalled();
      expect(enh.stats().level).toBe("light");
      await play(video, 60, { shown: 0.3 });
      expect(onTooMuch).toHaveBeenCalledTimes(1);
      end();
    });

    it("keeps the full level when told to, and says that the chip is behind", async () => {
      const gpu = makeGpu({ ms: 60 });
      const onStrain = vi.fn();
      const onTooMuch = vi.fn();
      const { enh, video, end } = await start(gpu, [1280, 720], [1920, 1080], { profile: "locked", onStrain, onTooMuch });
      await settle(() => enh.stats().level === "full");
      await play(video, 20);
      expect(onStrain).toHaveBeenCalledTimes(1);
      expect(onStrain.mock.calls[0][0]).toBe(true);
      expect(enh.stats().level).toBe("full");
      expect(onTooMuch).not.toHaveBeenCalled();
      end();
    });
  });
});

describe("when the full level is worth it", () => {
  const p1080 = { width: 1920, height: 1080 };
  const p720 = { width: 1280, height: 720 };
  const qhd = { width: 2560, height: 1440 };

  it("starts there only for sources under 900p on a clearly bigger screen", () => {
    expect(startsFull(p720, p1080)).toBe(true);
    expect(startsFull(p720, p720)).toBe(false);
    expect(startsFull(p1080, { width: 3840, height: 2160 })).toBe(false);
  });

  it("has nothing to add when the picture is shown at its own size, or nearly", () => {
    expect(hasRoomFor2x(p1080, qhd)).toBe(true);
    expect(hasRoomFor2x(p1080, p1080)).toBe(false);
    expect(hasRoomFor2x(p1080, { width: 2000, height: 1125 })).toBe(false);
  });

  it("costs more the closer the source is to the screen's size", () => {
    // Timed on an Intel Iris Xe, where light takes 4.5 ms.
    const screen = { width: 2880, height: 1620 };
    expect(Math.abs(fullCost(4.5, p1080, screen, true) - 9.8)).toBeLessThan(1);
    expect(Math.abs(fullCost(4.5, p720, screen, true) - 5.4)).toBeLessThan(1);
    expect(Math.abs(fullCost(4.5, p1080, screen, false) - 14.6)).toBeLessThan(1);
  });
});

describe("the chosen mode", () => {
  it("carries choices over from the versions that had Anime4K's modes", () => {
    expect(enhanceModeFrom("clarity")).toBe("film");
    for (const old of ["a", "b", "c", "aa"]) expect(enhanceModeFrom(old)).toBe("anime");
    for (const now of ["off", "film", "anime"]) expect(enhanceModeFrom(now)).toBe(now);
    for (const junk of [null, "", "toString", "x"]) expect(enhanceModeFrom(junk)).toBe("off");
  });
});

describe("the 2× network's shaders", () => {
  it("have every weight, as numbers WGSL accepts", () => {
    const matrices = Array.from({ length: LAYERS + 1 }, (_, i) => {
      const code = layerShader(i);
      expect(code).not.toMatch(/NaN|undefined/);
      for (const [, list] of code.matchAll(/mat4x4f\(([^)]*)\)/g)) expect(list.split(", ").filter((n) => /^-?\d+(\.\d+)?(e-\d+)?$/.test(n) && /[.e]/.test(n))).toHaveLength(16);
      return (code.match(/mat4x4f\(/g) ?? []).length;
    });
    expect(matrices).toEqual([9, 18, 18, 18, 18, 18, 18, 14]);
  });

  it("are the same in 16-bit numbers", () => {
    for (let i = 0; i <= LAYERS; i++) {
      const half = layerShader(i, true);
      // Only what is read from and written to a texture stays as it is.
      expect(half.match(/(?:vec4|mat4x4)f/g)).toEqual(["vec4f"]);
      expect(half).toMatch(/textureStore\(result, p, vec4f\(sum\)\);/);
      expect(half.match(/vec4h\(textureLoad\(/g)).toHaveLength(i === LAYERS ? LAYERS : 9);
      const numbers = (code: string) => code.match(/-?\d+\.\d+(e-\d+)?/g);
      expect(numbers(half)).toEqual(numbers(layerShader(i)));
    }
  });

  it("add to a picture twice the source's size", () => expect(ENLARGE).toContain("textureDimensions(tex)) * 2"));
});
