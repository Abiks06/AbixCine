import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Art } from "../components/Art";
import { Icon } from "../components/Icon";
import { encodeKey } from "../lib/catalog";
import { formatResolution } from "../lib/downloadRank";
import { fetchMissingDownloadSubtitles, openDownloadsFolder, removeDownloadedItem, type DownloadedEntry } from "../lib/downloads";
import { fmtSize } from "../lib/library";
import { useOnlineStatus } from "../lib/online";
import { markEpisodeWatched, restoreProgress } from "../lib/progress";
import { toast } from "../lib/toast";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";
import { canPlay, codeOf, nextFile, playUrl, seasonsOf, watchStates, type LocalFile, type LocalTitle } from "./titles";
import { TwoStep } from "./TwoStep";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const quality = (q?: number) => (q ? formatResolution(q) : "");
const folderOf = (path: string) => path.replace(/[\\/][^\\/]*$/, "");

/** Deletes the files and says how many are really gone: one that is open somewhere stays. */
async function remove(entries: DownloadedEntry[], what: string) {
  let gone = 0;
  let freed = 0;
  for (const e of entries) {
    if (!(await removeDownloadedItem(e.id, true))) continue;
    gone++;
    freed += e.fileSize || 0;
  }
  if (!gone) return;
  toast(gone === entries.length ? `Deleted ${what}. ${fmtSize(freed)} freed.` : `Deleted ${gone} of ${entries.length} files. The others are in use.`, { icon: gone === entries.length ? "check" : "info" });
}

/** One title, opened in its place on the shelf: its files by season, and everything to do with them. */
export function LocalPanel({ title: t, onClose, onName }: { title: LocalTitle; onClose: () => void; onName?: () => void }) {
  const nav = useNavigate();
  const online = useOnlineStatus();
  const states = watchStates(t);
  const next = nextFile(states);
  const seasons = seasonsOf(t);
  const [chosen, setChosen] = useState<string>();
  const season = seasons.find((s) => s.id === chosen) ?? seasons.find((s) => s.files.some((x) => x.at === next)) ?? seasons[0];
  const tabs = useSlidingIndicator();
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    // The card it belongs to stays in view above it.
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    box.current?.scrollIntoView?.({ block: "nearest", behavior: calm ? "auto" : "smooth" });
  }, [t.id]);

  const file = t.files[next];
  const play = (f: LocalFile) => nav(playUrl(t, f), { viewTransition: true, state: { from: "app", offline: true, quick: true, media: t.media } });
  const mark = (f: LocalFile, watched: boolean) => markEpisodeWatched({ ...t.media, canonicalKey: t.keys[0] }, f.season ?? 1, f.episode, watched, 1440, t.keys);
  const mine = t.files.flatMap((f) => (f.entry ? [f.entry] : []));
  const seen = t.isFilm ? [] : t.files.flatMap((f, i) => (f.entry && states[i].watched ? [f.entry] : []));
  const noSubs = t.isFilm && file?.entry && !file.subtitles;
  const resume = states[next]?.part > 0;

  return (
    <section className="lo" ref={box} aria-label={t.media.title}>
      {(t.media.backdrop || t.media.poster) && <div className="lo-pic" aria-hidden><Art media={t.media} variant="backdrop" size="md" /></div>}
      <button type="button" className="icon-btn lo-close" aria-label={`Close ${t.media.title}`} title="Close (Esc)" onClick={onClose}><Icon name="x" size={16} /></button>
      <div className="lo-head">
        <h3>{t.media.title}</h3>
        <p className="lo-meta">
          {[t.media.year, t.isFilm ? quality(t.quality) : plural(t.files.length, "episode"), fmtSize(t.size), mine.length < t.files.length && (mine.length ? "some in your own folders" : "in your own folder")].filter(Boolean).join(" · ")}
        </p>
        {t.media.overview && t.key && <p className="lo-story">{t.media.overview}</p>}
        <div className="lo-acts">
          {file && canPlay(t, file) && (
            <button type="button" className="btn play" onClick={() => play(file)}>
              <Icon name="play" size={16} /> {[resume ? "Resume" : states[next]?.watched ? "Watch again" : "Play", codeOf(t, file)].filter(Boolean).join(" ")}
            </button>
          )}
          {onName && !t.key && <button type="button" className={`btn ${file && canPlay(t, file) ? "glass" : "play"}`} onClick={onName}><Icon name="search" size={16} /> What is this?</button>}
          {t.key && <Link className="btn glass" to={`/title/${encodeKey(t.key)}`} state={{ seed: t.media }} viewTransition>More info</Link>}
          {noSubs && online && <SubtitleButton entry={file.entry!} className="btn glass">Get subtitles</SubtitleButton>}
          {seen.length > 0 && seen.length < mine.length && (
            <TwoStep className="btn glass" ask={`Delete ${plural(seen.length, "episode")}, ${fmtSize(seen.reduce((n, e) => n + e.fileSize, 0))}`} onYes={() => void remove(seen, plural(seen.length, "watched episode"))}>Delete watched</TwoStep>
          )}
          {mine.length > 0 && (
            <TwoStep className="btn glass" label={`Delete ${t.media.title} from this PC`} ask={`Delete ${t.isFilm ? "the film" : plural(mine.length, "episode")}, ${fmtSize(mine.reduce((n, e) => n + e.fileSize, 0))}`} onYes={() => void remove(mine, `“${t.media.title}”`)}><Icon name="trash" size={16} /></TwoStep>
          )}
        </div>
        <div className="lo-more">
          {onName && t.key && <button type="button" className="link-btn" onClick={onName}>Wrong title?</button>}
          {file && mine.length > 0 && <button type="button" className="link-btn" onClick={() => void openDownloadsFolder(folderOf(file.path))}>Open the folder</button>}
        </div>
      </div>

      {!t.isFilm && season && (
        <div className="lo-eps">
          <div className="lo-seasons">
            {seasons.length > 1 ? (
              <div className="seg-pills" role="tablist" aria-label={`Seasons of ${t.media.title}`} ref={tabs}>
                {seasons.map((s) => (
                  <button key={s.id} type="button" role="tab" aria-selected={s === season} className={s === season ? "on" : ""} onClick={() => setChosen(s.id)}>{s.label}</button>
                ))}
              </div>
            ) : <h4>{season.label}</h4>}
            {season.total ? <span className="shelf-note">{season.have === season.total ? "Every episode is here" : `${season.have} of ${season.total} episodes are here`}</span> : null}
          </div>
          <ol>
            {season.files.map(({ file: f, at }) => {
              const s = states[at];
              const name = f.name || (f.episode != null ? `Episode ${f.episode}` : f.path.split(/[\\/]/).pop());
              const code = codeOf(t, f) || String(name);
              return (
                <li key={f.id} className={`lo-ep ${at === next && !s.watched ? "next" : ""} ${s.watched ? "seen" : ""}`}>
                  <button type="button" className="lo-ep-play" disabled={!canPlay(t, f)} aria-label={`${s.part > 0 ? "Resume" : "Play"} ${code}, ${name}`} onClick={() => play(f)}>
                    <b>{f.episode ?? <Icon name="film" size={15} />}</b>
                    <span>
                      <strong>{name}</strong>
                      <small>{[s.watched ? "Watched" : s.minutesLeft ? `${s.minutesLeft} min left` : "", quality(f.quality), fmtSize(f.size), f.subtitles && "Subtitles", !f.entry && "Your folder"].filter(Boolean).join(" · ")}</small>
                    </span>
                    <Icon name="play" size={16} />
                    {s.part > 0 && <i className="lo-part" style={{ transform: `scaleX(${s.part})` }} aria-hidden />}
                  </button>
                  {f.episode != null && t.keys.length > 0 && (
                    <button
                      type="button"
                      className={`icon-btn ${s.watched ? "on" : ""}`}
                      aria-pressed={s.watched}
                      aria-label={`${code} watched`}
                      title={s.watched ? "Mark as not watched" : "Mark as watched"}
                      onClick={() => {
                        const before = mark(f, !s.watched);
                        toast(`${code} marked as ${s.watched ? "not watched" : "watched"}`, { icon: "check", action: { label: "Undo", run: () => (before ? restoreProgress(before) : void mark(f, s.watched)) } });
                      }}
                    >
                      <Icon name="check" size={16} />
                    </button>
                  )}
                  {f.entry && !f.subtitles && online && <SubtitleButton entry={f.entry} className="icon-btn" label={`Get subtitles for ${code}`}><Icon name="subtitles" size={16} /></SubtitleButton>}
                  {f.entry && <TwoStep className="icon-btn" label={`Delete ${code}`} ask={`Delete ${fmtSize(f.size)}`} onYes={() => void remove([f.entry!], code)}><Icon name="trash" size={16} /></TwoStep>}
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </section>
  );
}

function SubtitleButton({ entry, className, label, children }: { entry: DownloadedEntry; className: string; label?: string; children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={className}
      disabled={busy}
      aria-label={label}
      title={label}
      onClick={() => {
        setBusy(true);
        void fetchMissingDownloadSubtitles(entry).finally(() => setBusy(false));
      }}
    >
      {busy ? <span className="mini-spin" aria-label="Looking for subtitles" /> : children}
    </button>
  );
}
