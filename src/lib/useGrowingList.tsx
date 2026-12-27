import { useCallback, useEffect, useRef, useState } from "react";

const STEP = 120;

/**
 * Draw a long grid in steps as it is scrolled, so a library of thousands opens as fast as one of
 * a hundred. Render `more` after the last item. `resetKey` (tab, filter, sort) starts over.
 * `atLeast`: how many must be there from the start, for an item that is opened from a link.
 */
export function useGrowingList<T>(list: T[], resetKey: string, atLeast = 0) {
  const [state, setState] = useState({ key: resetKey, n: STEP });
  const n = Math.max(state.key === resetKey ? state.n : STEP, atLeast);
  const observer = useRef<IntersectionObserver>();
  const size = useRef({ n, resetKey });
  size.current = { n, resetKey };
  useEffect(() => () => observer.current?.disconnect(), []);
  // A new marker after each step (its key changes), so one still in view keeps the list growing.
  const mark = useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    if (!el) return;
    observer.current = new IntersectionObserver(
      (seen) => seen.some((e) => e.isIntersecting) && setState({ key: size.current.resetKey, n: size.current.n + STEP }),
      { root: el.closest(".main"), rootMargin: "1200px" },
    );
    observer.current.observe(el);
  }, []);
  const more = n < list.length ? <span key={`more-${resetKey}-${n}`} ref={mark} aria-hidden style={{ gridColumn: "1 / -1", height: 1 }} /> : null;
  return { shown: n < list.length ? list.slice(0, n) : list, more };
}
