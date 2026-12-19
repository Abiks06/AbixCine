import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, type RefObject } from "react";
import { getDownloadJobs } from "./downloads";
import { getSettings } from "./settings";

/**
 * Downloads give way to the film. While a stream plays, its buffer says how much room the
 * connection has: a full one lets downloads run flat out, a thin one slows them, and a stalled
 * film brings them almost to a stop. The limit itself is applied in Rust (src-tauri/src/pace.rs).
 */
const KB = 1024;
/** A web player's buffer can't be seen, so downloads keep to a steady, modest rate. */
export const EMBED_RATE = 2048 * KB;
const TICK_MS = 2500;
/** Rust forgets a limit after 20 s, so it is repeated well before that. */
const RENEW_MS = 8000;

/** Bytes per second for downloads; 0 means no limit. */
export function paceFor(p: { embed: boolean; waiting: boolean; paused?: boolean; ahead: number; left: number }): number {
  if (p.embed) return EMBED_RATE;
  if (p.paused) return 0;
  // The rest of the film is already here: nothing left to compete with.
  if (p.ahead >= p.left - 1) return 0;
  if (p.waiting || p.ahead < 8) return 256 * KB;
  if (p.ahead < 25) return 1024 * KB;
  return 0;
}

export function useDownloadPace(o: {
  video: RefObject<HTMLVideoElement>;
  embed: boolean;
  /** Playing a file from this PC: it doesn't use the connection. */
  local: boolean;
  /** Read at each tick. */
  bufferEnd: (v: HTMLVideoElement) => number;
}) {
  const { video, embed, local, bufferEnd } = o;
  useEffect(() => {
    if (!isTauri() || local) return;
    let last = 0;
    let sentAt = 0;
    const send = (rate: number) => {
      if (rate === last && (rate === 0 || Date.now() - sentAt < RENEW_MS)) return;
      last = rate;
      sentAt = Date.now();
      void invoke("download_pace", { bytesPerSec: rate }).catch(() => {});
    };
    const tick = () => {
      const busy = getSettings().yieldDownloads !== false && getDownloadJobs().some((j) => j.status === "downloading" || j.status === "queued");
      const v = video.current;
      if (!busy || (!embed && !v)) return send(0);
      if (embed) return send(EMBED_RATE);
      if (v!.paused) return send(0);
      send(
        paceFor({
          embed,
          paused: v!.paused,
          waiting: !v!.paused && v!.readyState < 3,
          ahead: Math.max(0, bufferEnd(v!) - v!.currentTime),
          left: Number.isFinite(v!.duration) ? v!.duration - v!.currentTime : Infinity,
        }),
      );
    };
    tick();
    const timer = window.setInterval(tick, TICK_MS);
    return () => {
      window.clearInterval(timer);
      send(0);
    };
  }, [video, embed, local, bufferEnd]);
}
