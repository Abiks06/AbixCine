import { useEffect, useMemo, useRef, useState } from "react";
import { NavigationType, useNavigationType } from "react-router-dom";
import { type Choice, Pick } from "../home/Over";
import { distinctTitles } from "../lib/homeRows";
import type { Lane } from "../lib/taste";
import type { GenreSort } from "../lib/tmdb";
import type { Media } from "../lib/types";
import { TitleGrid } from "../wall/TitleGrid";
import { SECTION } from "./sections";
import { pageOf } from "./useSection";

/** The catalogues keep going for hundreds of pages; nobody scrolls past this many. */
const MAX_PAGES = 25;
/** How far down each list they went, so coming Back to it lands where they were. */
const reached = new Map<string, number>();

export const SORTS: { id: GenreSort; label: string }[] = [
  { id: "featured", label: "Popular first" },
  { id: "rating", label: "Top rated first" },
  { id: "year", label: "Newest first" },
  { id: "title", label: "A to Z" },
];

const noteOf = (m: Media) => [m.year, m.rating ? `★ ${m.rating.toFixed(1)}` : ""].filter(Boolean).join("  ");
const inOrder = (xs: readonly Media[], sort: GenreSort) =>
  sort === "rating" ? [...xs].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))
  : sort === "year" ? [...xs].sort((a, b) => (b.year ?? 0) - (a.year ?? 0))
  : sort === "title" ? [...xs].sort((a, b) => a.title.localeCompare(b.title))
  : [...xs];

interface Props {
  lane: Lane;
  genre?: string;
  sort: GenreSort;
  /** What the page already has, for when the catalogue doesn't answer. */
  own: readonly Media[];
  online: boolean;
  /** There is a catalogue to ask at all. */
  catalog: boolean;
  genres: Choice[];
  onGenre: (id: string) => void;
  onSort: (id: string) => void;
  onClose: () => void;
}

/** Every title of a section, or of one genre in it, for as long as they scroll. */
export function CatalogGrid(props: Props) {
  const { lane, genre, sort, own, online, catalog, genres, onGenre, onSort, onClose } = props;
  const list = `${lane}:${genre ?? ""}:${sort}`;
  const { titles, busy, failed, end, again, more } = usePages(list, online && catalog, (page) => pageOf(lane, genre, sort, page));
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!more || !sentinel.current || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && more(), { root: sentinel.current.closest(".nh-all"), rootMargin: "900px" });
    io.observe(sentinel.current);
    return () => io.disconnect();
  }, [more]);

  const shown = titles.length || busy ? titles : distinctTitles(inOrder(own, sort), 500);
  const { many } = SECTION[lane];
  return (
    <TitleGrid
      name={genre ? `${genre} ${many}` : `All ${many}`}
      titles={shown}
      noteOf={noteOf}
      tools={online && catalog && (
        <div className="nb-picks">
          <Pick label="Genre" value={genre ?? "All genres"} choices={genres} onPick={onGenre} />
          <Pick label="Order" value={SORTS.find((s) => s.id === sort)!.label} choices={SORTS.map((s) => ({ ...s, on: s.id === sort }))} onPick={onSort} />
        </div>
      )}
      none={!busy && !failed && <p role="status">{online ? "Nothing here yet." : "You're offline, and nothing here is downloaded on this PC."}</p>}
      foot={
        <>
          {busy && <div className="nb-wait" role="status" aria-label="Loading">{Array.from({ length: titles.length ? 6 : 18 }, (_, i) => <i key={i} />)}</div>}
          {failed && (
            <div className="nb-failed" role="alert">
              <p>{shown.length ? "Couldn't load any more." : "Couldn't reach the catalog."} Check your connection, then try again.</p>
              <button type="button" className="nh-side word" onClick={again}>Try again</button>
            </div>
          )}
          {end && titles.length > 0 && <p className="nb-end">{genre ? `That's every one of them.` : "That's as far as this list goes. Choose a genre to see more."}</p>}
          <div ref={sentinel} aria-hidden style={{ height: 1 }} />
        </>
      }
      onClose={onClose}
    />
  );
}

/** A list from the catalogue, a page at a time. `more` is there while there is more to ask for. */
function usePages(id: string, on: boolean, load: (page: number) => Promise<Media[]>) {
  const back = useNavigationType() === NavigationType.Pop;
  const start = () => {
    const first = (back && reached.get(id)) || 1;
    return { id, first, want: first, pages: [] as Media[][], failed: false, end: false };
  };
  const [state, setState] = useState(start);
  // Another list: none of the old one stays.
  const now = state.id === id ? state : start();
  if (now !== state) setState(now);
  const { first, want, pages, failed, end } = now;
  const loaded = pages.length;
  const busy = on && !end && !failed && loaded < want;
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    if (!busy) return;
    let live = true;
    const set = (next: (s: typeof state) => Partial<typeof state>) => live && setState((s) => (s.id === id ? { ...s, ...next(s) } : s));
    loadRef.current(loaded + 1).then(
      (xs) => {
        if (!live) return;
        reached.set(id, loaded + 1);
        set((s) => ({ pages: [...s.pages, xs], end: !xs.length || loaded + 1 >= MAX_PAGES }));
      },
      () => set(() => ({ failed: true })),
    );
    return () => {
      live = false;
    };
  }, [busy, loaded, id]);

  // Popularity shifts between two requests, so the same title can close one page and open the next.
  // Coming back, nothing shows until the page they were on is there.
  const waiting = busy && loaded < first;
  const titles = useMemo(() => {
    const seen = new Set<string>();
    return waiting ? [] : pages.flat().filter((m) => !seen.has(m.key) && !!seen.add(m.key));
  }, [pages, waiting]);
  const more = useMemo(() => (on && !busy && !end && !failed ? () => setState((s) => ({ ...s, want: s.pages.length + 1 })) : undefined), [on, busy, end, failed]);
  return { titles, busy, failed, end, more, again: () => setState((s) => ({ ...s, failed: false })) };
}
