/**
 * Pre-amp boost, night mode, dialogue boost, and brickwall safety limiting on Web Audio.
 *
 *   video → lowcut (HPF) → dialogue (EQ ~2.2 kHz) → night (compressor) → makeup/boost → limiter → speakers
 *
 * Routing a <video> through an AudioContext is permanent for that element (a disconnected
 * MediaElementSource is silence), so the graph is only built the first time any effect or boost
 * (>100%) is turned on and is then kept with its stages set to neutral when off. Every stream
 * plays with crossOrigin="anonymous", so the audio is never CORS-tainted (which would also be silence).
 *
 * The sound also drives the video's clock: an element whose graph isn't being played (cut off, or its
 * context stopped) shows one still picture for good, with everything loaded and no error. So an
 * element is bound once, stays connected while it is in use, and a stopped context is started again.
 */
export interface AudioFx {
  /** Compress loud and quiet passages together: explosions down, whispers up. */
  night: boolean;
  /** Lift the speech band so voices sit above music and effects. */
  dialogue: boolean;
  /** Linear pre-amp gain above 100% (1 = 100%, up to 2 = 200%). Optional; defaults to 1. */
  boost?: number;
}

export const AUDIO_FX_OFF: AudioFx = { night: false, dialogue: false };
const KEY = "abx.audiofx.v1";

function clampBoost(b?: number): number {
  return typeof b === "number" && Number.isFinite(b) && b > 1 ? Math.min(2.5, b) : 1;
}

function isActiveFx(fx: AudioFx): boolean {
  return fx.night || fx.dialogue || clampBoost(fx.boost) > 1.001;
}

export function loadAudioFx(): AudioFx {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<AudioFx> | null;
    return { night: raw?.night === true, dialogue: raw?.dialogue === true };
  } catch {
    return { ...AUDIO_FX_OFF };
  }
}

export function saveAudioFx(fx: AudioFx): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ night: fx.night, dialogue: fx.dialogue }));
  } catch {
    /* storage blocked */
  }
}

interface Graph {
  ctx: AudioContext;
  /** Released graphs are kept: the element can never be given a second source. */
  connected: boolean;
  source: MediaElementAudioSourceNode;
  lowcut: BiquadFilterNode;
  dialogue: BiquadFilterNode;
  night: DynamicsCompressorNode;
  makeup: GainNode;
  limiter: DynamicsCompressorNode;
}

/** "interrupted" is newer than TypeScript's list of states. */
const wake = (c: AudioContext) => {
  if ((c.state as string) !== "running" && c.state !== "closed") void c.resume().catch(() => {});
};

let ctx: AudioContext | null = null;
const graphs = new WeakMap<HTMLMediaElement, Graph>();

function context(): AudioContext | null {
  if (ctx) return ctx;
  const Ctor = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
  if (!Ctor) return null;
  const c = new Ctor({ latencyHint: "playback" });
  ctx = c;
  // Stopped from outside (sleep, the sound device going away): nothing plays until it runs again.
  c.onstatechange = () => wake(c);
  try {
    if (ctx.destination && ctx.destination.maxChannelCount >= 2) {
      ctx.destination.channelCount = 2;
    }
  } catch {
    /* destination channelCount may be read-only in some environments */
  }
  return ctx;
}

function apply(g: Graph, fx: AudioFx, at: number) {
  const active = isActiveFx(fx);
  // Trim sub-bass rumble when enhancing so speakers keep headroom for voices and midband punch.
  g.lowcut.frequency.setTargetAtTime(fx.night || fx.dialogue ? 65 : 10, at, 0.05);
  // Dialogue: a broad presence lift; 0 dB is a straight wire.
  g.dialogue.gain.setTargetAtTime(fx.dialogue ? 7.5 : 0, at, 0.05);
  // Night: controlled compression paired with strong makeup gain so average dialogue rises clearly.
  g.night.threshold.setTargetAtTime(fx.night ? -24 : 0, at, 0.05);
  g.night.ratio.setTargetAtTime(fx.night ? 4.5 : 1, at, 0.05);
  g.makeup.gain.setTargetAtTime((fx.night ? 2.6 : 1) * (fx.dialogue ? 1.35 : 1) * clampBoost(fx.boost), at, 0.05);
  // Brickwall safety limiter prevents digital clipping when boosting quiet sources up to 200%.
  g.limiter.threshold.setTargetAtTime(active ? -1.0 : 0, at, 0.02);
  g.limiter.ratio.setTargetAtTime(active ? 20 : 1, at, 0.02);
}

/** True once this element's audio runs through the effects graph, which is for good: keep applying effects to it. */
export function hasAudioFx(el: HTMLMediaElement): boolean {
  return graphs.has(el);
}

/**
 * Apply effects to an element, building its graph on first use. Turning everything off on an
 * element that never had effects does nothing at all (no AudioContext is created).
 */
export function setAudioFx(el: HTMLMediaElement, fx: AudioFx): boolean {
  let g = graphs.get(el);
  if (!g) {
    if (!isActiveFx(fx)) return true;
    const c = context();
    if (!c) return false;
    try {
      const source = c.createMediaElementSource(el);
      const lowcut = c.createBiquadFilter();
      lowcut.type = "highpass";
      lowcut.frequency.value = 10;
      lowcut.Q.value = 0.707;
      const dialogue = c.createBiquadFilter();
      dialogue.type = "peaking";
      dialogue.frequency.value = 2200;
      dialogue.Q.value = 0.75;
      dialogue.gain.value = 0;
      const night = c.createDynamicsCompressor();
      night.knee.value = 12;
      night.attack.value = 0.003;
      night.release.value = 0.2;
      night.threshold.value = 0;
      night.ratio.value = 1;
      const makeup = c.createGain();
      const limiter = c.createDynamicsCompressor();
      limiter.knee.value = 0;
      limiter.attack.value = 0.001;
      limiter.release.value = 0.06;
      limiter.threshold.value = 0;
      limiter.ratio.value = 1;
      lowcut.connect(dialogue).connect(night).connect(makeup).connect(limiter);
      g = { ctx: c, connected: false, source, lowcut, dialogue, night, makeup, limiter };
      graphs.set(el, g);
    } catch {
      return false;
    }
  }
  if (!g.connected) {
    g.source.connect(g.lowcut);
    g.limiter.connect(g.ctx.destination);
    g.connected = true;
  }
  wake(g.ctx);
  apply(g, fx, g.ctx.currentTime);
  return true;
}

/** The element is going away: cut its nodes loose. Never while it still plays (its clock would stop). */
export function releaseAudioFx(el: HTMLMediaElement): void {
  const g = graphs.get(el);
  if (!g?.connected) return;
  g.connected = false;
  try {
    g.source.disconnect();
    g.limiter.disconnect();
  } catch {
    /* already gone */
  }
}

/** Playback froze and the sound may be why: the next element starts on a new context. */
export function dropAudioContext(): void {
  const old = ctx;
  ctx = null;
  if (!old) return;
  old.onstatechange = null;
  void old.close().catch(() => {});
}

/** Autoplay policy: a context created before a gesture starts suspended. Call on play. */
export function resumeAudioFx(): void {
  if (ctx) wake(ctx);
}
