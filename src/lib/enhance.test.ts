import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetWebgl2Probe, shouldDouble, startEnhancer, stepToward } from "./enhance";

const createdPipeOutputs: { destroy: ReturnType<typeof vi.fn> }[] = [];
/** Textures a pass creates for itself and keeps only internally (like ClampHighlights' stats maps). */
const hiddenPassTextures: { destroy?: ReturnType<typeof vi.fn> }[] = [];

vi.mock("anime4k-webgpu", () => {
  class FakePipe {
    out: { width: number; height: number; createView: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> };
    constructor(opts?: { device?: { createTexture?: (d: unknown) => unknown } }) {
      const hidden = opts?.device?.createTexture?.({ size: [1, 1, 1] }) as { destroy?: ReturnType<typeof vi.fn> } | undefined;
      if (hidden) hiddenPassTextures.push(hidden);
      this.out = {
        width: 1280,
        height: 720,
        createView: vi.fn(() => ({})),
        destroy: vi.fn(),
      };
      createdPipeOutputs.push(this.out);
    }
    pass = vi.fn();
    getOutputTexture() {
      return this.out;
    }
  }
  return {
    DoG: FakePipe,
    ClampHighlights: FakePipe,
    CNNVL: FakePipe,
    CNNx2VL: FakePipe,
    CNNx2M: FakePipe,
    CNNM: FakePipe,
    CNNSoftM: FakePipe,
  };
});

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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("video upscaler lifecycle & hardware fallback", () => {
  it("aborts cleanly during video readiness wait without leaving orphaned listeners", async () => {
    const video = makeFakeVideo({ readyState: 0, width: 0, height: 0 });
    const canvas = makeWebGL2Canvas();
    const ac = new AbortController();

    const promise = startEnhancer(video, canvas, "a", { signal: ac.signal });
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

    const enh = await startEnhancer(video, canvas, "a");
    expect(video.crossOrigin).toBe("anonymous");
    expect(enh.stats().backend).toBe("webgl2");
    expect(canvas.gl.uniform2f).toHaveBeenLastCalledWith(expect.anything(), 1 / 854, 1 / 480);

    // Simulate HLS adaptive level switch from 480p to 1080p
    Object.assign(video, { videoWidth: 1920, videoHeight: 1080 });
    video.dispatchEvent({ type: "resize" });
    expect(canvas.gl.uniform2f).toHaveBeenLastCalledWith(expect.anything(), 1 / 1920, 1 / 1080);

    enh.stop();
    expect(video.activeCallbackCount()).toBe(0);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it("never leaves a wiped canvas over the video: a size change repaints, or waits for a frame", async () => {
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const canvas = makeWebGL2Canvas();
    const onFallback = vi.fn();
    const enh = await startEnhancer(video, canvas, "a", { onFallback });
    const before = [canvas.width, canvas.height];
    const draws = canvas.gl.drawArrays.mock.calls.length;

    // The new size is known before its first frame is: the old picture has to stay up.
    Object.assign(video, { videoWidth: 1920, videoHeight: 1080, readyState: 1 });
    video.dispatchEvent({ type: "resize" });
    expect([canvas.width, canvas.height]).toEqual(before);
    expect(canvas.gl.drawArrays.mock.calls.length).toBe(draws);

    Object.assign(video, { readyState: 4 });
    video.stepFrame(10.1);
    expect(canvas.width).toBeGreaterThanOrEqual(1920);
    expect(canvas.gl.drawArrays.mock.calls.length).toBeGreaterThan(draws);

    // A size this GPU can't take: hand the picture back instead of covering it.
    Object.assign(video, { videoWidth: 99_999, videoHeight: 99_999 });
    video.stepFrame(10.2);
    expect(onFallback).toHaveBeenCalledTimes(1);
    enh.stop();
  });

  it("rejects immediately on CORS-tainted video frames so native video stays visible", async () => {
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const canvas = makeWebGL2Canvas({ throwSecurityOnUpload: true });

    await expect(startEnhancer(video, canvas, "clarity")).rejects.toThrow(/server doesn't let apps read/);
  });

  it("retries a first upload that fails for want of a decoded frame instead of falling back", async () => {
    // Right after a resume seek the element can briefly have no frame; that is not a CORS problem.
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const canvas = makeWebGL2Canvas({ failUploads: 2 });

    const enh = await startEnhancer(video, canvas, "a");
    expect(enh.stats().backend).toBe("webgl2");
    expect(canvas.gl.texImage2D.mock.calls.length).toBeGreaterThanOrEqual(3);
    enh.stop();
  });

  it("still gives up when uploads keep failing, with the generic message", async () => {
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const canvas = makeWebGL2Canvas({ failUploads: 99 });

    await expect(startEnhancer(video, canvas, "a")).rejects.toThrow(/can't be read/);
  });

  it("detects runtime WebGL context loss, tears down the shader canvas, and invokes onFallback", async () => {
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const canvas = makeWebGL2Canvas();
    const onFallback = vi.fn();

    const enh = await startEnhancer(video, canvas, "a", { onFallback });
    expect(video.activeCallbackCount()).toBe(1);

    canvas.loseContext();
    expect(onFallback).toHaveBeenCalledWith(expect.stringMatching(/driver restarted/), true);
    expect(video.activeCallbackCount()).toBe(0);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);

    enh.stop();
  });

  it("prevents overlapping timestamp query buffer writes under MAX_INFLIGHT=2 and destroys pipeline textures on rebuild/stop", async () => {
    createdPipeOutputs.length = 0;
    vi.stubGlobal("GPUBufferUsage", { QUERY_RESOLVE: 512, COPY_SRC: 4, COPY_DST: 8, MAP_READ: 1 });
    vi.stubGlobal("GPUTextureUsage", { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 });
    vi.stubGlobal("GPUMapMode", { READ: 1 });

    let resolveWork1!: () => void;
    let resolveWork2!: () => void;
    let resolveLost!: (v: unknown) => void;
    const workPromises = [
      new Promise<void>((r) => {
        resolveWork1 = r;
      }),
      new Promise<void>((r) => {
        resolveWork2 = r;
      }),
    ];
    let submitCount = 0;

    const rbuf = {
      destroy: vi.fn(),
      mapAsync: vi.fn(async () => {}),
      getMappedRange: vi.fn(() => {
        const arr = new BigUint64Array([1_000_000n, 5_000_000n]);
        return arr.buffer;
      }),
      unmap: vi.fn(),
    };
    const qbuf = { destroy: vi.fn() };
    const qset = { destroy: vi.fn() };
    const createdTextures: { destroy: ReturnType<typeof vi.fn> }[] = [];
    const copyBufferCalls: unknown[][] = [];

    const fakeDevice = {
      limits: { maxTextureDimension2D: 4096 },
      features: new Set(["timestamp-query"]),
      lost: new Promise((r) => {
        resolveLost = r;
      }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      createShaderModule: vi.fn(() => ({})),
      createSampler: vi.fn(() => ({})),
      createRenderPipeline: vi.fn(() => ({
        getBindGroupLayout: vi.fn(() => ({})),
      })),
      createQuerySet: vi.fn(() => qset),
      createBuffer: vi.fn((desc: { usage: number }) => (desc.usage & 1 ? rbuf : qbuf)),
      createTexture: vi.fn(() => {
        const t = { destroy: vi.fn(), createView: vi.fn(() => ({})) };
        createdTextures.push(t);
        return t;
      }),
      createBindGroup: vi.fn(() => ({})),
      createCommandEncoder: vi.fn(() => ({
        beginComputePass: vi.fn(() => ({ end: vi.fn() })),
        resolveQuerySet: vi.fn(),
        copyBufferToBuffer: vi.fn((...args: unknown[]) => copyBufferCalls.push(args)),
        beginRenderPass: vi.fn(() => ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          draw: vi.fn(),
          end: vi.fn(),
        })),
        finish: vi.fn(() => ({})),
      })),
      queue: {
        copyExternalImageToTexture: vi.fn(),
        submit: vi.fn(),
        onSubmittedWorkDone: vi.fn(() => workPromises[submitCount++] ?? Promise.resolve()),
      },
    };

    vi.stubGlobal("navigator", {
      gpu: {
        getPreferredCanvasFormat: () => "bgra8unorm",
        requestAdapter: vi.fn(async () => ({
          features: new Set(["timestamp-query"]),
          requestDevice: vi.fn(async () => fakeDevice),
        })),
      },
    });

    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const webgpuCtx = {
      configure: vi.fn(),
      unconfigure: vi.fn(),
      getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})) })),
    };
    const canvas = {
      width: 0,
      height: 0,
      parentElement: { getBoundingClientRect: () => ({ width: 1920, height: 1080 }) },
      getContext: vi.fn((kind: string) => (kind === "webgpu" ? webgpuCtx : null)),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLCanvasElement;

    const enh = await startEnhancer(video, canvas, "a");
    // Frame 1 was submitted on startup; its onSubmittedWorkDone has NOT resolved yet.
    expect(copyBufferCalls.length).toBe(1);

    // Trigger Frame 2 while Frame 1 is still in flight on the GPU queue (inflight = 1 < MAX_INFLIGHT = 2).
    video.stepFrame(10.04);
    // Frame 2 must NOT write to qbuf/rbuf while Frame 1's timestamp query readback is pending.
    expect(copyBufferCalls.length).toBe(1);

    // Trigger an ABR resolution change while Frame 1 and Frame 2 are STILL in flight (inflight === 2);
    // old input texture and pipeline output textures must be retired and destroyed only after in-flight work finishes.
    const firstInputTex = createdTextures[0];
    const firstPipeOut = createdPipeOutputs[0];
    const firstChainHidden = hiddenPassTextures.filter((t) => typeof t.destroy === "function");
    expect(firstChainHidden.length).toBeGreaterThan(0);
    Object.assign(video, { videoWidth: 1920, videoHeight: 1080 });
    video.dispatchEvent({ type: "resize" });
    expect(firstInputTex.destroy).not.toHaveBeenCalled();
    expect(firstPipeOut.destroy).not.toHaveBeenCalled();

    // Resolve Frame 1 and Frame 2 GPU work; retired textures are now flushed and destroyed.
    resolveWork1();
    resolveWork2();
    await new Promise((r) => setTimeout(r, 10));
    expect(rbuf.mapAsync).toHaveBeenCalledTimes(1);
    expect(firstInputTex.destroy).toHaveBeenCalled();
    expect(firstPipeOut.destroy).toHaveBeenCalled();
    // Textures the passes made for themselves are freed with the chain, not left for GC.
    for (const t of firstChainHidden) expect(t.destroy).toHaveBeenCalled();

    enh.stop();
    expect(qset.destroy).toHaveBeenCalled();
    expect(qbuf.destroy).toHaveBeenCalled();
    resolveLost({});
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
      const enh = await startEnhancer(video, canvas, "a");
      await pausesWhilePopped(video, () => canvas.gl.drawArrays.mock.calls.length, enh.stop);
    });

    it("does no work on WebGPU, and shows the current frame when it is back", async () => {
      vi.stubGlobal("GPUTextureUsage", { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 });
      let lose!: (v: unknown) => void;
      const texture = () => ({ destroy: vi.fn(), createView: vi.fn(() => ({})) });
      const submit = vi.fn();
      const device = {
        limits: { maxTextureDimension2D: 4096 },
        features: new Set<string>(),
        lost: new Promise((r) => (lose = r)),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        createShaderModule: vi.fn(() => ({})),
        createSampler: vi.fn(() => ({})),
        createRenderPipeline: vi.fn(() => ({ getBindGroupLayout: vi.fn(() => ({})) })),
        createTexture: vi.fn(texture),
        createBindGroup: vi.fn(() => ({})),
        createCommandEncoder: vi.fn(() => ({
          beginRenderPass: vi.fn(() => ({ setPipeline: vi.fn(), setBindGroup: vi.fn(), draw: vi.fn(), end: vi.fn() })),
          finish: vi.fn(() => ({})),
        })),
        queue: { copyExternalImageToTexture: vi.fn(), submit, onSubmittedWorkDone: vi.fn(() => Promise.resolve()) },
      };
      vi.stubGlobal("navigator", {
        gpu: { getPreferredCanvasFormat: () => "bgra8unorm", requestAdapter: vi.fn(async () => ({ features: new Set(), requestDevice: vi.fn(async () => device) })) },
      });
      const context = { configure: vi.fn(), unconfigure: vi.fn(), getCurrentTexture: vi.fn(texture) };
      const canvas = {
        width: 0,
        height: 0,
        parentElement: { getBoundingClientRect: () => ({ width: 1920, height: 1080 }) },
        getContext: vi.fn((kind: string) => (kind === "webgpu" ? context : null)),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      } as unknown as HTMLCanvasElement;
      const video = makeFakeVideo();
      const enh = await startEnhancer(video, canvas, "a");
      expect(enh.stats().backend).toBe("webgpu");
      await pausesWhilePopped(video, () => submit.mock.calls.length, enh.stop);
      lose({});
    });
  });

  it("cleans up shaders and rejects gracefully if WebGL2 createProgram or createTexture returns null", async () => {
    const video = makeFakeVideo({ readyState: 4, width: 1280, height: 720 });
    const canvas = makeWebGL2Canvas();
    canvas.gl.createProgram = vi.fn(() => null as unknown as WebGLProgram);

    await expect(startEnhancer(video, canvas, "a")).rejects.toThrow(/Failed to allocate WebGL2 program/i);
    expect(canvas.gl.deleteShader).toHaveBeenCalledTimes(2);

    const canvas2 = makeWebGL2Canvas();
    canvas2.gl.createTexture = vi.fn(() => null as unknown as WebGLTexture);
    await expect(startEnhancer(video, canvas2, "a")).rejects.toThrow(/Failed to allocate WebGL2 resources/i);
    expect(canvas2.gl.deleteVertexArray).toHaveBeenCalledTimes(1);
    expect(canvas2.gl.deleteProgram).toHaveBeenCalledTimes(1);
  });
});

describe("upscale decision per profile", () => {
  const p1080 = { width: 1920, height: 1080 };
  const p720 = { width: 1280, height: 720 };
  const qhd = { width: 2560, height: 1440 };
  const uhd = { width: 3840, height: 2160 };

  it("adaptive doubles only sub-900p sources on a clearly bigger screen", () => {
    expect(shouldDouble(p720, p1080, "adaptive")).toBe(true);
    expect(shouldDouble(p1080, uhd, "adaptive")).toBe(false);
    expect(shouldDouble(p1080, qhd, "adaptive")).toBe(false);
  });

  it("locked doubles any source smaller than the screen, 1080p on 1440p/4K included", () => {
    expect(shouldDouble(p1080, uhd, "locked")).toBe(true);
    expect(shouldDouble(p1080, qhd, "locked")).toBe(true);
    expect(shouldDouble(p720, p1080, "locked")).toBe(true);
    // Same size (or nearly): nothing to upscale into, restore at native size.
    expect(shouldDouble(p1080, p1080, "locked")).toBe(false);
    expect(shouldDouble(p1080, { width: 2000, height: 1125 }, "locked")).toBe(false);
  });
});

describe("adaptive ladder (Ease off when the PC is busy)", () => {
  it("steps back up one rung at a time toward the chosen mode, never past it", () => {
    expect(stepToward("aa", "clarity")).toBe("a");
    expect(stepToward("aa", "a")).toBe("aa");
    expect(stepToward("b", "clarity")).toBe("b");
    expect(stepToward("a", "a")).toBeNull();
    expect(stepToward("clarity", "clarity")).toBeNull();
    expect(stepToward("off", "clarity")).toBeNull();
  });
});
