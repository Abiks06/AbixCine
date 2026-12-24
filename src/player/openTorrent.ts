import { invoke, isTauri } from "@tauri-apps/api/core";
import type { StreamCandidate } from "../sources/types";
import type { Attach } from "./attach";

/** Rust answers with an address, or with a record that holds one under a few names. */
function readStream(info: unknown): { id: number | null; url: string } {
  if (typeof info === "string") return { id: null, url: info.trim() };
  const rec = info && typeof info === "object" ? (info as Record<string, unknown>) : {};
  const url = [rec.url, rec.streamUrl, rec.stream_url].find((x): x is string => typeof x === "string") ?? "";
  return { id: typeof rec.id === "number" && Number.isFinite(rec.id) ? rec.id : null, url: url.trim() };
}

export async function openTorrent(a: Attach, target: StreamCandidate) {
  if (!isTauri()) return a.fail("torrent playback requires the desktop app");
  const { pc } = a;
  pc.setPreparing("torrent");
  const giveUp = (why: string) => {
    pc.setPreparing(null);
    a.fail(why);
  };
  try {
    const supported = await invoke<boolean>("torrent_is_supported").catch(() => false);
    if (!a.isCurrent()) return;
    if (!supported) return giveUp("torrent streaming is not enabled in this build");
    const rawIdx = (target as { fileIdx?: unknown }).fileIdx;
    const { id, url } = readStream(
      await invoke<unknown>("torrent_start_stream", {
        magnetOrHash: target.url.trim(),
        fileIdx: typeof rawIdx === "number" && Number.isFinite(rawIdx) ? rawIdx : null,
      }),
    );
    const usable = /^https?:\/\//i.test(url);
    if (!a.isCurrent() || !usable) {
      if (id != null) void invoke("torrent_stop", { id }).catch(() => {});
      if (a.isCurrent()) giveUp("torrent stream returned an invalid URL");
      return;
    }
    a.torrentId = id;
    pc.setPreparing(null);
    a.loadPlain(url);
  } catch (error: unknown) {
    if (a.isCurrent()) giveUp(`torrent stream failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
