/**
 * Scrub previews (lib/trickplay): one engine per stream, opened lazily on the first hover of
 * the seek bar. Split out of Player.tsx (PERF-06); behaviour is unchanged.
 */
import { useEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { LocalSheets, TrickplayEngine } from "../../lib/trickplay";
import { playbackUrl } from "../../sources/native";
import type { StreamCandidate } from "../../sources/types";
import { useHover, type createHoverStore } from "../Playhead";

const SHEETS_DELAY_MS = 10_000;

export function useTrickplay(opts: {
  video: RefObject<HTMLVideoElement>;
  curRef: MutableRefObject<StreamCandidate | undefined>;
  hoverStore: ReturnType<typeof createHoverStore>;
  sourceUrl: string | undefined;
  retrySeq: number;
  isEmbed: boolean;
  /** The file on this PC being played, if it is one: its previews are made ahead of time. */
  localPath: string | undefined;
}): string | null {
  const { video, curRef, hoverStore, sourceUrl, retrySeq, isEmbed, localPath } = opts;
  const trickRef = useRef<TrickplayEngine | null>(null);
  const [thumb, setThumb] = useState<string | null>(null);
  const sheetsRef = useRef<LocalSheets | null>(null);
  useEffect(() => {
    if (!localPath || !isTauri()) return;
    // Not in the first seconds: opening the film (and converting it, sometimes) comes first.
    const t = window.setTimeout(() => {
      sheetsRef.current = new LocalSheets(localPath);
    }, SHEETS_DELAY_MS);
    return () => {
      window.clearTimeout(t);
      sheetsRef.current?.dispose();
      sheetsRef.current = null;
    };
  }, [localPath]);
  const hoverBucket = useHover(hoverStore, (p) => (p ? Math.floor(p.t / 5) : -1));

  useEffect(() => {
    setThumb(null);
    return () => {
      trickRef.current?.dispose();
      trickRef.current = null;
    };
  }, [sourceUrl, retrySeq]);
  useEffect(() => {
    if (hoverBucket < 0) return;
    const c = curRef.current;
    const v = video.current;
    if (!c || !v || isEmbed || /^magnet:/i.test(c.url)) return;
    const kind = c.kind === "hls" ? "hls" : c.kind === "file" ? "file" : null;
    if (!kind) return;
    // Files play from what the player actually loaded; HLS flows through the loopback gateway to avoid buffered IPC stalls.
    const src = kind === "file" ? v.currentSrc || c.url : playbackUrl(c.url);
    if (!src) return;
    let live = true;
    let t = 0;
    const at = hoverBucket * 5 + 2.5;
    void (sheetsRef.current?.frameAt(at) ?? Promise.resolve(null)).then((ready) => {
      if (!live) return;
      if (ready) return setThumb(ready);
      // Remuxed/transcoded local files play via hls.js MSE blob: URLs, which a second <video> cannot open.
      if (kind === "file" && src.startsWith("blob:")) return;
      t = window.setTimeout(() => {
        trickRef.current ??= new TrickplayEngine(kind, src);
        void trickRef.current.frameAt(at).then((url) => {
          if (live && url) setThumb(url);
        });
      }, 90);
    });
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [hoverBucket, isEmbed]); // eslint-disable-line react-hooks/exhaustive-deps
  return thumb;
}
