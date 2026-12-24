import { describe, expect, it, vi } from "vitest";
import type { Attach } from "./attach";
import { AudioTracks, type AudioTrackOption } from "./audioTracks";
import type { PlayerController } from "./controller";
import { createStore } from "./store";

const JA = { lang: "ja", name: "Japanese" };
const EN = { lang: "en", name: "English" };

function setup(audio: "sub" | "dub" | undefined, source: object = {}) {
  const store = createStore<{ audioTracks: AudioTrackOption[]; audioTrack: number; source: object }>({ audioTracks: [], audioTrack: -1, source });
  const pc = {
    store,
    get snap() {
      return store.get();
    },
    options: { audio },
    video: { current: null },
    attach: null as Attach | null,
    notify: vi.fn(),
    reopen: vi.fn(),
  };
  const open = (tracks: { lang: string; name: string }[]) => {
    const a = { hls: { audioTracks: tracks, audioTrack: 0 }, deadAudio: new Set<number>() };
    pc.attach = a as unknown as Attach;
    return { hls: a.hls, attach: pc.attach, dead: a.deadAudio };
  };
  return { pc, open, audio: new AudioTracks(pc as unknown as PlayerController) };
}

describe("audio tracks", () => {
  it("plays the dub or the original, as the viewer watches", () => {
    const dub = setup("dub");
    const s = dub.open([JA, EN]);
    dub.audio.pick(s.attach);
    expect(s.hls.audioTrack).toBe(1);
    expect(dub.pc.snap.audioTrack).toBe(1);
  });

  it("finds the track picked by hand again when the stream is opened anew, wherever it is listed", () => {
    const t = setup("sub");
    t.open([JA, EN]);
    t.audio.choose(1);
    t.audio.reset(true);
    const again = t.open([EN, JA]);
    t.audio.pick(again.attach);
    expect(t.pc.snap.audioTrack).toBe(0);
    // Another stream is a new choice.
    t.audio.reset(false);
    const other = t.open([EN, JA]);
    t.audio.pick(other.attach);
    expect(t.pc.snap.audioTrack).toBe(1);
  });

  it("doesn't go back to a track that failed", () => {
    const t = setup("dub");
    const s = t.open([JA, EN]);
    s.dead.add(1);
    t.audio.pick(s.attach);
    expect(s.hls.audioTrack).toBe(0);
  });

  it("names and picks from the file's list as it is now, not as it was when the search began", () => {
    const t = setup("dub", { localPath: "C:\\Films\\a.mkv" });
    t.audio.offerFile(
      [
        { index: 0, language: "ja", channels: 2 },
        { index: 1, language: "en", channels: 6 },
      ] as Parameters<AudioTracks["offerFile"]>[0],
      0,
    );
    t.audio.preferInFile(0);
    expect(t.pc.notify).toHaveBeenCalledWith("Audio: English 5.1 · preparing…");
    expect(t.audio.fileTrack).toBe(1);
    expect(t.pc.reopen).toHaveBeenCalledTimes(1);
  });
});
