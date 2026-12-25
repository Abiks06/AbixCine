import { invoke, isTauri } from "@tauri-apps/api/core";
import type { DownloadedEntry } from "./downloads";
import { isHevcCodec } from "./hevcSupport";

/** What to hand `prewarm_local_media`: the file the player will most likely open next. */
export type LocalPrewarmPick = { path: string; transcodeHevc: boolean };

/** Rust's answer: a finished copy (or a file that plays as is), work under way, or not possible here. */
export type LocalPrewarmState = "ready" | "warming" | "skipped";

/**
 * Choose the downloaded copy of the next episode to prepare ahead of time, or null when there is
 * nothing to prepare: a web-ready file the player opens directly. Mirrors the player's choices
 * (best quality first; HEVC this WebView can't decode is converted, and so is a file whose codec
 * isn't known yet, since Rust only converts what turns out to be HEVC). `decodesHevc` is asked about
 * the height of that copy: many chips manage 1080p but not 4K.
 */
export function pickLocalPrewarm(entries: DownloadedEntry[], decodesHevc: (height?: number) => boolean): LocalPrewarmPick | null {
  const best = [...entries]
    .filter((e) => e.filePath)
    .sort((a, b) => (b.quality ?? 0) - (a.quality ?? 0) || b.downloadedAt - a.downloadedAt)[0];
  if (!best) return null;
  const hevcDecodes = decodesHevc(best.quality);
  const hevcBlocked = isHevcCodec(best.videoCodec) && !hevcDecodes;
  if (best.webReady && !hevcBlocked) return null;
  return {
    path: best.filePath,
    transcodeHevc: !hevcDecodes && (!best.videoCodec || isHevcCodec(best.videoCodec)),
  };
}

/** How long to wait before asking again after a "skipped" or failed pre-warm. */
export const PREWARM_RETRY_MS = 20_000;

/** Done asking: a ready copy, or FFmpeg already on it. "skipped" and failures are worth a retry. */
export function prewarmSettled(state: LocalPrewarmState | null): boolean {
  return state === "ready" || state === "warming";
}

/** The watch route a pre-warm serves (Next lands there): title, season, episode and audio track. */
export function localPrewarmRoute(
  mediaKey: string,
  episode: number | null | undefined,
  season?: number | null,
  audio?: string | null,
): string {
  return `${mediaKey}|${season ?? ""}|${episode ?? ""}|${audio ?? ""}`;
}

/** Start preparing the next episode's file in the background (own FFmpeg, below-normal priority). */
export function prewarmLocal(pick: LocalPrewarmPick): Promise<LocalPrewarmState | null> {
  if (!isTauri()) return Promise.resolve(null);
  return invoke<LocalPrewarmState>("prewarm_local_media", {
    path: pick.path,
    ...(pick.transcodeHevc ? { transcodeHevc: true } : {}),
  }).catch(() => null);
}

/** Stop a pre-warm that's still running (the viewer left the player). */
export function cancelLocalPrewarm(): void {
  if (!isTauri()) return;
  void invoke("cancel_local_prewarm").catch(() => {});
}
