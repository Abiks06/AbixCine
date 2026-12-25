import { invoke, isTauri } from "@tauri-apps/api/core";
import type { StreamCandidate } from "../sources/types";
import { native, proxyUrl, streamGatewayActive, unwrapProxyUrl } from "../sources/native";
import { isHevcCodec } from "./hevcSupport";

/**
 * Online files the WebView can't open by itself (src-tauri/src/remote_media.rs): MKV with HEVC,
 * Dolby or DTS sound, AVI. FFmpeg rewrites them into a stream while they play.
 */

export interface RemoteAudioTrack {
  index: number;
  codec: string;
  channels?: number;
  language?: string;
  title?: string;
  isDefault: boolean;
}

export interface RemoteProbe {
  plays: boolean;
  videoCodec?: string | null;
  durationSec?: number | null;
  audio: RemoteAudioTrack[];
}

export interface RemoteStream {
  url: string;
  startOffsetSec: number;
}

/** How far a file is converted: opened as it is, repacked with web sound, or its picture re-encoded too. */
export type ConvertLevel = 0 | 1 | 2;

/** Containers the WebView opens rarely or never. */
const HARD_CONTAINER_RX = /\.(?:mkv|avi|m2ts|mts|ts|wmv|flv|mpe?g|vob|ogm)(?=$|[\s?#&"')\]])/i;
const THIS_PC_RX = /^https?:\/\/(?:localhost|[^/]*\.localhost|127\.|\[::1\])/i;

/** Can this stream go through the converter at all? It reads the file through the loopback gateway. */
export function canConvertOnline(c: StreamCandidate | undefined): c is StreamCandidate {
  if (!c || !native || !isTauri() || !streamGatewayActive()) return false;
  if (c.kind !== "file" || c.localPath) return false;
  const { url } = unwrapProxyUrl(c.url);
  return /^https?:/i.test(url) && !THIS_PC_RX.test(url);
}

/** Worth a look inside before playing: the addon, the name or the address says it may not open. */
export function mayNeedConversion(c: Pick<StreamCandidate, "url" | "notWebReady" | "hevc"> & { label?: string }): boolean {
  if (c.notWebReady || c.hevc) return true;
  let address = unwrapProxyUrl(c.url).url;
  try {
    address = decodeURIComponent(address);
  } catch {
    /* a stray % in the address */
  }
  return HARD_CONTAINER_RX.test(address) || HARD_CONTAINER_RX.test(c.label ?? "");
}

/** The least conversion that should play, going by what is in the file, and never less than `atLeast`. */
export function levelFor(probe: RemoteProbe | null, decodesHevc: boolean, otherAudio: boolean, atLeast: ConvertLevel): ConvertLevel {
  let level: ConvertLevel = probe && (!probe.plays || otherAudio) ? 1 : 0;
  if (probe && isHevcCodec(probe.videoCodec) && !decodesHevc) level = 2;
  return Math.max(level, atLeast) as ConvertLevel;
}

/** A picture no browser shows (DivX, MPEG-2, VC-1). Repacking keeps the picture, so it doesn't help. */
export function neverShows(videoCodec: string | null | undefined): boolean {
  return !!videoCodec && !isHevcCodec(videoCodec) && !/^(?:h264|avc1|vp8|vp9|av1)$/i.test(videoCodec);
}

/** What to try when a file didn't play at `level`; null when converting further can't help. */
export function convertFurther(level: ConvertLevel, videoCodec: string | null | undefined): ConvertLevel | null {
  if (level === 2 || neverShows(videoCodec)) return null;
  // Opened as it is with a known HEVC picture: repacking it would show the same black screen.
  if (isHevcCodec(videoCodec)) return 2;
  return level === 0 ? 1 : null;
}

/** The conversion stopped well before the film's end: its connection was cut for good. */
export function wasCutShort(atSec: number, durationSec: number): boolean {
  return durationSec > 0 && atSec < durationSec - 20;
}

let lastToken = 0;
/** Names a conversion. Grows across reloads too, because the Rust side outlives the page. */
export function nextRemoteToken(): number {
  lastToken = Math.max(lastToken + 1, Date.now());
  return lastToken;
}

const sourceAddress = (c: StreamCandidate) =>
  unwrapProxyUrl(c.url).proxied ? c.url : proxyUrl(c.url, c.headers, c.pageUrl);

export function probeRemote(c: StreamCandidate, token: number): Promise<RemoteProbe> {
  return invoke<RemoteProbe>("probe_remote_media", { url: sourceAddress(c), token });
}

export function startRemote(
  c: StreamCandidate,
  token: number,
  opts: { startAt: number; audioIndex: number | null; transcodeHevc: boolean },
): Promise<RemoteStream> {
  return invoke<RemoteStream>("start_remote_media", {
    url: sourceAddress(c),
    token,
    startAt: opts.startAt,
    audioIndex: opts.audioIndex,
    transcodeHevc: opts.transcodeHevc,
  });
}

/** Can the running conversion play from `atSec` on its own clock? */
export function remoteCovers(token: number, atSec: number): Promise<boolean> {
  if (atSec < 0) return Promise.resolve(false);
  return invoke<boolean>("remote_media_covers", { token, atSec }).catch(() => false);
}

export function stopRemote(token: number): void {
  if (token > 0) void invoke("stop_remote_media", { token }).catch(() => {});
}
