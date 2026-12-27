import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { kindLabel, seedState } from "../components/Card";
import { knownOf, onDetails, useKnown, wantDetails } from "../home/details";
import { everything, moreTitles } from "../home/everything";
import { carryOver } from "../home/Info";
import { somethingOpen } from "../home/Preview";
import { lengthOf } from "../home/words";
import { encodeKey, getDetail } from "../lib/catalog";
import { openDossier } from "../lib/dossier";
import type { Media } from "../lib/types";
import { calm } from "../stage/calm";
import { leaveInto, onStage, prepareForStage, showOnStage, theStage, useCanDraw } from "../stage/StageHost";
import { AllGrid } from "./AllGrid";
import type { Cell } from "./camera";
import { gridFor } from "./layout";
import { Wall } from "./wall";

/** A film's picture that hasn't come by now: the plain grid needs none. */
const WAIT_MS = 2500;
/** Resting on a title this long is worth fetching something for. */
const REST_MS = 320;
const LETTERS_AT_ONCE = 24;
/** Moving less than this is a click, not a drag. */
const SLACK = 6;

/** The wall as they left it. It holds nothing heavy while it isn't on screen (see `Wall`). */
let wall: Wall | null = null;
/** The title they opened from it: Back starts from there. */
let opened: string | null = null;

interface Props {
  open: boolean;
  /** The title Home is on. The wall grows out of it, and leaving goes back into it. */
  origin?: Media;
  own: readonly Media[];
  turnedAway: ReadonlySet<string>;
  loading: boolean;
  /** Offline, only what is on this PC is worth showing. */
  online: boolean;
  onClose: () => void;
  /** Home's words can come back, and: it has gone. */
  onNear: () => void;
  onGone: () => void;
}

/**
 * Step back from one picture and it turns out to be a tile in a wall of all of them. Without a
 * graphics card to draw that with, or with only a few titles, the same titles are a plain grid.
 */
export function SeeAll(props: Props) {
  const { open, origin, loading } = props;
  const canDraw = useCanDraw();
  const [mode, setMode] = useState<"wait" | "wall" | "grid">("wait");
  const [at, setAt] = useState<Media | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const hasOrigin = Boolean(origin);

  const start = useCallback((): boolean => {
    const stage = theStage();
    const { origin, own, turnedAway, online } = latest.current;
    if (!stage || !origin) return false;
    const now = performance.now();
    if (wall && stage.hosting) {
      // Asked for again while it was still leaving: by this page, or by Back from the title's.
      opened = null;
      wall.onChoose = setAt;
      wall.onWake = stage.poke;
      stage.stay();
      wall.cam.turnBack(now);
      setAt(wall.at(wall.cam.sel));
      return true;
    }
    const back = wall !== null && opened !== null && stage.showing === opened;
    if (!back) {
      const titles = everything(own, online ? moreTitles() : [], turnedAway);
      const grid = gridFor(titles.length);
      if (!grid) return false;
      const outgrown = !wall || grid.cols * grid.rows > wall.size || wall.titles.some((m) => turnedAway.has(m.key));
      if (outgrown) wall = Wall.of(titles, origin);
      else wall!.around(origin);
    }
    if (!wall) return false;
    const from = back ? opened! : origin.key;
    opened = null;
    for (const { key } of wall.titles) {
      const logo = knownOf(key)?.logo;
      if (logo) wall.letter(key, logo);
    }
    wall.onChoose = setAt;
    wall.onWake = stage.poke;
    if (!stage.enter(wall)) return false;
    const cell = wall.cellOf(from);
    wall.cam.size(...stage.view);
    wall.cam.out(cell, stage.poseOf(), performance.now());
    setAt(wall.at(cell));
    return true;
  }, []);

  useEffect(() => {
    if (!open || mode === "grid") return;
    if (canDraw === false) return setMode("grid");
    let live = true;
    const late = setTimeout(() => {
      live = false;
      setMode("grid");
    }, WAIT_MS);
    const stage = theStage();
    if (stage && hasOrigin) {
      if (!onStage()) showOnStage(latest.current.origin!);
      void stage.up.then(() => {
        if (!live) return;
        clearTimeout(late);
        setMode(start() ? "wall" : "grid");
      });
    } else if (loading) clearTimeout(late);
    return () => {
      live = false;
      clearTimeout(late);
    };
    // `mode` is what this decides.
  }, [open, canDraw, hasOrigin, loading, start]); // eslint-disable-line react-hooks/exhaustive-deps

  // Leaving: into the title Home is on.
  useEffect(() => {
    if (open) return;
    const { origin, onNear, onGone } = latest.current;
    const stage = theStage();
    if (mode !== "wall" || !wall || !origin || !stage?.hosting) {
      onNear();
      onGone();
      return;
    }
    wall.bring(origin);
    wall.cam.into(wall.cellOf(origin.key), performance.now());
    leaveInto(origin, { near: () => latest.current.onNear(), gone: () => latest.current.onGone() });
  }, [open, canDraw]); // eslint-disable-line react-hooks/exhaustive-deps

  // Another page took over, from the top bar say, with the wall still up or on its way into a title.
  useEffect(() => () => {
    if (theStage()?.dismiss()) opened = null;
  }, []);

  const nav = useNavigate();
  const goTo = useCallback((m: Media) => nav(`/title/${encodeKey(m.key)}`, { viewTransition: true, state: { ...seedState(m), morph: "title" } }), [nav]);

  if (mode === "grid") return open ? <AllGrid own={props.own} turnedAway={props.turnedAway} loading={loading} online={props.online} onClose={props.onClose} /> : null;
  if (mode === "wait" || !at || !wall) return null;
  return <Window at={at} open={open} wall={wall} onOpen={goTo} onClose={props.onClose} />;
}

/** What is on the page over the wall: the title in hand, and everything hands can do. */
function Window({ at, open, wall, onOpen, onClose }: { at: Media; open: boolean; wall: Wall; onOpen: (m: Media) => void; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const tile = useRef<HTMLButtonElement>(null);
  const [moved, setMoved] = useState(false);
  const [rested, setRested] = useState(at.title);
  const known = useKnown(at.key);
  const poke = () => theStage()?.poke();

  const dive = useCallback((cell: Cell) => {
    if (wall.cam.entering) return;
    const m = wall.at(cell);
    opened = m.key;
    wall.cam.into(cell, performance.now());
    // The time it takes to get there is time for its page to load in.
    void getDetail(m.key).catch(() => {});
    leaveInto(m, {
      landed: () => {
        carryOver(tile.current);
        onOpen(m);
      },
    });
  }, [wall, onOpen]);

  useLayoutEffect(() => {
    if (open) tile.current?.focus({ preventScroll: true });
  }, [open]);

  // Resting on a title: its picture and facts, and the lettering of the titles around it.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const rest = () => {
      if (wall.cam.open < 0.98) return void (timer = setTimeout(rest, REST_MS));
      setRested(at.title);
      prepareForStage(at);
      const around = wall.cam.inView().map((cell) => wall.at(cell).key).filter((key) => key.startsWith("tmdb:") && !wall.hasLetters(key));
      wantDetails([...new Set([at.key, ...around])].slice(0, LETTERS_AT_ONCE));
    };
    timer = setTimeout(rest, REST_MS);
    return () => clearTimeout(timer);
  }, [at, wall]);
  useEffect(() => onDetails((key) => {
    const logo = knownOf(key)?.logo;
    if (logo) wall.letter(key, logo);
  }), [wall]);

  useEffect(() => {
    const el = box.current!;
    const { cam } = wall;
    const keys = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || somethingOpen()) return;
      const on = document.activeElement as HTMLElement | null;
      if (on?.matches("input, textarea, select")) return;
      if (e.key === "Escape" || e.key === "Backspace") {
        e.preventDefault();
        return onClose();
      }
      const inBar = on?.closest(".topbar");
      if ((e.key === "i" || e.key === "I") && !inBar) {
        e.preventDefault();
        return openDossier(wall.at(cam.sel));
      }
      if (e.key === "+" || e.key === "=" || e.key === "-") {
        e.preventDefault();
        cam.zoom(e.key === "-" ? 0.8 : 1.25);
        return poke();
      }
      const x = { ArrowLeft: -1, ArrowRight: 1 }[e.key] ?? 0;
      const y = { ArrowUp: -1, ArrowDown: 1 }[e.key] ?? 0;
      if (!x && !y) return;
      e.preventDefault();
      if (inBar) {
        const all = [...inBar.querySelectorAll<HTMLElement>("a[href], button:not(:disabled)")].filter((b) => b.offsetWidth);
        if (x) all[all.indexOf(on!) + x]?.focus();
        else if (y > 0) tile.current?.focus({ preventScroll: true });
        return;
      }
      tile.current?.focus({ preventScroll: true });
      cam.go(x, y);
      setMoved(true);
      poke();
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const k = e.deltaMode === 1 ? 40 : 1;
      const [x, y] = local(e);
      cam.point([x, y]);
      if (e.ctrlKey) {
        // A pinch on a trackpad comes as a wheel too, in far smaller steps.
        if (cam.zoom(Math.exp(-e.deltaY * k * (Math.abs(e.deltaY) > 40 ? 0.002 : 0.012)), x, y)) dive(cam.under(x, y));
      } else cam.nudge((e.shiftKey ? e.deltaY : e.deltaX) * k, (e.shiftKey ? 0 : e.deltaY) * k);
      setMoved(true);
      poke();
    };
    /** From the window's own pixels to the wall's: TV mode draws the page larger. */
    const local = (e: { clientX: number; clientY: number }): [number, number] => {
      const r = el.getBoundingClientRect();
      return [((e.clientX - r.left) / r.width) * cam.w, ((e.clientY - r.top) / r.height) * cam.h];
    };

    const down = new Map<number, [number, number]>();
    let trail: [t: number, x: number, y: number][] = [];
    let far = 0;
    let apart = 0;
    let mouse = [-1, -1];
    const spread = () => {
      const [a, b] = [...down.values()];
      return { gap: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 };
    };
    const press = (e: PointerEvent) => {
      if (e.button || (e.target as HTMLElement).closest("button")) return;
      el.setPointerCapture(e.pointerId);
      down.set(e.pointerId, local(e));
      trail = [[e.timeStamp, ...local(e)]];
      if (down.size === 1) far = 0;
      else {
        apart = spread().gap;
        far = SLACK;
      }
      cam.hold(true);
      poke();
    };
    const move = (e: PointerEvent) => {
      const was = down.get(e.pointerId);
      const to = local(e);
      if (!was) {
        // The wall sliding under a resting mouse is not the mouse moving.
        if (e.pointerType !== "mouse" || (mouse[0] === e.screenX && mouse[1] === e.screenY)) return;
        mouse = [e.screenX, e.screenY];
        cam.point((e.target as HTMLElement).closest("button") ? null : to);
        return poke();
      }
      down.set(e.pointerId, to);
      if (down.size > 1) {
        const { gap, x, y } = spread();
        const deep = cam.zoom(gap / apart, x, y);
        apart = gap;
        if (deep) dive(cam.under(x, y));
        return poke();
      }
      const before = far;
      far += Math.hypot(to[0] - was[0], to[1] - was[1]);
      trail.push([e.timeStamp, ...to]);
      while (trail.length > 2 && e.timeStamp - trail[0][0] > 90) trail.shift();
      if (far < SLACK) return;
      if (before < SLACK) {
        el.classList.add("dragging");
        setMoved(true);
      }
      cam.drag(to[0] - was[0], to[1] - was[1]);
      // Under a finger nothing can be seen: the title in hand is the one in the middle.
      cam.point(e.pointerType === "mouse" ? to : [cam.w / 2, cam.h * 0.46]);
      poke();
    };
    const lift = (e: PointerEvent) => {
      if (!down.delete(e.pointerId) || down.size) return;
      el.classList.remove("dragging");
      cam.hold(false);
      poke();
      if (far < SLACK) {
        if (e.type === "pointerup") dive(cam.under(...local(e)));
        return;
      }
      const [t0, x0, y0] = trail[0];
      const [t1, x1, y1] = trail[trail.length - 1];
      const s = (t1 - t0) / 1000;
      if (s > 0.01 && e.timeStamp - t1 < 60 && !calm()) cam.fling((x1 - x0) / s, (y1 - y0) / s);
    };
    // Pressing on the wall leaves the keys where they were: on the title in hand.
    const keep = (e: MouseEvent) => {
      e.preventDefault();
      tile.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", keys);
    el.addEventListener("mousedown", keep);
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("pointerdown", press);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", lift);
    el.addEventListener("pointercancel", lift);
    return () => {
      window.removeEventListener("keydown", keys);
      el.removeEventListener("mousedown", keep);
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("pointerdown", press);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", lift);
      el.removeEventListener("pointercancel", lift);
      cam.hold(false);
    };
  }, [wall, dive, onClose]);

  const facts = [at.year, lengthOf(at, known) || kindLabel(at.kind, at.format), at.genres[0]].filter(Boolean);
  const touch = window.matchMedia?.("(pointer: coarse)").matches;
  return (
    <section className={`nh-wall ${open ? "" : "leaving"}`} ref={box} aria-label="All titles" data-media-key={at.key}>
      <div className="nh-wall-title">
        <button type="button" ref={tile} className="nh-wall-name" onClick={() => dive(wall.cam.sel)} aria-describedby="nh-wall-facts nh-wall-hint">
          {at.title}
        </button>
        <p className="nh-facts" id="nh-wall-facts">
          {facts.map((f) => <span key={String(f)}>{f}</span>)}
          {at.rating ? <span aria-label={`Rated ${at.rating.toFixed(1)} out of 10`}>★ {at.rating.toFixed(1)}</span> : null}
        </p>
        <p className="nh-wall-hint" id="nh-wall-hint">
          {moved ? "The closer two titles are, the more alike." : touch ? "Drag to look around. Tap a title to open it." : "Drag, scroll or use the arrow keys to look around."}
        </p>
      </div>
      <span className="sr" role="status">{rested}</span>
    </section>
  );
}
