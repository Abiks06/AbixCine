/// <reference types="@webgpu/types" />
/**
 * Runs the upscaler (lib/upscale) over a playing video: reads each frame, draws the result on a canvas
 * laid over the <video>, and keeps the film smooth. Without WebGPU it sharpens on WebGL2 instead, and
 * when neither can read the stream the native picture stays.
 *
 * It only works when there is something to enlarge. A video that already fills its window is shown as it
 * is: sharpening it costs as much as enlarging does, and brings the picture no closer to the original.
 *
 * Built to stay inside the frame budget:
 * - it starts at the light level, which costs a few milliseconds even on integrated graphics, and
 *   takes the full level (the 2× network) when the source is small or the GPU has shown headroom;
 * - never queue work: if the GPU is still busy when a frame arrives, that frame is skipped
 *   instead of building a backlog (which is what makes playback lag);
 * - a governor measures real GPU time per frame and steps down if it can't keep up;
 * - the chain is rebuilt for the new size on fullscreen/resize AND on adaptive stream resolution
 *   changes (HLS/DASH level switches), and idles while hidden.
 */
import { UpscaleKit, type Chain, type Level, type Size } from "./upscale/chain";

export type EnhanceMode = "off" | "film" | "anime";

/**
 * How the upscaler treats a busy graphics chip ("Ease off when the PC is busy" in the Picture panel).
 * - "adaptive": the level follows the GPU both ways. It starts at the full level only for sub-900p
 *   sources, steps down when the GPU falls behind, and takes the full level when it has headroom.
 * - "locked": the full level whenever the screen is bigger than the frame. A GPU that falls behind
 *   is reported, never overridden.
 */
export type EnhanceProfile = "adaptive" | "locked";

export const ENHANCE_MODES: { id: EnhanceMode; name: string; hint: string }[] = [
  { id: "off", name: "Off", hint: "The original picture" },
  { id: "film", name: "Films and series", hint: "Sharper on a big screen, with skin and film grain left natural" },
  { id: "anime", name: "Anime", hint: "Crisp, clean lines, true to the drawing" },
];

/** The modes of versions up to 4.0.1, as they were saved. */
const OLD_MODES: Record<string, EnhanceMode> = { clarity: "film", a: "anime", b: "anime", c: "anime", aa: "anime" };

/** The mode a saved value stands for. Anything unknown is "off". */
export function enhanceModeFrom(saved: string | null): EnhanceMode {
  if (!saved) return "off";
  return ENHANCE_MODES.find((m) => m.id === saved)?.id ?? (Object.hasOwn(OLD_MODES, saved) ? OLD_MODES[saved] : "off");
}

/**
 * How strongly each level sharpens (see RCAS). Drawn lines take more than faces and film grain do, but the
 * full level's are crisp already: more than this takes the picture further from the original again.
 */
const STRENGTH: Record<Exclude<EnhanceMode, "off">, Record<Level, number>> = {
  film: { light: 0.5, full: 0.5 },
  anime: { light: 0.8, full: 0.5 },
};
/** Local contrast under which nothing is sharpened. */
const SHARPEN_FLOOR = 0.03;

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

/** One GPU device for the whole session: creating a device is slow and leaks if repeated. */
let devicePromise: Promise<GPUDevice> | null = null;
function getDevice(): Promise<GPUDevice> {
  if (!webgpuAvailable()) return Promise.reject(new Error("No WebGPU support"));
  devicePromise ??= navigator.gpu
    .requestAdapter({ powerPreference: "high-performance" })
    .then((a) => {
      if (!a) throw new Error("No WebGPU adapter");
      // Timestamp queries give true per-frame GPU time for the governor, and 16-bit numbers halve the
      // network's work (when the GPU has them).
      const wanted: GPUFeatureName[] = ["timestamp-query", "shader-f16"];
      return a.requestDevice({ requiredFeatures: wanted.filter((f) => a.features.has(f)) });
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

/** The shaders compiled for a device: kept as long as the device, so only the first start compiles. */
const kits = new WeakMap<GPUDevice, UpscaleKit>();
function kitFor(device: GPUDevice, format: GPUTextureFormat): UpscaleKit {
  let kit = kits.get(device);
  if (!kit) kits.set(device, (kit = new UpscaleKit(device, format)));
  return kit;
}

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
/** The part of the frame that is seen: where it starts and how much of it. */
uniform vec4 uPart;
out vec4 fragColor;
void main() {
  vec2 uv = uPart.xy + vUv * uPart.zw;
  vec3 e = texture(uTex, uv).rgb;
  if (uSharpness <= 0.01) {
    fragColor = vec4(e, 1.0);
    return;
  }
  vec3 b = texture(uTex, uv + vec2(0.0, -uTexel.y)).rgb;
  vec3 d = texture(uTex, uv + vec2(-uTexel.x, 0.0)).rgb;
  vec3 f = texture(uTex, uv + vec2(uTexel.x, 0.0)).rgb;
  vec3 h = texture(uTex, uv + vec2(0.0, uTexel.y)).rgb;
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
  /** The level that is running, or "fit": the video already fills the window, so it is left as it is. */
  level: Level | "fit";
  /** Active graphics pipeline backend. */
  backend?: "webgpu" | "webgl2";
  /** The profile the chain was built for. */
  profile?: EnhanceProfile;
  /** Locked profile only: the last governor window fell behind (the mode was kept anyway). */
  strained?: boolean;
}

export interface Enhancer {
  stop(): void;
  stats(): EnhancerStats;
  /** The picture is fitted to its window in another way (the player's Fit, Fill and Stretch). */
  setFit(fit: PictureFit): void;
}

/** How the picture takes its window: whole, cropped to cover it, or stretched over it (CSS object-fit). */
export type PictureFit = "contain" | "cover" | "fill";

export interface EnhancerOptions {
  /** Optional AbortSignal to cancel enhancer initialization cleanly before startup finishes. */
  signal?: AbortSignal;
  /** "adaptive" (default) may step the mode down; "locked" keeps it and reports strain. */
  profile?: EnhanceProfile;
  /** How the picture takes its window at the start. "contain" when left out. */
  fit?: PictureFit;
  /**
   * Whether the canvas has the picture: true once the first frame is drawn on it, false when there is
   * nothing to enlarge (any more) and the video itself has to show.
   */
  onShow?: (showing: boolean) => void;
  /** Adaptive only: begin at the light level whatever the source, and take the full one only on headroom. */
  startLight?: boolean;
  /** The level changed: the GPU couldn't keep up with the full one, or has room for it. */
  onLevel?: (level: Level, why: string) => void;
  /** Adaptive only: even the light level was too much. The enhancer has stopped. */
  onTooMuch?: (why: string) => void;
  /** Locked only: the GPU fell behind (`behind` true, with why) or caught up again (false). */
  onStrain?: (behind: boolean, why: string) => void;
  /**
   * The GPU was lost, a shader failed, or the server doesn't let the picture be read. `why` finishes
   * the sentence "Not possible here: …". `passing`: it was the moment (the driver restarted, the PC
   * slept), not this video, so another try can work.
   */
  onFallback?: (why: string, passing?: boolean) => void;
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

/** Which part of the video's frame is seen, and how large that is on the screen (device pixels). */
interface Framing {
  seen: Size & { x: number; y: number };
  target: Size;
  /** Whether the screen shows it larger than it is, and the graphics chip can take it: if not, there is nothing to do. */
  enlarges: boolean;
}

/** Where the video's picture goes in its window. The canvas gets exactly these pixels, so nothing stretches it afterwards. */
function framingOf(canvas: HTMLCanvasElement, w: number, h: number, fit: PictureFit, maxDim: number): Framing {
  const box = canvas.parentElement?.getBoundingClientRect();
  const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
  const boxW = (box?.width || w) * dpr;
  const boxH = (box?.height || h) * dpr;
  const seen = { x: 0, y: 0, width: w, height: h };
  let [tw, th] = [boxW, boxH];
  if (fit === "contain") {
    const scale = Math.min(boxW / w, boxH / h);
    [tw, th] = [w * scale, h * scale];
  } else if (fit === "cover") {
    // What is cropped away is never read, so this costs no more than showing the whole picture. As much on
    // either side, like the video under it: the two have to match at the before-and-after line.
    const scale = Math.max(boxW / w, boxH / h);
    const spare = (all: number, box: number) => Math.min(Math.floor((all - 1) / 2), Math.max(0, Math.round((all - box / scale) / 2)));
    seen.x = spare(w, boxW);
    seen.y = spare(h, boxH);
    seen.width = w - 2 * seen.x;
    seen.height = h - 2 * seen.y;
  }
  const limit = Math.min(1, maxDim / Math.max(tw, th));
  const target = { width: Math.max(1, Math.round(tw * limit)), height: Math.max(1, Math.round(th * limit)) };
  const larger = target.width > seen.width * 1.02 || target.height > seen.height * 1.02;
  return { seen, target, enlarges: larger && Math.max(w, h) <= maxDim };
}

/** Whether the picture is shown enough larger than it is for doubling it to add something. */
export const hasRoomFor2x = (native: Size, target: Size) => target.width > native.width * 1.1 && target.height > native.height * 1.1;

/** Whether the full level is worth trying before the GPU has shown what it can do: a small source, clearly enlarged. */
export const startsFull = (native: Size, target: Size) => native.height < 900 && target.width > native.width * 1.25 && target.height > native.height * 1.25;

/**
 * About what the full level would cost, from what the light one does: the network works on the
 * source's pixels, everything else on the screen's. The shares are from timing both on one chip, with
 * (`half`) and without 16-bit numbers.
 */
export const fullCost = (lightMs: number, native: Size, target: Size, half: boolean) =>
  lightMs * (0.45 + ((half ? 3.9 : 6.4) * native.width * native.height) / (target.width * target.height));

/**
 * How many frames a second the page can surely be told about, of a video that plays this many. Up to 36
 * the browser passes them all on. From there it is suddenly about 30 a second, and then 70-77% (timed at
 * 36 to 60 frames a second, 60 Hz, nothing else to do), which is no sign of a busy graphics chip.
 */
const reachable = (fps: number) => Math.max(Math.min(fps, 30), fps * 0.7);

/** The full level fell behind: this long until it may be tried again, then twice as long. */
const FULL_PAUSE_MS = 3 * 60_000;
const FULL_PAUSE_MAX_MS = 30 * 60_000;
/** It kept up for this long before it fell behind: that is a new trouble, not the last one again. */
const FULL_PROVEN_MS = 10 * 60_000;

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
 * Size a canvas, only if it really changes: assigning even the same size wipes it, and the video
 * underneath is hidden while the enhancer runs, so a wiped canvas is a black picture.
 */
function resizeCanvas(canvas: HTMLCanvasElement, width: number, height: number) {
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
}

/**
 * WebGL2 CAS fallback pipeline when WebGPU is unavailable on the user's GPU/driver.
 * Supports adaptive resolution sync, WebGL context loss detection, and CORS protection.
 */
async function startWebGL2Enhancer(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  mode: Exclude<EnhanceMode, "off">,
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
  const uPart = gl.getUniformLocation(prog, "uPart");
  const maxDim = (gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) || 4096;

  let w = 0;
  let h = 0;
  let running = true;
  let frameToken: { id: number; rvfc: boolean } | null = null;
  let consecutiveErrors = 0;
  let gpuEma = 0;
  /** The size changed while there was no frame to paint: rebuild with the next one. */
  let stale = false;
  let fit = opts.fit ?? "contain";
  let framing: Framing | null = null;
  let shown = false;
  const show = (now: boolean) => {
    if (now === shown) return;
    shown = now;
    opts.onShow?.(now);
  };

  const sharpness = mode === "anime" ? 0.8 : 0.6;

  const setup = (): boolean => {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return false;
    w = vw;
    h = vh;
    framing = framingOf(canvas, w, h, fit, maxDim);
    if (!framing.enlarges) return true;
    resizeCanvas(canvas, framing.target.width, framing.target.height);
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
        if (!framing?.enlarges) return;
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
      if (!setup()) return;
    }
    if (!framing?.enlarges) return show(false);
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
    gl.uniform1f(uSharpness, sharpness);
    const { seen } = framing;
    gl.uniform4f(uPart, seen.x / w, seen.y / h, seen.width / w, seen.height / h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const ms = performance.now() - t0;
    gpuEma = gpuEma ? gpuEma * 0.85 + ms * 0.15 : ms;
    show(true);
  };

  const frame: VideoFrameRequestCallback = () => {
    frameToken = null;
    if (!running) return;
    if (!document.hidden && !poppedOut(video)) process();
    follow();
  };
  /** Listen for the next frame, unless there is nothing to do with it. */
  const follow = () => {
    if (running && !frameToken && (framing?.enlarges || stale)) frameToken = scheduleFrame(video, frame);
  };
  const resized = () => {
    if (!running) return;
    stale = true;
    process();
    follow();
  };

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

  process();
  follow();

  return {
    stop,
    setFit: (next) => {
      if (next === fit) return;
      fit = next;
      resized();
    },
    stats: () => ({
      mode,
      gpuMs: Math.round(gpuEma * 10) / 10,
      skipped: 0,
      level: framing?.enlarges ? "light" : "fit",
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
  mode: Exclude<EnhanceMode, "off">,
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
  let device: GPUDevice | null = null;
  let kit: UpscaleKit | null = null;
  if (webgpuAvailable()) {
    try {
      device = await getDevice();
      kit = kitFor(device, navigator.gpu.getPreferredCanvasFormat());
      await kit.ready("light");
    } catch (err) {
      console.warn("[enhance] WebGPU isn't usable, sharpening on WebGL2", err);
      device = kit = null;
    }
  }
  if (opts.signal?.aborted) throw new DOMException("Aborted", "AbortError");

  if (!device || !kit) {
    return startWebGL2Enhancer(video, canvas, mode, opts);
  }

  const ctx = canvas.getContext("webgpu");
  if (!ctx) throw new Error("WebGPU canvas unavailable");

  // GPU timing: an empty compute pass stamps the start, another the end, around the chain.
  const timing = device.features.has("timestamp-query");
  const qset = timing ? device.createQuerySet({ type: "timestamp", count: 2 }) : null;
  const qbuf = timing ? device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null;
  let rbuf = timing ? device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }) : null;
  let reading = false;

  let lastStep = 0;
  /** Adaptive: the GPU showed headroom for the full level. */
  let earnedFull = false;
  /** Adaptive: the full level fell behind with this many source pixels. It waits until `until`, or for a clearly smaller source or a slower speed. */
  let tooMuch: { pixels: number; until: number } | null = null;
  let falls = 0;
  let input = null as GPUTexture | null;
  let chain = null as Chain | null;
  let framing = null as Framing | null;
  let fit = opts.fit ?? "contain";
  /** The video's own size at the last setup. */
  let rawW = 0;
  let rawH = 0;
  let inflight = 0;
  /** Something about the chain changed while there was no frame to paint: rebuild with the next one. */
  let stale = false;
  /** Why the level is about to change: passed on once the new chain is there. */
  let announce = "";
  let shown = false;
  const show = (now: boolean) => {
    if (now === shown) return;
    shown = now;
    opts.onShow?.(now);
  };

  // What the governor goes by.
  let graceUntil = 0;
  let gpuEma = 0;
  let frames = 0;
  /** Consecutive windows with clear headroom, and consecutive ones that fell behind. */
  let roomyWindows = 0;
  let lateWindows = 0;
  const counted = () => {
    const q = video.getVideoPlaybackQuality?.();
    return { passed: q?.totalVideoFrames ?? 0, lost: q?.droppedVideoFrames ?? 0 };
  };
  /**
   * The stretch of film being judged: where it began, and the frames drawn and skipped since. `fastest`:
   * with little to do a chip lowers its clock, and the average overstates what a frame has to take.
   */
  const newWindow = () => ({ media: video.currentTime, ...counted(), drawn: 0, skips: 0, fastest: Infinity });
  let win = newWindow();
  /** What was measured no longer says anything about what comes: judge afresh, `grace` ms from now. */
  const afresh = (grace = 0) => {
    win = newWindow();
    roomyWindows = lateWindows = 0;
    graceUntil = Math.max(graceUntil, performance.now() + grace);
  };
  const retired: { chain: Chain | null; input: GPUTexture | null }[] = [];
  const maxDim = device.limits?.maxTextureDimension2D ?? 4096;

  const free = (oldChain: Chain | null, oldInput: GPUTexture | null) => {
    try {
      oldChain?.destroy();
      oldInput?.destroy();
    } catch {
      /* already gone with a lost device */
    }
  };

  /** Free a chain once the GPU is done with it. */
  const release = (oldChain: Chain | null, oldInput: GPUTexture | null) => {
    if (inflight > 0) retired.push({ chain: oldChain, input: oldInput });
    else free(oldChain, oldInput);
  };

  const flushRetired = () => {
    if (inflight > 0) return;
    for (const old of retired.splice(0)) free(old.chain, old.input);
  };

  /** The level to run for this size. The full one also has to fit the GPU's largest texture and be compiled. */
  const levelFor = ({ seen, target }: Framing): Level => {
    if (!hasRoomFor2x(seen, target) || !fullPossible(seen)) return "light";
    if (profile === "locked") return "full";
    return earnedFull || (!opts.startLight && !falls && startsFull(seen, target)) ? "full" : "light";
  };
  const fullPossible = (seen: Size) =>
    kit.isReady("full") &&
    (!tooMuch || performance.now() > tooMuch.until || seen.width * seen.height < tooMuch.pixels * 0.6);

  let configured = false;
  /** Size the canvas to what the screen shows of the picture, and build the chain for it: none when there is nothing to enlarge. */
  const setup = (): boolean => {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return false;
    // New shaders compile on their first frames: judge the chain only after it settles.
    afresh(2500);
    gpuEma = frames = 0;
    rawW = vw;
    rawH = vh;
    const next = framingOf(canvas, vw, vh, fit, maxDim);
    const { seen, target } = next;
    let built: Chain | null = null;
    let texture: GPUTexture | null = null;
    if (next.enlarges) {
      texture = device.createTexture({
        size: [seen.width, seen.height, 1],
        format: "rgba8unorm", // all that a browser hands over, also of a 10-bit video
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      const level = levelFor(next);
      try {
        built = kit.build(texture, target, level, { strength: STRENGTH[mode][level], floor: SHARPEN_FLOOR });
      } catch (err) {
        console.warn("[enhance] could not build the picture chain", err);
        free(null, texture);
        return false;
      }
    }
    release(chain, input);
    chain = built;
    input = texture;
    framing = next;
    if (chain) {
      resizeCanvas(canvas, target.width, target.height);
      // Only now that the canvas has its size: a canvas used before was left at 0×0 by stop(), and its
      // next picture would be made at the size it is configured at.
      if (!configured) ctx.configure({ device, format: navigator.gpu.getPreferredCanvasFormat(), alphaMode: "opaque" });
      configured = true;
      if (announce) opts.onLevel?.(chain.level, announce);
    }
    announce = "";
    return true;
  };
  const upload = () => {
    if (!input || !framing) return;
    const { x, y, width, height } = framing.seen;
    device.queue.copyExternalImageToTexture({ source: video, origin: [x, y] }, { texture: input }, [width, height]);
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
    await firstFrameUpload(video, upload, opts.signal);
  } catch (err) {
    if (!(err instanceof DOMException && err.name === "AbortError")) {
      console.warn("[enhance] first frame upload failed (WebGPU)", err);
    }
    free(chain, input);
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
  let consecutiveErrors = 0;

  const triggerFallback = (why: string, passing = false) => {
    if (!running) return;
    stop();
    opts.onFallback?.(why, passing);
  };

  const process = () => {
    if (!running) return;
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (video.readyState < 2 || !vw || !vh) return;
    // Sync immediately when stream resolution changes mid-playback (e.g., HLS/DASH ABR switch).
    if (stale || vw !== rawW || vh !== rawH) {
      stale = false;
      // Without a chain the canvas would sit over the hidden video with nothing on it.
      if (!setup()) return triggerFallback("it couldn't start again at this size", true);
    }
    if (!chain) return show(false);
    try {
      upload();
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
      chain.draw(enc, ctx.getCurrentTexture().createView());
      if (stamp) {
        enc.beginComputePass({ timestampWrites: { querySet: qset!, endOfPassWriteIndex: 1 } }).end();
        enc.resolveQuerySet(qset!, 0, 2, qbuf!, 0);
        enc.copyBufferToBuffer(qbuf!, 0, rbuf!, 0, 16);
      }
      const t0 = performance.now();
      device.queue.submit([enc.finish()]);
      // Counted only once it is on its way: nothing would ever count a frame that failed here off again.
      if (stamp) reading = true;
      inflight++;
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
          if (stamp || !timing) {
            gpuEma = gpuEma ? gpuEma * 0.85 + ms * 0.15 : ms;
            win.fastest = Math.min(win.fastest, ms);
          }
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
      show(true);
    } catch {
      triggerFallback("the graphics chip reported a problem", true);
    }
  };

  /** Whether the full level could be added now: it isn't running, would show, and hasn't failed at this size. */
  const canStepUp = () => chain?.level === "light" && !!framing && fullPossible(framing.seen) && hasRoomFor2x(framing.seen, framing.target);

  /** Listen for the next frame, unless there is nothing to do with it. */
  const follow = () => {
    if (running && !frameToken && (chain || stale)) frameToken = scheduleFrame(video, frame);
  };

  /** Rebuild the chain and paint straight away: resizing the canvas wipes it, even while paused. */
  const rebuild = () => {
    if (!running) return;
    stale = true;
    process();
    follow();
  };

  /**
   * Judges the chain by what the viewer gets, about every three seconds. It is behind when:
   * - too few frames were drawn: under 80% of what the browser can pass on of the film. Sped up, a film has
   *   more frames than it needs to look smooth, so the light level only has to keep the film's own rate;
   * - more than a third of the frames came while the GPU was still busy, or its work takes more than ~95%
   *   of the time between two frames (when it can be measured);
   * - the full level makes the video itself lose frames.
   * Then it steps down. Stopping altogether takes two such windows in a row: one can be a hiccup of the disk
   * or another app. It steps up after sustained headroom.
   */
  const govern = () => {
    if (!running || !chain) return;
    if (++frames < 15 || performance.now() < graceUntil || video.paused || video.seeking) return afresh();
    win.drawn++;
    const rate = video.playbackRate || 1;
    const span = video.currentTime - win.media;
    const seconds = span / rate;
    if (seconds >= 0 && seconds < 3) return;
    const { drawn, skips, fastest, passed, lost } = win;
    const now = counted();
    if (seconds < 0 || seconds > 30) return afresh();
    win = newWindow();

    // The film's own frame rate, from the browser's count: judged by the frames that arrive, a film that
    // loses every second one would only seem to have half as many.
    const all = now.passed - passed;
    const filmFps = (all > 0 ? all : drawn + skips) / span;
    const lostShare = all > 0 ? (now.lost - lost) / all : 0;
    const budget = 1000 / (filmFps * rate);
    const full = chain.level === "full";
    const fps = drawn / seconds;
    const skipShare = skips / (drawn + skips);
    const kept = fps / reachable(filmFps * (full ? rate : Math.min(1, rate)));
    const gpuOver = timing && gpuEma > budget * 0.95;
    const behind = kept < 0.8 || skipShare > 0.35 || gpuOver || (full && lostShare > 0.15);
    const why = `${Math.round(fps)} of ${Math.round(filmFps * rate)} frames a second${timing ? `, ${gpuEma.toFixed(0)} ms GPU per ${Math.round(budget)} ms frame` : ""}`;
    lateWindows = behind ? lateWindows + 1 : 0;
    if (profile === "locked") {
      // The user's choice stands. Say when the GPU can't keep up (and when it recovers) so a
      // stutter has an explanation, but never change the mode for them.
      if (behind !== strained) {
        strained = behind;
        opts.onStrain?.(behind, behind ? `only ${why}` : "keeping up again");
      }
      return;
    }
    if (!behind) {
      // Headroom: the film runs smoothly, the GPU busy for under ~45% of the frame, and the full level would
      // fit well inside it (measured, so only with timestamp queries). Two such windows in a row, 15 s
      // after the last change.
      const fits = !!framing && fullCost(fastest, framing.seen, framing.target, kit.halfPrecision) < budget * 0.7;
      const smooth = fps >= reachable(filmFps * rate) * 0.9 && skipShare < 0.05 && lostShare < 0.05;
      roomyWindows = timing && gpuEma > 0 && gpuEma < budget * 0.45 && fits && smooth ? roomyWindows + 1 : 0;
      if (roomyWindows < 2 || performance.now() - lastStep < 15_000) return;
      if (!canStepUp()) return;
      lastStep = performance.now();
      earnedFull = true;
      announce = why;
      rebuild();
      return;
    }
    roomyWindows = 0;
    // At most one step down every 10 s: give the new chain a fair chance.
    if (performance.now() - lastStep < 10_000) return;
    if (!full && lateWindows < 2) return;
    if (performance.now() - lastStep > FULL_PROVEN_MS) falls = 0;
    lastStep = performance.now();
    if (!full) {
      stop();
      opts.onTooMuch?.(`only ${why}`);
      return;
    }
    // Not for good: it may have been another app, or the speed.
    const pause = Math.min(FULL_PAUSE_MAX_MS, FULL_PAUSE_MS * 2 ** falls++);
    tooMuch = { pixels: (framing?.seen.width ?? 0) * (framing?.seen.height ?? 0), until: performance.now() + pause };
    earnedFull = false;
    announce = `only ${why}`;
    rebuild();
  };

  const frame: VideoFrameRequestCallback = () => {
    frameToken = null;
    if (!running) return;
    // Hidden window: nothing to show. Busy GPU: drop this frame rather than queue it.
    if (document.hidden || poppedOut(video)) {
      // Frames skipped while hidden aren't the GPU falling behind: don't count them.
      afresh();
    } else if (inflight >= MAX_INFLIGHT) {
      skipped++;
      win.skips++;
    } else {
      process();
    }
    follow();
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
  const onVisibility = () => afresh(2500);
  document.addEventListener?.("visibilitychange", onVisibility);

  // At another speed a frame has another time to be ready in. Slower gives the full level a new chance.
  let speed = video.playbackRate || 1;
  const onRate = () => {
    const next = video.playbackRate || 1;
    if (next < speed) {
      tooMuch = null;
      falls = 0;
    }
    speed = next;
    afresh(2500);
  };

  // The full level compiles while the light one already shows, and takes over when it is ready.
  kit
    .ready("full")
    .then(() => {
      if (!running || chain?.level !== "light" || !framing || levelFor(framing) !== "full") return;
      announce = "ready";
      rebuild();
    })
    .catch((err) => console.warn("[enhance] the full level isn't available on this graphics driver", err));

  // Fullscreen / window resize: rebuild for the new on-screen size (debounced).
  let resizeTimer = 0;
  const ro = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(rebuild, 250);
  });
  if (canvas.parentElement) ro.observe(canvas.parentElement);

  // Seeking while paused produces no new video frame callback on some sources: repaint.
  const onSeeked = () => {
    // A jump isn't a stretch of dropped frames, and what came before it isn't part of one: count afresh.
    afresh();
    if (running && inflight < MAX_INFLIGHT) process();
  };

  // The stream's own resolution changed (an adaptive quality switch).
  video.addEventListener("resize", rebuild);
  video.addEventListener("seeked", onSeeked);
  video.addEventListener("ratechange", onRate);
  // Back from picture-in-picture, perhaps paused: show the frame it is on now.
  video.addEventListener("leavepictureinpicture", onSeeked);

  const stop = () => {
    if (!running) return;
    running = false;
    cancelFrame(video, frameToken);
    frameToken = null;
    video.removeEventListener("resize", rebuild);
    video.removeEventListener("seeked", onSeeked);
    video.removeEventListener("ratechange", onRate);
    video.removeEventListener("leavepictureinpicture", onSeeked);
    device?.removeEventListener?.("uncapturederror", onUncapturedError);
    document.removeEventListener?.("visibilitychange", onVisibility);
    ro.disconnect();
    clearTimeout(resizeTimer);
    release(chain, input);
    chain = null;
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

  // Paint the current frame right away (covers a paused video), then follow new frames.
  process();
  follow();

  return {
    stop,
    setFit: (next) => {
      if (next === fit) return;
      fit = next;
      rebuild();
    },
    stats: () => ({
      mode,
      gpuMs: Math.round(gpuEma * 10) / 10,
      skipped,
      level: chain?.level ?? "fit",
      backend: "webgpu",
      profile,
      strained,
    }),
  };
}
