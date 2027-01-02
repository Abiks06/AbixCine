import type { UnifiedSubTrack } from "../components/SubtitleSheet";
import type { SubtitleCue } from "../lib/subtitles";
import type { Attach } from "./attach";
import { nativeAudio, type NativeAudioTrackList } from "./audioTracks";
import type { PlayerController } from "./controller";

export interface TextListener {
  /** Lines of a subtitle track in the stream, read by the player library. */
  cues: (trackId: string, cues: SubtitleCue[]) => void;
  /** More of the track being shown has loaded. */
  loaded: () => void;
}

/**
 * The stream's side of subtitles: which of its own tracks are read. Everything is drawn by our own
 * renderer, so a track is only ever "hidden" (read) or "disabled", never shown by the browser.
 */
export class TextTracks {
  private listeners = new Set<TextListener>();
  private chosen: { main?: UnifiedSubTrack; second?: UnifiedSubTrack } = {};

  constructor(private pc: PlayerController) {}

  subscribe(l: TextListener) {
    this.listeners.add(l);
    return () => {
      this.listeners.delete(l);
    };
  }
  arrived(trackId: string, cues: SubtitleCue[]) {
    this.listeners.forEach((l) => l.cues(trackId, cues));
  }
  loaded() {
    this.listeners.forEach((l) => l.loaded());
  }

  reset() {
    this.chosen = {};
  }
  /** Subtitles on screen that come out of the stream itself, and go when it goes. */
  get inStream(): UnifiedSubTrack[] {
    const { main, second } = this.chosen;
    return [main, second].filter((t): t is UnifiedSubTrack => !!t && ["hls", "dash", "native", "embedded"].includes(t.origin));
  }
  isChosen(id: string) {
    return id === this.chosen.main?.id || id === this.chosen.second?.id;
  }

  /** Read these tracks of the stream, and no others. Tracks that aren't the stream's own are ignored here. */
  choose(main: UnifiedSubTrack | undefined, second: UnifiedSubTrack | undefined) {
    this.chosen = { main, second };
    const a = this.pc.attach;
    if (a?.hls) {
      a.hls.subtitleDisplay = false;
      a.hls.subtitleTrack = main?.hlsIndex ?? second?.hlsIndex ?? -1;
    }
    if (a?.shaka) {
      // Shaka streams one text track at a time: the main subtitle's, else the second's.
      const dash = main?.origin === "dash" ? main : second?.origin === "dash" ? second : undefined;
      if (a.dashSubId !== (dash?.id ?? null)) a.dashCues?.reset();
      a.dashSubId = dash?.id ?? null;
      const track = dash?.dashTrackId != null ? a.shaka.getTextTracks().find((t) => t.id === dash.dashTrackId) : undefined;
      // Shaka 5: selecting a track turns text on; null turns it off (no more visibility toggle).
      a.shaka.selectTextTrack(track ?? null);
    }
    const v = this.pc.video.current;
    if (!v) return;
    for (const t of Array.from(v.textTracks)) {
      const mine = (main?.origin === "native" && main.nativeTrack === t) || (second?.origin === "native" && second.nativeTrack === t);
      if (!a?.hls) t.mode = mine ? "hidden" : "disabled";
      else if (t.mode === "showing") t.mode = "hidden";
    }
  }

  /** The stream is an HLS one: which subtitle track hls.js reads (-1 for none). Undefined otherwise. */
  get hlsTrack(): number | undefined {
    return this.pc.attach?.hls?.subtitleTrack;
  }
  hlsPlaylist(index: number): string | undefined {
    return this.pc.attach?.hls?.subtitleTracks[index]?.url;
  }
  get initPts(): number | null {
    return this.pc.attach?.initPts ?? null;
  }
}

/** Audio and subtitle tracks the WebView finds inside a plain file. Returns how to stop following them. */
export function followFileTracks(a: Attach): () => void {
  const { pc, video: v } = a;
  let list: NativeAudioTrackList | undefined;
  const events = ["addtrack", "removetrack", "change"] as const;

  const onAudio = () => {
    // The list comes from the file itself (probe_local_audio): the WebView's empty one mustn't replace it.
    if (pc.audio.fromFile || !a.isCurrent()) return;
    const next = nativeAudio(v);
    if (next !== list) {
      events.forEach((e) => list?.removeEventListener(e, onAudio));
      list = next;
      events.forEach((e) => list?.addEventListener(e, onAudio));
    }
    pc.audio.listNative(Array.from(list ?? []), a);
  };

  const onText = () => {
    if (!a.isCurrent()) return;
    const tracks = Array.from(v.textTracks);
    if (a.hls) {
      for (const t of tracks) if (t.mode === "showing") t.mode = "hidden";
      return;
    }
    const src = pc.snap.source;
    // The file's subtitles are already listed from the file: the WebView's own copies stay off.
    const listed =
      (src?.providerId === "local" || src?.providerId === "downloads") &&
      src.subtitles?.some((t) => t.source === "embedded" || t.streamIndex != null || t.url.startsWith("embedded://"));
    if (listed) {
      for (const t of tracks) if (t.mode !== "disabled") t.mode = "disabled";
      pc.setNativeSubs([]);
      return;
    }
    const found: UnifiedSubTrack[] = [];
    tracks.forEach((t, i) => {
      if (t.kind !== "subtitles" && t.kind !== "captions") return;
      const id = `native-sub-${i}`;
      const chosen = pc.text.isChosen(id);
      if (t.mode === "showing") t.mode = chosen ? "hidden" : "disabled";
      else if (!chosen && t.mode !== "disabled") t.mode = "disabled";
      found.push({ id, label: t.label || t.language || `Track ${i + 1}`, lang: t.language || "und", origin: "native", nativeTrack: t });
    });
    pc.setNativeSubs(found);
  };

  v.addEventListener("loadedmetadata", onAudio);
  events.forEach((e) => v.textTracks.addEventListener(e, onText));
  onText();
  return () => {
    v.removeEventListener("loadedmetadata", onAudio);
    events.forEach((e) => {
      v.textTracks.removeEventListener(e, onText);
      list?.removeEventListener(e, onAudio);
    });
  };
}
