import { useEffect, useRef, useState } from "react";
import { rememberQuery } from "../lib/history";
import { peekSearch, searchAll, searchPeople } from "../lib/search";
import type { PersonHit } from "../lib/tmdb";
import type { Media } from "../lib/types";

/** They are still typing until they have paused this long. */
const PAUSE_MS = 240;

export interface Found {
  /** What was asked. */
  q: string;
  titles: Media[];
  /** The catalogues didn't answer, which isn't the same as finding nothing. */
  failed: boolean;
}

/**
 * What the catalogues have for these words. The last answer stays until the next one is there, so
 * `found.q` can be behind `q` for a moment; `busy` says so.
 */
export function useFind(q: string) {
  const term = q.trim();
  const [found, setFound] = useState<Found | null>(() => {
    const titles = term.length < 2 ? undefined : peekSearch(term);
    return titles ? { q: term, titles, failed: false } : null;
  });
  const [people, setPeople] = useState<{ q: string; hits: PersonHit[] }>({ q: "", hits: [] });
  const [attempt, setAttempt] = useState(0);
  const tried = useRef(0);

  useEffect(() => {
    if (term.length < 2) return setFound(null);
    let live = true;
    // Films, series and people come back in one TMDB answer, so asking for both costs nothing more.
    const findPeople = () => void searchPeople(term).then((hits) => live && setPeople({ q: term, hits }));
    const known = peekSearch(term);
    if (known) {
      setFound({ q: term, titles: known, failed: false });
      findPeople();
      return () => {
        live = false;
      };
    }
    const again = attempt !== tried.current;
    tried.current = attempt;
    if (again) setFound(null);
    const t = setTimeout(() => {
      findPeople();
      searchAll(term).then(
        (titles) => {
          if (!live) return;
          setFound({ q: term, titles, failed: false });
          // Settled on words that found something: worth remembering.
          if (titles.length) rememberQuery(term);
        },
        () => live && setFound({ q: term, titles: [], failed: true }),
      );
    }, again ? 0 : PAUSE_MS);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [term, attempt]);

  return {
    found,
    people: found && people.q === found.q ? people.hits : [],
    busy: term.length >= 2 && found?.q !== term,
    again: () => setAttempt((n) => n + 1),
  };
}
