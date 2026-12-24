import { describe, expect, it } from "vitest";
import { hasStarted, isWaiting, nextPhase, type Phase, type PhaseEvent } from "./phase";

const run = (from: Phase, ...events: PhaseEvent[]) => events.reduce(nextPhase, from);

describe("playback phases", () => {
  it("opens, plays, buffers and ends", () => {
    expect(run("idle", "open")).toBe("loading");
    expect(run("loading", "play", "frame")).toBe("playing");
    expect(run("playing", "starved")).toBe("buffering");
    expect(run("buffering", "fed")).toBe("playing");
    expect(run("playing", "end")).toBe("ended");
  });

  it("waits without a spinner when it was paused before the first frame", () => {
    const held = run("loading", "hold");
    expect(held).toBe("idle");
    expect(isWaiting(held)).toBe(false);
    // The buffer filling or running dry is no news while nothing has played.
    expect(run(held, "starved", "fed")).toBe("idle");
    expect(run(held, "play")).toBe("loading");
  });

  it("goes on from a repaired or replaced stream", () => {
    expect(run("playing", "die")).toBe("recovering");
    expect(run("recovering", "open", "frame")).toBe("playing");
    expect(run("recovering", "giveUp")).toBe("fatal");
  });

  it("ignores what a stream left behind while offline still says", () => {
    expect(run("offline", "frame", "starved", "fed", "end")).toBe("offline");
    expect(run("offline", "open")).toBe("loading");
  });

  it("stays at the end until the viewer plays or seeks", () => {
    expect(run("ended", "frame", "starved")).toBe("ended");
    expect(run("ended", "seek")).toBe("playing");
    expect(run("ended", "play")).toBe("playing");
  });

  it("knows a started stream from one still on its way", () => {
    expect((["playing", "buffering", "ended"] as const).every(hasStarted)).toBe(true);
    expect((["idle", "resolving", "loading", "recovering", "offline", "fatal"] as const).some(hasStarted)).toBe(false);
  });
});
