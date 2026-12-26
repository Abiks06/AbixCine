import { DownloadPrefsPill } from "../../components/DownloadControl";
import { openQualityReviewModal } from "../../components/DownloadQualityModal";
import { Icon } from "../../components/Icon";
import { SmartOfflinePill } from "../../components/SmartOfflinePill";
import { fmtSpeed } from "../../lib/downloads";
import type { SeasonModel, TitleModel } from "../useTitle";
import type { Downloads } from "./Episodes";
import { Sheet } from "../../home/Over";
import { getWords } from "./words";

/** Everything about having this season on the PC. */
export function SeasonPanel({ t, s, downloads, mediaKey, onClose }: { t: TitleModel; s: SeasonModel; downloads: Downloads; mediaKey: string; onClose: () => void }) {
  const { action, progress: p, batch } = downloads;
  const speed = fmtSpeed(p.speedBps);
  const now = [
    batch && `Adding episode ${batch.currentEp ?? "…"} (${batch.queued} of ${batch.total})`,
    p.active > 0 && `${p.active} downloading`,
    p.awaitingQuality > 0 && `${p.awaitingQuality} waiting for you to choose`,
    p.paused > 0 && `${p.paused} paused`,
    p.failed > 0 && `${p.failed} failed`,
    speed,
  ].filter(Boolean);
  return (
    <Sheet title={s.number > 0 ? `Season ${s.number} downloads` : "Specials, downloads"} onClose={onClose}>
      <section>
        {downloads.bar ? (
          <>
            <p className="nt-big">{p.completed} of {p.total} episodes on this PC</p>
            <div className="nt-meter" role="progressbar" aria-label="Season download progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(p.percent)}>
              <i style={{ transform: `scaleX(${Math.max(0.01, p.percent / 100)})` }} />
              <b style={{ transform: `scaleX(${Math.max(0, p.completedPercent / 100)})` }} />
            </div>
            <p role="status">{[`${Math.round(p.percent)}%`, ...now].join(", ")}</p>
            {(p.downloadingQualities.length > 0 || p.downloadedQualities.length > 0) && (
              <p>{[p.downloadedQualities.length > 0 && `Saved in ${p.downloadedQualities.join(" and ")}`, p.downloadingQualities.length > 0 && `Downloading ${p.downloadingQualities.join(" and ").replaceAll("Up to", "up to")}`].filter(Boolean).join(". ")}</p>
            )}
          </>
        ) : (
          <p>None of these episodes are on this PC yet.</p>
        )}
        <div className="nt-acts">
          {action.kind === "get" && (
            <button type="button" className="nh-play" onClick={downloads.get}><Icon name="download" size={18} /> {getWords(action, p.completed)}</button>
          )}
          {p.awaitingQuality > 0 && <button type="button" className="nh-play" onClick={() => openQualityReviewModal()}>Choose quality</button>}
          {p.active > 0 && <button type="button" className="nh-side word" onClick={downloads.pause}><Icon name="pause" size={18} /> Pause</button>}
          {(p.paused > 0 || p.failed > 0) && <button type="button" className="nh-side word" onClick={downloads.resume}><Icon name="play" size={18} /> Resume</button>}
          {downloads.canStop && (downloads.confirming ? (
            <>
              <button type="button" className="nh-side word bad" onClick={downloads.end}>Stop them all</button>
              <button type="button" className="nh-side word" onClick={downloads.keep}>Keep going</button>
            </>
          ) : (
            <button type="button" className="nh-side word" onClick={downloads.stop}><Icon name="x" size={18} /> Stop</button>
          ))}
        </div>
      </section>
      <section>
        <h3>Quality</h3>
        <p>For everything you download.</p>
        <DownloadPrefsPill align="left" />
      </section>
      <section>
        <h3>Keep the next episodes here</h3>
        <p>AbixCine downloads them as you watch.</p>
        <SmartOfflinePill canonicalKey={t.canonicalKey} mediaKey={mediaKey} title={t.d.title} align="left" label="Set it up" />
      </section>
    </Sheet>
  );
}
