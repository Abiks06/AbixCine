import { canConvertOnline, type RemoteAudioTrack } from "../lib/remoteMedia";
import { langLabel, preferredAudioTrackIndex } from "../lib/subtitles";
import type { Attach } from "./attach";
import type { PlayerController } from "./controller";

export interface AudioTrackOption {
  id: number;
  label: string;
  lang: string;
}

interface NativeAudioTrack {
  label?: string;
  language?: string;
  enabled: boolean;
}
export type NativeAudioTrackList = ArrayLike<NativeAudioTrack> & EventTarget;

export const nativeAudio = (v: HTMLVideoElement | null) => (v as (HTMLVideoElement & { audioTracks?: NativeAudioTrackList }) | null)?.audioTracks;

/** A track inside a file, as the audio menu lists it. */
const fileOption = (t: RemoteAudioTrack): AudioTrackOption => {
  const ch = t.channels === 6 ? " 5.1" : t.channels === 8 ? " 7.1" : t.channels === 1 ? " mono" : "";
  const base = t.title || (t.language ? langLabel(t.language) : `Track ${t.index + 1}`);
  return { id: t.index, label: `${base}${ch}`, lang: t.language ?? "und" };
};

/** Which audio track plays: the viewer's pick, or what matches sub or dub, whatever kind of stream it is. */
export class AudioTracks {
  /** Picked by hand on this stream: nothing chooses for the viewer any more. */
  private manual = false;
  /** That pick, to find it again when the same stream is opened anew. */
  private picked: { lang?: string; name?: string } | null = null;
  /** The file's own track to prepare. Its number is all a file has: null is the file's default. */
  fileTrack: number | null = null;
  /** The list on screen comes from the file itself, and another track means preparing it again. */
  fromFile = false;

  constructor(private pc: PlayerController) {}

  /** The viewer picked the track that plays. */
  get byHand() {
    return this.manual;
  }

  /** The film goes on in another stream: a language picked by hand still holds, a track number doesn't. */
  carryOver() {
    this.fromFile = false;
    this.fileTrack = null;
  }

  reset(sameStream: boolean) {
    this.fromFile = false;
    if (sameStream) return;
    this.manual = false;
    this.picked = null;
    this.fileTrack = null;
  }

  private byLanguage(tracks: { lang?: string; name?: string }[]) {
    return preferredAudioTrackIndex(tracks, this.pc.options.audio, this.pc.options.originalLanguage);
  }

  /** The track to play: the one chosen by hand if there is one, else what matches sub (Japanese) or dub (English). */
  wanted(tracks: { lang?: string; name?: string }[]): number {
    if (!this.manual) return this.byLanguage(tracks);
    const want = this.picked;
    if (!want) return -1;
    const same = tracks.findIndex((t) => t.lang === want.lang && t.name === want.name);
    return same >= 0 || !want.lang ? same : tracks.findIndex((t) => t.lang === want.lang);
  }

  /** The same for a file about to be prepared; undefined leaves it to the file. */
  preferred(tracks: RemoteAudioTrack[]): number | undefined {
    if (this.manual || tracks.length < 2) return undefined;
    const i = this.byLanguage(tracks.map(fileOption).map((t) => ({ name: t.label, lang: t.lang })));
    return i >= 0 ? i : undefined;
  }

  /** A stream with several audio tracks was opened: play the right one. */
  pick(a: Attach) {
    const set = (audioTrack: number) => this.pc.store.set({ audioTrack });
    if (a.hls && a.hls.audioTracks.length > 1) {
      const i = this.wanted(a.hls.audioTracks.map((t, n) => (a.deadAudio.has(n) ? {} : { lang: t.lang, name: t.name })));
      if (i < 0) return;
      if (i !== a.hls.audioTrack) a.hls.audioTrack = i;
      set(i);
    } else if (a.shaka) {
      const tracks = a.shaka.getAudioTracks();
      if (tracks.length < 2) return;
      const i = this.wanted(tracks.map((t) => ({ name: t.label ?? undefined, lang: t.language })));
      if (i < 0) return;
      if (!tracks[i].active) a.shaka.selectAudioTrack(tracks[i]);
      set(i);
    } else {
      const tracks = nativeAudio(a.video);
      if (!tracks || tracks.length < 2) return;
      const list = Array.from(tracks);
      const i = this.wanted(list.map((t) => ({ lang: t.language, name: t.label })));
      if (i >= 0) list.forEach((t, n) => (t.enabled = n === i));
      set(i >= 0 ? i : list.findIndex((t) => t.enabled));
    }
  }

  /** The viewer picked a track from the menu. */
  choose(id: number) {
    const { pc } = this;
    const a = pc.attach;
    // Read now, not when the menu or the probe was started: the list may have changed since.
    const label = pc.snap.audioTracks.find((t) => t.id === id)?.label ?? `Track ${id + 1}`;
    if (this.fromFile) {
      if (id === pc.snap.audioTrack || !(pc.snap.source?.localPath || canConvertOnline(pc.snap.source))) return;
      this.manual = true;
      this.fileTrack = id;
      pc.store.set({ audioTrack: id });
      pc.notify(`Audio: ${label} · preparing…`);
      // Prepare (or reuse) the copy with this track, and pick up where the viewer was.
      const v = pc.video.current;
      pc.reopen(undefined, { paused: Boolean(v?.paused && v.currentTime > 1) });
      return;
    }
    if (a?.hls?.audioTracks[id]) {
      const t = a.hls.audioTracks[id];
      this.picked = { lang: t.lang, name: t.name };
      a.hls.audioTrack = id;
    } else if (a?.shaka) {
      const t = a.shaka.getAudioTracks()[id];
      if (!t) return;
      this.picked = { lang: t.language, name: t.label ?? undefined };
      a.shaka.selectAudioTrack(t);
    } else {
      const tracks = nativeAudio(pc.video.current);
      if (!tracks?.[id]) return;
      this.picked = { lang: tracks[id].language, name: tracks[id].label };
      Array.from(tracks).forEach((t, n) => (t.enabled = n === id));
    }
    this.manual = true;
    pc.store.set({ audioTrack: id });
    pc.notify(`Audio: ${label}`);
  }

  /** The file's own audio tracks, when there is a choice. Another one means preparing it again. */
  offerFile(tracks: RemoteAudioTrack[], playing: number) {
    if (tracks.length < 2) return;
    this.fromFile = true;
    this.pc.store.set({ audioTracks: tracks.map(fileOption), audioTrack: playing });
  }

  /** The file on screen plays its default track; the viewer's language may be another one. */
  preferInFile(byDefault: number) {
    if (this.manual || !this.pc.options.audio) return;
    const list = this.pc.snap.audioTracks;
    const want = list[this.byLanguage(list.map((t) => ({ name: t.label, lang: t.lang })))];
    if (want && want.id !== byDefault) this.choose(want.id);
  }

  /** What the WebView itself lists for a plain file. */
  listNative(tracks: NativeAudioTrack[], a: Attach) {
    this.pc.store.set({
      audioTracks: tracks.map((t, i) => ({ id: i, label: t.label || t.language || `Track ${i + 1}`, lang: t.language || "und" })),
      audioTrack: tracks.findIndex((t) => t.enabled),
    });
    if (!this.manual && tracks.length > 1) this.pick(a);
  }
}
