import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { calm } from "../../stage/calm";

/**
 * Details is in the address (`?details=1`), as an open person is (`lib/person.ts`): Back closes it
 * before it leaves the title, and coming back from someone's film finds it open again.
 */
const PARAM = "details";
const LEAVE_MS = 240;

interface DetailsState {
  /** This app opened it, so closing it is a step back rather than a rewrite of the address. */
  detailsPushed?: boolean;
}

export function useDetailsOpen() {
  const nav = useNavigate();
  const loc = useLocation();
  const open = new URLSearchParams(loc.search).has(PARAM);
  // The address follows a moment after it is asked to: a second press then would step back twice.
  const asked = useRef(false);
  useEffect(() => {
    asked.current = false;
  }, [open]);
  const go = useCallback(
    (to: boolean) => {
      if (asked.current || open === to) return;
      asked.current = true;
      if (!to && (loc.state as DetailsState | null)?.detailsPushed) return nav(-1);
      const qs = new URLSearchParams(loc.search);
      if (to) qs.set(PARAM, "1");
      else qs.delete(PARAM);
      nav({ pathname: loc.pathname, search: qs.size ? `?${qs}` : "" }, { replace: !to, state: { ...(loc.state as object | null), detailsPushed: to } satisfies DetailsState });
    },
    [nav, loc, open],
  );
  return { open, show: useCallback(() => go(true), [go]), close: useCallback(() => go(false), [go]) };
}

/** Keeps something on the page a moment after it closed, so that it can be seen to leave. */
export function useLinger(open: boolean): "open" | "leaving" | null {
  const [there, setThere] = useState(open);
  useEffect(() => {
    if (open) return setThere(true);
    const timer = setTimeout(() => setThere(false), calm() ? 0 : LEAVE_MS);
    return () => clearTimeout(timer);
  }, [open]);
  return open ? "open" : there ? "leaving" : null;
}
