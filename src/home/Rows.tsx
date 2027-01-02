import { memo, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Art } from "../components/Art";
import { kindLabel, seedState } from "../components/Card";
import { Icon } from "../components/Icon";
import { encodeKey } from "../lib/catalog";
import { registerMedia } from "../lib/dossier";
import type { HomeItem, TitleRow } from "../lib/homeRows";
import { useOpenPerson } from "../lib/person";
import { personJob } from "../lib/personJob";
import { useSaved } from "../lib/watchlist";
import { calm } from "../stage/calm";
import { useKnown } from "./details";
import { Pick } from "./Over";
import { TitleLogo } from "./TitleLogo";
import { noteFor } from "./words";

export const RowCard = memo(function RowCard({ item, i, on, tab, onDisk, inList }: {
  item: HomeItem;
  i: number;
  /** The one that fills the window. */
  on: boolean;
  /** The one Tab lands on in this row. */
  tab: boolean;
  onDisk: boolean;
  /** Under My List everything is saved: no mark needed. */
  inList: boolean;
}) {
  const { media, entry, play } = item;
  registerMedia(media);
  const saved = useSaved(media.key) && !inList;
  const known = useKnown(media.key);
  const [badLogo, setBadLogo] = useState(false);
  const [lettered, setLettered] = useState(false);
  const logo = badLogo ? undefined : known?.logo ?? media.logo;
  const note = noteFor(item) ?? [media.year, kindLabel(media.kind, media.format)].filter(Boolean).join(", ");
  const part = entry && !play && !entry.upNext && entry.duration > 0 ? Math.min(1, Math.max(0.04, entry.position / entry.duration)) : 0;
  const marks = [onDisk && note !== "On this PC" && "on this PC", saved && "in My List"].filter(Boolean).join(", ");
  return (
    <Link
      to={`/title/${encodeKey(media.key)}`}
      state={{ ...seedState(media), morph: "title" }}
      viewTransition
      className={`nh-card ${on ? "on" : ""}`}
      data-i={i}
      data-media-key={media.key}
      tabIndex={tab ? 0 : -1}
      aria-current={on || undefined}
      aria-label={`${media.title}, ${note}${marks ? `, ${marks}` : ""}`}
      draggable={false}
    >
      <span className={`nh-pic ${lettered && logo ? "lettered" : ""}`}>
        <Art media={media} variant="backdrop" size="sm" />
        <b>{media.title}</b>
        {logo && <TitleLogo key={logo} small src={logo} title={media.title} onFail={() => setBadLogo(true)} onShown={() => setLettered(true)} />}
        {marks && (
          <span className="nh-marks" aria-hidden>
            {onDisk && <Icon name="download" size={14} />}
            {saved && <Icon name="bookmarkOn" size={14} />}
          </span>
        )}
        {part > 0 && <span className="nh-bar"><i style={{ transform: `scaleX(${part})` }} /></span>}
      </span>
      <span className="nh-note">{note}</span>
    </Link>
  );
});

function PersonCard({ item, i, on, tab }: { item: HomeItem; i: number; on: boolean; tab: boolean }) {
  const p = item.person!;
  const open = useOpenPerson();
  const [bad, setBad] = useState(false);
  const job = personJob(p);
  return (
    <button type="button" className={`nh-card np-card ${on ? "on" : ""}`} data-i={i} tabIndex={tab ? 0 : -1} aria-current={on || undefined} aria-label={[p.name, job].filter(Boolean).join(", ")} onClick={() => open({ id: p.id, source: "tmdb", name: p.name, photo: p.photo, role: job })}>
      <span className="nh-pic">{p.photo && !bad ? <img src={p.photo} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setBad(true)} /> : <i aria-hidden>{p.name.slice(0, 1)}</i>}</span>
      <span className="nh-note on">{p.name}</span>
    </button>
  );
}

export interface RowState {
  /** Its title is the one filling the window. */
  on: boolean;
  /** Above the one they are on. */
  past: boolean;
  /** On screen, or about to be: only these have their cards. */
  near: boolean;
}

/** The cards of one row, side by side, with an arrow at each end that has more. */
export function Line({ at, count, on, onPage, onLook, children }: {
  /** The card it opens at. */
  at: number;
  count: number;
  on: boolean;
  /** A press on the arrows. Without it they move the row by itself. */
  onPage?: (by: 1 | -1) => void;
  /** It moved, or opened. */
  onLook?: (line: HTMLElement) => void;
  children: ReactNode;
}) {
  const line = useRef<HTMLDivElement>(null);
  const [ends, setEnds] = useState({ first: true, last: true });
  const look = () => {
    const el = line.current;
    if (!el) return;
    const next = { first: el.scrollLeft < 8, last: el.scrollLeft + el.clientWidth > el.scrollWidth - 8 };
    setEnds((e) => (e.first === next.first && e.last === next.last ? e : next));
    onLook?.(el);
  };
  // A row that comes back on screen is where they left it.
  useLayoutEffect(() => {
    const el = line.current;
    if (!el) return;
    const card = el.querySelector<HTMLElement>(`[data-i="${at}"]`);
    if (card && at > 0) el.scrollLeft = card.offsetLeft - parseFloat(getComputedStyle(el).paddingLeft);
    look();
  }, [count]); // eslint-disable-line react-hooks/exhaustive-deps
  const page = (by: 1 | -1) => (onPage ? onPage(by) : line.current?.scrollBy({ left: by * line.current.clientWidth * 0.8, behavior: calm() ? "instant" : "smooth" }));

  return (
    <>
      <div className="nh-line" ref={line} onScroll={look}>{children}</div>
      {on && !ends.first && (
        <button type="button" className="nh-go prev" tabIndex={-1} aria-label="Back along the row" onClick={() => page(-1)}><Icon name="chevL" size={30} /></button>
      )}
      {on && !ends.last && (
        <button type="button" className="nh-go next" tabIndex={-1} aria-label="Further along the row" onClick={() => page(1)}><Icon name="chevR" size={30} /></button>
      )}
    </>
  );
}

export const RowLine = memo(function RowLine({ row, r, at, on, past, near, onDisk, onPage }: RowState & {
  row: TitleRow;
  r: number;
  at: number;
  onDisk: ReadonlySet<string>;
  onPage: (by: 1 | -1) => void;
}) {
  return (
    <section className={`nh-row ${on ? "on" : ""} ${past ? "past" : ""}`} data-r={r} aria-label={row.title}>
      <h2>
        {row.pick ? <Pick label={row.pick.label} value={row.title} choices={row.pick.choices} onPick={row.pick.onPick} /> : <span>{row.title}</span>}
      </h2>
      {near && (
        <Line at={at} count={row.items.length} on={on} onPage={onPage}>
          {row.items.map((item, i) => item.person ? (
            <PersonCard key={item.media.key} item={item} i={i} on={on && i === at} tab={i === at} />
          ) : (
            <RowCard key={item.media.key} item={item} i={i} on={on && i === at} tab={i === at} onDisk={onDisk.has(item.media.key)} inList={row.id === "list"} />
          ))}
        </Line>
      )}
    </section>
  );
});
