import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, NavigationType, useNavigate, useNavigationType } from "react-router-dom";
import { CatalogActions, catalogReason } from "../components/CatalogNeeded";
import { dismissRecommendation, undismissRecommendation } from "../lib/dismissed";
import { openDossier } from "../lib/dossier";
import { useDownloadedItems } from "../lib/downloads";
import type { HomeItem, HomeRow, HomeRowId } from "../lib/homeRows";
import { setStageLight } from "../lib/light";
import { useOnlineStatus } from "../lib/online";
import { removeProgress, restoreProgress } from "../lib/progress";
import { hasTmdb } from "../lib/tmdb";
import { toast } from "../lib/toast";
import type { Media } from "../lib/types";
import { useHomeRows } from "../lib/useHome";
import { calm } from "../stage/calm";
import { prepareForStage, showOnStage, useStagePage } from "../stage/StageHost";
import { useKnown, wantDetails } from "./details";
import { everything, gatherMore } from "./everything";
import { carryOver, Info } from "./Info";
import { find, holdRow, type Place, WheelSteps } from "./place";
import { Preview, somethingOpen } from "./Preview";
import { RowLine } from "./Rows";
import { loadWall, reachForWall, useSeeAll } from "./seeAll";
import { WALL_MAX } from "../wall/layout";

const SeeAll = lazy(() => loadWall().then((m) => ({ default: m.SeeAll })));

/** Until then Home may still put a better row or title first; after it, nothing moves by itself. */
const SETTLE_MS = 1500;
/** Passing over titles with a key held down draws none of them. */
const PASSING_MS = 45;
/** Home has been left alone this long: time to look further. */
const GATHER_MS = 4000;
/** Rows whose suggestions can be turned away. */
const SUGGESTED = new Set<HomeRowId>(["next", "new", "because", "hot", "maker", "gems"]);
const NONE: ReadonlySet<string> = new Set();

/** Coming back from a title or a film lands where they were, in the row as it was. */
let remembered: { place: Place; row: HomeRow | null } = { place: { at: {} }, row: null };

/** The rows, and where they are in them. The row in use holds still (see `holdRow`). */
function usePlace(fresh: HomeRow[], online: boolean) {
  const back = useNavigationType() === NavigationType.Pop;
  const [place, setPlace] = useState<Place>(() => (back ? remembered.place : { at: {} }));
  const [gone, setGone] = useState(NONE);
  const kept = useRef<HomeRow | null>(back ? remembered.row : null);

  const { rows, held } = useMemo(() => {
    // Without internet only what plays from this PC may stay, so nothing is held.
    const was = online && place.row && (kept.current?.id === place.row ? kept.current : fresh.find((r) => r.id === place.row));
    if (!was) return { rows: fresh, held: null };
    const h = holdRow(was, fresh, gone);
    return { rows: h.rows, held: h.kept };
  }, [fresh, place.row, gone, online]);
  useLayoutEffect(() => {
    kept.current = held;
    remembered = { place, row: (held && rows.find((r) => r.id === held.id)) ?? null };
  }, [held, rows, place]);

  const { r, at } = find(rows, place);
  const go = useCallback((row: HomeRow, i: number) => {
    const item = row.items[i];
    if (item) setPlace((p) => ({ row: row.id, at: { ...p.at, [row.id]: { key: item.media.key, i } } }));
  }, []);
  const leave = useCallback((key: string) => setGone((g) => new Set(g).add(key)), []);
  const comeBack = useCallback((key: string) => setGone((g) => new Set([...g].filter((k) => k !== key))), []);
  return { rows, r, at, settled: Boolean(place.row), go, leave, comeBack };
}

/** `value`, once it has stopped changing. The first one comes through at once. */
function useSettled<T>(value: T, same: (a: T, b: T) => boolean): T {
  const [held, setHeld] = useState(value);
  const changed = !same(held, value);
  useEffect(() => {
    if (!changed) return setHeld(value);
    const t = setTimeout(() => setHeld(value), PASSING_MS);
    return () => clearTimeout(t);
  }, [value, changed]);
  return changed ? held : value;
}
const sameTitle = (a?: HomeItem, b?: HomeItem) => a?.media.key === b?.media.key || !a;

/**
 * The new Home: the title they are on fills the window, and one row at a time waits below it. The
 * wheel, the arrow keys, a finger or a controller moves through the rows; resting on a title is
 * enough to see what it is.
 */
export function NewHome() {
  useStagePage();
  const nav = useNavigate();
  const online = useOnlineStatus();
  const { rows: fresh, all, turnedAway, loading } = useHomeRows();
  const { rows, r, at, settled, go, leave, comeBack } = usePlace(fresh, online);
  const downloaded = useDownloadedItems();
  const onDisk = useMemo(() => new Set(downloaded.flatMap((d) => [d.mediaKey, d.canonicalKey])), [downloaded]);

  // "See all" is on the page until it has flown back in; `aside` is while these words make room for it.
  const seeAll = useSeeAll();
  const [walled, setWalled] = useState(seeAll.open);
  const [aside, setAside] = useState(seeAll.open);
  useLayoutEffect(() => {
    if (!seeAll.open) return;
    setWalled(true);
    setAside(true);
  }, [seeAll.open]);
  const wallNear = useCallback(() => setAside(false), []);
  const wallGone = useCallback(() => setWalled(false), []);
  // Its other titles come once nothing here is waiting for the network.
  const enough = (extra: Media[]) => everything(all, extra, turnedAway).length >= WALL_MAX;
  const isEnough = useRef(enough);
  isEnough.current = enough;
  const calmed = settled && !loading && online;
  useEffect(() => {
    if (!calmed) return;
    const t = setTimeout(() => void gatherMore((extra) => isEnough.current(extra)), GATHER_MS);
    return () => clearTimeout(t);
  }, [calmed]);

  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const row: HomeRow | undefined = rows[r];
  const current = row?.items[at[r]];
  const way = useRef<-1 | 0 | 1>(0);
  const focusNext = useRef(false);

  /** Row and place in it. Anything outside the rows changes nothing. */
  const select = useCallback((nr: number, ni: number, focus = false) => {
    const target = rows[nr];
    if (!target?.items[ni]) return false;
    way.current = nr === r ? (Math.sign(ni - at[r]) as -1 | 0 | 1) : 0;
    focusNext.current = focus;
    go(target, ni);
    return true;
  }, [rows, r, at, go]);

  // Once there is something to look at, it stops rearranging itself.
  useEffect(() => {
    if (settled || !row) return;
    const t = setTimeout(() => go(row, at[r]), SETTLE_MS);
    return () => clearTimeout(t);
  }, [settled, row?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------------------------------------------------------- moving to it */
  const cardAt = (nr: number, ni: number) => box.current?.querySelector<HTMLElement>(`[data-r="${nr}"] [data-i="${ni}"]`);
  const lastRow = useRef<HomeRowId>();
  const still = useRef(false);
  const key = current?.media.key;
  useLayoutEffect(() => {
    const el = box.current;
    const card = cardAt(r, at[r]);
    if (!el || !card || !row) return;
    const smooth: ScrollBehavior = calm() ? "instant" : "smooth";
    const height = el.querySelector<HTMLElement>(".nh-row")!.offsetHeight;
    // A row that arrived above the one they are on pushes it down: follow without a movement.
    const moved = lastRow.current !== undefined && lastRow.current !== row.id;
    lastRow.current = row.id;
    if (Math.abs(el.scrollTop - r * height) > 1) el.scrollTo({ top: r * height, behavior: moved ? smooth : "instant" });

    const line = card.parentElement!;
    if (!still.current) {
      const start = card.offsetLeft - parseFloat(getComputedStyle(line).paddingLeft);
      const end = card.offsetLeft + card.offsetWidth * 1.5; // with half of the next one showing
      if (start < line.scrollLeft) line.scrollTo({ left: start, behavior: smooth });
      else if (end > line.scrollLeft + line.clientWidth) line.scrollTo({ left: Math.min(start, end - line.clientWidth), behavior: smooth });
    }
    still.current = false;
    const focused = document.activeElement;
    if (focusNext.current || el.contains(focused) || focused === document.body) card.focus({ preventScroll: true });
    focusNext.current = false;
  }, [key, row?.id, r, rows.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Back from "See all": the keys carry on from the card.
  const wasWalled = useRef(false);
  useEffect(() => {
    if (wasWalled.current && !walled) cardAt(r, at[r])?.focus({ preventScroll: true });
    wasWalled.current = walled;
  }, [walled]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => el.scrollTo({ top: r * (el.querySelector<HTMLElement>(".nh-row")?.offsetHeight ?? 0), behavior: "instant" }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [r]);

  /* ------------------------------------------------- what fills the window */
  const shown = useSettled(current, sameTitle);
  const shownKey = shown?.media.key;
  useEffect(() => {
    if (!shown || !row || walled) return;
    const p = cardAt(r, at[r])?.querySelector(".nh-pic")?.getBoundingClientRect();
    const clamp = (n: number) => Math.max(0, Math.min(1, n));
    showOnStage(shown.media, {
      // The light starts at the card they are on.
      from: p ? [clamp((p.left + p.width / 2) / window.innerWidth), clamp((p.top + p.height / 2) / window.innerHeight)] : undefined,
      way: way.current,
    });
    wantDetails([shown.media.key]);
    const items = row.items;
    const i = at[r];
    // The rest of the app takes its accent from this title. Reading that off its picture holds up a
    // frame or two, so it waits until they have stopped moving.
    const light = setTimeout(() => setStageLight(shown.media), 800);
    const t = setTimeout(() => {
      for (const n of [items[i + 1], items[i - 1], items[i + 2], rows[r + 1]?.items[at[r + 1]]]) if (n) prepareForStage(n.media);
      // The cards in view get their lettering, and landing on one shows everything at once. Anime has
      // none, and its details take several requests each: only the one they rest on.
      const near = [items[i], items[i + 1], items[i - 1], ...items.slice(i + 2, i + 7), ...(rows[r + 1]?.items.slice(at[r + 1], at[r + 1] + 5) ?? [])];
      wantDetails([shown.media.key, ...near.flatMap((x) => (x?.media.key.startsWith("tmdb:") ? [x.media.key] : []))]);
    }, 260);
    return () => {
      clearTimeout(t);
      clearTimeout(light);
    };
  }, [shownKey, shown?.media.backdrop, row?.id, walled]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ----------------------------------------------------------- turned away */
  const away = shown && onlineAway(shown, row?.id, online);
  const onAway = () => {
    if (!shown || !away) return;
    const { media, entry } = shown;
    // The button they pressed goes with the title: the keys carry on from the next one.
    focusNext.current = true;
    leave(media.key);
    if (entry) {
      const removed = removeProgress(entry.media.key);
      const undo = () => {
        focusNext.current = true;
        if (removed) restoreProgress(removed);
        comeBack(media.key);
      };
      toast(`Removed “${media.title}” from Continue watching`, { icon: "x", action: { label: "Undo", run: undo } });
    } else {
      dismissRecommendation(media);
      const undo = () => {
        focusNext.current = true;
        undismissRecommendation(media.key);
        comeBack(media.key);
      };
      toast(`You won't see “${media.title}” here again`, { icon: "info", action: { label: "Undo", run: undo } });
    }
  };

  /* ------------------------------------------------------------- the hands */
  const now = useRef({ rows, r, at, select, current, aside, seeAll });
  now.current = { rows, r, at, select, current, aside, seeAll };

  useEffect(() => {
    const steps = new WheelSteps();
    const el = root.current!;
    const wheel = (e: WheelEvent) => {
      if (now.current.aside) return;
      if (e.ctrlKey) {
        // Zooming out of the picture, or pinching a trackpad.
        e.preventDefault();
        if (e.deltaY > 0 && !now.current.seeAll.open) now.current.seeAll.show();
        return;
      }
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      const by = steps.add(e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY, e.timeStamp);
      const { r, at, select, rows } = now.current;
      if (!by || select(r + by, at[r + by])) return;
      if (by > 0 && r === rows.length - 1) box.current?.scrollTo({ top: 1e6, behavior: calm() ? "instant" : "smooth" });
    };
    el.addEventListener("wheel", wheel, { passive: false });

    const keys = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || now.current.aside || somethingOpen()) return;
      const on = document.activeElement as HTMLElement | null;
      if (on?.matches("input, textarea, select")) return;
      const { r, at, select, current } = now.current;
      if ((e.key === "i" || e.key === "I") && current && !on?.closest("[data-media-key]")) {
        e.preventDefault();
        return openDossier(current.media);
      }
      const x = { ArrowLeft: -1, ArrowRight: 1 }[e.key] ?? 0;
      const y = { ArrowUp: -1, ArrowDown: 1 }[e.key] ?? 0;
      const last = now.current.rows[r]?.items.length - 1;
      if (e.key === "Home" || e.key === "End") {
        e.preventDefault();
        return void select(r, e.key === "Home" ? 0 : last, true);
      }
      if (!x && !y) return;
      e.preventDefault();
      const info = el.querySelector<HTMLElement>(".nh-info");
      const acts = el.querySelector<HTMLElement>(".nh-film-acts");
      const bar = document.querySelector<HTMLElement>(".topbar");
      const place = [info, acts, bar].find((p) => p?.contains(on));
      if (place) {
        const all = [...place.querySelectorAll<HTMLElement>("a[href], button:not(:disabled)")].filter((b) => b.offsetWidth);
        if (x) {
          const i = all.indexOf(on!) + x;
          if (all[i]) all[i].focus();
          else if (place === info && x > 0) acts?.querySelector("button")?.focus();
          else if (place === acts) info?.querySelector<HTMLElement>(".nh-acts > :last-child")?.focus();
        } else if (place === bar) {
          if (y > 0) (info?.querySelector<HTMLElement>(".nh-acts > *") ?? cardAt(r, at[r]))?.focus({ preventScroll: true });
        } else if (y > 0) cardAt(r, at[r])?.focus({ preventScroll: true });
        else bar?.querySelector<HTMLElement>("nav a.active, nav a")?.focus();
        return;
      }
      if (x) return void select(r, at[r] + x, true);
      if (select(r + y, at[r + y], true)) return;
      if (y < 0) info?.querySelector<HTMLElement>(".nh-acts > *")?.focus({ preventScroll: true });
      else el.querySelector<HTMLElement>(".nh-end button")?.focus();
    };
    window.addEventListener("keydown", keys);
    return () => {
      el.removeEventListener("wheel", wheel);
      window.removeEventListener("keydown", keys);
    };
  }, []);

  // Mouse and finger. A card in another row, or under a finger, is chosen first and opened second.
  const hover = useRef<ReturnType<typeof setTimeout>>();
  const mouse = useRef([-1, -1]);
  const pressed = useRef<string | null>(null);
  const down = useRef(false);
  const settle = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => {
    clearTimeout(hover.current);
    clearTimeout(settle.current);
  }, []);
  const under = (t: EventTarget) => {
    const card = (t as HTMLElement).closest<HTMLElement>(".nh-card");
    return card && { card, r: Number(card.closest<HTMLElement>(".nh-row")!.dataset.r), i: Number(card.dataset.i) };
  };

  const page = useCallback((by: 1 | -1) => {
    const { r, at, rows, select } = now.current;
    const card = cardAt(r, at[r]);
    if (!card) return;
    const fit = Math.max(1, Math.floor(card.parentElement!.clientWidth / card.offsetWidth) - 1);
    select(r, Math.max(0, Math.min(rows[r].items.length - 1, at[r] + by * fit)));
  }, []);

  const known = useKnown(shownKey ?? "");
  const catalog = hasTmdb();

  return (
    <div className={`nh ${aside ? "aside" : ""}`} ref={root} data-own-arrows>
      <h1 className="sr">Home</h1>
      {shown && <Preview id={walled ? undefined : known?.trailer} title={shown.media.title} />}
      {walled && (
        <Suspense>
          <SeeAll open={seeAll.open} origin={current?.media} own={all} turnedAway={turnedAway} loading={loading} online={online} onClose={seeAll.close} onNear={wallNear} onGone={wallGone} />
        </Suspense>
      )}
      {online && !catalog && (
        <div className="nh-notice" role="note">
          <span>{catalogReason()}</span>
          <CatalogActions />
        </div>
      )}
      {shown ? (
        <Info key={shownKey} item={shown} way={way.current} offline={!online} onAway={away ? onAway : undefined} awayLabel={away || undefined} />
      ) : (
        !loading && <Nothing online={online} />
      )}
      {loading && !rows.length && (
        <div className="nh-wait" role="status" aria-label="Loading">
          {Array.from({ length: 6 }, (_, i) => <i key={i} />)}
        </div>
      )}
      <div
        className="nh-rows"
        ref={box}
        onPointerMove={(e) => {
          // The row sliding under a resting mouse is not the mouse choosing something.
          if (e.pointerType !== "mouse" || (mouse.current[0] === e.screenX && mouse.current[1] === e.screenY)) return;
          mouse.current = [e.screenX, e.screenY];
          const hit = under(e.target);
          clearTimeout(hover.current);
          if (!hit || hit.r !== r || hit.i === at[r]) return;
          hover.current = setTimeout(() => {
            still.current = true;
            now.current.select(hit.r, hit.i);
          }, 170);
        }}
        onPointerLeave={() => clearTimeout(hover.current)}
        onPointerDownCapture={(e) => {
          down.current = true;
          pressed.current = e.pointerType === "mouse" ? null : key ?? null;
          const hit = under(e.target);
          if (hit && hit.r !== r) pressed.current = key ?? "";
        }}
        onPointerUpCapture={() => setTimeout(() => (down.current = false))}
        onPointerCancelCapture={() => (down.current = false)}
        onClickCapture={(e) => {
          const hit = under(e.target);
          clearTimeout(hover.current);
          const before = pressed.current;
          pressed.current = null;
          if (!hit) {
            // The next row's name, at the bottom of the window.
            const nr = Number((e.target as HTMLElement).closest<HTMLElement>(".nh-row")?.dataset.r ?? r);
            if (nr !== r) select(nr, at[nr], true);
            return;
          }
          const media = rows[hit.r]?.items[hit.i]?.media.key;
          // `detail` is 0 for Enter and for a controller: what has the focus is what they mean.
          if (e.detail > 0 && before !== null && (hit.r !== r || before !== media)) {
            // Before the link itself hears of it.
            e.preventDefault();
            e.stopPropagation();
            select(hit.r, hit.i, true);
          } else {
            select(hit.r, hit.i);
            if (hit.i === at[r]) carryOver();
          }
        }}
        onFocus={(e) => {
          // Tab reached a card in another row.
          const hit = under(e.target);
          if (hit && !down.current && (hit.r !== r || hit.i !== at[r])) select(hit.r, hit.i);
        }}
        onScroll={(e) => {
          if (e.target !== e.currentTarget && !(window.matchMedia?.("(pointer: coarse)").matches && (e.target as HTMLElement).classList.contains("nh-line"))) return;
          const el = e.target as HTMLElement;
          const vertical = el === e.currentTarget;
          clearTimeout(settle.current);
          // A finger moved it: what it stopped on is chosen.
          settle.current = setTimeout(() => {
            const { r, at, rows, select } = now.current;
            if (vertical) {
              const height = el.querySelector<HTMLElement>(".nh-row")?.offsetHeight || 1;
              const nr = Math.min(rows.length - 1, Math.round(el.scrollTop / height));
              if (nr !== r) select(nr, at[nr]);
              return;
            }
            const card = el.querySelector<HTMLElement>(".nh-card");
            if (!card || Number(el.closest<HTMLElement>(".nh-row")?.dataset.r) !== r) return;
            const wide = card.offsetWidth + parseFloat(getComputedStyle(el).columnGap || "0");
            const ni = el.scrollLeft + el.clientWidth >= el.scrollWidth - 4 ? rows[r].items.length - 1 : Math.round(el.scrollLeft / wide);
            if (ni !== at[r]) {
              still.current = true;
              select(r, ni);
            }
          }, 90);
        }}
      >
        {rows.map((x, i) => (
          <RowLine key={x.id} row={x} r={i} at={at[i]} on={i === r} past={i < r} near={Math.abs(i - r) <= 1} onDisk={onDisk} onPage={page} />
        ))}
        {rows.length > 0 && (
          <p className="nh-end">
            {online ? <>That's everything for now. <button type="button" onClick={seeAll.show} onPointerEnter={reachForWall} onFocus={reachForWall}>See all titles</button></> : <>That's everything on this PC. <button type="button" onClick={() => nav("/library?tab=offline", { viewTransition: true })}>Open downloads</button></>}
          </p>
        )}
      </div>
    </div>
  );
}

/** What turning this title away is called here, if it can be. */
function onlineAway(item: HomeItem, row: HomeRowId | undefined, online: boolean): string | false {
  if (!online || item.play) return false;
  if (item.entry) return "Remove from Continue watching";
  return Boolean(row && SUGGESTED.has(row)) && "Not interested";
}

function Nothing({ online }: { online: boolean }) {
  return (
    <section className="nh-none">
      <h2>{online ? "Nothing to show right now" : "You're offline"}</h2>
      <p>{online ? "The film and series lists didn't load. They come back by themselves when the connection does." : "Films and episodes you download play here without internet. You haven't downloaded any yet."}</p>
      <Link className="nh-side word" to="/library" viewTransition>Open Library</Link>
    </section>
  );
}
