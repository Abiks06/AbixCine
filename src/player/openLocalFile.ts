import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { canDecodeHevc, isHevcCodec } from "../lib/hevcSupport";
import type { RemoteAudioTrack } from "../lib/remoteMedia";
import { localFileUrl } from "../sources/native";
import type { StreamCandidate } from "../sources/types";
import type { Attach } from "./attach";

type Prepared = string | { url: string; isHls?: boolean; durationSec?: number | null; startOffsetSec?: number | null };

const positive = (n: number | null | undefined) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined);

/**
 * Plays a file on this PC: as it is when the WebView can, else through a copy FFmpeg makes (another
 * audio track, a format it can't decode, a container it can't read).
 */
export function openLocalFile(a: Attach, target: StreamCandidate, path: string) {
  const { pc } = a;
  const audioIndex = pc.audio.fileTrack;
  const forced = pc.forceRemux;
  pc.forceRemux = false;
  // HEVC this WebView can't decode at this size goes straight to a converted (H.264) stream.
  const noHevc = pc.convertPicture || !canDecodeHevc(target.probe?.quality ?? target.quality);
  const hevcBlocked = isHevcCodec(target.localVideoCodec) && noHevc;

  /** WebView2 can't list or switch a file's audio tracks, so the list comes from the file itself. */
  const listAudio = () => {
    if (!isTauri()) return;
    invoke<RemoteAudioTrack[]>("probe_local_audio", { path })
      .then((list) => {
        if (!a.isCurrent() || list.length < 2) return;
        const byDefault = Math.max(0, list.findIndex((t) => t.isDefault));
        pc.audio.offerFile(list, audioIndex ?? byDefault);
        if (audioIndex == null) pc.audio.preferInFile(byDefault);
      })
      .catch(() => {});
  };

  const prepare = (forceRemux: boolean) => {
    let preparing = true;
    let unlisten: UnlistenFn | null = null;
    const stopListening = () => {
      preparing = false;
      unlisten?.();
      unlisten = null;
    };
    a.onClose(stopListening);
    pc.setPreparing("local");
    void listen<{ path: string; percent: number }>("abx://local-prepare-progress", (e) => {
      if (a.isCurrent() && e.payload?.path === path && Number.isFinite(e.payload.percent)) pc.store.set({ preparePct: e.payload.percent });
    })
      .then((fn) => {
        // Already prepared, or a different stream by now: nothing left to report.
        if (preparing) unlisten = fn;
        else fn();
      })
      .catch(() => {});

    invoke<Prepared>("prepare_local_media", {
      path,
      ...(audioIndex != null ? { audioIndex } : {}),
      ...(forceRemux ? { forceRemux: true } : {}),
      ...(pc.resumeAt > 4 ? { startAt: pc.resumeAt } : {}),
      // Rust only converts when the file really is HEVC. A file known to be another codec
      // skips the flag, so its cached copy is found before ffprobe runs on a replay.
      ...(noHevc && (!target.localVideoCodec || isHevcCodec(target.localVideoCodec)) ? { transcodeHevc: true } : {}),
    })
      .then(async (raw) => {
        stopListening();
        if (!a.isCurrent()) return;
        const out = typeof raw === "string" ? { url: raw } : raw;
        const knownDurationSec = positive(out.durationSec);
        const startOffsetSec = positive(out.startOffsetSec) ?? 0;
        a.repacked = forceRemux || !!out.isHls;
        pc.setPreparing(null);
        pc.store.set({ mediaOffset: startOffsetSec });
        if (knownDurationSec) pc.setKnownDuration(knownDurationSec);
        if (out.isHls) {
          await a.openHls(out.url, target, { startPosition: Math.max(0, pc.resumeAt - startOffsetSec), isLocal: true, knownDurationSec });
        } else {
          a.loadPlain(localFileUrl(out.url));
        }
        listAudio();
      })
      .catch((error: unknown) => {
        stopListening();
        if (!a.isCurrent()) return;
        pc.setPreparing(null);
        a.fail(`audio conversion failed: ${error instanceof Error ? error.message : String(error)}`);
      });
  };

  if (!forced && target.localWebReady && audioIndex == null && !pc.localPrepared && !pc.convertPicture && !hevcBlocked) {
    a.prepareInstead = () => {
      pc.localPrepared = true;
      prepare(true);
    };
    a.loadPlain(localFileUrl(path));
    listAudio();
  } else {
    prepare(forced);
  }
}
