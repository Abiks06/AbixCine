import { useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Art } from "../components/Art";
import { DownloadPrefsPill } from "../components/DownloadControl";
import { Icon } from "../components/Icon";
import { dismissUnavailable, retryUnavailable, unavailableKey, useBatchDownloads, useUnavailableEpisodes } from "../lib/batchDownload";
import { encodeKey, peekDetail } from "../lib/catalog";
import { formatResolution } from "../lib/downloadRank";
import {
  asksAboutServer,
  cancelAllDownloads,
  cancelDownload,
  clearFailedDownloads,
  ensureDownloadFolder,
  findOfflineDetail,
  formatDownloadQuality,
  lacksTheSize,
  openDownloadsFolder,
  pauseAllDownloads,
  pauseDownload,
  resolveQualityMismatch,
  resumeDownload,
  serverTrouble,
  startsOver,
  switchDownloadToNextServer,
  useDownloads,
  type DownloadedEntry,
  type DownloadJob,
} from "../lib/downloads";
import { fmtAgo } from "../lib/format";
import { fmtSize } from "../lib/library";
import type { Media } from "../lib/types";
import { arrange, episodeList, finished, groupLine, overall, percentOf, statusLine, unfound, type Transfer } from "./transfers";
import { TwoStep } from "./TwoStep";

const n = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** What is being downloaded, what it needs from the viewer, and what came of it. What is saved is in Library. */
export function Downloads() {
  const { jobs, items, root, switchingIds } = useDownloads();
  const batch = useBatchDownloads();
  const missed = useUnavailableEpisodes();
  const now = arrange(jobs, batch, items);
  const lost = useMemo(() => unfound(missed), [missed]);
  const done = useMemo(() => finished(items), [items]);
  const row = { items, switching: switchingIds };
  const activeJobs = now.active.flatMap((t) => t.jobs);
  const pausedJobs = now.paused.flatMap((t) => t.jobs);
  const failedJobs = now.failed.flatMap((t) => t.jobs);
  const quiet = !now.answer.length && !now.active.length && !now.paused.length && !now.failed.length && !lost.length;

  return (
    <div className="tf">
      <div className="ls-bar">
        <p className="tf-now" role="status">{batch.offline ? "No connection. Downloads go on by themselves when it's back." : overall(now) || (batch.active ? "Finding servers" : "Nothing is downloading")}</p>
        <span className="grow" />
        <DownloadPrefsPill />
        {root && <button type="button" className="btn glass sm" title={root} onClick={() => void openDownloadsFolder(root)}><Icon name="folder" size={15} /> Open folder</button>}
      </div>

      <Part label="Needs your answer" list={now.answer} acts={null}>
        {(t) => (asksAboutServer(t.jobs[0]) ? <ServerAnswer key={t.id} t={t} {...row} /> : <Answer key={t.id} t={t} {...row} />)}
      </Part>

      <Part
        label="Downloading"
        list={now.active}
        acts={
          <>
            {activeJobs.length > 1 && <button type="button" className="btn glass sm" onClick={() => void pauseAllDownloads()}><Icon name="pause" size={14} /> Pause all</button>}
            {(activeJobs.length > 1 || now.active.length > 1) && <TwoStep ask={`Stop ${n(activeJobs.length, "download")}`} onYes={() => void stopActive(activeJobs, now.active)}>Stop all</TwoStep>}
          </>
        }
      >
        {(t) => <Row key={t.id} t={t} {...row} />}
      </Part>

      <Part label="Paused" list={now.paused} acts={pausedJobs.length > 1 && <button type="button" className="btn glass sm" onClick={() => void each(pausedJobs, resumeDownload)}><Icon name="play" size={14} /> Resume all</button>}>
        {(t) => <Row key={t.id} t={t} {...row} />}
      </Part>

      <Part
        label="Didn't finish"
        list={now.failed}
        acts={
          failedJobs.length > 1 && (
            <>
              <button type="button" className="btn glass sm" onClick={() => void each(failedJobs, resumeDownload)}><Icon name="refresh" size={14} /> Try all again</button>
              <button type="button" className="btn glass sm" onClick={() => void clearFailedDownloads()}>Clear</button>
            </>
          )
        }
      >
        {(t) => <Row key={t.id} t={t} {...row} />}
      </Part>

      <Part label="No server had these" list={lost} acts={lost.length > 1 && <button type="button" className="btn glass sm" onClick={() => void retryUnavailable()}><Icon name="refresh" size={14} /> Try all again</button>}>
        {(u) => {
          const keys = u.list.map(unavailableKey);
          return (
            <li key={u.id} className="tf-row">
              <Poster id={u.key} title={u.title} items={items} />
              <div className="tf-main">
                <strong>{u.title} · {u.season === 0 ? "Specials" : `Season ${u.season}`}</strong>
                <p>{episodeList(u.list.map((x) => x.episode.number))}, in {formatResolution(u.quality)}. Servers come and go, so another day may do it.</p>
              </div>
              <div className="tf-acts">
                <button type="button" className="btn glass sm" onClick={() => void retryUnavailable(keys)}><Icon name="refresh" size={14} /> Try again</button>
                <button type="button" className="icon-btn" aria-label={`Take ${u.title} off this list`} title="Take off this list" onClick={() => dismissUnavailable(keys)}><Icon name="x" size={16} /></button>
              </div>
            </li>
          );
        }}
      </Part>

      {quiet && !done.length && (
        <div className="empty">
          <span className="empty-ic"><Icon name="download" size={26} /></span>
          <h3>No downloads yet</h3>
          <p>Press Download on a film, an episode or a whole season. It goes on here while you watch something else, and picks up where it was if you close the app.</p>
          {!root && <button type="button" className="btn play sm" onClick={() => void ensureDownloadFolder()}><Icon name="folder" size={16} /> Choose where downloads go</button>}
        </div>
      )}

      <Part label="Finished" list={done} acts={null}>
        {(f) => (
          <li key={f.id} className="tf-row done">
            <Poster id={f.key} title={f.title} items={items} />
            <div className="tf-main">
              <strong>{f.title}{f.season != null ? ` · ${f.season === 0 ? "Specials" : `Season ${f.season}`}` : ""}</strong>
              <p>{[f.season != null && n(f.episodes, "episode"), f.quality && formatResolution(f.quality), fmtSize(f.size), fmtAgo(f.at)].filter(Boolean).join(" · ")}</p>
            </div>
            <div className="tf-acts">
              <Link className="btn glass sm" to={`/library?tab=offline&open=${encodeURIComponent(f.key)}`}>Show</Link>
            </div>
          </li>
        )}
      </Part>
    </div>
  );
}

async function each(jobs: DownloadJob[], act: (id: string) => Promise<void>) {
  for (const j of jobs) await act(j.id);
}

/** Only what is under way: paused and failed downloads have their own buttons. */
async function stopActive(jobs: DownloadJob[], list: Transfer[]) {
  for (const t of list) if (t.finding) await cancelAllDownloads({ canonicalKey: t.key, season: t.season });
  await each(jobs, cancelDownload);
}

function Part<T>({ label, list, acts, children }: { label: string; list: T[]; acts: ReactNode; children: (x: T) => ReactNode }) {
  if (!list.length) return null;
  return (
    <section className="tf-part" aria-label={label}>
      <header><h2>{label}</h2><span className="grow" />{acts}</header>
      <ul>{list.map(children)}</ul>
    </section>
  );
}

export function Poster({ id, title, poster, items }: { id: string; title: string; poster?: string; items: DownloadedEntry[] }) {
  const media = useMemo(() => findOfflineDetail(id, items) ?? peekDetail(id), [id, items]);
  const pic = { key: id, kind: "movie", title, poster: poster ?? media?.poster, hue: media?.hue } as Media;
  return (
    <Link className="tf-pic" to={`/title/${encodeKey(id)}`} state={{ seed: media }} viewTransition aria-label={`${title}, title page`} tabIndex={-1}>
      {pic.poster ? <Art media={pic} variant="poster" size="xs" /> : <Icon name="film" size={18} />}
    </Link>
  );
}

export const nameOf = (t: Transfer) => `${t.title}${t.season != null ? ` · ${t.season === 0 ? "Specials" : `Season ${t.season}`}` : ""}`;
const codeOf = (j: DownloadJob) => (j.isFilm ? j.title : `Episode ${j.episode ?? "?"}`);

/** A resolution the server only claims is not yet a fact. */
const qualityOf = (j: DownloadJob) => formatDownloadQuality(j).label.replace(/^~(.+)$/, "$1 expected");

interface RowProps {
  t: Transfer;
  items: DownloadedEntry[];
  switching: ReadonlySet<string>;
}

/** How far it is, whether that is one file or a season. */
export const percentOfTransfer = (t: Transfer) => (t.jobs.length === 1 && !t.finding ? Math.round(t.jobs[0].percent) : percentOf(t));

export function Bar({ percent }: { percent: number }) {
  return <div className="dl-bar" aria-hidden><i style={{ transform: `scaleX(${Math.max(0.01, percent / 100)})` }} /></div>;
}

/** Everything one download can do, whatever it is doing. */
function JobButtons({ j, switching, name }: { j: DownloadJob; switching: ReadonlySet<string>; name: string }) {
  const busy = j.status === "queued" || j.status === "downloading";
  const looking = switching.has(j.id);
  return (
    <>
      {busy && <button type="button" className="btn glass sm" onClick={() => void pauseDownload(j.id)}><Icon name="pause" size={14} /> Pause</button>}
      {j.status === "paused" && <button type="button" className="btn glass sm" onClick={() => void resumeDownload(j.id)}><Icon name="play" size={14} /> Resume</button>}
      {j.status === "failed" && <button type="button" className="btn glass sm" onClick={() => void resumeDownload(j.id)}><Icon name="refresh" size={14} /> Try again</button>}
      {j.status !== "remuxing" && <button type="button" className="btn glass sm" disabled={looking} title={`Now from ${j.providerName}`} onClick={() => void switchDownloadToNextServer(j)}>{looking ? "Looking…" : "Another server"}</button>}
      <TwoStep className="icon-btn" label={`Cancel ${name}`} ask="Cancel download" onYes={() => void cancelDownload(j.id)}><Icon name="x" size={16} /></TwoStep>
    </>
  );
}

function Row({ t, items, switching }: RowProps) {
  const [open, setOpen] = useState(false);
  const one = t.jobs.length === 1 && !t.finding ? t.jobs[0] : undefined;
  const j = one ?? t.jobs[0];
  const percent = percentOfTransfer(t);
  const status = j?.status;
  const failed = status === "failed";
  const name = one && !one.isFilm ? `${nameOf(t)}, ${codeOf(one)}` : nameOf(t);
  const scope = { canonicalKey: t.key, season: t.season };
  return (
    <li className={`tf-row ${failed ? "failed" : ""}`} aria-label={name}>
      <Poster id={t.key} title={t.title} poster={t.poster} items={items} />
      <div className="tf-main">
        <strong>{name}</strong>
        <p>
          {one ? [statusLine(one), !failed && qualityOf(one)].filter(Boolean).join(" · ")
          : failed ? `${n(t.jobs.length, "episode")} stopped. ${sameReason(t.jobs)}`
          : status === "paused" ? `${n(t.jobs.length, "episode")} paused`
          : groupLine(t)}
        </p>
        {!failed && <Bar percent={percent} />}
      </div>
      {!failed && <b className="tf-pct">{percent}%</b>}
      <div className="tf-acts">
        {one ? <JobButtons j={one} switching={switching} name={one.isFilm ? t.title : `${t.title} ${codeOf(one)}`} /> : (
          <>
            {t.jobs.length > 0 && <button type="button" className="btn glass sm" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? "Hide episodes" : n(t.jobs.length, "episode")}</button>}
            {failed ? <button type="button" className="btn glass sm" onClick={() => void each(t.jobs, resumeDownload)}><Icon name="refresh" size={14} /> Try again</button>
            : status === "paused" ? <button type="button" className="btn glass sm" onClick={() => void each(t.jobs, resumeDownload)}><Icon name="play" size={14} /> Resume</button>
            : t.jobs.length > 0 && <button type="button" className="btn glass sm" onClick={() => void pauseAllDownloads(scope)}><Icon name="pause" size={14} /> Pause</button>}
            <TwoStep className="icon-btn" label={`Cancel ${name}`} ask={t.jobs.length ? `Cancel ${n(t.jobs.length, "episode")}` : "Stop looking"} onYes={() => void (failed || status === "paused" ? each(t.jobs, cancelDownload) : stopActive(t.jobs, [t]))}><Icon name="x" size={16} /></TwoStep>
          </>
        )}
      </div>
      {open && !one && (
        <ul className="tf-eps">
          {t.jobs.map((x) => (
            <li key={x.id} aria-label={`${t.title}, ${codeOf(x)}`}>
              <div className="tf-main">
                <strong>{codeOf(x)}{x.episodeTitle ? ` · ${x.episodeTitle}` : ""}</strong>
                <p>{[statusLine(x), x.status !== "failed" && qualityOf(x)].filter(Boolean).join(" · ")}</p>
                {x.status === "downloading" && <Bar percent={x.percent} />}
              </div>
              <div className="tf-acts"><JobButtons j={x} switching={switching} name={`${t.title} ${codeOf(x)}`} /></div>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

const sameReason = (jobs: DownloadJob[]) => {
  const reasons = new Set(jobs.map((j) => j.error).filter(Boolean));
  return reasons.size === 1 ? [...reasons][0] : "";
};

/** The server has another resolution than the one asked for: nothing is downloaded until they say. */
function Answer({ t, items, switching }: RowProps) {
  const has = (j: DownloadJob) => j.availableQuality ?? j.resolvedQuality ?? j.quality;
  const best = Math.max(...t.jobs.map((j) => has(j) ?? 0));
  const wanted = t.jobs[0].requestedQuality ?? t.jobs[0].preferredQuality;
  const same = t.jobs.every((j) => has(j) === best);
  const many = t.jobs.length > 1;
  const looking = t.jobs.some((j) => switching.has(j.id));
  return (
    <li className="tf-row ask" aria-label={nameOf(t)}>
      <Poster id={t.key} title={t.title} poster={t.poster} items={items} />
      <div className="tf-main">
        <strong>{nameOf(t)}{!many && !t.isFilm ? `, ${codeOf(t.jobs[0])}` : ""}</strong>
        <p>
          {wanted ? `You asked for ${formatResolution(wanted)}. ` : ""}
          {many ? `For ${episodeList(t.jobs.map((j) => j.episode ?? 0)).toLowerCase()} the servers only have ${same && best ? formatResolution(best) : "other resolutions"}.` : `This server only has ${best ? formatResolution(best) : "another resolution"}.`}
        </p>
      </div>
      <div className="tf-acts">
        <button type="button" className="btn play sm" onClick={() => void acceptAll(t.jobs, has)}>{same && best ? `Get ${formatResolution(best)}` : "Get what there is"}</button>
        <button type="button" className="btn glass sm" disabled={looking} onClick={() => t.jobs.forEach((j) => void switchDownloadToNextServer(j))}>{looking ? "Looking…" : "Another server"}</button>
        <TwoStep className="icon-btn" label={`Cancel ${nameOf(t)}`} ask={many ? `Cancel ${n(t.jobs.length, "episode")}` : "Cancel download"} onYes={() => void each(t.jobs, cancelDownload)}><Icon name="x" size={16} /></TwoStep>
      </div>
    </li>
  );
}

/** The server the viewer picked has failed: nothing comes from another one until they say so. */
function ServerAnswer({ t, items, switching }: RowProps) {
  const j = t.jobs[0];
  const name = j.isFilm ? nameOf(t) : `${nameOf(t)}, ${codeOf(j)}`;
  const looking = switching.has(j.id);
  const again = !lacksTheSize(j);
  return (
    <li className="tf-row ask" aria-label={name}>
      <Poster id={t.key} title={t.title} poster={t.poster} items={items} />
      <div className="tf-main">
        <strong>{name}</strong>
        <p>{looking ? "Looking for a link that works." : `${serverTrouble(j)}. You picked it, so nothing comes from another server unless you say so.${savedNote(j)}`}</p>
      </div>
      <div className="tf-acts">
        {again && <button type="button" className="btn play sm" disabled={looking} onClick={() => void resumeDownload(j.id)}>Try {j.providerName} again</button>}
        <button type="button" className={`btn ${again ? "glass" : "play"} sm`} disabled={looking} onClick={() => void switchDownloadToNextServer(j)}>{looking ? "Looking…" : "Another server"}</button>
        <TwoStep className="icon-btn" label={`Cancel ${name}`} ask="Cancel download" onYes={() => void cancelDownload(j.id)}><Icon name="x" size={16} /></TwoStep>
      </div>
    </li>
  );
}

const savedNote = (j: DownloadJob) =>
  j.percent < 1 ? "" : startsOver(j) ? " Its link no longer works, so it begins again either way." : ` The ${Math.round(j.percent)}% it has is kept if you stay with it.`;

/** Each at its own resolution: one answer for a season must not pull its better episodes down. */
async function acceptAll(jobs: DownloadJob[], has: (j: DownloadJob) => number | undefined) {
  const by = new Map<number | undefined, string[]>();
  for (const j of jobs) by.set(has(j), [...(by.get(has(j)) ?? []), j.id]);
  for (const [q, ids] of by) await resolveQualityMismatch(ids, "accept", q);
}
