import { type ReactNode, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { NavigationType, useNavigationType } from "react-router-dom";
import { dismissRecommendation, undismissRecommendation, useDismissed } from "../lib/dismissed";
import { openDossier } from "../lib/dossier";
import { useDownloadedItems } from "../lib/downloads";
import type { HomeItem, TitleRow } from "../lib/homeRows";
import { setStageLight } from "../lib/light";
import { removeProgress, restoreProgress } from "../lib/progress";
import { toast } from "../lib/toast";
import type { Media } from "../lib/types";
import { calm } from "../stage/calm";
import { prepareForStage, showOnStage, useStagePage } from "../stage/StageHost";
import { useKnown, wantDetails } from "./details";
import { useFinger } from "./finger";
import { carryOver, Info, PersonInfo } from "./Info";
import { earlyRows, find, headedFor, holdRow, joinBelow, onlyOnce, type Place, WheelSteps } from "./place";
import { Preview, somethingOpen } from "./Preview";
import { RowLine } from "./Rows";

/** The top rows show together, once they have answered or this long after opening. From then on nothing on screen is replaced. */
const READY_MS = 2500;
/** As many titles of a row as a wide window shows. */
const IN_SIGHT = 8;
/** A mouse resting this long on a card chooses it, and one that stops on its way to the buttons only after this much longer. */
const REST_MS = 170;
const AIM_MS = 900;
/** Where a row begins, and the row nearest to where the page is. A row's height is no whole number: far down, counting in rounded ones is off. */
const topOf = (box: HTMLElement, r: number) => box.querySelector<HTMLElement>(`:scope > [data-r="${r}"]`)?.offsetTop ?? 0;
const nearest = (box: HTMLElement) => Math.round(box.scrollTop / (box.querySelector(".nh-row")?.getBoundingClientRect().height || 1));
/** An anime is looked up once they have stayed on it this long. */
const ANIME_MS = 1200;
/** Passing over titles with a key held down draws none of them. */
export const PASSING_MS = 45;
const NONE: ReadonlySet<string> = new Set();

/** Coming back from a title or a film lands where they were, in the row as it was. One for each page, the latest last. */
const remembered = new Map<string, { place: Place; kept: readonly TitleRow[]; ids: readonly string[] }>();
const REMEMBERED_MAX = 24;
const START: Place = { at: {} };

/** The rows, and where they are in them. What is on screen holds still (see `holdRow`). */
function usePlace(scope: string, fresh: TitleRow[], order: readonly string[], holds: boolean, offered: ReadonlySet<string>, ready: boolean) {
  const { keys: turnedAway } = useDismissed();
  const back = useNavigationType() === NavigationType.Pop;
  const before = back ? remembered.get(scope) : undefined;
  const [was, setWas] = useState(scope);
  const [place, setPlace] = useState<Place>(before?.place ?? START);
  const [gone, setGone] = useState(NONE);
  const [open, setOpen] = useState(ready || Boolean(before));
  /** The rows on screen as they were, and every row's place among the others. */
  const kept = useRef<readonly TitleRow[]>(before?.kept ?? []);
  const ids = useRef<readonly string[]>(before?.ids ?? []);
  const wasOpen = useRef(open);
  if (was !== scope) {
    // Other titles altogether (another genre, another search): from the start, or on Back where they were.
    setWas(scope);
    setPlace(before?.place ?? START);
    setGone(NONE);
    setOpen(ready || Boolean(before));
    kept.current = before?.kept ?? [];
    ids.current = before?.ids ?? [];
    wasOpen.current = ready || Boolean(before);
  }
  useLayoutEffect(() => {
    if (open) return;
    if (ready) return setOpen(true);
    const t = setTimeout(() => setOpen(true), READY_MS);
    return () => clearTimeout(t);
  }, [open, ready, scope]);

  const { rows, held, all } = useMemo(() => {
    let rows = open ? fresh : earlyRows(fresh);
    if (!holds) return { rows, held: [], all: [] };
    const held: TitleRow[] = [];
    // The rest arrives: it joins right after what can be seen, not behind everything they started.
    const was = open && !wasOpen.current ? kept.current.map((row) => ({ ...row, items: row.items.slice(0, IN_SIGHT) })) : kept.current;
    rows = onlyOnce(rows, was, offered);
    for (const row of was) {
      // Turned away on another page while this row was remembered.
      const now = rows.find((r) => r.id === row.id);
      const elsewhere = !offered.has(row.id) ? [] : row.items.filter((it) => !it.entry && turnedAway.has(it.media.key) && !now?.items.some((x) => x.media.key === it.media.key));
      const h = holdRow(row, rows, elsewhere.length ? new Set([...gone, ...elsewhere.map((it) => it.media.key)]) : gone, order);
      rows = h.rows;
      held.push(h.kept);
    }
    const all = joinBelow(rows, ids.current, held.map((h) => h.id));
    return { rows: [...rows].sort((a, b) => all.indexOf(a.id) - all.indexOf(b.id)), held, all };
  }, [fresh, open, place.row, gone, holds, order, offered, turnedAway]); // eslint-disable-line react-hooks/exhaustive-deps

  const { r, at } = find(rows, place, order);
  useLayoutEffect(() => {
    // The row they are on and the one under it. Under it, My List still shows at once what they save.
    const inSight = rows.slice(r, r + 2).filter((x, i) => i === 0 || x.id !== "list");
    wasOpen.current = open;
    kept.current = !holds ? [] : inSight.map((x) => held.find((h) => h.id === x.id) ?? x);
    ids.current = all;
    if (!open) return;
    remembered.delete(scope);
    remembered.set(scope, { place, kept: holds ? inSight : [], ids: ids.current });
    if (remembered.size > REMEMBERED_MAX) remembered.delete(remembered.keys().next().value!);
  }, [held, rows, all, r, place, scope, open, holds]);

  const go = useCallback((row: TitleRow, i: number) => {
    const item = row.items[i];
    if (item) setPlace((p) => ({ row: row.id, at: { ...p.at, [row.id]: { key: item.media.key, i, of: row.of } } }));
  }, []);
  const leave = useCallback((key: string) => setGone((g) => new Set(g).add(key)), []);
  const comeBack = useCallback((key: string) => setGone((g) => new Set([...g].filter((k) => k !== key))), []);
  return { rows, r, at, open, placed: Boolean(place.row), go, leave, comeBack };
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

/** What can be opened over the picture and its rows, and closed again: every title of the page at once. */
export interface Over {
  open: boolean;
  show: () => void;
  /** It flies out of the picture and back into it, so it says itself when it has gone. */
  flies?: boolean;
  draw: (on: { current?: Media; onNear: () => void; onGone: () => void }) => ReactNode;
}

interface Props {
  /** What the page is called, for someone who can't see it. */
  name: string;
  /** Which titles these are. A place is remembered for each. */
  scope: string;
  rows: TitleRow[];
  /** The page's rows from top to bottom, also those that aren't there now. */
  order: readonly string[];
  loading: boolean;
  /** What the top rows are made from has answered. */
  ready?: boolean;
  online: boolean;
  /** The row in use holds still while others arrive (see `holdRow`). */
  holds: boolean;
  /** There is only ever one row, so no room is kept for the next. */
  single?: boolean;
  /** Rows whose titles can be turned away. */
  offered: ReadonlySet<string>;
  over?: Over;
  /** Under the bar: a list to choose from, or the search. */
  tools?: ReactNode;
  notice?: ReactNode;
  /** In place of the words when there is nothing to show. */
  none: ReactNode;
  /** Rows that come while they go down: whether there can be more, and who to tell how many are left below. */
  deeper?: { more: boolean; reach: (left: number) => void };
  /** After the last row. `toTop` leads back to the first. */
  end?: ReactNode | ((toTop: () => void) => ReactNode);
  /** No trailers: they are doing something else. */
  quiet?: boolean;
  onOpen?: (item: HomeItem) => void;
  /** They have a title in hand, and it stopped rearranging itself. */
  onSettled?: () => void;
}

/**
 * The title they are on fills the window, and one row at a time waits below it. The wheel, the arrow
 * keys, a finger or a controller moves through the rows; resting on a title is enough to see what it
 * is. Home, Films, Series, Anime and Search are all this.
 */
export function PictureRows({ name, scope, rows: fresh, order, loading, ready = true, online, holds, single, offered, over, tools, notice, none, deeper, end, quiet, onOpen, onSettled }: Props) {
  useStagePage();
  // Without internet only what plays from this PC may stay, so nothing is held.
  const { rows, r, at, open, placed, go, leave, comeBack } = usePlace(scope, fresh, order, holds && online, offered, ready);
  const settled = open && placed;
  const waiting = loading || !open;
  const downloaded = useDownloadedItems();
  const onDisk = useMemo(() => new Set(downloaded.flatMap((d) => [d.mediaKey, d.canonicalKey])), [downloaded]);

  // What is over it is on the page until it has flown back in; `aside` is while these words make room for it.
  const covered = over?.open ?? false;
  const flies = over?.flies ?? false;
  const [walled, setWalled] = useState(covered);
  const [aside, setAside] = useState(covered);
  useLayoutEffect(() => {
    if (!covered && flies) return;
    setWalled(covered);
    setAside(covered);
  }, [covered, flies]);
  const onNear = useCallback(() => setAside(false), []);
  const onGone = useCallback(() => setWalled(false), []);
  useEffect(() => {
    if (settled) onSettled?.();
  }, [settled]); // eslint-disable-line react-hooks/exhaustive-deps

  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const row: TitleRow | undefined = rows[r];
  const current = row?.items[at[r]];
  const way = useRef<-1 | 0 | 1>(0);
  const focusNext = useRef(false);
  const finger = useFinger();
  /** They went down from the last row while the next one was still on its way, with the keys or otherwise. */
  const reaching = useRef<"keys" | "wheel">();
  const more = deeper?.more ?? false;
  /** The row a finger is sliding past, before it stops on one. */
  const [passing, setPassing] = useState<number>();
  useEffect(() => setPassing(undefined), [r]);

  /** Row and place in it. Anything outside the rows changes nothing. */
  const select = useCallback((nr: number, ni: number, focus = false) => {
    const target = rows[nr];
    if (!target?.items[ni]) return false;
    way.current = nr === r ? (Math.sign(ni - at[r]) as -1 | 0 | 1) : 0;
    focusNext.current = focus;
    reaching.current = undefined;
    finger.ours();
    go(target, ni);
    return true;
  }, [rows, r, at, go, finger]);

  // Further down is made while they are on their way there.
  const reach = deeper?.reach;
  const lowest = Math.max(r, passing ?? 0);
  useEffect(() => {
    if (open) reach?.(rows.length - 1 - lowest);
  }, [open, reach, rows.length, lowest]);
  useEffect(() => {
    if (reaching.current) select(r + 1, at[r + 1], reaching.current === "keys");
  }, [rows.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!more) reaching.current = undefined;
  }, [more]);

  // Once there is something to look at, that is where they are.
  useLayoutEffect(() => {
    if (!placed && row) go(row, at[r]);
  }, [placed, row?.id, scope]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------------------------------------------------------- moving to it */
  const cardAt = (nr: number, ni: number) => box.current?.querySelector<HTMLElement>(`[data-r="${nr}"] [data-i="${ni}"]`);
  const lastRow = useRef<string>();
  const lastPlace = useRef("");
  const still = useRef(false);
  const key = current?.media.key;
  useLayoutEffect(() => {
    const el = box.current;
    const card = cardAt(r, at[r]);
    if (!el || !card || !row) return;
    const smooth: ScrollBehavior = calm() ? "instant" : "smooth";
    const top = topOf(el, r);
    // A row that arrived above the one they are on pushes it down: follow without a movement.
    const moved = lastRow.current !== undefined && lastRow.current !== row.id;
    lastRow.current = row.id;
    // Nothing pulls the page from under a finger: not the row it pauses on, which lines up by itself
    // when it lets go, and not rows that arrive below.
    const place = `${r} ${row.id} ${key}`;
    const slides = finger.isDown() || (place === lastPlace.current && finger.moves());
    lastPlace.current = place;
    const way = Math.abs(el.scrollTop - top);
    // All the way back to the top is no journey past every row.
    if (way > 1 && !slides && !reaching.current) el.scrollTo({ top, behavior: moved && way < el.clientHeight * 2 ? smooth : "instant" });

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
    const ro = new ResizeObserver(() => el.scrollTo({ top: topOf(el, r), behavior: "instant" }));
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
    // Of someone without a photo there is nothing to show: the picture stays.
    if (!shown.person || shown.media.poster) showOnStage(shown.media, {
      // The light starts at the card they are on.
      from: p ? [clamp((p.left + p.width / 2) / window.innerWidth), clamp((p.top + p.height / 2) / window.innerHeight)] : undefined,
      way: way.current,
    });
    // An anime's details are several requests to a catalogue that allows few, and nothing of its name
    // waits for them: not for one that is only passed.
    const quickly = shown.media.key.startsWith("tmdb:");
    if (!shown.person && quickly) wantDetails([shown.media.key]);
    const items = row.items;
    const i = at[r];
    // The rest of the app takes its accent from this title. Reading that off its picture holds up a
    // frame or two, so it waits until they have stopped moving.
    const light = shown.person ? undefined : setTimeout(() => setStageLight(shown.media), 800);
    const t = setTimeout(() => {
      for (const n of [items[i + 1], items[i - 1], items[i + 2], rows[r + 1]?.items[at[r + 1]]]) if (n) prepareForStage(n.media);
      // The cards in view get their lettering, and landing on one shows everything at once. Anime has
      // none, and its details take several requests each: only the one they rest on.
      const near = [items[i], items[i + 1], items[i - 1], ...items.slice(i + 2, i + 7), ...(rows[r + 1]?.items.slice(at[r + 1], at[r + 1] + 7) ?? [])];
      wantDetails([...(shown.person || !quickly ? [] : [shown.media.key]), ...near.flatMap((x) => (x?.media.key.startsWith("tmdb:") ? [x.media.key] : []))]);
    }, 260);
    const slowly = shown.person || quickly ? undefined : setTimeout(() => wantDetails([shown.media.key], true), ANIME_MS);
    return () => {
      clearTimeout(t);
      clearTimeout(slowly);
      clearTimeout(light);
    };
  }, [shownKey, shown?.media.backdrop, row?.id, walled]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ----------------------------------------------------------- turned away */
  const away = shown && online && row && offered.has(row.id) ? awayWords(shown) : undefined;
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
      toast(`Removed “${media.title}” from Next up`, { icon: "x", action: { label: "Undo", run: undo } });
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
  const now = useRef({ rows, r, at, select, current, aside, over, more });
  now.current = { rows, r, at, select, current, aside, over, more };

  useEffect(() => {
    const steps = new WheelSteps();
    const el = root.current!;
    /** Below the last row: the end, or the row that is on its way, which they get when it is there. */
    const below = (by: "keys" | "wheel") => {
      reaching.current = now.current.more ? by : undefined;
      box.current?.scrollTo({ top: 1e6, behavior: calm() ? "instant" : "smooth" });
    };
    /** From there back to the row they were on. */
    const above = () => {
      const top = box.current ? topOf(box.current, now.current.r) : 0;
      if (!box.current || box.current.scrollTop < top + 8) return false;
      reaching.current = undefined;
      box.current.scrollTo({ top, behavior: calm() ? "instant" : "smooth" });
      return true;
    };
    const wheel = (e: WheelEvent) => {
      if (now.current.aside) return;
      if (e.ctrlKey) {
        // Zooming out of the picture, or pinching a trackpad.
        e.preventDefault();
        if (e.deltaY > 0 && !now.current.over?.open) now.current.over?.show();
        return;
      }
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      const by = steps.add(e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY, e.timeStamp);
      const { r, at, select, rows } = now.current;
      if (!by || (by < 0 && r === rows.length - 1 && above()) || select(r + by, at[r + by])) return;
      if (by > 0 && r === rows.length - 1) below("wheel");
    };
    el.addEventListener("wheel", wheel, { passive: false });

    const keys = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || now.current.aside || somethingOpen()) return;
      const on = document.activeElement as HTMLElement | null;
      const tools = el.querySelector<HTMLElement>(".nh-tools");
      if (on?.matches("input, textarea, select")) {
        // The search box keeps its own keys, up to where the words end.
        const field = on as HTMLInputElement;
        const out = e.key === "ArrowUp" || e.key === "ArrowDown" || (e.key === "ArrowRight" && field.selectionStart === field.value.length);
        if (!out || !tools?.contains(field)) return;
      }
      const { r, at, select, current } = now.current;
      if ((e.key === "i" || e.key === "I") && current && !current.person && !on?.closest("[data-media-key]")) {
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
      const info = el.querySelector<HTMLElement>(".nh-info, .nh-none");
      const acts = el.querySelector<HTMLElement>(".nh-film-acts");
      const bar = document.querySelector<HTMLElement>(".topbar");
      const pick = el.querySelector<HTMLElement>(".nh-row.on .nt-pick");
      const enter = (p: HTMLElement | null | undefined) => {
        const first = p?.querySelector<HTMLElement>("input, a[href], button:not(:disabled)");
        first?.focus({ preventScroll: true });
        return Boolean(first);
      };
      const toCard = () => cardAt(r, at[r])?.focus({ preventScroll: true });
      const end = el.querySelector<HTMLElement>(".nh-end");
      if (end?.contains(on)) {
        const ways = [...end.querySelectorAll<HTMLElement>("a[href], button")];
        if (x) return ways[ways.indexOf(on!) + x]?.focus();
        if (y > 0) return;
        above();
        return toCard();
      }
      if (y < 0 && reaching.current && above()) return;
      const place = [info, acts, tools, bar].find((p) => p?.contains(on));
      if (place) {
        const all = [...place.querySelectorAll<HTMLElement>("input, a[href], button:not(:disabled)")].filter((b) => b.offsetWidth);
        if (x) {
          const i = all.indexOf(on!) + x;
          if (all[i]) all[i].focus();
          else if (place === info && x > 0) acts?.querySelector("button")?.focus();
          else if (place === acts) info?.querySelector<HTMLElement>(".nh-acts > :last-child")?.focus();
        } else if (place === bar) {
          if (y > 0) void (enter(tools) || enter(info) || toCard());
        } else if (place === tools && y > 0) void (enter(info) || toCard());
        else if (y > 0) toCard();
        else if (place === tools || !enter(tools)) (bar?.querySelector<HTMLElement>("nav a.active") ?? bar?.querySelector<HTMLElement>("nav a"))?.focus();
        return;
      }
      if (x) return void select(r, at[r] + x, true);
      // A row whose name can be pressed: that is above its cards.
      if (pick && on === pick && y > 0) return toCard();
      if (pick && on !== pick && y < 0) return pick.focus({ preventScroll: true });
      if (select(r + y, at[r + y], true)) return;
      if (y < 0 || !now.current.rows.length) void (enter(info) || enter(tools));
      else if (now.current.more) below("keys");
      else end?.querySelector<HTMLElement>("a[href], button")?.focus();
    };
    window.addEventListener("keydown", keys);
    return () => {
      el.removeEventListener("wheel", wheel);
      window.removeEventListener("keydown", keys);
    };
  }, []);

  // Mouse and finger. A mouse opens what it clicks; a finger chooses first and opens second.
  const hover = useRef<ReturnType<typeof setTimeout>>();
  const mouse = useRef([-1, -1]);
  /** Where the mouse last was on the title they chose. */
  const from = useRef<[number, number]>();
  const pressed = useRef<string | null>(null);
  const down = useRef(false);
  useEffect(() => () => clearTimeout(hover.current), []);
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

  return (
    <div className={`nh ${aside ? "aside" : ""} ${!single && (rows.length > 1 || waiting) ? "pair" : ""}`} ref={root} data-own-arrows>
      <h1 className="sr">{name}</h1>
      {shown && <Preview id={walled || quiet ? undefined : known?.trailer} title={shown.media.title} />}
      {walled && over && <Suspense>{over.draw({ current: current?.media, onNear, onGone })}</Suspense>}
      {notice && <div className="nh-notice" role="note">{notice}</div>}
      {tools && <div className="nh-tools">{tools}</div>}
      {shown?.person ? (
        <PersonInfo key={shownKey} item={shown} way={way.current} onOpen={onOpen} />
      ) : shown ? (
        <Info key={shownKey} item={shown} way={way.current} offline={!online} here={onDisk.has(shown.media.key)} onAway={away ? onAway : undefined} awayLabel={away} onOpen={onOpen} />
      ) : (
        !waiting && <section className="nh-none">{none}</section>
      )}
      {waiting && !rows.length && (
        <div className="nh-wait" role="status" aria-label="Loading">
          {Array.from({ length: 6 }, (_, i) => <i key={i} />)}
        </div>
      )}
      <div
        className="nh-rows"
        ref={box}
        {...finger.touches}
        onPointerMove={(e) => {
          // The row sliding under a resting mouse is not the mouse choosing something.
          if (e.pointerType !== "mouse" || (mouse.current[0] === e.screenX && mouse.current[1] === e.screenY)) return;
          mouse.current = [e.screenX, e.screenY];
          const hit = under(e.target);
          clearTimeout(hover.current);
          if (hit && hit.r === r && hit.i === at[r]) from.current = [e.clientX, e.clientY];
          if (!hit || hit.r !== r || hit.i === at[r]) return;
          // On the way to Play the mouse crosses other titles. Stopping on one shouldn't change what plays.
          const acts = from.current && root.current?.querySelector(".nh-info .nh-acts")?.getBoundingClientRect();
          const aiming = acts && headedFor(from.current!, [e.clientX, e.clientY], acts);
          hover.current = setTimeout(() => {
            still.current = true;
            now.current.select(hit.r, hit.i);
          }, aiming ? AIM_MS : REST_MS);
        }}
        onPointerLeave={() => clearTimeout(hover.current)}
        onPointerDownCapture={(e) => {
          down.current = true;
          finger.down(e);
          pressed.current = e.pointerType === "mouse" ? null : key ?? "";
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
            const item = rows[hit.r].items[hit.i];
            if (hit.r === r && hit.i === at[r] && !item.person) carryOver();
            onOpen?.(item);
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
          if (vertical) {
            const nr = nearest(el);
            if (Math.abs(nr - r) > 1 && nr < rows.length) setPassing(nr);
          }
          finger.rests((byFinger) => {
            setPassing(undefined);
            if (!byFinger) return;
            const { r, at, rows, select } = now.current;
            if (vertical) {
              const nr = Math.min(rows.length - 1, nearest(el));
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
          });
        }}
      >
        {rows.map((x, i) => (
          <RowLine key={x.id} row={x} r={i} at={at[i]} on={i === r} past={i < r} near={Math.abs(i - r) <= 1 || Math.abs(i - (passing ?? r)) <= 1} onDisk={onDisk} onPage={page} />
        ))}
        {/* Its tiles breathe, which costs a little on every frame: they are there only once it can be seen. */}
        {rows.length > 0 && more && (
          lowest < rows.length - 2
            ? <div className="nh-more" aria-hidden />
            : <div className="nh-more" role="status" aria-label="More rows are loading">{Array.from({ length: 7 }, (_, i) => <i key={i} />)}</div>
        )}
        {rows.length > 0 && !more && end && <div className="nh-end">{typeof end === "function" ? end(() => select(0, at[0], true)) : end}</div>}
      </div>
    </div>
  );
}

/** What turning this title away is called, if it can be. */
const awayWords = (item: HomeItem) => (item.play || item.person ? undefined : item.entry ? "Remove from Next up" : "Not interested");
