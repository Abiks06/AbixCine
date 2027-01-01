import { type PointerEvent, type TouchEvent, useEffect, useState } from "react";

/** The rows have been still this long: they have stopped. */
const REST_MS = 90;

/**
 * Tells rows moved by a finger from rows the page moves itself. After a finger, what they stop on is
 * chosen. Every other movement already knows where it ends, and "what it stopped on", read a moment
 * too early, would be the row they just left.
 */
export function useFinger() {
  const [finger] = useState(() => {
    let moving = false;
    let held = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const touch = (e: TouchEvent) => {
      held = e.touches.length > 0;
      moving ||= held;
    };
    return {
      down: (e: PointerEvent) => {
        if (e.pointerType !== "mouse") moving = true;
      },
      touches: { onTouchStartCapture: touch, onTouchEndCapture: touch, onTouchCancelCapture: touch },
      /** The page goes somewhere of its own accord. A finger that is still down carries on afterwards. */
      ours: () => {
        clearTimeout(timer);
        moving = held;
      },
      /** The rows moved: once they have stopped, `then` hears whether it was a finger. */
      rests: (then: (byFinger: boolean) => void) => {
        clearTimeout(timer);
        timer = setTimeout(() => then(moving), REST_MS);
      },
      /** A finger moved the rows last, and may still be at it. */
      moves: () => moving,
      /** A finger is on the rows now. */
      isDown: () => held,
      stop: () => clearTimeout(timer),
    };
  });
  useEffect(() => finger.stop, [finger]);
  return finger;
}
