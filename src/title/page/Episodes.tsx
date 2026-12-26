import { type CSSProperties, type MouseEvent, useEffect, useRef, useState } from "react";
import { sized } from "../../components/Art";
import { EpisodeDownloadControl } from "../../components/DownloadControl";
import { Icon } from "../../components/Icon";
import { Line } from "../../home/Rows";
import { useSmartOfflineRule } from "../../lib/smartOffline";
import { PAGE, type EpisodeRow } from "../season";
import type { SeasonModel, TitleModel } from "../useTitle";
import { type Choice, Pick } from "../../home/Over";
import { useTab } from "./tab";
import { aboutEpisode, getWords, nameOfEpisode, stateOfEpisode, whenWords } from "./words";

/** How many cards beyond the window's edges are there already. The rest are only as wide as they would be. */
const SPARE = 3;

type Item = { kind: "episode"; row: EpisodeRow } | { kind: "next" } | { kind: "page"; to: number; label: string };

/** The season as one row. It opens at the episode they are on, with what they have seen to its left. */
export function EpisodeCards({ t, s, on, wanted }: { t: TitleModel; s: SeasonModel; on: boolean; wanted: number | null }) {
  const { pages, coming } = s;
  const items: Item[] = [
    ...(pages.labels && pages.current > 0 ? [{ kind: "page" as const, to: pages.current - 1, label: pages.labels[pages.current - 1] }] : []),
    ...s.rows.map((row) => ({ kind: "episode" as const, row })),
    ...(coming ? [{ kind: "next" as const }] : []),
    ...(pages.labels && pages.current < pages.labels.length - 1 ? [{ kind: "page" as const, to: pages.current + 1, label: pages.labels[pages.current + 1] }] : []),
  ];
  const at = (is: (row: EpisodeRow) => boolean) => items.findIndex((x) => x.kind === "episode" && is(x.row));
  const [start] = useState(() => [at((r) => r.ep.number === wanted), at((r) => r.current), at(() => true)].find((i) => i >= 0) ?? 0);
  const [tab, setTab, cards] = useTab(start);
  const [seen, setSeen] = useState<[number, number]>([start, start + 8]);

  // They typed a number: the row goes there, and the typing goes on.
  const line = useRef<HTMLElement>();
  useEffect(() => {
    const i = wanted == null ? -1 : at((r) => r.ep.number === wanted);
    const card = line.current?.children[i] as HTMLElement | undefined;
    if (!card || !line.current) return;
    setTab(i);
    line.current.scrollTo({ left: card.offsetLeft - parseFloat(getComputedStyle(line.current).paddingLeft), behavior: "instant" });
  }, [wanted]); // eslint-disable-line react-hooks/exhaustive-deps

  const look = (el: HTMLElement) => {
    line.current = el;
    const first = el.firstElementChild as HTMLElement | null;
    const wide = (first?.offsetWidth ?? 0) + parseFloat(getComputedStyle(el).columnGap || "0");
    if (!(wide > 0)) return;
    const from = Math.floor(el.scrollLeft / wide);
    const to = Math.ceil((el.scrollLeft + el.clientWidth) / wide);
    setSeen((was) => (was[0] === from && was[1] === to ? was : [from, to]));
  };

  return (
    <div {...cards} className={`nt-cards swap ${t.switching ? "out" : ""}`}>
      <Line at={tab} count={items.length} on={on} onLook={look}>
        {items.map((x, i) => {
          if (x.kind === "episode" && (i < seen[0] - SPARE || i > seen[1] + SPARE) && Math.abs(i - tab) > 1) return <div key={i} className="nh-card" data-i={i} aria-hidden />;
          if (x.kind === "episode") return <EpisodeCard key={i} t={t} s={s} row={x.row} i={i} tab={i === tab} />;
          if (x.kind === "next") return <NextCard key={i} t={t} s={s} i={i} tab={i === tab} />;
          return (
            <button key={i} type="button" className="nh-card ne-page" data-i={i} data-hit tabIndex={i === tab ? 0 : -1} onClick={() => s.setPage(x.to)}>
              <span className="nh-pic"><Icon name={x.to > pages.current ? "chevR" : "chevL"} size={34} /><b>Episodes {x.label}</b></span>
            </button>
          );
        })}
      </Line>
    </div>
  );
}

/** Its own picture, or the show's, dimmed. */
function Still({ still, t, dim }: { still?: string; t: TitleModel; dim?: boolean }) {
  const [bad, setBad] = useState(false);
  const own = bad ? undefined : still;
  const src = own ?? sized(t.d.backdrop, "w780");
  return src ? <img src={src} alt="" loading="lazy" decoding="async" draggable={false} className={own && !dim ? "" : "dim"} onError={() => setBad(true)} /> : null;
}

function EpisodeCard({ t, s, row, i, tab }: { t: TitleModel; s: SeasonModel; row: EpisodeRow; i: number; tab: boolean }) {
  const { ep, aired, watched, download } = row;
  const name = nameOfEpisode(row);
  const state = stateOfEpisode(row);
  const mark = watched ? `Mark episode ${ep.number} unwatched` : `Mark episode ${ep.number} watched`;
  // The options of a download open over the row, not inside it: this is where.
  const place = (e: MouseEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    e.currentTarget.style.setProperty("--pop-right", `${Math.max(8, Math.min(window.innerWidth - r.right, window.innerWidth - 300))}px`);
    e.currentTarget.style.setProperty("--pop-bottom", `${window.innerHeight - r.top + 8}px`);
  };
  const saving = download?.percent;
  return (
    <div className={`nh-card ne-card ${row.current ? "current" : ""} ${tab ? "tab" : ""} ${aired ? "" : "later"}`} data-i={i}>
      <button
        type="button"
        data-hit
        tabIndex={tab ? 0 : -1}
        aria-current={row.current || undefined}
        aria-label={`${aired ? "Play" : "Look for"} episode ${ep.number}${name.startsWith("Episode") ? "" : `, ${ep.title}`}${state ? `, ${state}` : ""}${download?.entry ? ", on this PC" : saving != null ? `, downloading, ${Math.round(saving)}%` : ""}`}
        title={aired ? undefined : "It isn't out yet. Press to look for it anyway"}
        onClick={() => (aired ? s.play(row) : s.look(row))}
      >
        <span className="nh-pic">
          <Still still={ep.still} t={t} dim={!aired} />
          <b>{name}</b>
          <span className="nh-marks">
            {saving != null && <i>{Math.round(saving)}%</i>}
            {download?.entry && <Icon name="download" size={14} />}
            {watched && <Icon name="check" size={14} />}
          </span>
          {row.part != null && <span className="nh-bar"><i style={{ transform: `scaleX(${row.part})` }} /></span>}
        </span>
        <span className="nh-note">{state}</span>
        <span className="ne-about">{aboutEpisode(row)}</span>
      </button>
      {aired && (
        <div className="ne-acts" onClickCapture={place}>
          <button type="button" className={`ne-act ${watched ? "on" : ""}`} aria-label={mark} title={mark} onClick={() => s.markEpisode(row)}><Icon name="check" size={16} /></button>
          {download && (
            <EpisodeDownloadControl detail={t.d} season={s.number} ep={ep} audio={t.audio} entry={download.entry} job={download.job} resolving={download.resolving} onPlayOffline={() => s.playSaved(row)} />
          )}
        </div>
      )}
    </div>
  );
}

function NextCard({ t, s, i, tab }: { t: TitleModel; s: SeasonModel; i: number; tab: boolean }) {
  const { episode, title, look } = s.coming!;
  const next = t.d.nextAiring!;
  const when = whenWords(next.at, next.dateOnly);
  const name = nameOfEpisode({ ep: { season: s.number, number: episode, title } });
  return (
    <div className={`nh-card ne-card later ${tab ? "tab" : ""}`} data-i={i}>
      <button type="button" data-hit tabIndex={tab ? 0 : -1} onClick={look} aria-label={`Look for episode ${episode}, coming next, ${when}`} title="It isn't out yet. Press to look for it anyway">
        <span className="nh-pic"><Still t={t} /><b>{name}</b></span>
        <span className="nh-note">Coming next</span>
        <span className="ne-about">Out {when}</span>
      </button>
    </div>
  );
}

/** Which season, a way to any episode, and what can be done with the whole season. */
export function SeasonHead({ t, s, onWanted, onDownloads }: { t: TitleModel; s: SeasonModel; onWanted: (n: number | null) => void; onDownloads: () => void }) {
  const { choices, jump, mark } = s;
  const all: Choice[] = [
    ...choices.seasons.map((x) => ({
      id: String(x.number),
      label: x.name || `Season ${x.number}`,
      note: [x.year, `${x.episodeCount} episode${x.episodeCount === 1 ? "" : "s"}`, x.cours && x.cours.length > 1 && `${x.cours.length} parts`].filter(Boolean).join(", "),
      on: x.number === s.number,
    })),
    ...choices.specials.map((x) => ({ id: String(x.number), label: choices.specials.length > 1 ? x.name : "Specials", note: `${x.episodeCount} special${x.episodeCount === 1 ? "" : "s"}`, on: x.number === s.number })),
    ...choices.upcoming.map((x) => ({ id: `later-${x.number}-${x.name}`, label: x.name || `Season ${x.number}`, note: [x.year, "not out yet"].filter(Boolean).join(", "), off: true })),
  ];
  const type = (text: string) => {
    jump.type(text);
    const n = Number(text.replace(/\D/g, ""));
    onWanted(n || null);
    if (!n || !s.pages.labels) return;
    const page = Math.floor((n - 1) / PAGE);
    if (page !== s.pages.current && page < s.pages.labels.length) s.setPage(page);
  };
  return (
    <div className="nt-head">
      <h2>
        {choices.any ? <Pick label="Season" value={all.find((c) => c.on)?.label ?? `Season ${s.number}`} choices={all} onPick={(id) => s.pick(Number(id))} /> : "Episodes"}
      </h2>
      {jump.useful && (
        <form className="nt-jump" onSubmit={(e) => { e.preventDefault(); jump.go(); }}>
          <Icon name="search" size={16} />
          <input value={jump.text} onChange={(e) => type(e.target.value)} placeholder="Go to episode" inputMode="numeric" aria-label="Go to episode number. Enter plays it" />
        </form>
      )}
      <span className="nt-gap" />
      {mark && (
        <button type="button" className={`nt-tool ${mark.all ? "on" : ""}`} aria-pressed={mark.all} onClick={mark.toggle} title={mark.all ? "Mark the whole season unwatched" : "Mark the whole season watched"} aria-label={mark.all ? "Season watched. Mark it unwatched" : "Mark season watched"}>
          <Icon name="check" size={18} /><span>{mark.all ? "Watched" : "Mark watched"}</span>
        </button>
      )}
      {s.downloads && <SeasonTools t={t} downloads={s.downloads} onOpen={onDownloads} />}
    </div>
  );
}

export type Downloads = NonNullable<SeasonModel["downloads"]>;

/** One press downloads the season. Once something is on its way or here, the button says how far, and opens the rest. */
function SeasonTools({ t, downloads, onOpen }: { t: TitleModel; downloads: Downloads; onOpen: () => void }) {
  const keeping = useSmartOfflineRule(t.canonicalKey);
  const { action, progress } = downloads;
  if (action.kind === "get") {
    const words = getWords(action, progress.completed);
    return (
      <>
        <button type="button" className="nt-tool" onClick={downloads.get} aria-label={words} title={`${words} in ${downloads.quality}`}><Icon name="download" size={18} /><span>{words}</span></button>
        <button type="button" className={`nt-tool ${keeping ? "on" : ""}`} onClick={onOpen} aria-haspopup="dialog" aria-label="Season downloads" title="Quality, and keeping the next episodes on this PC">
          <Icon name="sliders" size={18} />{keeping && <span>Keeps next {keeping.keepNext}</span>}
        </button>
      </>
    );
  }
  const words = action.kind === "saved" ? "On this PC" : action.kind === "clear" ? `${action.held} waiting` : `${action.done} of ${action.total} saved`;
  return (
    <button type="button" className="nt-tool on" onClick={onOpen} aria-haspopup="dialog" aria-label={`Season downloads: ${words}`} title="Season downloads" style={{ "--part": progress.percent / 100 } as CSSProperties}>
      {action.kind === "stop" ? <span className="mini-spin" aria-hidden /> : <Icon name={action.kind === "saved" ? "download" : "pause"} size={18} />}
      <span>{words}</span>
    </button>
  );
}
