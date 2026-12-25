import { useEffect, useRef, useSyncExternalStore } from "react";
import { useSafeGraphicsMode } from "../lib/startup";
import type { Media } from "../lib/types";
import { shotFor } from "./art";
import { Stage, type Entrance } from "./stage";

/** What pages ask of the stage. It is remembered, so the picture is back after a film. */
let stage: Stage | null = null;
let wanted: Media | null = null;
let words: [top: number, right: number] | null = null;
let pages = 0;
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
export const prepareForStage = (m: Media) => void stage?.prepare(shotFor(m));
export function placeWords(top: number, right: number) {
  words = [top, right];
  stage?.words(top, right);
}
export const theStage = () => stage;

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
    const s = new Stage(host.current, { plain, onMode: changed });
    stage = s;
    if (words) s.words(...words);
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
