import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";

export interface PersonTarget {
  id?: number;
  source?: "tmdb" | "anilist";
  name: string;
  photo?: string;
  role?: string;
}

/**
 * The open person lives in the address (`?person=tmdb:525`), so any page can show one, and going
 * Back from one of their titles lands on the person again instead of the page underneath.
 */
const PARAM = "person";

interface PersonState {
  person?: PersonTarget;
  /** This app opened it, so closing it is a step back rather than a rewrite of the address. */
  personPushed?: boolean;
}

/** "tmdb:525", or the bare name of someone the catalog has no id for. */
export const personParam = (p: PersonTarget) => (p.id ? `${p.source ?? "tmdb"}:${p.id}` : `name:${p.name}`);

export function personFrom(search: string, state: unknown): PersonTarget | null {
  const raw = new URLSearchParams(search).get(PARAM);
  if (!raw) return null;
  // The name, photo and role travel along, so the header is there before the profile loads.
  const carried = (state as PersonState | null)?.person;
  if (carried && personParam(carried) === raw) return carried;
  const [, source, rest] = raw.match(/^(tmdb|anilist|name):(.+)$/) ?? [];
  if (source === "name") return { name: rest };
  const id = Number(rest);
  return source && Number.isInteger(id) && id > 0 ? { id, source: source as "tmdb" | "anilist", name: "" } : null;
}

export function useOpenPerson(): (p: PersonTarget) => void {
  const nav = useNavigate();
  const loc = useLocation();
  return useCallback(
    (p) => {
      // Never over a film that is playing: their profile opens on the search page instead.
      const over = !loc.pathname.startsWith("/watch/");
      const qs = new URLSearchParams(over ? loc.search : { q: p.name });
      qs.set(PARAM, personParam(p));
      nav({ pathname: over ? loc.pathname : "/search", search: `?${qs}` }, { state: { ...(over ? (loc.state as object | null) : null), person: p, personPushed: true } satisfies PersonState });
    },
    [nav, loc],
  );
}

/** The person to show on this page, and how to put them away. */
export function useShownPerson(): { person: PersonTarget | null; close: () => void } {
  const nav = useNavigate();
  const loc = useLocation();
  const person = loc.pathname.startsWith("/watch/") ? null : personFrom(loc.search, loc.state);
  const close = useCallback(() => {
    if ((loc.state as PersonState | null)?.personPushed) return nav(-1);
    const qs = new URLSearchParams(loc.search);
    qs.delete(PARAM);
    nav({ pathname: loc.pathname, search: qs.size ? `?${qs}` : "" }, { replace: true, state: loc.state });
  }, [nav, loc]);
  return { person, close };
}
