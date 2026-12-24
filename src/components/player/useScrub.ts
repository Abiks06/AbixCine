import { useRef, useState, type PointerEvent, type RefObject } from "react";
import type { createHoverStore } from "../Playhead";
import { scrubPoint } from "../../lib/playerControls";

interface ScrubContext {
  video: RefObject<HTMLVideoElement | null>;
  /** Length of the film, 0 while unknown: nothing to scrub then. */
  dur: number;
  hoverStore: ReturnType<typeof createHoverStore>;
  mediaOffsetRef: RefObject<number>;
  setTime: (t: number) => void;
  seekTo: (t: number) => void;
}

/** Dragging along the seek bar: the playhead follows the pointer, and the seek happens on release. */
export function useScrub({ video, dur, hoverStore, mediaOffsetRef, setTime, seekTo }: ScrubContext) {
  const scrubRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  // Read by the pointer and timeupdate handlers, which must not see a render-old value.
  const draggingRef = useRef(false);
  const atX = (clientX: number) => scrubPoint(clientX, scrubRef.current?.getBoundingClientRect(), dur);
  const onScrubDown = (e: PointerEvent) => {
    if (!dur || e.button !== 0 || draggingRef.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = true;
    setDragging(true);
    const p = atX(e.clientX);
    setTime(p.t);
    hoverStore.set(p);
  };
  const onScrubMove = (e: PointerEvent) => {
    if (!dur) return;
    const p = atX(e.clientX);
    hoverStore.set(p);
    if (draggingRef.current) setTime(p.t);
  };
  const onScrubUp = (e: PointerEvent) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    seekTo(atX(e.clientX).t);
    // Released outside the bar: the preview goes too (pointerleave already fired during capture).
    const r = scrubRef.current?.getBoundingClientRect();
    if (r && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top - 8 || e.clientY > r.bottom + 8)) hoverStore.set(null);
  };
  /**
   * The drag ended without a release: capture lost to Alt+Tab, a system dialog or a cancelled touch.
   * It used to leave `dragging` stuck on, freezing the playhead on screen (timeupdate skips while
   * dragging) and keeping the controls up for good. Nothing is committed: the bar goes back to
   * where the video really is.
   */
  const onScrubCancel = () => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    hoverStore.set(null);
    const v = video.current;
    if (v) setTime((mediaOffsetRef.current ?? 0) + v.currentTime);
  };
  const onScrubLeave = () => {
    if (!draggingRef.current) hoverStore.set(null);
  };

  return { scrubRef, dragging, draggingRef, onScrubDown, onScrubMove, onScrubUp, onScrubCancel, onScrubLeave };
}
