import { useLayoutEffect, useState, type RefObject } from "react";

export type PopoverAlign = "left" | "right";

/** Keep this much space between a popover and the window edge. */
const EDGE = 8;

/**
 * Which edge of its button a popover of `width` should hang from: the preferred one, unless the
 * window is too narrow on that side and the other side has more room (a wrapped toolbar can put
 * a right-aligned button at the left edge).
 */
export function fitPopoverAlign(
  anchor: { left: number; right: number },
  viewportWidth: number,
  width: number,
  preferred: PopoverAlign,
): PopoverAlign {
  const roomLeftward = anchor.right - EDGE; // hanging from the right edge, it grows leftward
  const roomRightward = viewportWidth - anchor.left - EDGE;
  const fits = (a: PopoverAlign) => (a === "right" ? roomLeftward : roomRightward) >= width;
  if (fits(preferred)) return preferred;
  const other: PopoverAlign = preferred === "right" ? "left" : "right";
  if (fits(other)) return other;
  return roomLeftward >= roomRightward ? "right" : "left";
}

/** The side to open on, measured when the popover opens and when the window is resized. */
export function usePopoverAlign(open: boolean, anchorRef: RefObject<HTMLElement | null>, preferred: PopoverAlign, width = 276): PopoverAlign {
  const [align, setAlign] = useState(preferred);
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const el = anchorRef.current;
      if (!el) return;
      setAlign(fitPopoverAlign(el.getBoundingClientRect(), window.innerWidth, width, preferred));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, anchorRef, preferred, width]);
  return open ? align : preferred;
}
