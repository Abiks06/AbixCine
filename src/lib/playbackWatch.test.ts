import { describe, expect, it } from "vitest";
import { afterRefusedStart, isStuck, bufferedTotal, createFreezeWatch, createPictureWatch, createStartGuard, playbackLogLine, START_CAP_MS, type ClockSample, type PictureSample } from "./playbackWatch";

describe("start guard", () => {
  const guard = (at = 0, ms = 20_000) => {
    const g = createStartGuard();
    g.reset(at, ms);
    return g;
  };

  it("stops giving more time to segments that download but never become playable", () => {
    const g = guard();
    expect([1, 2, 3, 4, 5, 6].map((s) => g.loaded(s * 1_000))).toEqual([true, true, true, true, false, false]);
    expect(g.left(6_000)).toBe(18_000);
  });

  it("keeps giving time to a slow stream whose buffer really grows", () => {
    const g = guard();
    expect(g.buffered(10_000, 0)).toBe(false);
    expect(g.buffered(10_000, 4)).toBe(true);
    expect(g.left(10_000)).toBe(20_000);
    expect(g.buffered(12_000, 4.05)).toBe(false);
    expect(g.buffered(14_000, 8)).toBe(true);
    // Once something is buffered, only more of it counts.
    expect(g.loaded(15_000)).toBe(false);
  });

  it("does not move the deadline when the player only re-arms its timer", () => {
    const g = guard(1_000);
    expect(g.left(1_000)).toBe(20_000);
    expect(g.left(16_000)).toBe(5_000);
    expect(g.left(90_000)).toBe(1_000);
  });

  it("caps the whole wait, and starts over on reset", () => {
    const g = guard(1_000);
    g.buffered(1_000 + START_CAP_MS - 5_000, 30);
    expect(g.left(1_000 + START_CAP_MS - 5_000)).toBe(5_000);
    g.reset(500_000, START_CAP_MS);
    expect(g.left(500_000)).toBe(START_CAP_MS);
    expect(g.loaded(500_000)).toBe(true);
  });

  it("adds up every buffered range", () => {
    const r = [[0, 4], [10, 12.5]];
    expect(bufferedTotal({ length: 2, start: (i) => r[i][0], end: (i) => r[i][1] })).toBe(6.5);
  });
});

describe("freeze watch", () => {
  /** Runs `secs` of half-second samples; returns every verdict that wasn't "ok", with when it came. */
  const runner = () => {
    const w = createFreezeWatch();
    let at = 0;
    let time = 100;
    return (secs: number, speed: number, o: Partial<ClockSample> = {}) => {
      const out: string[] = [];
      const from = at;
      for (const end = at + secs * 1000; at < end; ) {
        at += 500;
        time += speed / 2;
        const r = w.sample({ at, currentTime: time, readyState: 4, paused: false, seeking: false, ended: false, rate: 1, hidden: false, ...o });
        if (r !== "ok") out.push(`${r}@${(at - from) / 1000}`);
      }
      return out;
    };
  };

  it("nudges, then rebuilds, then moves on when the clock stands still over loaded video", () => {
    const run = runner();
    expect(run(20, 1)).toEqual([]);
    expect(run(6, 0)).toEqual(["nudge@2.5", "rebuild@6"]);
    // Frozen again straight after the rebuild.
    run(2, 1);
    expect(run(7, 0).map((x) => x.split("@")[0])).toEqual(["nudge", "switch"]);
  });

  it("starts over once it has really played again", () => {
    const run = runner();
    run(1, 1);
    expect(run(7, 0)).toHaveLength(2);
    run(15, 1);
    expect(run(7, 0).map((x) => x.split("@")[0])).toEqual(["nudge", "rebuild"]);
  });

  it("keeps counting through its own nudge, which is a seek", () => {
    const run = runner();
    run(1, 1);
    expect(run(3, 0)).toEqual(["nudge@2.5"]);
    run(0.5, 0, { seeking: true });
    expect(run(6, 0).map((x) => x.split("@")[0])).toEqual(["rebuild"]);
  });

  it("leaves a video alone that has a reason to stand still", () => {
    for (const o of [{ paused: true }, { seeking: true }, { ended: true }, { rate: 0 }, { hidden: true }, { readyState: 2 }]) {
      const run = runner();
      run(2, 1);
      expect(run(30, 0, o)).toEqual([]);
    }
  });

  it("doesn't mistake slow motion or waking from sleep for a freeze", () => {
    expect(runner()(30, 0.25)).toEqual([]);
    const w = createFreezeWatch();
    const s = { currentTime: 5, readyState: 4, paused: false, seeking: false, ended: false, rate: 1, hidden: false };
    w.sample({ ...s, at: 0 });
    expect(w.sample({ ...s, at: 3_600_000 })).toBe("ok");
  });
});

describe("picture watch", () => {
  const s = (o: Partial<PictureSample>): PictureSample => ({
    currentTime: 0, videoWidth: 0, frames: 0, readyState: 4, paused: false, seeking: false, hidden: false, ...o,
  });
  const play = (w: ReturnType<typeof createPictureWatch>, from: number, secs: number, o: Partial<PictureSample> = {}) => {
    let v = w.sample(s({ currentTime: from, ...o }));
    for (let t = 0.25; t <= secs; t += 0.25) v = w.sample(s({ currentTime: from + t, ...o }));
    return v;
  };

  it("gives up on sound with no video track after a few seconds of playback", () => {
    const w = createPictureWatch();
    expect(play(w, 0, 2.5)).toBe("waiting");
    expect(play(w, 2.75, 1)).toBe("missing");
  });

  it("does not misfire on a resumed stream that reports its position before its video track", () => {
    const w = createPictureWatch();
    expect(w.sample(s({ currentTime: 0, readyState: 0 }))).toBe("waiting");
    for (let i = 0; i < 40; i++) expect(w.sample(s({ currentTime: 840, readyState: 0 }))).toBe("waiting");
    expect(w.sample(s({ currentTime: 840, readyState: 4 }))).toBe("waiting");
    expect(w.sample(s({ currentTime: 840.2, videoWidth: 1920, frames: 3 }))).toBe("seen");
  });

  it("does not count seeks, pauses or a hidden window as playback", () => {
    const w = createPictureWatch();
    expect(play(w, 0, 2)).toBe("waiting");
    expect(w.sample(s({ currentTime: 600 }))).toBe("waiting");
    expect(play(w, 600, 30, { paused: true })).toBe("waiting");
    expect(play(w, 600, 30, { hidden: true, videoWidth: 1920 })).toBe("waiting");
  });

  it("waits longer when there is a video track but no decoded frame yet", () => {
    const w = createPictureWatch();
    expect(play(w, 0, 5, { videoWidth: 1920 })).toBe("waiting");
    expect(play(w, 5.25, 1.5, { videoWidth: 1920 })).toBe("missing");
  });

  it("trusts the video track when the browser can't count frames, and stays decided", () => {
    const w = createPictureWatch();
    expect(w.sample(s({ videoWidth: 1280, frames: undefined }))).toBe("seen");
    expect(play(w, 0, 10)).toBe("seen");
  });
});

describe("playback log line", () => {
  it("names the server and format but never an address or its token", () => {
    const line = playbackLogLine(
      "failed",
      { providerId: "flixnest", kind: "file", via: "direct", quality: 1080, notWebReady: true },
      { why: 'refused "https://cdn.example/v.mkv?token=abc"\nsecond line', afterMs: 3_240, started: true, width: 0, height: 0, readyState: 4 },
    );
    expect(line).toBe(
      'playback failed server=flixnest kind=file via=direct listed=1080p notWebReady picture=0x0 started=true readyState=4 after=3.2s why="refused  <url> second line"',
    );
    expect(line).not.toMatch(/token|example/);
  });

  it("drops file paths and magnet links, which spell out the title", () => {
    const file = playbackLogLine("failed", undefined, { why: "conversion failed: C:\\Videos\\Some Film.mkv" });
    expect(file).toBe('playback failed server=? kind=? why="conversion failed: <path>"');
    const detail = playbackLogLine("failed", undefined, { why: "x", detail: "magnet:?xt=1&dn=Some.Film gone" });
    expect(detail).toBe('playback failed server=? kind=? why="x" detail="<url> gone"');
  });
});

describe("a start the browser refused", () => {
  it("is stuck even though the video is ready to show", () => {
    expect(isStuck({ started: false, paused: true, readyState: 4 })).toBe(true);
    expect(isStuck({ started: false, paused: false, readyState: 1 })).toBe(true);
    // Once it has played, a pause is the viewer's and enough data is fine.
    expect(isStuck({ started: true, paused: true, readyState: 1 })).toBe(false);
    expect(isStuck({ started: true, paused: false, readyState: 4 })).toBe(false);
    expect(isStuck({ started: true, paused: false, readyState: 2 })).toBe(true);
  });

  it("waits for a click when one is wanted, and retries an interrupted start a few times", () => {
    expect(afterRefusedStart("NotAllowedError", 0)).toBe("hold");
    expect(afterRefusedStart("NotSupportedError", 0)).toBe("wait");
    expect(afterRefusedStart("AbortError", 0)).toBe("retry");
    expect(afterRefusedStart(undefined, 1)).toBe("retry");
    expect(afterRefusedStart("AbortError", 2)).toBe("switch");
  });
});
