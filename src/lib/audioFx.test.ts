import { afterEach, describe, expect, it, vi } from "vitest";

const param = () => ({ value: 0, setTargetAtTime: vi.fn(function (this: { value: number }, v: number) { this.value = v; }) });
const node = () => ({ connect: vi.fn(function (n: unknown) { return n; }), disconnect: vi.fn() });
const bound = new Set<unknown>();
const contexts: FakeCtx[] = [];
const sources: ReturnType<typeof node>[] = [];
let created = 0;
const gains: { gain: { value: number } }[] = [];
const comps: { threshold: { value: number }; ratio: { value: number } }[] = [];
class FakeCtx {
  state = "running";
  currentTime = 0;
  destination = { maxChannelCount: 6, channelCount: 6 };
  onstatechange: (() => void) | null = null;
  constructor() {
    created++;
    contexts.push(this);
  }
  close = vi.fn(() => {
    this.state = "closed";
    return Promise.resolve();
  });
  resume = vi.fn(() => Promise.resolve());
  // The browser's own rule: one source per element, ever.
  createMediaElementSource = vi.fn((el: unknown) => {
    if (bound.has(el)) throw new DOMException("already connected previously", "InvalidStateError");
    bound.add(el);
    const s = node();
    sources.push(s);
    return s;
  });
  createBiquadFilter = vi.fn(() => ({ ...node(), type: "", frequency: param(), Q: param(), gain: param() }));
  createDynamicsCompressor = vi.fn(() => {
    const c = { ...node(), knee: param(), attack: param(), release: param(), threshold: param(), ratio: param() };
    comps.push(c);
    return c;
  });
  createGain = vi.fn(() => {
    const g = { ...node(), gain: param() };
    gains.push(g);
    return g;
  });
}
vi.stubGlobal("AudioContext", FakeCtx);

const { dropAudioContext, hasAudioFx, releaseAudioFx, resumeAudioFx, setAudioFx } = await import("./audioFx");

afterEach(() => {
  created = 0;
  gains.length = 0;
  comps.length = 0;
  sources.length = 0;
});

describe("audioFx", () => {
  it("builds nothing until an effect or boost is on, then keeps the graph and neutralises it when off", () => {
    const el = {} as HTMLMediaElement;
    expect(setAudioFx(el, { night: false, dialogue: false, boost: 1 })).toBe(true);
    expect(hasAudioFx(el)).toBe(false);
    expect(created).toBe(0);

    expect(setAudioFx(el, { night: true, dialogue: true })).toBe(true);
    expect(hasAudioFx(el)).toBe(true);
    expect(gains[0].gain.value).toBeGreaterThan(2.5);
    expect(comps[1].threshold.value).toBe(-1);

    // Off again: still routed (a disconnected source would be silence), every stage neutral.
    setAudioFx(el, { night: false, dialogue: false, boost: 1 });
    expect(hasAudioFx(el)).toBe(true);
    expect(gains[0].gain.value).toBe(1);
    expect(comps[1].threshold.value).toBe(0);

    // Bound for good, so whoever uses the element next knows to connect it again.
    releaseAudioFx(el);
    expect(hasAudioFx(el)).toBe(true);
  });

  it("connects an element again after a release: a second source is refused, and no sound means a still picture", () => {
    const el = {} as HTMLMediaElement;
    setAudioFx(el, { night: false, dialogue: false, boost: 1.15 });
    releaseAudioFx(el);
    expect(sources[0].disconnect).toHaveBeenCalledTimes(1);
    // Back at 100%, with nothing on: it still has to be connected.
    expect(setAudioFx(el, { night: false, dialogue: false, boost: 1 })).toBe(true);
    expect(sources).toHaveLength(1);
    expect(sources[0].connect).toHaveBeenCalledTimes(2);
    // Already connected: nothing to do.
    setAudioFx(el, { night: false, dialogue: false, boost: 1.3 });
    expect(sources[0].connect).toHaveBeenCalledTimes(2);
  });

  it("starts a stopped context again, whatever stopped it, and leaves a running or closed one alone", () => {
    setAudioFx({} as HTMLMediaElement, { night: true, dialogue: false });
    const c = contexts[contexts.length - 1];
    c.resume.mockClear();
    c.onstatechange?.();
    expect(c.resume).not.toHaveBeenCalled();
    c.state = "interrupted";
    c.onstatechange?.();
    resumeAudioFx();
    expect(c.resume).toHaveBeenCalledTimes(2);
    c.state = "closed";
    resumeAudioFx();
    expect(c.resume).toHaveBeenCalledTimes(2);
    c.state = "running";
  });

  it("gives the next element a new context once the old one is dropped", () => {
    setAudioFx({} as HTMLMediaElement, { night: true, dialogue: false });
    const old = contexts[contexts.length - 1];
    dropAudioContext();
    expect(old.close).toHaveBeenCalled();
    setAudioFx({} as HTMLMediaElement, { night: true, dialogue: false });
    expect(contexts[contexts.length - 1]).not.toBe(old);
  });

  it("builds the pre-amp graph when boost > 1 even with night and dialogue off", () => {
    const el = {} as HTMLMediaElement;
    expect(setAudioFx(el, { night: false, dialogue: false, boost: 1.5 })).toBe(true);
    expect(hasAudioFx(el)).toBe(true);
    expect(gains[0].gain.value).toBe(1.5);
    expect(comps[1].threshold.value).toBe(-1);

    releaseAudioFx(el);
  });
});
