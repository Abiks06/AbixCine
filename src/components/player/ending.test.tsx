// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepSleepTimer } from "../../lib/sleepTimer";
import { STILL_WATCHING_AFTER, noteUserInput } from "../../lib/stillWatching";
import type { PlayerController } from "../../player/controller";
import type { Phase } from "../../player/phase";
import { createStore } from "../../player/store";
import { createPlayhead } from "../Playhead";
import { SleepMinutes, useSleepTimer } from "./sleep";
import { useEnding } from "./useEnding";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mount(o: Partial<Parameters<typeof useEnding>[1]> = {}) {
  const store = createStore<{ phase: Phase; duration: number }>({ phase: "playing", duration: 1400 });
  const pc = { store, playhead: createPlayhead(), video: { current: { paused: false, readyState: 4 } }, notify: vi.fn(), pause: vi.fn() };
  const onEnded = vi.fn();
  const got = { renders: 0 } as { renders: number; ending: ReturnType<typeof useEnding>; sleep: ReturnType<typeof useSleepTimer> };
  function Screen() {
    got.renders++;
    got.sleep = useSleepTimer(pc as unknown as PlayerController);
    got.ending = useEnding(pc as unknown as PlayerController, { hasNext: true, autoNext: true, moreToCome: false, isEpisode: true, sleep: got.sleep, onEnded, ...o });
    return got.sleep.timer?.kind === "at" ? <SleepMinutes endsAt={got.sleep.timer.endsAt} /> : null;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(<Screen />));
  /** Plays to the end, as the controller reports it. */
  const finish = () =>
    act(() => {
      store.set({ phase: "ended" });
      got.ending.onFinished();
    });
  return { got, pc, store, host, onEnded, finish, tick: (t: number) => act(() => pc.playhead.set(t)), unmount: () => act(() => root.unmount()) };
}

let screen: ReturnType<typeof mount>;
beforeEach(() => {
  vi.useFakeTimers();
  noteUserInput();
  keepSleepTimer(null);
});
afterEach(() => {
  screen.unmount();
  vi.useRealTimers();
});

describe("the end of an episode", () => {
  it("doesn't draw the player again as the film plays, only while it counts down", () => {
    screen = mount();
    const before = screen.got.renders;
    for (let t = 1; t < 600; t += 7) screen.tick(t);
    expect(screen.got.renders).toBe(before);
    expect(screen.got.ending.upNext).toBe(false);
    screen.tick(1392);
    expect(screen.got.ending).toMatchObject({ upNext: true, remaining: 8, counting: true });
  });

  it("goes on to the next one, unless the viewer said to keep watching", () => {
    screen = mount();
    screen.finish();
    expect(screen.onEnded).toHaveBeenCalledTimes(1);
    screen.unmount();
    screen = mount();
    screen.tick(1392);
    act(() => screen.got.ending.dismiss());
    expect(screen.got.ending.upNext).toBe(false);
    screen.finish();
    expect(screen.onEnded).not.toHaveBeenCalled();
  });

  it("offers the next one again after seeking back out of the last stretch", () => {
    screen = mount();
    screen.tick(1392);
    act(() => screen.got.ending.dismiss());
    screen.tick(700);
    screen.tick(1393);
    expect(screen.got.ending.upNext).toBe(true);
  });

  it("asks whether anyone is still there after a few nobody touched", () => {
    screen = mount();
    for (let i = 0; i < STILL_WATCHING_AFTER; i++) {
      screen.finish();
      act(() => screen.store.set({ phase: "playing" }));
    }
    screen.onEnded.mockClear();
    screen.finish();
    expect(screen.onEnded).not.toHaveBeenCalled();
    expect(screen.got.ending.askStill).toBeGreaterThan(0);
    act(() => screen.store.set({ phase: "playing" }));
    expect(screen.got.ending.askStill).toBe(0);
  });

  it("stops after this episode when the sleep timer says so, and doesn't count down either", () => {
    screen = mount();
    act(() => screen.got.sleep.pick({ kind: "episode" }));
    screen.finish();
    expect(screen.onEnded).not.toHaveBeenCalled();
    expect(screen.got.ending).toMatchObject({ upNext: true, counting: false });
    expect(screen.got.sleep.timer).toBeNull();
  });
});

describe("the sleep timer", () => {
  it("counts its minutes in the label alone, and pauses when they are up", () => {
    screen = mount();
    act(() => screen.got.sleep.pick({ kind: "at", endsAt: Date.now() + 3 * 60_000 }));
    const before = screen.got.renders;
    expect(screen.host.textContent).toBe("3m");
    act(() => void vi.advanceTimersByTime(65_000));
    expect(screen.host.textContent).toBe("2m");
    expect(screen.got.renders).toBe(before);
    act(() => void vi.advanceTimersByTime(115_000));
    expect(screen.pc.pause).toHaveBeenCalledTimes(1);
    expect(screen.got.sleep.timer).toBeNull();
  });

  it("waits for the next episode to play before it pauses", () => {
    screen = mount();
    screen.pc.video.current = { paused: true, readyState: 0 };
    act(() => screen.got.sleep.pick({ kind: "at", endsAt: Date.now() + 10_000 }));
    act(() => void vi.advanceTimersByTime(30_000));
    expect(screen.pc.pause).not.toHaveBeenCalled();
    screen.pc.video.current = { paused: false, readyState: 4 };
    act(() => void vi.advanceTimersByTime(5_000));
    expect(screen.pc.pause).toHaveBeenCalledTimes(1);
  });
});
