import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";

/**
 * "See all" is an address of its own over Home, so the back button, Escape and a controller's B all
 * lead out of it the same way, and Back from a title leads into it again.
 */
const ADDRESS = "/?all";
export const loadWall = () => import("../wall");
/** Someone reaches for it: load it now, so that it opens the moment they press. */
export const reachForWall = () => void loadWall().then((m) => m.prepare()).catch(() => {});

export function useSeeAll() {
  const { pathname, search, state } = useLocation();
  const nav = useNavigate();
  const open = pathname === "/" && new URLSearchParams(search).has("all");
  const overHome = (state as { overHome?: boolean } | null)?.overHome === true;
  const show = useCallback(() => nav(ADDRESS, { state: { overHome: true } }), [nav]);
  const close = useCallback(() => (overHome ? nav(-1) : nav("/", { replace: true })), [nav, overHome]);
  return { open, show, close };
}
