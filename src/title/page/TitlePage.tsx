import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { NavigationType, useLocation, useNavigate, useNavigationType, useParams } from "react-router-dom";
import { AudioToggle } from "../../components/AudioToggle";
import { CatalogActions } from "../../components/CatalogNeeded";
import { Icon } from "../../components/Icon";
import { TrailerModal } from "../../components/TrailerModal";
import { wantDetails } from "../../home/details";
import { useFinger } from "../../home/finger";
import { carryOver, useShadeFor } from "../../home/Info";
import { WheelSteps } from "../../home/place";
import { Preview, somethingOpen } from "../../home/Preview";
import { Line, RowCard } from "../../home/Rows";
import { TitleLogo } from "../../home/TitleLogo";
import { burst } from "../../lib/burst";
import { decodeKey } from "../../lib/catalog";
import { lookupMedia } from "../../lib/dossier";
import { useDownloadedItems } from "../../lib/downloads";
import type { HomeItem } from "../../lib/homeRows";
import { setStageLight } from "../../lib/light";
import { useOpenPerson } from "../../lib/person";
import { isYouTubeId } from "../../lib/trailer";
import { calm } from "../../stage/calm";
import { prepareForStage, showOnStage, useCloser, useStagePage } from "../../stage/StageHost";
import { castPerson, crewPerson } from "../rules";
import { useTitle, type TitleModel } from "../useTitle";
import { EpisodeCards, SeasonHead } from "./Episodes";
import { Details } from "./Details";
import { useDetailsOpen, useLinger } from "./opened";
import { SeasonPanel } from "./SeasonPanel";
import { useTab } from "./tab";
import { endsWords, newsOf, partWay, playWords, whyWords } from "./words";

type RowId = "episodes" | "saga" | "alike" | "people";

/** Coming back to a title lands on the row and card they left from. Episodes go by what they have watched. */
interface Left {
  row?: RowId;
  at: Partial<Record<RowId, number>>;
}
const left = new Map<string, Left>();
const LEFT_MOST = 30;

/** One title: the picture, what it is, Play, and one row at a time below. `../CHECKLIST.md` says where everything is. */
export function NewTitle() {
  const key = decodeKey(useParams().key ?? "");
  return <Page key={key} id={key} />;
}

function Page({ id }: { id: string }) {
  useStagePage();
  useCloser();
  const t = useTitle(id);
  if (t.state === "open") return <Open t={t} id={id} />;
  if (t.state === "waiting") return <div className="nh nt" aria-busy><Waiting /></div>;
  return (
    <div className="nh nt failed">
      <section className="nh-none">
        <h1>{t.heading}</h1>
        <p>{whyWords(t.why)}</p>
        <div className="nt-acts">
          {t.needsCatalog ? <CatalogActions /> : <button type="button" className="nh-play" onClick={t.retry}><Icon name="refresh" size={18} /> Try again</button>}
          <HomeButton />
        </div>
      </section>
    </div>
  );
}

function HomeButton() {
  const nav = useNavigate();
  return <button type="button" className="nh-side word" onClick={() => nav("/", { viewTransition: true })}>Back to Home</button>;
}

const Waiting = () => (
  <div className="nh-wait" role="status" aria-label="Loading">{Array.from({ length: 6 }, (_, i) => <i key={i} />)}</div>
);

function Open({ t, id }: { t: TitleModel; id: string }) {
  const { d, ready, season, saga } = t;
  const popped = useNavigationType() === NavigationType.Pop;
  const [was] = useState<Left>(() => (popped && left.get(id)) || { at: {} });
  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [panel, setPanel] = useState<"season" | null>(null);
  const [trailer, setTrailer] = useState(false);
  const [wanted, setWanted] = useState<number | null>(null);
  const details = useDetailsOpen();
  const linger = useLinger(details.open);
  // The focus goes back to where they were. It may have been open before the page was: then to its button.
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(details.open);
  const showDetails = () => {
    opener.current = document.activeElement as HTMLElement | null;
    details.show();
  };
  useEffect(() => {
    const from = opener.current?.closest(".nh") ? opener.current : root.current?.querySelector<HTMLElement>("[data-details]");
    if (wasOpen.current && !details.open) from?.focus({ preventScroll: true });
    wasOpen.current = details.open;
  }, [details.open]);

  /* ------------------------------------------------------------- the picture */
  useEffect(() => {
    showOnStage(d);
    const light = setTimeout(() => setStageLight(d), 800);
    return () => clearTimeout(light);
  }, [d.key, d.backdrop]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------------------------------------------------------------- the rows */
  const downloaded = useDownloadedItems();
  const onDisk = useMemo(() => new Set(downloaded.flatMap((x) => [x.mediaKey, x.canonicalKey])), [downloaded]);
  const people = d.cast.length + d.crew.length;
  const rows = ([season && "episodes", saga && "saga", d.related.length && "alike", people && "people"] as const).filter(Boolean) as RowId[];
  const [row, setRow] = useState(was.row);
  const r = Math.max(0, rows.indexOf(row!));
  const memory = useRef(was);
  useEffect(() => {
    memory.current = { ...memory.current, row };
    left.delete(id);
    left.set(id, memory.current);
    if (left.size > LEFT_MOST) left.delete(left.keys().next().value!);
  }, [row, id]);
  const keep = (which: RowId) => (i: number) => {
    memory.current.at[which] = i;
  };

  // A row that arrived above the one they are on pushes it down: follow without a movement.
  const before = useRef<{ row?: RowId }>();
  const finger = useFinger();
  useLayoutEffect(() => {
    const el = box.current;
    const to = el?.children[r] as HTMLElement | undefined;
    if (!el || !to) return;
    // Only their own step is a movement. A row that arrives takes its place at once.
    const moved = before.current && before.current.row !== row;
    before.current = { row };
    if (Math.abs(el.scrollTop - to.offsetTop) > 1) el.scrollTo({ top: to.offsetTop, behavior: moved && !calm() ? "smooth" : "instant" });
    finger.ours();
  }, [r, row, rows.length, finger]);
  useEffect(() => {
    const el = box.current!;
    const ro = new ResizeObserver(() => el.scrollTo({ top: (el.children[r] as HTMLElement | undefined)?.offsetTop ?? 0, behavior: "instant" }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [r]);

  // Lettering for the cards of the row they are on and the one after it.
  const lists = { saga: saga?.parts.map((p) => p.media), alike: d.related };
  const near = [rows[r], rows[r + 1]].flatMap((x) => (x === "saga" || x === "alike" ? (lists[x] ?? []).slice(0, 12) : [])).map((m) => m.key).filter((k) => k.startsWith("tmdb:"));
  useEffect(() => {
    const timer = setTimeout(() => wantDetails(near), 300);
    return () => clearTimeout(timer);
  }, [near.join()]); // eslint-disable-line react-hooks/exhaustive-deps

  /* --------------------------------------------------------------- the hands */
  /** The card Tab would land on in this row, or the one at `i`. */
  const focusCard = (at: number, i?: number): boolean => {
    const line = box.current?.children[at]?.querySelector<HTMLElement>(".nh-line");
    const card = i == null ? line?.querySelector<HTMLElement>('[tabindex="0"]')?.closest<HTMLElement>("[data-i]") : line?.children[i] as HTMLElement | undefined;
    if (!line || !card) return false;
    const smooth: ScrollBehavior = calm() ? "instant" : "smooth";
    const start = card.offsetLeft - parseFloat(getComputedStyle(line).paddingLeft);
    const end = card.offsetLeft + card.offsetWidth * 1.5; // with half of the next one showing
    const far = Math.abs(start - line.scrollLeft) > line.clientWidth * 2;
    if (start < line.scrollLeft) line.scrollTo({ left: start, behavior: far ? "instant" : smooth });
    else if (end > line.scrollLeft + line.clientWidth) line.scrollTo({ left: Math.min(start, end - line.clientWidth), behavior: far ? "instant" : smooth });
    const land = (tries: number) => {
      const hit = card.isConnected ? card : (line.children[Number(card.dataset.i)] as HTMLElement | undefined);
      const on = hit?.matches("a, button") ? hit : hit?.querySelector<HTMLElement>("[data-hit]");
      if (on) on.focus({ preventScroll: true });
      // A card far along the row is drawn once the row has moved there.
      else if (tries) requestAnimationFrame(() => land(tries - 1));
    };
    land(20);
    return true;
  };

  const now = useRef({ rows, r, focusCard, more: () => {} });
  now.current = { rows, r, focusCard, more: () => ready && showDetails() };
  useEffect(() => {
    const el = root.current!;
    const steps = new WheelSteps();
    const wheel = (e: WheelEvent) => {
      if (e.shiftKey || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      if (el.querySelector(".ep-dl-ctrl.open")) return; // its options are open, and belong to where the card is now
      const by = steps.add(e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY, e.timeStamp);
      const to = by && now.current.rows[now.current.r + by];
      if (to) setRow(to);
    };
    const keys = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || somethingOpen()) return;
      const on = document.activeElement as HTMLElement | null;
      const typing = Boolean(on?.matches("input, textarea, select"));
      const { rows, r, focusCard, more } = now.current;
      if ((e.key === "i" || e.key === "I") && !typing && !on?.closest("[data-media-key]")) {
        e.preventDefault();
        return more();
      }
      const x = { ArrowLeft: -1, ArrowRight: 1 }[e.key] ?? 0;
      const y = { ArrowUp: -1, ArrowDown: 1 }[e.key] ?? 0;
      const ends = e.key === "Home" ? 0 : e.key === "End" ? -1 : null;
      // In the box for a number, left and right belong to the text.
      if ((!x && !y && ends == null) || (typing && !y)) return;
      e.preventDefault();

      const card = on?.closest<HTMLElement>(".nh-line [data-i]");
      const cards = box.current?.children[r]?.querySelector(".nh-line")?.children;
      if (ends != null) return void (cards && focusCard(r, ends < 0 ? cards.length - 1 : 0));
      // From the top of the window down to the row's own tools. The cards come after them.
      const lines = [document.querySelector(".topbar"), el.querySelector(".nh-acts"), box.current?.children[r]?.querySelector(".nt-head")].filter(Boolean) as HTMLElement[];
      const within = (line: HTMLElement) => (line.matches("button") ? [line] : [...line.querySelectorAll<HTMLElement>("a[href], button:not(:disabled), input")]).filter((b) => b.offsetWidth && b.tabIndex >= 0);
      const up = (from: number) => {
        for (let i = from; i >= 0; i--) {
          const to = i === 0 ? lines[0]?.querySelector<HTMLElement>(".lb-back, nav a") : within(lines[i])[0];
          if (to) return to.focus({ preventScroll: true });
        }
      };
      if (card) {
        const act = on!.closest(".ne-acts") ? on! : null;
        const options = on!.closest<HTMLElement>(".ep-dl-ctrl.open");
        if (options) {
          const all = within(options);
          return all[(all.indexOf(on!) + (x || y) + all.length) % all.length]?.focus({ preventScroll: true });
        }
        if (act) {
          const all = within(act.closest<HTMLElement>(".ne-acts")!);
          const to = x ? all[all.indexOf(act) + x] : null;
          if (to) return to.focus({ preventScroll: true });
          if (x < 0 || y > 0) return void focusCard(r, Number(card.dataset.i));
        }
        if (x) return void focusCard(r, Math.max(0, Math.min((cards?.length ?? 1) - 1, Number(card.dataset.i) + x)));
        const next = rows[r + y];
        const head = y < 0 && box.current?.children[r]?.querySelector(".nt-head");
        if (next && !head) {
          setRow(next);
          return void focusCard(r + y);
        }
        return y < 0 ? up(lines.length - 1) : undefined;
      }
      const at = lines.findIndex((l) => l.contains(on));
      if (at < 0) return void (y < 0 ? up(lines.length - 1) : focusCard(r));
      if (x) {
        const all = within(lines[at]);
        const to = all[all.indexOf(on!) + x];
        // The trailer's own buttons are at the far end of the same line.
        if (to) to.focus({ preventScroll: true });
        else if (x > 0 && lines[at].matches(".nh-acts")) el.querySelector<HTMLElement>(".nh-film-acts button")?.focus();
        return;
      }
      if (y < 0) return up(at - 1);
      // Play is one step from the cards, whatever is written above them.
      const to = lines.slice(at + 1).find((l) => !l.matches(".nt-head") && within(l).length);
      if (to) within(to)[0].focus({ preventScroll: true });
      else focusCard(r);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("keydown", keys);
    return () => {
      el.removeEventListener("wheel", wheel);
      window.removeEventListener("keydown", keys);
    };
  }, []);

  // The keys start at Play (or what stands first without it), or at the card they left from.
  const landed = useRef(false);
  useEffect(() => {
    if (landed.current || !ready) return;
    landed.current = true;
    if (document.activeElement && document.activeElement !== document.body) return;
    if (was.row && was.row !== "episodes" && focusCard(r)) return;
    root.current?.querySelector<HTMLElement>(".nh-acts button")?.focus({ preventScroll: true });
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps

  const rowOf = (target: EventTarget) => {
    const el = (target as HTMLElement).closest<HTMLElement>(".nh-row");
    return el ? rows[Number(el.dataset.r)] : undefined;
  };

  const line = (which: RowId, name: string, cards: (on: boolean) => ReactNode, head?: ReactNode) => {
    const i = rows.indexOf(which);
    return (
      <section key={which} className={`nh-row ${i === r ? "on" : ""} ${i < r ? "past" : ""} for-${which}`} data-r={i} aria-label={name}>
        {head ?? <h2>{name}</h2>}
        {Math.abs(i - r) <= 1 && cards(i === r)}
      </section>
    );
  };

  return (
    <div className={`nh nt ${season || (!ready && !t.film) ? "shows" : ""}`} ref={root} data-own-arrows>
      <Preview id={details.open || panel || trailer ? undefined : d.trailerYouTubeId} title={d.title} />
      <First t={t} onMore={showDetails} />
      {!ready && !t.failure && <Waiting />}
      <div
        className="nh-rows"
        ref={box}
        {...finger.touches}
        onPointerDownCapture={finger.down}
        onFocus={(e) => {
          const to = rowOf(e.target);
          // Also when it is the first row, where they are without having chosen it: Back returns to it.
          if (to) setRow(to);
        }}
        onPointerOver={(e) => {
          // Reaching for a title is time to have its picture ready.
          const key = (e.target as HTMLElement).closest<HTMLElement>("[data-media-key]")?.dataset.mediaKey;
          const media = key && lookupMedia(key);
          if (media) prepareForStage(media);
        }}
        onClickCapture={(e) => {
          const to = rowOf(e.target);
          if (e.detail > 0 && to && to !== rows[r]) {
            // The next row's edge, at the bottom of the window: it comes up first.
            e.preventDefault();
            e.stopPropagation();
            return setRow(to);
          }
          const link = (e.target as HTMLElement).closest<HTMLElement>("a[data-media-key]");
          const media = link && lookupMedia(link.dataset.mediaKey!);
          if (!link || !media) return;
          if (media.key === d.key) {
            e.preventDefault();
            return e.stopPropagation();
          }
          // Its picture spreads from its card, and its lettering flies up to where it will be.
          const p = link.querySelector(".nh-pic")!.getBoundingClientRect();
          showOnStage(media, { from: [(p.left + p.width / 2) / window.innerWidth, (p.top + p.height / 2) / window.innerHeight] });
          carryOver(link.querySelector<HTMLElement>(".nh-mini.in"));
        }}
        onScroll={(e) => {
          if (e.target !== e.currentTarget) return;
          const el = e.currentTarget;
          finger.rests((byFinger) => {
            const all = [...el.children] as HTMLElement[];
            // The browser moves them too, to show what has the focus: then they go back to where they were.
            const i = !byFinger ? now.current.r : all.reduce((best, c, n) => (Math.abs(c.offsetTop - el.scrollTop) < Math.abs(all[best].offsetTop - el.scrollTop) ? n : best), 0);
            const to = now.current.rows[i];
            if (to && i !== now.current.r) setRow(to);
            else if (all[i] && Math.abs(el.scrollTop - all[i].offsetTop) > 1) el.scrollTo({ top: all[i].offsetTop, behavior: calm() ? "instant" : "smooth" });
          });
        }}
      >
        {rows.map((which) => {
          if (which === "episodes") {
            const s = season!;
            return line(
              which,
              "Episodes",
              (on) =>
                s.waiting ? (
                  <div className="nh-line" aria-busy>{Array.from({ length: 6 }, (_, i) => <span key={i} className="nh-card"><span className="nh-pic" /></span>)}</div>
                ) : s.count || s.coming ? (
                  <EpisodeCards key={`${s.number}-${t.audio}-${s.pages.current}`} t={t} s={s} on={on} wanted={wanted} />
                ) : (
                  <div className="nt-none">
                    <p>No episodes of this season are out yet.</p>
                    {s.elsewhere != null && <button type="button" className="nh-side word" onClick={() => s.pick(s.elsewhere!)}>Go to season {s.elsewhere}</button>}
                  </div>
                ),
              <SeasonHead t={t} s={s} onWanted={setWanted} onDownloads={() => setPanel("season")} />,
            );
          }
          if (which === "saga") {
            const { name, parts } = saga!;
            const seen = parts.filter((p) => p.seen).length;
            const items = parts.map(({ media, here, seen }) => ({ media, note: [media.year ?? "No date yet", here ? "you're here" : seen && "watched"].filter(Boolean).join(", ") }));
            return line(which, `${name}, ${seen ? `${seen} of ${parts.length} watched` : `${parts.length} films`}`, (on) => <TitleCards items={items} start={was.at.saga ?? Math.max(0, parts.findIndex((p) => p.here))} on={on} onDisk={onDisk} onTab={keep(which)} />);
          }
          if (which === "alike") return line(which, "More like this", (on) => <TitleCards items={d.related.map((media) => ({ media }))} start={was.at.alike ?? 0} on={on} onDisk={onDisk} onTab={keep(which)} />);
          return line(which, t.anime ? "Characters and crew" : "Cast and crew", (on) => <PeopleCards t={t} start={was.at.people ?? 0} on={on} onTab={keep(which)} />);
        })}
      </div>
      {linger && <Details t={t} mediaKey={id} leaving={linger === "leaving"} onClose={details.close} onTrailer={() => setTrailer(true)} />}
      {panel === "season" && season?.downloads && <SeasonPanel t={t} s={season} downloads={season.downloads} mediaKey={id} onClose={() => setPanel(null)} />}
      {trailer && isYouTubeId(d.trailerYouTubeId) && <TrailerModal id={d.trailerYouTubeId} title={d.title} onClose={() => setTrailer(false)} />}
    </div>
  );
}

/** What it is, and the few things nearly everyone came for. */
function First({ t, onMore }: { t: TitleModel; onMore: () => void }) {
  const { d, ready, saved } = t;
  const box = useRef<HTMLDivElement>(null);
  const travels = (useLocation().state as { morph?: string } | null)?.morph === "title";
  const [badLogo, setBadLogo] = useState(false);
  const logo = badLogo ? undefined : d.logo;
  const reach = useShadeFor(box, logo);
  const resume = partWay(t);
  // The lettering arrives from the page before. Its name is only for that: one element at a time may have it.
  useLayoutEffect(() => {
    if (travels) carryOver(box.current?.querySelector<HTMLElement>(".nh-title > :is(.nh-logo, .nh-name)"));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // In a small window only the first line of these shows: the order is by how much they help to choose.
  const facts = [
    d.year,
    t.length,
    d.rating ? `★ ${d.rating.toFixed(1)}` : null,
    d.certification,
    !t.film && d.runtime && `${d.runtime} min episodes`,
    t.film && t.endsAt && endsWords(t.endsAt),
    t.hotRank?.label,
  ].filter(Boolean);
  const step = (n: number) => ({ "--n": n }) as CSSProperties;
  return (
    <section className="nh-info" ref={box} aria-label={d.title}>
      <div className="nh-title" style={step(0)}>
        {logo ? (
          <>
            <h1 className="sr">{d.title}</h1>
            <TitleLogo key={logo} src={logo} title="" onFail={() => setBadLogo(true)} onShown={reach} />
          </>
        ) : (
          <h1 className={`nh-name ${d.title.length > 34 ? "long" : ""} ${ready ? "" : "wait"}`}>{d.title}</h1>
        )}
      </div>
      <p className="nh-facts" style={step(1)}>
        {newsOf(t).map((x) => <b key={x}>{x}</b>)}
        {facts.map((f) => <span key={String(f)}>{f}</span>)}
      </p>
      <p className="nh-plot" style={step(2)}>{d.overview}</p>
      {t.failure && <p className="nt-fail" role="alert">{whyWords(t.failure.why)}</p>}
      <div className="nh-acts" style={step(3)}>
        {t.canPlay ? (
          <button type="button" className="nh-play" onClick={t.play}>
            <Icon name="play" size={20} /> {playWords(t.playLabel)}
            {resume && <i className="nt-part" aria-hidden><i style={{ transform: `scaleX(${resume.part})` }} /></i>}
          </button>
        ) : t.failure ? (
          <button type="button" className="nh-play" onClick={t.retry}><Icon name="refresh" size={18} /> Try again</button>
        ) : !ready ? (
          <button type="button" className="nh-play" disabled aria-label="Loading"><Icon name="play" size={20} /> Play</button>
        ) : null}
        <button
          type="button"
          className="nh-side"
          onClick={(e) => {
            if (!saved) burst(e.currentTarget);
            t.toggleSaved();
          }}
          aria-label={saved ? "Remove from My List" : "Add to My List"}
          aria-pressed={saved}
          title={saved ? "In My List" : "Add to My List"}
        >
          <Icon name={saved ? "bookmarkOn" : "plus"} size={22} />
        </button>
        <button type="button" className="nh-side word" data-details onClick={onMore} disabled={!ready} aria-haspopup="dialog" title="Download, servers, trailer, rating and details (I)">More</button>
        {t.audio && <AudioToggle value={t.audio} onChange={t.changeAudio} />}
      </div>
    </section>
  );
}

function TitleCards({ items, start, on, onDisk, onTab }: { items: HomeItem[]; start: number; on: boolean; onDisk: ReadonlySet<string>; onTab: (i: number) => void }) {
  const [tab, , cards] = useTab(Math.min(start, items.length - 1), onTab);
  return (
    <div {...cards}>
      <Line at={tab} count={items.length} on={on}>
        {items.map((item, i) => <RowCard key={item.media.key} item={item} i={i} on={false} tab={i === tab} onDisk={onDisk.has(item.media.key)} inList={false} />)}
      </Line>
    </div>
  );
}

function PeopleCards({ t: { d, anime }, start, on, onTab }: { t: TitleModel; start: number; on: boolean; onTab: (i: number) => void }) {
  const openPerson = useOpenPerson();
  const all = [
    ...d.cast.map((c) => ({ name: c.name, photo: c.photo, role: [c.character, c.actor && `Voiced by ${c.actor}`].filter(Boolean).join(", "), who: () => castPerson(c, anime) })),
    ...d.crew.map((c) => ({ name: c.name, photo: c.photo, role: c.job, who: () => crewPerson(c, anime) })),
  ];
  const [tab, , cards] = useTab(Math.min(start, all.length - 1), onTab);
  return (
    <div {...cards}>
      <Line at={tab} count={all.length} on={on}>
        {all.map((p, i) => (
          <button key={i} type="button" className="nh-card np-card" data-i={i} data-hit tabIndex={i === tab ? 0 : -1} aria-label={[p.name, p.role].filter(Boolean).join(", ")} onClick={() => openPerson(p.who())}>
            <span className="nh-pic">{p.photo ? <img src={p.photo} alt="" loading="lazy" decoding="async" draggable={false} /> : <i>{p.name[0]}</i>}</span>
            <span className="nh-note on">{p.name}</span>
            <span className="nh-note">{p.role}</span>
          </button>
        ))}
      </Line>
    </div>
  );
}
