/// <reference types="@webgpu/types" />
/**
 * Picture enhancement with Anime4K (https://github.com/bloc97/Anime4K), through its WebGPU
 * port, with an automatic WebGL2 Contrast-Adaptive Sharpening (CAS) fallback when WebGPU is
 * unavailable and graceful fallback to native <video> playback on context loss or CORS errors.
 *
 * Built to stay inside the frame budget:
 * - fast "M" networks by default (the library presets use the ~3× heavier "VL" ones);
 * - upscale only when the screen is meaningfully bigger than the video, otherwise restore only;
 * - never queue work: if the GPU is still busy when a frame arrives, that frame is skipped
 *   instead of building a backlog (which is what makes playback lag);
 * - a governor measures real GPU time per frame and steps down a tier if it can't keep up;
 * - the chain is rebuilt for the new size on fullscreen/resize AND on adaptive stream resolution
 *   changes (HLS/DASH level switches), and idles while hidden.
 */

export type EnhanceMode = "off" | "clarity" | "a" | "b" | "c" | "aa";

/**
 * How the upscaler treats the user's choice ("Ease off when the PC is busy" in the Picture panel).
 * - "adaptive": the picture follows the GPU both ways. It starts conservative (2× only for
 *   sub-900p sources), steps down a tier when the GPU falls behind, and steps back up when it
 *   has headroom: first back to the chosen mode, then adding 2× upscaling for sharper sources
 *   on a bigger screen. Never above the chosen mode.
 * - "locked": the chosen mode stays on, sources are doubled whenever the screen is bigger than
 *   the frame, and a GPU that falls behind is reported, never overridden.
 */
export type EnhanceProfile = "adaptive" | "locked";

export const ENHANCE_MODES: { id: EnhanceMode; name: string; hint: string; heavy?: boolean }[] = [
  { id: "off", name: "Off", hint: "The original picture" },
  { id: "clarity", name: "Sharpen", hint: "Crisper lines. Light, and good for films and series" },
  { id: "a", name: "Anime", hint: "Cleans up the picture and enlarges it. Best for most anime" },
  { id: "b", name: "Anime, gentle", hint: "Softer, for blurry or heavily compressed video" },
  { id: "c", name: "Anime, low resolution", hint: "Puts everything into enlarging 480p and 720p" },
  { id: "aa", name: "Anime, best quality", hint: "The finest version. Needs a strong graphics card", heavy: true },
];

/** One rung up from `current` on the way back to `chosen` (the reverse of FALLBACK). */
export function stepToward(chosen: EnhanceMode, current: EnhanceMode): Exclude<EnhanceMode, "off"> | null {
  if (chosen === "off" || chosen === current) return null;
  const ladder: EnhanceMode[] = [chosen];
  while (ladder[ladder.length - 1] !== "off") ladder.push(FALLBACK[ladder[ladder.length - 1] as Exclude<EnhanceMode, "off">]);
  const i = ladder.indexOf(current);
  // Everything above "off" on the ladder is a real mode.
  return i > 0 ? (ladder[i - 1] as Exclude<EnhanceMode, "off">) : null;
}

/** What the governor steps down to when a mode can't keep up. */
const FALLBACK: Record<Exclude<EnhanceMode, "off">, EnhanceMode> = {
  aa: "a",
  a: "clarity",
  b: "clarity",
  c: "clarity",
  clarity: "off",
};

export const webgpuAvailable = () => typeof navigator !== "undefined" && "gpu" in navigator;

let webgl2Cached: boolean | null = null;

/** Forget the WebGL2 probe result (unit tests swap the DOM between cases). */
export function resetWebgl2Probe(): void {
  webgl2Cached = null;
}

/**
 * Probed once per session. The Picture sheet asks on every render (~4×/s); creating a context each
 * time hit Chromium's 16-context cap and evicted the canvases actually in use.
 */
export const webgl2Available = () => {
  if (webgl2Cached !== null) return webgl2Cached;
  if (typeof document === "undefined") return false;
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl2");
    webgl2Cached = !!gl;
    try {
      // Hand the probe's context back now rather than waiting for GC.
      gl?.getExtension?.("WEBGL_lose_context")?.loseContext();
    } catch {
      /* releasing is best-effort; the answer stands */
    }
  } catch {
    webgl2Cached = false;
  }
  return webgl2Cached;
};

/** Why this video or this PC can't do it, in words that finish "Not possible here: …". Any other error is a fault, not an answer. */
export class NotPossibleHere extends Error {}

/** Popped out, the film plays in its own small window from the <video>: nobody sees the canvas. */
const poppedOut = (video: HTMLVideoElement) => !!document.pictureInPictureElement && document.pictureInPictureElement === video;

export const upscalerAvailable = () => webgpuAvailable() || webgl2Available();

type Lib = typeof import("anime4k-webgpu");
let lib: Promise<Lib> | null = null;
/** The shaders are ~3.5 MB, so they load the first time enhancement is turned on. */
const loadLib = () =>
  (lib ??= import("anime4k-webgpu").catch((err) => {
    lib = null;
    throw err;
  }));

/** One GPU device for the whole session: creating a device is slow and leaks if repeated. */
let devicePromise: Promise<GPUDevice> | null = null;
function getDevice(): Promise<GPUDevice> {
  if (!webgpuAvailable()) return Promise.reject(new Error("No WebGPU support"));
  devicePromise ??= navigator.gpu
    .requestAdapter({ powerPreference: "high-performance" })
    .then((a) => {
      if (!a) throw new Error("No WebGPU adapter");
      // Timestamp queries give true per-frame GPU time for the governor (when the GPU has them).
      return a.requestDevice({
        requiredFeatures: a.features.has("timestamp-query") ? ["timestamp-query"] : [],
      });
    });
  devicePromise
    .then((d) =>
      d.lost.then(() => {
        devicePromise = null;
      }),
    )
    .catch(() => {
      devicePromise = null;
    });
  return devicePromise;
}

const VERT = /* wgsl */ `
struct Out { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vs(@builtin(vertex_index) i: u32) -> Out {
  var p = array<vec2f, 3>(vec2f(-1.0, -3.0), vec2f(-1.0, 1.0), vec2f(3.0, 1.0));
  var o: Out;
  o.pos = vec4f(p[i], 0.0, 1.0);
  o.uv = vec2f((p[i].x + 1.0) * 0.5, 1.0 - (p[i].y + 1.0) * 0.5);
  return o;
}`;
const FRAG = /* wgsl */ `
@group(0) @binding(0) var samp: sampler;
@group(0) @binding(1) var tex: texture_2d<f32>;
@fragment fn fs(@location(0) uv: vec2f) -> @location(0) vec4f {
  return vec4f(textureSample(tex, samp, uv).rgb, 1.0);
}`;

const GL2_VERT = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 p = vec2((gl_VertexID == 2) ? 3.0 : -1.0, (gl_VertexID == 0) ? -3.0 : 1.0);
  gl_Position = vec4(p, 0.0, 1.0);
  vUv = vec2((p.x + 1.0) * 0.5, 1.0 - (p.y + 1.0) * 0.5);
}`;

/** Contrast-Adaptive Sharpening (CAS) fragment shader for WebGL2 fallback. */
const GL2_FRAG = `#version 300 es
precision mediump float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexel;
uniform float uSharpness;
out vec4 fragColor;
void main() {
  vec3 e = texture(uTex, vUv).rgb;
  if (uSharpness <= 0.01) {
    fragColor = vec4(e, 1.0);
    return;
  }
  vec3 b = texture(uTex, vUv + vec2(0.0, -uTexel.y)).rgb;
  vec3 d = texture(uTex, vUv + vec2(-uTexel.x, 0.0)).rgb;
  vec3 f = texture(uTex, vUv + vec2(uTexel.x, 0.0)).rgb;
  vec3 h = texture(uTex, vUv + vec2(0.0, uTexel.y)).rgb;
  vec3 mn = min(min(min(d, e), min(f, b)), h);
  vec3 mx = max(max(max(d, e), max(f, b)), h);
  vec3 amp = clamp(min(mn, 2.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0);
  amp = sqrt(amp);
  vec3 w = -amp * (0.125 + 0.075 * uSharpness);
  vec3 outCol = clamp((b * w + d * w + f * w + h * w + e) / (1.0 + 4.0 * w), 0.0, 1.0);
  fragColor = vec4(outCol, 1.0);
}`;

export interface EnhancerStats {
  mode: EnhanceMode;
  /** Average GPU time per processed frame. */
  gpuMs: number;
  /** Frames skipped because the GPU was still busy. */
  skipped: number;
  /** "restore" | "restore + 2× upscale" … for the UI. */
  chain: string;
  /** Active graphics pipeline backend. */
  backend?: "webgpu" | "webgl2";
  /** The profile the chain was built for. */
  profile?: EnhanceProfile;
  /** Locked profile only: the last governor window fell behind (the mode was kept anyway). */
  strained?: boolean;
  /** Adaptive only: 2× upscaling was added because the GPU had headroom. */
  boosted?: boolean;
  /** The picture is being doubled, not only cleaned up. */
  enlarges?: boolean;
  /** The picture is shown larger than the video is, so doubling it would add something. */
  hasRoom?: boolean;
}

export interface Enhancer {
  stop(): void;
  stats(): EnhancerStats;
}

export interface EnhancerOptions {
  /** Optional AbortSignal to cancel enhancer initialization cleanly before startup finishes. */
  signal?: AbortSignal;
  /** "adaptive" (default) may step the mode down; "locked" keeps it and reports strain. */
  profile?: EnhanceProfile;
  /** Adaptive only: begin at this lighter mode and climb to the chosen one if there is headroom. */
  startAt?: Exclude<EnhanceMode, "off">;
  /** Called when the governor steps down (the new mode, possibly "off"). Adaptive only. */
  onDowngrade?: (to: EnhanceMode, why: string) => void;
  /** Adaptive only: the governor stepped up (back toward the chosen mode, or added 2× upscaling). */
  onUpgrade?: (to: EnhanceMode, why: string) => void;
  /** Locked only: the GPU fell behind (`behind` true, with why) or caught up again (false). */
  onStrain?: (behind: boolean, why: string) => void;
  /**
   * The GPU was lost, a shader failed, or the server doesn't let the picture be read. `why` finishes
   * the sentence "Not possible here: …". `passing`: it was the moment (the driver restarted, the PC
   * slept), not this video, so another try can work.
   */
  onFallback?: (why: string, passing?: boolean) => void;
}

type Pipe = import("anime4k-webgpu").Anime4KPipeline;

function destroyPipe(p: unknown) {
  if (!p || typeof p !== "object") return;
  const rec = p as Record<string, unknown>;
  try {
    if (typeof rec.getOutputTexture === "function") {
      (rec.getOutputTexture() as GPUTexture | undefined)?.destroy?.();
    }
  } catch {
    /* ignore */
  }
  try {
    (rec.outputTexture as GPUTexture | undefined)?.destroy?.();
  } catch {
    /* ignore */
  }
  if (Array.isArray(rec.textures)) {
    for (const t of rec.textures) {
      try {
        (t as GPUTexture | undefined)?.destroy?.();
      } catch {
        /* ignore */
      }
    }
  }
  try {
    (rec.strengthBuffer as GPUBuffer | undefined)?.destroy?.();
  } catch {
    /* ignore */
  }
  if (Array.isArray(rec.pipelines)) {
    for (const sub of rec.pipelines) destroyPipe(sub);
  }
}

/** GPU resources a chain's constructors created (see `trackingDevice`). */
type Owned = { textures: GPUTexture[]; buffers: GPUBuffer[] };

/**
 * The device as the anime4k-webgpu constructors see it: every texture and buffer they create is
 * recorded, so a rebuild can free all of them. Some passes (ClampHighlights' two full-size stats
 * textures) keep theirs only inside bind groups, out of `destroyPipe`'s reach: ~33 MB of VRAM per
 * 1080p rebuild waited for garbage collection.
 */
function trackingDevice(device: GPUDevice, owned: Owned): GPUDevice {
  return new Proxy(device, {
    get(target, prop) {
      if (prop === "createTexture") {
        return (d: GPUTextureDescriptor) => {
          const t = target.createTexture(d);
          owned.textures.push(t);
          return t;
        };
      }
      if (prop === "createBuffer") {
        return (d: GPUBufferDescriptor) => {
          const b = target.createBuffer(d);
          owned.buffers.push(b);
          return b;
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

function destroyChain(pipes: Pipe[]) {
  for (const p of pipes) destroyPipe(p);
  const owned = (pipes as Pipe[] & { owned?: Owned }).owned;
  if (owned) {
    for (const t of owned.textures) {
      try {
        t.destroy();
      } catch {
        /* already destroyed or device lost */
      }
    }
    for (const b of owned.buffers) {
      try {
        b.destroy();
      } catch {
        /* already destroyed or device lost */
      }
    }
    owned.textures.length = 0;
    owned.buffers.length = 0;
  }
}

/**
 * Wait until `video` has decoded at least one frame with non-zero dimensions (`videoWidth > 0`
 * and `videoHeight > 0`), cleaning up all temporary listeners immediately if `signal` aborts.
 */
function hasDecodedFrame(video: HTMLVideoElement): boolean {
  return video.readyState >= 2 && !video.seeking && video.videoWidth > 0 && video.videoHeight > 0;
}

function waitForVideoReady(video: HTMLVideoElement, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  if (hasDecodedFrame(video)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const check = () => {
      if (hasDecodedFrame(video)) {
        cleanup();
        resolve();
      }
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    const cleanup = () => {
      video.removeEventListener("loadeddata", check);
      video.removeEventListener("loadedmetadata", check);
      video.removeEventListener("canplay", check);
      video.removeEventListener("resize", check);
      video.removeEventListener("seeked", check);
      signal?.removeEventListener("abort", onAbort);
    };
    video.addEventListener("loadeddata", check);
    video.addEventListener("loadedmetadata", check);
    video.addEventListener("canplay", check);
    video.addEventListener("resize", check);
    video.addEventListener("seeked", check);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Resolve on the next presented frame, or after `ms` (a paused video presents none). */
function nextFrameOrTimeout(video: HTMLVideoElement, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    let rv = 0;
    const t = window.setTimeout(() => {
      if (rv && typeof video.cancelVideoFrameCallback === "function") video.cancelVideoFrameCallback(rv);
      resolve();
    }, ms);
    if (typeof video.requestVideoFrameCallback === "function") {
      rv = video.requestVideoFrameCallback(() => {
        window.clearTimeout(t);
        resolve();
      });
    }
  });
}

/**
 * The first upload of a frame to the GPU, tried a few times. Right after a seek or a source swap
 * the element can briefly have no decoded frame (readyState below 2) and the upload throws a
 * plain error. That is not a sign the stream can't be processed, and treating it as one sent
 * local files permanently to the native picture. Only a security (CORS) error is final at once.
 */
async function firstFrameUpload(video: HTMLVideoElement, upload: () => void, signal?: AbortSignal): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) {
      await Promise.race([waitForVideoReady(video, signal), new Promise<void>((r) => window.setTimeout(r, 3000))]);
      await nextFrameOrTimeout(video, 250);
    }
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    try {
      upload();
      return;
    } catch (err) {
      if (isSecurityOrCorsError(err)) throw err;
      lastErr = err;
    }
  }
  throw lastErr;
}

function isSecurityOrCorsError(err: unknown): boolean {
  if (!err) return false;
  if (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "SecurityError") {
    return true;
  }
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /security|tainted|cross-origin|cors/i.test(msg);
}

/**
 * Compute target canvas pixel dimensions that preserve the video's exact aspect ratio (`w / h`)
 * while fitting inside `canvas.parentElement` at devicePixelRatio and staying within `maxDim`.
 */
function computeTargetSize(canvas: HTMLCanvasElement, w: number, h: number, maxDim: number): { width: number; height: number } {
  const box = canvas.parentElement?.getBoundingClientRect();
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  const boxW = box && box.width > 0 ? box.width : w;
  const boxH = box && box.height > 0 ? box.height : h;
  const fitScale = Math.min(boxW / w, boxH / h) * dpr;
  const maxScale = maxDim / Math.max(w, h, 1);
  const scale = Math.min(maxScale, Math.max(1, fitScale));
  return {
    width: Math.max(1, Math.min(maxDim, Math.round(w * scale))),
    height: Math.max(1, Math.min(maxDim, Math.round(h * scale))),
  };
}

/**
 * Build the chain for a mode. Adaptive: the 2× network only runs for sub-900p sources on a
 * screen at least 1.25× bigger, since doubling a 1080p frame is the single most expensive step.
 * Locked: the user asked for the sharpest picture, so any source is doubled when the screen is
 * at least 1.1× bigger (1080p on a 1440p or 4K display included).
 */
/** Whether the 2× network runs, given the frame, the on-screen size and the profile. */
export function shouldDouble(
  native: { width: number; height: number },
  target: { width: number; height: number },
  profile: EnhanceProfile,
): boolean {
  if (profile === "locked") return target.width > native.width * 1.1 && target.height > native.height * 1.1;
  return native.height < 900 && target.width > native.width * 1.25 && target.height > native.height * 1.25;
}

function buildChain(
  A: Lib,
  realDevice: GPUDevice,
  input: GPUTexture,
  mode: Exclude<EnhanceMode, "off">,
  native: { width: number; height: number },
  target: { width: number; height: number },
  upscale?: boolean,
) {
  const maxDim = realDevice.limits?.maxTextureDimension2D ?? 4096;
  const owned: Owned = { textures: [], buffers: [] };
  const device = trackingDevice(realDevice, owned);
  const canDouble = native.width * 2 <= maxDim && native.height * 2 <= maxDim;
  const needsUp = canDouble && (upscale ?? shouldDouble(native, target, "adaptive"));
  // The resources travel with the chain: every path that frees a chain calls destroyChain(pipes).
  const pipes: Pipe[] = Object.assign([] as Pipe[], { owned });
  const add = (p: Pipe) => (pipes.push(p), p.getOutputTexture());
  let tex = input;
  if (mode === "clarity") {
    add(new A.DoG({ device, inputTexture: tex }));
    return { pipes, chain: "line sharpening" };
  }
  if (mode === "aa") {
    tex = add(new A.ClampHighlights({ device, inputTexture: tex }));
    tex = add(new A.CNNVL({ device, inputTexture: tex }));
    if (needsUp) add(new A.CNNx2VL({ device, inputTexture: tex }));
    return { pipes, chain: needsUp ? "HQ restore + 2× upscale" : "HQ restore" };
  }
  if (mode === "c") {
    // Low-res sources: the upscale network does the work; a restore pass first would be wasted.
    if (needsUp) {
      add(new A.CNNx2M({ device, inputTexture: tex }));
      return { pipes, chain: "2× upscale" };
    }
    add(new A.CNNM({ device, inputTexture: tex }));
    return { pipes, chain: "restore" };
  }
  tex = add(mode === "b" ? new A.CNNSoftM({ device, inputTexture: tex }) : new A.CNNM({ device, inputTexture: tex }));
  if (needsUp) add(new A.CNNx2M({ device, inputTexture: tex }));
  return {
    pipes,
    chain: needsUp ? `${mode === "b" ? "soft restore" : "restore"} + 2× upscale` : mode === "b" ? "soft restore" : "restore",
  };
}

/** Schedule the next video frame callback with a requestAnimationFrame fallback. */
function scheduleFrame(video: HTMLVideoElement, cb: VideoFrameRequestCallback): { id: number; rvfc: boolean } {
  if (typeof video.requestVideoFrameCallback === "function") {
    return { id: video.requestVideoFrameCallback(cb), rvfc: true };
  }
  const id = window.requestAnimationFrame((now) =>
    cb(now, {
      mediaTime: video.currentTime,
      presentedFrames: 0,
      expectedDisplayTime: now + 16.67,
      width: video.videoWidth,
      height: video.videoHeight,
      presentationTime: now,
    }),
  );
  return { id, rvfc: false };
}

function cancelFrame(video: HTMLVideoElement, token: { id: number; rvfc: boolean } | null) {
  if (!token || !token.id) return;
  if (token.rvfc && typeof video.cancelVideoFrameCallback === "function") {
    video.cancelVideoFrameCallback(token.id);
  } else {
    window.cancelAnimationFrame(token.id);
  }
}

/**
 * WebGL2 CAS fallback pipeline when WebGPU is unavailable on the user's GPU/driver.
 * Supports adaptive resolution sync, WebGL context loss detection, and CORS protection.
 */
/**
 * Size a canvas, only if it really changes: assigning even the same size wipes it, and the video
 * underneath is hidden while the enhancer runs, so a wiped canvas is a black picture.
 */
function resizeCanvas(canvas: HTMLCanvasElement, width: number, height: number) {
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
}

async function startWebGL2Enhancer(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  startMode: Exclude<EnhanceMode, "off">,
  opts: EnhancerOptions,
): Promise<Enhancer> {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    powerPreference: "high-performance",
  });
  if (!gl || gl.isContextLost()) throw new NotPossibleHere("this PC's graphics driver doesn't support it");

  const compile = (type: number, src: string) => {
    const sh = gl.createShader(type);
    if (!sh) throw new Error("Failed to allocate WebGL2 shader");
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const info = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error(`WebGL2 shader compile error: ${info}`);
    }
    return sh;
  };

  const vs = compile(gl.VERTEX_SHADER, GL2_VERT);
  let fs: WebGLShader;
  try {
    fs = compile(gl.FRAGMENT_SHADER, GL2_FRAG);
  } catch (err) {
    gl.deleteShader(vs);
    throw err;
  }
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error("Failed to allocate WebGL2 program");
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`WebGL2 program link error: ${info}`);
  }

  const vao = gl.createVertexArray();
  const tex = gl.createTexture();
  if (!vao || !tex || gl.isContextLost()) {
    if (tex) gl.deleteTexture(tex);
    if (vao) gl.deleteVertexArray(vao);
    gl.deleteProgram(prog);
    throw new Error("Failed to allocate WebGL2 resources (context lost)");
  }
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  const uTex = gl.getUniformLocation(prog, "uTex");
  const uTexel = gl.getUniformLocation(prog, "uTexel");
  const uSharpness = gl.getUniformLocation(prog, "uSharpness");
  const maxDim = (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) || 4096;

  const mode = startMode;
  let w = 0;
  let h = 0;
  let running = true;
  let frameToken: { id: number; rvfc: boolean } | null = null;
  let consecutiveErrors = 0;
  let gpuEma = 0;
  /** The size changed while there was no frame to paint: rebuild with the next one. */
  let stale = false;

  const sharpnessFor = (m: Exclude<EnhanceMode, "off">) =>
    m === "aa" ? 1.0 : m === "a" ? 0.8 : m === "c" ? 0.7 : m === "b" ? 0.5 : 0.6;

  const setup = (): boolean => {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return false;
    // A frame larger than the GPU's biggest texture can't be uploaded at all (texImage2D throws):
    // report "can't enhance" and let the caller fall back to the native picture.
    if (vw > maxDim || vh > maxDim) return false;
    w = vw;
    h = vh;
    const target = computeTargetSize(canvas, w, h, maxDim);
    resizeCanvas(canvas, target.width, target.height);
    gl.viewport(0, 0, canvas.width, canvas.height);
    return true;
  };

  if (!setup()) {
    gl.deleteTexture(tex);
    gl.deleteVertexArray(vao);
    gl.deleteProgram(prog);
    throw new Error("Video frame dimensions unavailable");
  }

  // Test initial texture upload so CORS-tainted streams fail fast before hiding <video>.
  try {
    await firstFrameUpload(
      video,
      () => {
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      },
      opts.signal,
    );
  } catch (err) {
    gl.deleteTexture(tex);
    gl.deleteVertexArray(vao);
    gl.deleteProgram(prog);
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    console.warn("[enhance] first frame upload failed (WebGL2)", err);
    throw new NotPossibleHere(
      isSecurityOrCorsError(err)
        ? "this server doesn't let apps read its picture"
        : "this video can't be read by the graphics chip",
      { cause: err },
    );
  }

  const triggerFallback = (why: string, passing = false) => {
    if (!running) return;
    stop();
    opts.onFallback?.(why, passing);
  };

  const process = () => {
    if (!running || gl.isContextLost()) return;
    if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    if (stale || video.videoWidth !== w || video.videoHeight !== h) {
      stale = false;
      if (!setup()) return triggerFallback("this video is too large for the graphics chip");
    }
    const t0 = performance.now();
    try {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      consecutiveErrors = 0;
    } catch (err) {
      if (isSecurityOrCorsError(err)) {
        triggerFallback("this server doesn't let apps read its picture");
        return;
      }
      if (++consecutiveErrors >= 8 && !video.seeking && !video.paused) {
        triggerFallback("the picture couldn't be read", true);
      }
      return;
    }

    gl.useProgram(prog);
    gl.bindVertexArray(vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(uTex, 0);
    gl.uniform2f(uTexel, 1 / w, 1 / h);
    gl.uniform1f(uSharpness, sharpnessFor(mode));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const ms = performance.now() - t0;
    gpuEma = gpuEma ? gpuEma * 0.85 + ms * 0.15 : ms;
  };

  const resized = () => {
    if (!running) return;
    stale = true;
    process();
  };

  const frame: VideoFrameRequestCallback = () => {
    if (!running) return;
    if (!document.hidden && !poppedOut(video)) process();
    if (running) frameToken = scheduleFrame(video, frame);
  };

  process();
  if (running) frameToken = scheduleFrame(video, frame);

  let resizeTimer = 0;
  const ro = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(resized, 200);
  });
  if (canvas.parentElement) ro.observe(canvas.parentElement);
  const onSeeked = () => {
    if (running) process();
  };
  const onContextLost = (e: Event) => {
    e.preventDefault();
    triggerFallback("the graphics driver restarted", true);
  };

  video.addEventListener("resize", resized);
  video.addEventListener("seeked", onSeeked);
  video.addEventListener("leavepictureinpicture", onSeeked);
  canvas.addEventListener("webglcontextlost", onContextLost);

  const stop = () => {
    if (!running) return;
    running = false;
    cancelFrame(video, frameToken);
    frameToken = null;
    video.removeEventListener("resize", resized);
    video.removeEventListener("seeked", onSeeked);
    video.removeEventListener("leavepictureinpicture", onSeeked);
    canvas.removeEventListener("webglcontextlost", onContextLost);
    ro.disconnect();
    clearTimeout(resizeTimer);
    try {
      if (!gl.isContextLost()) {
        gl.deleteTexture(tex);
        gl.deleteVertexArray(vao);
        gl.deleteProgram(prog);
      }
    } catch {
      /* ignore teardown errors */
    }
    canvas.width = 0;
    canvas.height = 0;
  };

  return {
    stop,
    stats: () => ({
      mode,
      gpuMs: Math.round(gpuEma * 10) / 10,
      skipped: 0,
      chain: "CAS sharpen (WebGL2)",
      backend: "webgl2",
    }),
  };
}

/**
 * Start enhancing `video` into `canvas`. Resolves once the first frame is set up; falls back to
 * WebGL2 CAS when WebGPU is unavailable, or throws when neither GPU pipeline can read the stream.
 */
export async function startEnhancer(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  startMode: Exclude<EnhanceMode, "off">,
  opts: EnhancerOptions = {},
): Promise<Enhancer> {
  if (!upscalerAvailable()) {
    throw new NotPossibleHere("this PC's graphics driver doesn't support it");
  }

  // Ensure anonymous CORS mode is configured before any frame texture bind when no media has loaded yet.
  if (!video.crossOrigin && !video.currentSrc && !video.src) {
    video.crossOrigin = "anonymous";
  }

  await waitForVideoReady(video, opts.signal);
  if (opts.signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const profile: EnhanceProfile = opts.profile ?? "adaptive";
  /** Locked profile: whether the last governor window fell behind. */
  let strained = false;

  // Try WebGPU first; if WebGPU adapter/device acquisition fails, fall back cleanly to WebGL2 BEFORE
  // calling canvas.getContext("webgpu") (since a canvas element locks to its first context type).
  let A: Lib | null = null;
  let device: GPUDevice | null = null;
  if (webgpuAvailable()) {
    try {
      [A, device] = await Promise.all([loadLib(), getDevice()]);
    } catch {
      A = null;
      device = null;
    }
  }
  if (opts.signal?.aborted) throw new DOMException("Aborted", "AbortError");

  if (!A || !device) {
    return startWebGL2Enhancer(video, canvas, startMode, opts);
  }

  const ctx = canvas.getContext("webgpu");
  if (!ctx) throw new Error("WebGPU canvas unavailable");
  const format = navigator.gpu.getPreferredCanvasFormat();
  ctx.configure({ device, format, alphaMode: "opaque" });

  const render = device.createRenderPipeline({
    layout: "auto",
    vertex: { module: device.createShaderModule({ code: VERT }), entryPoint: "vs" },
    fragment: { module: device.createShaderModule({ code: FRAG }), entryPoint: "fs", targets: [{ format }] },
    primitive: { topology: "triangle-list" },
  });
  const sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });

  // GPU timing: an empty compute pass stamps the start, another the end, around the chain.
  const timing = device.features.has("timestamp-query");
  const qset = timing ? device.createQuerySet({ type: "timestamp", count: 2 }) : null;
  const qbuf = timing ? device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null;
  let rbuf = timing ? device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) : null;
  let reading = false;

  let mode: Exclude<EnhanceMode, "off"> = profile === "adaptive" && opts.startAt ? opts.startAt : startMode;
  let graceUntil = 0;
  let lastStep = 0;
  /** Adaptive: 2× upscaling earned by GPU headroom beyond the conservative sub-900p rule. */
  let boost = false;
  /** Adaptive: a boost that then fell behind isn't tried again for this stream (no flapping). */
  let boostFailed = false;
  /** Adaptive: consecutive governor windows with clear headroom. */
  let roomyWindows = 0;
  /** Adaptive: the last step up and when it happened, so one that fails soon after is not retried. */
  let lastUp: { to: EnhanceMode; at: number } | null = null;
  /** Adaptive: a mode that fell behind soon after a step up to it. The ladder doesn't climb to it again. */
  let ceiling: EnhanceMode | null = null;
  let input = null as GPUTexture | null;
  let pipes: Pipe[] = [];
  let bind: GPUBindGroup | null = null;
  let chain = "";
  let enlarges = false;
  let hasRoom = false;
  let w = 0;
  let h = 0;
  /** The video's own size at the last setup. `w`/`h` are clamped to the GPU limit, so they can't be compared against it. */
  let rawW = 0;
  let rawH = 0;
  let inflight = 0;
  /** Something about the chain changed while there was no frame to paint: rebuild with the next one. */
  let stale = false;
  const retired: { pipes: Pipe[]; input: GPUTexture | null }[] = [];
  const maxDim = device.limits?.maxTextureDimension2D ?? 4096;

  const releaseResources = (oldPipes: Pipe[], oldInput: GPUTexture | null) => {
    if (!oldPipes.length && !oldInput) return;
    if (inflight > 0) {
      retired.push({ pipes: oldPipes, input: oldInput });
      return;
    }
    destroyChain(oldPipes);
    try {
      oldInput?.destroy();
    } catch {
      /* ignore */
    }
  };

  const flushRetired = () => {
    if (inflight > 0 || !retired.length) return;
    while (retired.length) {
      const item = retired.pop()!;
      destroyChain(item.pipes);
      try {
        item.input?.destroy();
      } catch {
        /* ignore */
      }
    }
  };

  /** Size the canvas to the picture's on-screen size (contain-fit, device pixels) and build the chain. */
  const setup = (): boolean => {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return false;
    // New shaders compile on their first frames: judge the chain only after it settles.
    graceUntil = performance.now() + 2500;
    rawW = vw;
    rawH = vh;
    w = Math.min(vw, maxDim);
    h = Math.min(vh, maxDim);
    const target = computeTargetSize(canvas, w, h, maxDim);
    const oldPipes = pipes;
    const oldInput = input;
    pipes = [];
    input = device.createTexture({
      size: [w, h, 1],
      format: "rgba16float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const native = { width: w, height: h };
    const upscale =
      profile === "locked"
        ? shouldDouble(native, target, "locked")
        : shouldDouble(native, target, "adaptive") || (boost && shouldDouble(native, target, "locked"));
    const built = buildChain(A, device, input, mode as Exclude<EnhanceMode, "off">, native, target, upscale);
    if (!built.pipes.length) {
      // Nothing was built: the texture just created for it would otherwise leak until GC.
      releaseResources(oldPipes, oldInput);
      try {
        input.destroy();
      } catch {
        /* already gone with a lost device */
      }
      input = null;
      return false;
    }
    pipes = built.pipes;
    chain = built.chain;
    enlarges = pipes[pipes.length - 1].getOutputTexture().width > w;
    hasRoom = shouldDouble(native, target, "locked");
    releaseResources(oldPipes, oldInput);
    // Draw at the chain's output size when that's smaller than the screen area: the compositor
    // scales the canvas for free, while a full-screen 4K render pass costs a real GPU slice.
    const out = pipes[pipes.length - 1].getOutputTexture();
    const area = out.width < target.width ? out : target;
    resizeCanvas(canvas, area.width, area.height);
    bind = device.createBindGroup({
      layout: render.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: sampler },
        { binding: 1, resource: out.createView() },
      ],
    });
    return true;
  };

  if (!setup()) {
    qset?.destroy();
    qbuf?.destroy();
    rbuf?.destroy();
    try {
      ctx.unconfigure();
    } catch {
      /* ignore */
    }
    throw new Error("Video frame dimensions unavailable");
  }

  // A stream served without CORS can't be read by the GPU; say so instead of drawing black.
  try {
    await firstFrameUpload(
      video,
      () => device.queue.copyExternalImageToTexture({ source: video }, { texture: input! }, [w, h]),
      opts.signal,
    );
  } catch (err) {
    if (!(err instanceof DOMException && err.name === "AbortError")) {
      console.warn("[enhance] first frame upload failed (WebGPU)", err);
    }
    destroyChain(pipes);
    pipes = [];
    input?.destroy();
    qset?.destroy();
    qbuf?.destroy();
    rbuf?.destroy();
    try {
      ctx.unconfigure();
    } catch {
      /* ignore */
    }
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new NotPossibleHere(
      isSecurityOrCorsError(err)
        ? "this server doesn't let apps read its picture"
        : "this video can't be read by the graphics chip",
      { cause: err },
    );
  }

  let running = true;
  let frameToken: { id: number; rvfc: boolean } | null = null;
  /** Frames submitted but not yet finished. Two may overlap: the GPU runs them in order, and
   *  waiting for each to be confirmed before starting the next wastes a whole IPC round trip. */
  const MAX_INFLIGHT = 2;
  let skipped = 0;
  /** Frames skipped and processed over the current governor window. */
  let winSkips = 0;
  let winFrames = 0;
  let gpuEma = 0;
  let winStartMedia = 0;
  let frames = 0;
  /** Budget per frame from the video's own frame rate (falls back to 24 fps). */
  /** Wall-clock milliseconds available per frame (shrinks as playback speeds up). */
  let frameBudget = 1000 / 24;
  /** Media-time milliseconds between frames (the stream's own frame interval, whatever the speed). */
  let mediaFrame = 1000 / 24;
  let lastMediaTime = 0;
  let consecutiveErrors = 0;

  const triggerFallback = (why: string, passing = false) => {
    if (!running) return;
    stop();
    opts.onFallback?.(why, passing);
  };

  const process = () => {
    if (!running || !input || !bind) return;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (video.readyState < 2 || !vw || !vh) return;
    // Sync immediately when stream resolution changes mid-playback (e.g., HLS/DASH ABR switch).
    // Compared against the unclamped size: with a source wider than the GPU limit, comparing to
    // the clamped one was true on every frame and rebuilt the whole shader chain 60 times a second.
    if (stale || vw !== rawW || vh !== rawH) {
      stale = false;
      // Without a chain the canvas would sit over the hidden video with nothing on it.
      if (!setup()) return triggerFallback("it couldn't start again at this size", true);
    }
    try {
      device.queue.copyExternalImageToTexture({ source: video }, { texture: input! }, [w, h]);
      consecutiveErrors = 0;
    } catch (err) {
      if (isSecurityOrCorsError(err)) {
        triggerFallback("this server doesn't let apps read its picture");
        return;
      }
      if (++consecutiveErrors >= 8 && !video.seeking && !video.paused) {
        triggerFallback("the picture couldn't be read", true);
      }
      return; // a transient frame that can't be read (mid-seek) is skipped
    }

    let enc: GPUCommandEncoder;
    try {
      enc = device.createCommandEncoder();
      const stamp = !!(qset && rbuf && !reading);
      if (stamp) enc.beginComputePass({ timestampWrites: { querySet: qset!, beginningOfPassWriteIndex: 0 } }).end();
      for (const p of pipes) p.pass(enc);
      if (stamp) {
        enc.beginComputePass({ timestampWrites: { querySet: qset!, endOfPassWriteIndex: 1 } }).end();
        enc.resolveQuerySet(qset!, 0, 2, qbuf!, 0);
        enc.copyBufferToBuffer(qbuf!, 0, rbuf!, 0, 16);
      }
      const pass = enc.beginRenderPass({
        colorAttachments: [
          {
            view: ctx.getCurrentTexture().createView(),
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
      });
      pass.setPipeline(render);
      pass.setBindGroup(0, bind!);
      pass.draw(3);
      pass.end();
      const t0 = performance.now();
      if (stamp) reading = true;
      inflight++;
      device.queue.submit([enc.finish()]);
      device.queue
        .onSubmittedWorkDone()
        .then(async () => {
          inflight = Math.max(0, inflight - 1);
          flushRetired();
          let ms = performance.now() - t0; // fallback: includes GPU-process round trip, so it overstates
          if (stamp) {
            try {
              if (running && rbuf) {
                await rbuf.mapAsync(GPUMapMode.READ);
                const t = new BigUint64Array(rbuf.getMappedRange().slice(0));
                rbuf.unmap();
                if (t[1] > t[0]) ms = Number(t[1] - t[0]) / 1e6;
              }
            } catch {
              try {
                rbuf?.unmap();
              } catch {
                /* ignore */
              }
            } finally {
              reading = false;
              if (!running && rbuf) {
                try {
                  rbuf.destroy();
                } catch {
                  /* ignore */
                }
                rbuf = null;
              }
            }
          }
          if (!running) return;
          // With hardware timestamps, only stamped frames count: an unstamped frame's wall-clock
          // time is mostly the GPU-process round trip (~12–25 ms vs ~2 ms of shader work) and
          // tripped false downgrades. Without timestamp support the wall clock is all there is.
          if (stamp || !timing) gpuEma = gpuEma ? gpuEma * 0.85 + ms * 0.15 : ms;
          govern();
        })
        .catch(() => {
          inflight = Math.max(0, inflight - 1);
          flushRetired();
          if (stamp) {
            reading = false;
            if (!running && rbuf) {
              try {
                rbuf.destroy();
              } catch {
                /* ignore */
              }
              rbuf = null;
            }
          }
        });
    } catch {
      reading = false;
      triggerFallback("the graphics chip reported a problem", true);
    }
  };

  /**
   * Step down a tier when the chain can't keep up for about two seconds: GPU time above ~95% of
   * the video's frame interval (when it can be measured), or more than a third of frames
   * skipped because the GPU was still busy.
   */
  /** The next rung up the adaptive ladder, or null at the top: back toward the chosen mode, then 2×. */
  const nextUp = (): Exclude<EnhanceMode, "off"> | "boost" | null => {
    if (mode !== startMode) {
      // The ceiling already fell behind right after a step up to it: stay below it.
      const up = stepToward(startMode, mode);
      return up && up === ceiling ? null : up;
    }
    if (!boost && !boostFailed) {
      const target = computeTargetSize(canvas, w, h, maxDim);
      const native = { width: w, height: h };
      if (!shouldDouble(native, target, "adaptive") && shouldDouble(native, target, "locked")) return "boost";
    }
    return null;
  };

  /** Rebuild the chain and paint straight away: resizing the canvas wipes it, even while paused. */
  const rebuild = () => {
    if (!running) return;
    stale = true;
    process();
  };

  const govern = () => {
    if (!running) return;
    const mt = video.currentTime;
    if (++frames < 15 || performance.now() < graceUntil || video.paused || video.seeking) {
      winStartMedia = mt;
      winFrames = winSkips = 0;
      return;
    }
    winFrames++;
    // Throughput: frames we processed vs frames the video advanced through, over ~3 s of playback.
    // This is what the viewer sees, and unlike counting skips it doesn't undercount when a
    // saturated GPU also slows the video's own frame delivery.
    const span = mt - winStartMedia;
    if (span < 3 || span > 30) {
      if (span > 30 || span < 0) {
        winStartMedia = mt;
        winFrames = winSkips = 0;
      }
      return;
    }
    // `span` is media time, so it must be divided by the media frame interval. Dividing by the
    // wall-clock budget doubled the expected count at 2× speed and downgraded a chain that was keeping up.
    const expected = (span * 1000) / mediaFrame;
    const ratio = winFrames / Math.max(1, expected);
    const winFramesSeen = winFrames + winSkips;
    const winSkipsSeen = winSkips;
    winStartMedia = mt;
    winFrames = winSkips = 0;
    const skipShare = winFramesSeen > 0 ? winSkipsSeen / winFramesSeen : 0;
    const gpuOver = timing && gpuEma > 0 && gpuEma > frameBudget * 0.95;
    const behind = ratio < 0.8 || skipShare > 0.35 || gpuOver;
    if (profile === "locked") {
      // The user's choice stands. Say when the GPU can't keep up (and when it recovers) so a
      // stutter has an explanation, but never change the mode for them.
      if (behind !== strained) {
        strained = behind;
        opts.onStrain?.(
          behind,
          behind
            ? `only ${Math.round(ratio * 100)}% of frames kept up${timing ? `, ${gpuEma.toFixed(0)} ms GPU per ${Math.round(frameBudget)} ms frame` : ""}`
            : "keeping up again",
        );
      }
      return;
    }
    if (!behind) {
      // Headroom: every frame kept and the GPU (measured, so only with timestamp queries) busy
      // for under ~45% of the frame. Two such windows in a row, 15 s after the last change.
      const roomy = timing && gpuEma > 0 && gpuEma < frameBudget * 0.45 && ratio >= 0.97 && skipShare < 0.05;
      roomyWindows = roomy ? roomyWindows + 1 : 0;
      if (roomyWindows < 2 || performance.now() - lastStep < 15_000) return;
      const up = nextUp();
      if (!up) return;
      lastStep = performance.now();
      roomyWindows = 0;
      const why = `${gpuEma.toFixed(0)} ms GPU per ${Math.round(frameBudget)} ms frame`;
      frames = 0;
      gpuEma = 0;
      if (up === "boost") boost = true;
      else mode = up;
      lastUp = { to: mode, at: performance.now() };
      rebuild();
      opts.onUpgrade?.(mode, why);
      return;
    }
    roomyWindows = 0;
    // At most one step down every 10 s: give the new chain a fair chance.
    if (performance.now() - lastStep < 10_000) return;
    lastStep = performance.now();
    const why = `only ${Math.round(ratio * 100)}% of frames kept up${timing ? `, ${gpuEma.toFixed(0)} ms GPU per ${Math.round(frameBudget)} ms frame` : ""}`;
    frames = 0;
    gpuEma = 0;
    // The extra 2× goes first: it is the step that was added for headroom.
    if (boost) {
      boost = false;
      boostFailed = true;
      rebuild();
      opts.onDowngrade?.(mode, `${why}; dropped the extra 2× upscale`);
      return;
    }
    const next = FALLBACK[mode as Exclude<EnhanceMode, "off">];
    // Fell behind within a minute of stepping up to this mode: it is too much for this stream,
    // so the ladder stops below it instead of flapping between the two.
    if (lastUp && lastUp.to === mode && performance.now() - lastUp.at < 60_000) ceiling = mode;
    lastUp = null;
    if (next === "off") {
      stop();
      opts.onDowngrade?.("off", why);
      return;
    }
    mode = next;
    rebuild();
    opts.onDowngrade?.(next, why);
  };

  const frame: VideoFrameRequestCallback = (_now, meta) => {
    if (!running) return;
    if (lastMediaTime && meta.mediaTime > lastMediaTime) {
      const dt = (meta.mediaTime - lastMediaTime) * 1000;
      if (dt > 8 && dt < 70) {
        mediaFrame = mediaFrame * 0.9 + dt * 0.1;
        frameBudget = mediaFrame / (video.playbackRate || 1);
      }
    }
    lastMediaTime = meta.mediaTime;
    // Hidden window: nothing to show. Busy GPU: drop this frame rather than queue it.
    if (document.hidden || poppedOut(video)) {
      // Frames skipped while hidden aren't the GPU falling behind: don't count them.
      winStartMedia = meta.mediaTime;
      winFrames = winSkips = 0;
    } else if (inflight >= MAX_INFLIGHT) {
      skipped++;
      winSkips++;
    } else {
      process();
    }
    if (running) {
      frameToken = scheduleFrame(video, frame);
    }
  };

  // Monitor WebGPU device loss and uncaptured shader/validation errors for automatic fallback.
  device.lost
    .then((info) => {
      if (!running) return;
      console.warn("[enhance] GPU device lost", info?.message);
      triggerFallback("the graphics driver restarted", true);
    })
    .catch(() => {});

  const onUncapturedError = (ev: Event) => {
    if (!running) return;
    const msg = (ev as GPUUncapturedErrorEvent)?.error?.message;
    console.warn("[enhance] GPU error", msg);
    triggerFallback("the graphics chip reported a problem");
  };
  device.addEventListener?.("uncapturederror", onUncapturedError);

  // Coming back from a background tab: the measuring window spans time when nothing was drawn
  // (the browser may not even have called us), so restart it with a short grace period.
  const onVisibility = () => {
    winStartMedia = video.currentTime;
    winFrames = winSkips = 0;
    graceUntil = performance.now() + 2500;
  };
  document.addEventListener?.("visibilitychange", onVisibility);

  // Paint the current frame right away (covers a paused video), then follow new frames.
  process();
  if (running) {
    frameToken = scheduleFrame(video, frame);
  }

  // Fullscreen / window resize: rebuild for the new on-screen size (debounced).
  let resizeTimer = 0;
  const ro = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(rebuild, 250);
  });
  if (canvas.parentElement) ro.observe(canvas.parentElement);

  // Seeking while paused produces no new video frame callback on some sources: repaint.
  const onSeeked = () => {
    // A jump forward isn't a stretch of dropped frames: count afresh from here.
    winStartMedia = video.currentTime;
    winFrames = winSkips = 0;
    if (running && inflight < MAX_INFLIGHT) process();
  };

  // The stream's own resolution changed (an adaptive quality switch).
  video.addEventListener("resize", rebuild);
  video.addEventListener("seeked", onSeeked);
  // Back from picture-in-picture, perhaps paused: show the frame it is on now.
  video.addEventListener("leavepictureinpicture", onSeeked);

  const stop = () => {
    if (!running) return;
    running = false;
    cancelFrame(video, frameToken);
    frameToken = null;
    video.removeEventListener("resize", rebuild);
    video.removeEventListener("seeked", onSeeked);
    video.removeEventListener("leavepictureinpicture", onSeeked);
    device?.removeEventListener?.("uncapturederror", onUncapturedError);
    document.removeEventListener?.("visibilitychange", onVisibility);
    ro.disconnect();
    clearTimeout(resizeTimer);
    releaseResources(pipes, input);
    pipes = [];
    input = null;
    flushRetired();
    try {
      qset?.destroy();
      qbuf?.destroy();
      if (!reading && rbuf) {
        rbuf.destroy();
        rbuf = null;
      }
    } catch {
      /* ignore */
    }
    try {
      ctx.unconfigure();
    } catch {
      /* already gone */
    }
    canvas.width = 0;
    canvas.height = 0;
  };

  return {
    stop,
    stats: () => ({
      mode,
      gpuMs: Math.round(gpuEma * 10) / 10,
      skipped,
      chain,
      backend: "webgpu",
      profile,
      strained,
      boosted: boost,
      enlarges,
      hasRoom,
    }),
  };
}
