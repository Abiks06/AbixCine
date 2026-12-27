import { useEffect, useRef, useSyncExternalStore } from "react";
import { useSafeGraphicsMode } from "../lib/startup";
import type { Media } from "../lib/types";
import { shotFor } from "./art";
import type { Picture } from "./pictures";
import { Stage, type Entrance } from "./stage";
import { pictureUp } from "./worn";

/** What pages ask of the stage. It is remembered, so the picture is back after a film. */
let stage: Stage | null = null;
let wanted: Media | null = null;
let words: [top: number, right: number] | null = null;
let pages = 0;
let lean = 0;
let clear = 0;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((fn) => fn());
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

export function showOnStage(m: Media, entrance?: Entrance) {
  wanted = m;
  void stage?.show(shotFor(m), entrance);
}
/** The stage now on screen, for the wall that draws in its place, and the title it was last asked for. */
export const theStage = () => stage;
export const onStage = () => wanted;
/** Whether it draws on a graphics card. Null while there is no stage. */
export const useCanDraw = () => useSyncExternalStore(subscribe, () => stage?.canDraw ?? null);
/** Flies the stage's guest into this title. */
export function leaveInto(m: Media, on: Parameters<Stage["leave"]>[1]) {
  wanted = m;
  void stage?.leave(shotFor(m), on);
}
export const prepareForStage = (m: Media) => void stage?.prepare(shotFor(m));
export function placeWords(top: number, right: number) {
  words = [top, right];
  stage?.words(top, right);
}

/** The camera is a little closer while a title is open. */
export function useCloser() {
  useEffect(() => {
    lean = 1;
    stage?.setLean(lean);
    return () => {
      lean = 0;
      stage?.setLean(lean);
    };
  }, []);
}

/** Nothing is written over the picture for now: it is shown without the shade that words need. */
export function useClearPicture(on: boolean) {
  useEffect(() => {
    if (!on) return;
    clear = 1;
    stage?.setLift(clear);
    return () => {
      clear = 0;
      stage?.setLift(clear);
    };
  }, [on]);
}

/** The picture that is up, very small, for the mark in the top bar. It outlives the stage. */
export const MARK_W = 78;
export const MARK_H = 54;
let small: HTMLCanvasElement | null = null;
const markListeners = new Set<() => void>();
export const smallPicture = () => small;
export function onSmallPicture(fn: () => void) {
  markListeners.add(fn);
  return () => void markListeners.delete(fn);
}
function shrink({ image, w, h }: Picture) {
  small ??= Object.assign(document.createElement("canvas"), { width: MARK_W, height: MARK_H });
  const ctx = small.getContext("2d");
  if (!ctx) return;
  const cut = Math.min(w, (h * MARK_W) / MARK_H);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, (w - cut) / 2, 0, cut, h, 0, 0, MARK_W, MARK_H);
  markListeners.forEach((fn) => fn());
}

/** A page that wants the picture behind it, for as long as it is open. */
export function useStagePage() {
  useEffect(() => {
    pages++;
    changed();
    return () => {
      pages--;
      changed();
    };
  }, []);
}

/**
 * Where the picture lives, under every page. It is there only while a page uses it: a film gets the
 * whole graphics card, and the pages that don't show a picture pay nothing for it.
 */
export function StageHost() {
  const inUse = useSyncExternalStore(subscribe, () => pages > 0);
  const plain = useSafeGraphicsMode().active;
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!inUse || !host.current) return;
    const s: Stage = new Stage(host.current, {
      plain,
      onMode: changed,
      onPicture: (p) => {
        shrink(p);
        if (s.showing) pictureUp(s.showing, p.colours, !p.src);
      },
    });
    stage = s;
    if (words) s.words(...words);
    s.setLean(lean);
    if (clear) s.setLift(clear);
    if (wanted) void s.show(shotFor(wanted));
    changed();
    return () => {
      stage = null;
      s.dispose();
      changed();
    };
  }, [inUse, plain]);
  return inUse ? <div className="stage" ref={host} aria-hidden /> : null;
}
