import { useEffect, useMemo, useRef, useState } from "react";
import type { Media } from "../lib/types";
import { Card, CardSkeleton } from "./Card";
import { Icon } from "./Icon";

/** TMDB and AniList both keep going for hundreds of pages; nobody scrolls past this many. */
const MAX_PAGES = 25;
/** How far down each genre was scrolled, so coming Back to it lands where you were. */
const reached = new Map<string, number>();

/** A whole genre from the catalog, a page at a time as you scroll. Key it by `id`. */
export function GenreGrid({ id, load, fallback }: { id: string; load: (page: number) => Promise<Media[]>; fallback: readonly Media[] }) {
  const [want, setWant] = useState(() => reached.get(id) ?? 1);
  const [pages, setPages] = useState<Media[][]>([]);
  const [failed, setFailed] = useState(false);
  const [end, setEnd] = useState(false);
  const loadRef = useRef(load);
  loadRef.current = load;
  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null);
  const loaded = pages.length;
  const busy = !end && !failed && loaded < want;

  useEffect(() => {
    if (!busy) return;
    let live = true;
    loadRef.current(loaded + 1).then(
      (xs) => {
        if (!live) return;
        if (!xs.length || loaded + 1 >= MAX_PAGES) setEnd(true);
        setPages((ps) => [...ps, xs]);
        reached.set(id, loaded + 1);
      },
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [busy, loaded, id]);

  useEffect(() => {
    if (!sentinel || busy || end || failed || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setWant(loaded + 1), { rootMargin: "900px" });
    io.observe(sentinel);
    return () => io.disconnect();
  }, [sentinel, busy, end, failed, loaded]);

  // Popularity shifts between two requests, so the same title can close one page and open the next.
  const items = useMemo(() => {
    const seen = new Set<string>();
    return (failed && !loaded ? [...fallback] : pages.flat()).filter((m) => !seen.has(m.key) && !!seen.add(m.key));
  }, [pages, failed, loaded, fallback]);

  return (
    <>
      <div className="grid" aria-busy={busy}>
        {items.map((m, i) => (
          <Card key={m.key} media={m} index={i % 20} variant="poster" kindless />
        ))}
        {busy && Array.from({ length: loaded ? 6 : 12 }, (_, i) => <CardSkeleton key={`sk${i}`} variant="poster" />)}
      </div>
      {failed && (
        <div className="empty">
          <p>{items.length ? "Couldn't load any more." : "Couldn't reach the catalog."} Check your connection, then try again.</p>
          <button type="button" className="btn play sm" onClick={() => setFailed(false)}>
            <Icon name="refresh" size={15} /> Try again
          </button>
        </div>
      )}
      {end && !items.length && <div className="empty"><h3>Nothing here yet</h3></div>}
      <div ref={setSentinel} aria-hidden style={{ height: 1 }} />
    </>
  );
}
