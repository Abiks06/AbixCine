import { isTauri } from "@tauri-apps/api/core";
import { useMemo } from "react";
import { Link } from "react-router-dom";
import { useDownloadPrefs } from "../lib/downloadOverrides";
import { rankDownloadOptions } from "../lib/downloadRank";
import { startDownload } from "../lib/downloads";
import type { MediaDetail, PlaybackRequest } from "../lib/types";
import { ServerPicker } from "../servers/ServerPicker";
import { candKey } from "../sources/registry";
import { useSourceSession } from "../sources/useSourceSession";
import { Icon } from "./Icon";

/** Other working servers listed before "Show more": enough to choose from without a scroll. */
const LISTED = 4;

/**
 * Servers card on the title page. It previews the same source session the player will use, so
 * by the time you press Play the stream is usually already found, and nothing is looked up twice.
 */
export function SmartSource({
  req,
  what,
  detail,
  onPlay,
}: {
  req: PlaybackRequest;
  what: string;
  detail?: MediaDetail;
  onPlay: (server?: string) => void;
}) {
  const { snap, recheck } = useSourceSession(req, 1);
  const dlPrefs = useDownloadPrefs(detail?.canonicalKey ?? req.media.key);
  const rankedBackups = useMemo(
    () => (snap ? rankDownloadOptions(snap.candidates, dlPrefs.quality) : []),
    [snap, dlPrefs.quality],
  );
  return (
    <aside className="sv-card" aria-busy={!snap || undefined}>
      <h3>Servers for {what}</h3>
      {!snap ? (
        <p>Looking…</p>
      ) : snap.lanes.length === 0 ? (
        <>
          <p>Every server is switched off.</p>
          <Link className="btn glass sm" to="/settings#sources" viewTransition><Icon name="gear" size={16} /> Choose servers</Link>
        </>
      ) : (
        <ServerPicker
          snap={snap}
          limit={LISTED}
          // AbixCine's own choice is plain Play; naming a server makes it the one for this show.
          onPick={(c) => onPlay(snap.pick && candKey(snap.pick) === candKey(c) ? undefined : candKey(c))}
          onLookAgain={recheck}
          onDownload={
            isTauri()
              ? (c) =>
                  void startDownload(req, c, detail, undefined, {
                    fallbacks: rankedBackups.filter((x) => x !== c).slice(0, 6),
                    preferredQuality: dlPrefs.quality,
                    preferredFormat: dlPrefs.format,
                    replaceExisting: true,
                    picked: true,
                  })
              : undefined
          }
        />
      )}
    </aside>
  );
}
