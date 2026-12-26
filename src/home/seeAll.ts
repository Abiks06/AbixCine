import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";

/**
 * "See all" is an address of its own over the page it belongs to, so the back button, Escape and a
 * controller's B all lead out of it the same way, and Back from a title leads into it again.
 */
const PAGES: Record<string, string> = { "/": "titles", "/movies": "films", "/series": "series", "/anime": "anime", "/search": "results" };
/** An order can only be seen with everything side by side, so an address that asks for one opens it. */
const ORDERS = new Set(["rating", "year", "title"]);

export const loadWall = () => import("../wall");
/** Someone reaches for it: load it now, so that it opens the moment they press. */
export const reachForWall = () => void loadWall().then((m) => m.prepare()).catch(() => {});

export function useSeeAll() {
  const { pathname, search, state } = useLocation();
  const nav = useNavigate();
  const params = new URLSearchParams(search);
  const of = PAGES[pathname];
  const open = Boolean(of) && (params.has("all") || ORDERS.has(params.get("sort") ?? ""));
  const overPage = (state as { overPage?: boolean } | null)?.overPage === true;
  const show = useCallback(() => nav(`${pathname}${search ? `${search}&` : "?"}all`, { state: { overPage: true } }), [nav, pathname, search]);
  const close = useCallback(() => {
    if (overPage) return nav(-1);
    const rest = new URLSearchParams(search);
    rest.delete("all");
    rest.delete("sort");
    nav({ pathname, search: rest.size ? `?${rest}` : "" }, { replace: true });
  }, [nav, overPage, pathname, search]);
  return { open, show, close, of };
}
