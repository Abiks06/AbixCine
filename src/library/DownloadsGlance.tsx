import { Link } from "react-router-dom";
import { Icon } from "../components/Icon";
import { useBatchDownloads, useUnavailableEpisodes } from "../lib/batchDownload";
import { encodeKey } from "../lib/catalog";
import { formatResolution } from "../lib/downloadRank";
import { asksAboutServer, pauseAllDownloads, pauseDownload, resumeDownload, serverTrouble, useDownloads, type DownloadedEntry, type DownloadJob } from "../lib/downloads";
import { fmtSize } from "../lib/library";
import { Bar, nameOf, percentOfTransfer, Poster } from "./Downloads";
import { arrange, finished, groupLine, overall, statusLine, type Transfer } from "./transfers";

/** How many fit before it stops being a glance. */
const MOST = 5;

/** The downloads from any page: how far they are and the one thing to do about each. The rest is on their own page. */
export function DownloadsGlance({ onClose }: { onClose: () => void }) {
  const { jobs, items } = useDownloads();
  const batch = useBatchDownloads();
  const lost = useUnavailableEpisodes().length;
  const now = arrange(jobs, batch, items);
  const rows = [...now.answer, ...now.active, ...now.paused, ...now.failed];
  const more = rows.length - MOST;
  const done = rows.length ? [] : finished(items, 3);
  const all = "/library?tab=downloads";
  return (
    <>
      <div className="menu-scrim" onClick={onClose} />
      <div className="dl-queue-pop" role="dialog" aria-label="Downloads queue">
        <header>
          <strong>Downloads</strong>
          <Link to={all} className="link-btn" onClick={onClose} viewTransition>All downloads</Link>
        </header>
        {rows.length > 0 && <p>{batch.offline ? "No connection. They go on by themselves when it's back." : overall(now) || "Nothing is downloading"}</p>}
        <ul>
          {rows.slice(0, MOST).map((t) => <Glance key={t.id} t={t} items={items} asks={now.answer.includes(t)} onClose={onClose} />)}
          {done.map((f) => (
            <li key={f.id}>
              <Poster id={f.key} title={f.title} items={items} />
              <div className="tf-main">
                <strong>{f.title}{f.season != null ? ` · ${f.season === 0 ? "Specials" : `Season ${f.season}`}` : ""}</strong>
                <p>{["Saved", f.quality && formatResolution(f.quality), fmtSize(f.size)].filter(Boolean).join(" · ")}</p>
              </div>
              <Link className="btn glass sm" to={playSaved(f.entry)} state={{ from: "app", offline: true, quick: true }} onClick={onClose} viewTransition>Play</Link>
            </li>
          ))}
        </ul>
        {(more > 0 || lost > 0) && (
          <Link to={all} className="dl-more" onClick={onClose} viewTransition>
            {[more > 0 && `${more} more`, lost > 0 && `${lost} episode${lost === 1 ? "" : "s"} no server had`].filter(Boolean).join(" · ")}
          </Link>
        )}
        {!rows.length && !done.length && <p>Nothing is downloading.</p>}
      </div>
    </>
  );
}

function playSaved(e: DownloadedEntry) {
  const q = new URLSearchParams({ ...(!e.isFilm && e.episode != null ? { s: String(e.season ?? 1), e: String(e.episode) } : {}), ...(e.audio === "sub" || e.audio === "dub" ? { a: e.audio } : {}), srv: "downloads" });
  return `/watch/${encodeKey(e.canonicalKey)}?${q}`;
}

function Glance({ t, items, asks, onClose }: { t: Transfer; items: DownloadedEntry[]; asks: boolean; onClose: () => void }) {
  const j = t.jobs[0] as DownloadJob | undefined;
  const one = t.jobs.length === 1 && !t.finding;
  const failed = !asks && j?.status === "failed";
  const paused = j?.status === "paused";
  const name = one && j && !j.isFilm ? `${nameOf(t)}, episode ${j.episode ?? "?"}` : nameOf(t);
  const again = () => void Promise.all(t.jobs.map((x) => resumeDownload(x.id)));
  return (
    <li className={failed ? "failed" : ""}>
      <Poster id={t.key} title={t.title} poster={t.poster} items={items} />
      <div className="tf-main">
        <strong>{name}</strong>
        <p>{asks ? (j && asksAboutServer(j) ? serverTrouble(j) : "Not in the resolution you asked for") : one && j ? statusLine(j) : failed ? `${t.jobs.length} episodes stopped` : paused ? `${t.jobs.length} episodes paused` : groupLine(t)}</p>
        {!asks && !failed && <Bar percent={percentOfTransfer(t)} />}
      </div>
      {asks ? <Link className="btn glass sm" to="/library?tab=downloads" onClick={onClose} viewTransition>Choose</Link>
      : failed || paused ? <button type="button" className="icon-btn" aria-label={`${failed ? "Try again" : "Resume"}: ${name}`} title={failed ? "Try again" : "Resume"} onClick={again}><Icon name={failed ? "refresh" : "play"} size={15} /></button>
      : j && j.status !== "remuxing" && <button type="button" className="icon-btn" aria-label={`Pause: ${name}`} title="Pause" onClick={() => void (one ? pauseDownload(j.id) : pauseAllDownloads({ canonicalKey: t.key, season: t.season }))}><Icon name="pause" size={15} /></button>}
    </li>
  );
}
