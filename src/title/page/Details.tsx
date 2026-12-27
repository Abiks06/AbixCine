import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, NavigationType, useLocation, useNavigationType } from "react-router-dom";
import { kindLabel } from "../../components/Card";
import { CollectionPicker } from "../../components/CollectionPicker";
import { DownloadMenu } from "../../components/DownloadMenu";
import { Icon } from "../../components/Icon";
import { RateButtons } from "../../components/RateButtons";
import { SmartSource } from "../../components/SmartSource";
import { place, useEscape } from "../../home/Over";
import { openExternal } from "../../lib/external";
import { fmtAgo, fmtDate, fmtMoney } from "../../lib/format";
import { nearestInDirection } from "../../lib/gamepad";
import { genreHref } from "../../lib/genre";
import { useOpenPerson } from "../../lib/person";
import { isYouTubeId } from "../../lib/trailer";
import { useModalFocusTrap } from "../../lib/useModalFocusTrap";
import { calm } from "../../stage/calm";
import { useClearPicture } from "../../stage/StageHost";
import { atFirst, idOf, peopleOf, type Listed } from "../people";
import { photoDim } from "../photo";
import { boxOffice, factsOf } from "../rules";
import type { SeasonStrip } from "../season";
import type { TitleModel } from "../useTitle";
import { PersonSide } from "./PersonSide";
import { endsWords, newsOf, playWords, yearsOf } from "./words";

/** Passing over a name on the way to another doesn't change the picture. */
const DWELL_MS = 110;
/** Nor does a slip off the list. */
const LEFT_MS = 220;

/** A hand that has just clicked isn't still. Until it has gone this far, it points at no one. */
const STILL_PX = 24;

/** Where they were when they left through someone's film, for when they come back. */
let kept: { key: string; top: number; all: string[]; person: string | null } | null = null;

const FOCUSABLE = "a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)";
const ARROWS = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" } as const;

/**
 * All there is to know about a title, on a page in its picture's own colour: what it is, everything
 * that can be done with it, everyone in it, and beside them its picture, or whoever is pointed at.
 */
interface Props {
  t: TitleModel;
  mediaKey: string;
  leaving: boolean;
  /** Whose name they opened it with, if they did. */
  at?: string;
  onTrailer: () => void;
  onClose: () => void;
}
export function Details({ t, mediaKey, leaving, at, onTrailer, onClose }: Props) {
  const { d, anime } = t;
  const box = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const popped = useNavigationType() === NavigationType.Pop;
  const [was] = useState(() => (popped && kept?.key === mediaKey ? kept : null));
  // Someone's card opens over this and minds the keys itself, also when both are there from the start.
  const covered = new URLSearchParams(useLocation().search).has("person");
  useModalFocusTrap(!leaving && !covered, box);
  useEscape(box, onClose);
  useClearPicture(!leaving);

  const groups = useMemo(() => peopleOf(d, anime), [d, anime]);
  /** Who it opens at. */
  const [who] = useState(was ? was.person : at ?? null);
  // Also when they are among those behind "Show all".
  const [all, setAll] = useState<string[]>(() => was?.all ?? groups.filter((g) => g.people.findIndex((p) => idOf(p) === who) >= atFirst(g.people.length)).map((g) => g.title));
  const [shown, setShown] = useState<Listed | null>(null);
  const [servers, setServers] = useState(false);
  const listed = groups.map((g) => ({ ...g, some: all.includes(g.title) ? g.people : g.people.slice(0, atFirst(g.people.length)) }));

  /* ------------------------------------------------------------- where they were */
  const now = useRef({ all, shown });
  now.current = { all, shown };
  useLayoutEffect(() => {
    const el = page.current!;
    if (was) el.scrollTop = was.top;
    else if (who) el.querySelector("[data-p][data-autofocus]")?.scrollIntoView({ block: "nearest" });
    let top = el.scrollTop;
    const edges = () => {
      top = el.scrollTop;
      el.classList.toggle("above", top > 4);
      el.classList.toggle("below", el.scrollHeight - el.clientHeight - top > 4);
    };
    edges();
    el.addEventListener("scroll", edges, { passive: true });
    const ro = new ResizeObserver(edges);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", edges);
      ro.disconnect();
      kept = { key: mediaKey, top, all: now.current.all, person: now.current.shown && idOf(now.current.shown) };
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /* ------------------------------------------------------------- pointing at someone */
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const next = useRef<Listed | null>(null);
  const point = (p: Listed | null, after: number) => {
    // Moving about on one name is not a new wish each time.
    if (next.current === p && after) return;
    next.current = p;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setShown(p), after);
  };
  const gone = useRef(0);
  /** Whoever the keys are on stays when the pointer leaves the list. */
  const held = useRef<Listed | null>(null);
  // A photo's brightness takes a moment to read: it is known before anyone points.
  const faces = listed.flatMap((g) => g.some.map((p) => p.face)).filter(Boolean).join(" ");
  useEffect(() => {
    if (faces) for (const face of faces.split(" ")) void photoDim(face);
  }, [faces]);

  /* ------------------------------------------------------------- the arrow keys */
  const keys = (e: KeyboardEvent) => {
    const dir = ARROWS[e.key as keyof typeof ARROWS];
    const on = e.target as HTMLElement;
    if (!dir || e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented || on.matches("input, textarea, select")) return;
    e.preventDefault();
    const inside = [...box.current!.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
    if (!inside.includes(on)) return inside[0]?.focus();
    // Sideways they stay among the people. Up and down lead on to the rest of the page.
    const among = on.matches("[data-p]") && (dir === "left" || dir === "right") ? inside.filter((el) => el.matches("[data-p]")) : inside;
    const to = nearestInDirection(on.getBoundingClientRect(), dir, among.filter((el) => el !== on).map((el) => ({ el, r: el.getBoundingClientRect() })));
    const el = page.current!;
    const behavior: ScrollBehavior = calm() ? "instant" : "smooth";
    const by = dir === "up" ? -1 : dir === "down" ? 1 : 0;
    const view = el.getBoundingClientRect();
    const r = to?.getBoundingClientRect();
    // Nothing further that way, or only past text they haven't seen: the page moves instead.
    const beyond = !r ? Infinity : by > 0 ? r.top - view.bottom : view.top - r.bottom;
    if (by && beyond > view.height / 3 && (by > 0 || el.scrollTop > 0)) return el.scrollBy({ top: by * view.height * 0.5, behavior });
    to?.focus({ preventScroll: true });
    to?.scrollIntoView({ block: "nearest", behavior });
  };

  /* ------------------------------------------------------------- what is known */
  const news = newsOf(t);
  const money = boxOffice(d);
  const strips = t.strips();
  const episodes = strips.reduce((n, s) => n + s.total, 0) || d.totalEpisodes || d.episodeCount;
  const facts = factsOf(d, anime);
  const from = d.key.startsWith("anilist:") ? "AniList" : "TMDB";
  const more = [d.certification && `Age rating ${d.certification}`, t.hotRank?.label, ...news].filter(Boolean);

  return createPortal(
    <div className={`nd ${leaving ? "leaving" : ""}`} role="dialog" aria-modal="true" aria-label={`${d.title}, details`} tabIndex={-1} ref={box} onKeyDown={keys} onPointerMoveCapture={(e) => (gone.current += Math.hypot(e.movementX, e.movementY))} data-own-arrows>
      <PersonSide who={shown} />
      <div className="nd-sheet">
        <header>
          <div>
            <h2>{d.title}</h2>
            <p>
              {d.genres.map((g) => {
                const href = genreHref(d.key, g);
                return href ? <Link key={g} to={href} viewTransition title={`Browse ${g}`}>{g}</Link> : <span key={g}>{g}</span>;
              })}
              <span>{[kindLabel(d.kind, d.format), yearsOf(d, t.film)].filter(Boolean).join(", ")}</span>
            </p>
            {more.length > 0 && <p>{more.map((x) => <span key={String(x)}>{x}</span>)}</p>}
          </div>
          <button type="button" className="nd-close" onClick={onClose} title="Close (Esc)"><Icon name="x" size={18} /> <span>Close</span></button>
        </header>
        <div className="nd-page" ref={page}>
          <div className="nd-all">
            <div className="nd-figures">
              {t.film ? (
                t.length && <p><b>{t.length}</b><span>{t.endsAt ? endsWords(t.endsAt) : "long"}</span></p>
              ) : episodes ? (
                <p><b>{episodes}</b><span>{`episode${episodes === 1 ? "" : "s"}${strips.length > 1 ? `, ${strips.length} seasons` : ""}`}</span></p>
              ) : null}
              {d.rating ? <p><b>{d.rating.toFixed(1)}</b><span>{`out of 10${d.voteCount ? `, ${d.voteCount.toLocaleString()} votes` : ""}`}</span></p> : null}
              {money && <p className="less"><b>{fmtMoney(money.revenue)}</b><span>made, cost {fmtMoney(money.budget)}</span></p>}
              {t.canPlay && (
                <button type="button" className="nh-play" onClick={t.play} data-autofocus={who ? undefined : true}><Icon name="play" size={20} /> {playWords(t.playLabel)}</button>
              )}
            </div>

            {(d.tagline || d.overview) && (
              <div className="nd-plot">
                {d.tagline && <p className="nd-tag">{d.tagline}</p>}
                {d.overview && <p>{d.overview}</p>}
              </div>
            )}

            {/* What opens from here opens under the whole line, one at a time. */}
            <div className="nd-tools" onClickCapture={(e) => (e.target as HTMLElement).closest(".dl-wrap, .col-pick-wrap") && setServers(false)}>
              {t.req && <DownloadMenu req={t.req} detail={d} what={t.what} />}
              {isYouTubeId(d.trailerYouTubeId) && <button type="button" className="btn glass" onClick={onTrailer} aria-haspopup="dialog"><Icon name="film" size={16} /> Trailer</button>}
              {!t.unreleased && <RateButtons media={d} aliases={[mediaKey, d.canonicalKey]} named />}
              <CollectionPicker media={d} />
              <button type="button" className={`btn glass ${servers ? "on" : ""}`} aria-expanded={servers} onClick={() => setServers((x) => !x)}><Icon name="sliders" size={16} /> Quality and servers</button>
              {/* Looking for servers starts here, never by itself: it costs time and network. */}
              {servers && <div className="nd-servers">{t.req ? <SmartSource req={t.req} detail={d} what={t.what} onPlay={t.playFrom} /> : <NoServers t={t} />}</div>}
            </div>

            {listed.length > 0 && (
              <div
                className="nd-people"
                onPointerLeave={(e) => e.pointerType !== "touch" && point(held.current, LEFT_MS)}
                onBlur={(e) => {
                  // With the focus in someone's card, or another window, they are still who this is about.
                  if (e.currentTarget.contains(e.relatedTarget) || !box.current?.contains(e.relatedTarget)) return;
                  held.current = null;
                  point(null, LEFT_MS);
                }}
              >
                {listed.map((g) => (
                  <section key={g.title} aria-label={g.title}>
                    <h3>{g.title}</h3>
                    <div className="nd-names">
                      {g.some.map((p, i) => (
                        <Name
                          key={`${idOf(p)}|${i}`}
                          p={p}
                          on={shown === p}
                          stop={shown && g.some.includes(shown) ? shown === p : i === 0}
                          first={who === idOf(p)}
                          onPoint={() => gone.current > STILL_PX && point(p, DWELL_MS)}
                          onFocus={() => {
                            held.current = p;
                            point(p, DWELL_MS);
                          }}
                          onShow={() => {
                            held.current = p;
                            point(p, 0);
                          }}
                        />
                      ))}
                      {g.some.length < g.people.length && (
                        <button
                          type="button"
                          className="nd-rest"
                          onClick={(e) => {
                            // The focus goes on to the first of those who appear.
                            const names = e.currentTarget.parentElement!;
                            const next = g.some.length;
                            setAll((x) => [...x, g.title]);
                            requestAnimationFrame(() => names.querySelectorAll<HTMLElement>("[data-p]")[next]?.focus({ preventScroll: true }));
                          }}
                        >
                          Show all {g.people.length}
                        </button>
                      )}
                    </div>
                  </section>
                ))}
              </div>
            )}

            {strips.length > 0 && (
              <section aria-label="Seasons">
                <h3>Seasons</h3>
                <ul className="nd-seasons">{strips.map((s) => <Season key={s.number} s={s} />)}</ul>
              </section>
            )}

            <section aria-label="More facts">
              <h3>More facts</h3>
              {facts.length > 0 ? <dl className="nd-facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl> : <p>Fetching the details…</p>}
              {(d.imdbId || d.homepage) && (
                <div className="nd-out">
                  {d.imdbId && <button type="button" className="btn glass" onClick={() => openExternal(`https://www.imdb.com/title/${d.imdbId}/`)}>IMDb <Icon name="arrowUR" size={16} /></button>}
                  {d.homepage && <button type="button" className="btn glass" onClick={() => openExternal(d.homepage!)}>Official site <Icon name="arrowUR" size={16} /></button>}
                </div>
              )}
              <p className="nd-from">Data from {from}{d.fetchedAt ? `, updated ${fmtAgo(d.fetchedAt)}` : ""}</p>
            </section>
          </div>
        </div>
      </div>
    </div>,
    place(),
  );
}

interface NameProps {
  p: Listed;
  on: boolean;
  /** The one Tab stops at. */
  stop: boolean;
  first: boolean;
  onPoint: () => void;
  onFocus: () => void;
  onShow: () => void;
}
function Name({ p, on, stop, first, onPoint, onFocus, onShow }: NameProps) {
  const openPerson = useOpenPerson();
  const [noFace, setNoFace] = useState(false);
  /** Who was shown when a finger came down: it brings the focus too, which shows them. */
  const had = useRef(on);
  return (
    <button
      type="button"
      data-p
      className={on ? "on" : ""}
      tabIndex={stop ? 0 : -1}
      data-autofocus={first || undefined}
      aria-haspopup={p.who ? "dialog" : undefined}
      // Only a real movement: the list may open, or scroll, under a pointer that is resting.
      onPointerMove={(e) => e.pointerType !== "touch" && onPoint()}
      onPointerDown={() => (had.current = on)}
      onFocus={onFocus}
      onClick={(e) => {
        const finger = (e.nativeEvent as PointerEvent).pointerType === "touch";
        if (!p.who || (finger && !had.current)) return onShow();
        openPerson(p.who);
      }}
    >
      <span className="nd-face" aria-hidden>
        {p.face && !noFace ? <img src={p.face} alt="" loading="lazy" onError={() => setNoFace(true)} /> : p.name.split(" ").map((w) => w[0]).join("").slice(0, 2)}
      </span>
      <b>{p.name}</b>
      {p.role && <span>{p.role}</span>}
    </button>
  );
}

function Season({ s }: { s: SeasonStrip }) {
  const words = s.seen === 0 ? `${s.total} episode${s.total === 1 ? "" : "s"}` : s.seen >= s.total ? "all watched" : `${s.seen} of ${s.total} watched`;
  return (
    <li className={s.now ? "now" : ""}>
      <p><b>{s.name}</b> <span>{words}</span></p>
      {s.blocks ? (
        <div className="nd-blocks" aria-hidden>{s.blocks.map((b, i) => <i key={i} className={b} />)}</div>
      ) : (
        <div className="nd-bar" aria-hidden><i style={{ transform: `scaleX(${s.seen / s.total})` }} /></div>
      )}
    </li>
  );
}

/** Why there is nothing to choose from. */
function NoServers({ t }: { t: TitleModel }) {
  const { d } = t;
  if (!t.ready) return <p>Finding where this plays…</p>;
  if (t.unreleased) return <p>{d.releaseDate ? `It comes out on ${fmtDate(d.releaseDate)}. Servers appear once it does.` : "It isn't out yet. Servers appear once it is."}</p>;
  if (t.cinemaOnly) {
    return (
      <>
        <p>{d.digitalReleaseDate ? `It is still in cinemas and comes to streaming on ${fmtDate(d.digitalReleaseDate)}. Servers rarely have it before then.` : "It is still in cinemas. Servers rarely have a film before it comes to streaming."}</p>
        <button type="button" className="btn glass" onClick={t.checkAnyway}>Look anyway</button>
      </>
    );
  }
  return <p>{!t.film && !t.hasEpisodes ? "No episodes are out yet." : "Finding where this plays…"}</p>;
}
