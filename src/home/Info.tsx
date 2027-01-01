import { type CSSProperties, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { kindLabel, seedState } from "../components/Card";
import { Icon } from "../components/Icon";
import { burst } from "../lib/burst";
import { encodeKey } from "../lib/catalog";
import type { HomeItem } from "../lib/homeRows";
import { useOpenPerson } from "../lib/person";
import { personJob } from "../lib/personJob";
import { isFilm } from "../lib/types";
import { toggleList, useSaved } from "../lib/watchlist";
import { placeWords } from "../stage/StageHost";
import { useKnown } from "./details";
import { TitleLogo } from "./TitleLogo";
import { lengthOf, noteFor, playButton } from "./words";

/** The lettering travels to the title page; the picture is already there. One element at a time may carry its name. */
export function carryOver(lettering = document.querySelector<HTMLElement>(".nh-title > :is(.nh-logo, .nh-name)")) {
  if (!lettering) return;
  lettering.style.viewTransitionName = "hero-title";
  setTimeout(() => (lettering.style.viewTransitionName = ""), 700);
}

/** The shade in the picture reaches just past these words, however they change. */
export function useShadeFor(box: RefObject<HTMLElement>, logo?: string) {
  const reach = useCallback(() => {
    const el = box.current;
    const top = el?.querySelector(".nh-title > :is(.nh-logo, .nh-name)") ?? el;
    if (el && top) placeWords(top.getBoundingClientRect().top, el.getBoundingClientRect().right);
  }, [box]);
  useLayoutEffect(reach, [reach, logo]);
  useEffect(() => {
    const ro = new ResizeObserver(reach);
    ro.observe(box.current!);
    return () => ro.disconnect();
  }, [reach, box]);
  return reach;
}

/** What fills the window: its name, a line of facts, a little of the story, and what to do with it. */
export function Info({ item, way, offline, here, onAway, awayLabel, onOpen }: {
  item: HomeItem;
  /** The way the row moved, so the words come in from there. */
  way: number;
  offline: boolean;
  /** It has a file on this PC. */
  here: boolean;
  onAway?: () => void;
  awayLabel?: string;
  /** They go to its page, or play it. */
  onOpen?: (item: HomeItem) => void;
}) {
  const { media } = item;
  const nav = useNavigate();
  const known = useKnown(media.key);
  const saved = useSaved(media.key);
  const [badLogo, setBadLogo] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const logo = badLogo ? undefined : known?.logo ?? media.logo;
  const reach = useShadeFor(box, logo);

  const play = offline && !here ? null : playButton(item, offline);
  const why = offline && !here ? "Needs internet to play" : noteFor(item);
  const facts = [
    media.year,
    lengthOf(media, known) || kindLabel(media.kind, media.format),
    why ? undefined : media.genres[0],
  ].filter(Boolean);
  const more = isFilm(media) ? "More info" : "Episodes";
  const step = (n: number) => ({ "--n": n }) as CSSProperties;

  return (
    <section className="nh-info" ref={box} data-media-key={media.key} aria-label={media.title} style={{ "--way": way } as CSSProperties}>
      <div className="nh-title" style={step(0)}>
        {logo ? (
          <>
            <h2 className="sr">{media.title}</h2>
            <TitleLogo key={logo} src={logo} title="" onFail={() => setBadLogo(true)} onShown={reach} />
          </>
        ) : (
          <h2 className={`nh-name ${media.title.length > 34 ? "long" : ""} ${known || badLogo ? "" : "wait"}`}>{media.title}</h2>
        )}
      </div>
      <p className="nh-facts" style={step(1)}>
        {why && <b>{why}</b>}
        {facts.map((f) => <span key={String(f)}>{f}</span>)}
        {media.rating ? <span aria-label={`Rated ${media.rating.toFixed(1)} out of 10`}>★ {media.rating.toFixed(1)}</span> : null}
      </p>
      <p className="nh-plot" style={step(2)}>{media.overview || known?.overview}</p>
      <div className="nh-acts" style={step(3)}>
        {play && (
          <button type="button" className="nh-play" onClick={() => { onOpen?.(item); nav(play.to, { viewTransition: true, state: { from: "app" } }); }}>
            <Icon name="play" size={20} /> {play.label}
          </button>
        )}
        <button
          type="button"
          className="nh-side"
          onClick={(e) => {
            if (!saved) burst(e.currentTarget);
            toggleList(media);
          }}
          aria-label={saved ? "Remove from My List" : "Add to My List"}
          aria-pressed={saved}
          title={saved ? "In My List" : "Add to My List"}
        >
          <Icon name={saved ? "bookmarkOn" : "plus"} size={22} />
        </button>
        <Link className="nh-side word" to={`/title/${encodeKey(media.key)}`} state={{ ...seedState(media), morph: "title" }} viewTransition onClick={() => { onOpen?.(item); carryOver(); }}>
          {more}
        </Link>
        {onAway && awayLabel && (
          <button type="button" className="nh-side" onClick={onAway} aria-label={awayLabel} title={awayLabel}>
            <Icon name={item.entry ? "x" : "thumbDown"} size={20} />
          </button>
        )}
      </div>
    </section>
  );
}

/** The same for someone found by name. */
export function PersonInfo({ item, way, onOpen }: { item: HomeItem; way: number; onOpen?: (item: HomeItem) => void }) {
  const p = item.person!;
  const box = useRef<HTMLDivElement>(null);
  const open = useOpenPerson();
  useShadeFor(box);
  const job = personJob(p);
  return (
    <section className="nh-info" ref={box} aria-label={p.name} style={{ "--way": way } as CSSProperties}>
      <div className="nh-title"><h2 className={`nh-name ${p.name.length > 34 ? "long" : ""}`}>{p.name}</h2></div>
      <p className="nh-facts">{job && <b>{job}</b>}</p>
      <p className="nh-plot">{p.knownFor.length > 0 && `Known for ${new Intl.ListFormat(undefined, { type: "conjunction" }).format(p.knownFor)}`}</p>
      <div className="nh-acts">
        <button
          type="button"
          className="nh-play"
          onClick={() => {
            onOpen?.(item);
            open({ id: p.id, source: "tmdb", name: p.name, photo: p.photo, role: job });
          }}
        >
          See their work
        </button>
      </div>
    </section>
  );
}
