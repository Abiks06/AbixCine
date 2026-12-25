import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { Art } from "../components/Art";
import { kindLabel, seedState, tagForMorph } from "../components/Card";
import { everything, moreTitles, onMoreTitles } from "../home/everything";
import { somethingOpen } from "../home/Preview";
import { encodeKey } from "../lib/catalog";
import { openDossier } from "../lib/dossier";
import type { Media } from "../lib/types";

/** The title they opened from here, for coming back. */
let opened: string | null = null;

/** All the wall's titles as an ordinary page, for a PC that can't draw the wall. */
export function AllGrid({ own, turnedAway, loading, online, onClose }: { own: readonly Media[]; turnedAway: ReadonlySet<string>; loading: boolean; online: boolean; onClose: () => void }) {
  const more = useSyncExternalStore(onMoreTitles, moreTitles);
  // Titles that arrive join at the end: nothing moves away from under them.
  const held = useRef<readonly Media[]>([]);
  const titles = online ? everything([...held.current, ...own], more, turnedAway) : everything(own, [], turnedAway);
  useEffect(() => {
    held.current = titles;
  });
  const box = useRef<HTMLDivElement>(null);
  const cards = () => [...(box.current?.querySelectorAll<HTMLElement>(".nh-card") ?? [])];

  const any = titles.length > 0;
  useLayoutEffect(() => {
    const all = cards();
    const back = all.find((c) => c.dataset.mediaKey === opened);
    opened = null;
    back?.scrollIntoView({ block: "center" });
    (back ?? all[0])?.focus({ preventScroll: true });
  }, [any]);

  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || somethingOpen()) return;
      const on = document.activeElement as HTMLElement | null;
      if (on?.matches("input, textarea, select")) return;
      if (e.key === "Escape" || e.key === "Backspace") {
        e.preventDefault();
        return onClose();
      }
      const all = cards();
      const i = all.indexOf(on!);
      if ((e.key === "i" || e.key === "I") && i >= 0) {
        e.preventDefault();
        const m = held.current.find((x) => x.key === all[i].dataset.mediaKey);
        return m && openDossier(m);
      }
      const across = all.filter((c) => c.offsetTop === all[0].offsetTop).length || 1;
      const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -across, ArrowDown: across }[e.key];
      if (!by) return;
      const bar = document.querySelector<HTMLElement>(".topbar");
      if (bar?.contains(on)) {
        e.preventDefault();
        const there = [...bar.querySelectorAll<HTMLElement>("a[href], button:not(:disabled)")].filter((b) => b.offsetWidth);
        if (Math.abs(by) === 1 && e.key !== "ArrowDown" && e.key !== "ArrowUp") there[there.indexOf(on!) + by]?.focus();
        else if (e.key === "ArrowDown") all[0]?.focus();
        return;
      }
      if (e.key === "ArrowUp" && i >= 0 && i < across) {
        e.preventDefault();
        return bar?.querySelector<HTMLElement>("nav a.active, nav a")?.focus();
      }
      const to = i < 0 ? all[0] : all[i + by] ?? (e.key === "ArrowDown" ? all[all.length - 1] : undefined);
      if (!to) return;
      e.preventDefault();
      to.focus({ preventScroll: true });
      to.scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, [onClose]);

  return (
    <section className="nh-all" ref={box} aria-label="All titles">
      <h2>All titles</h2>
      {!any && <p role="status">{loading ? "Loading titles" : online ? "There are no titles to show right now." : "You're offline, and nothing is downloaded on this PC yet."}</p>}
      <ul>
        {titles.map((m) => (
          <li key={m.key}>
            <Link
              className="nh-card"
              to={`/title/${encodeKey(m.key)}`}
              state={seedState(m)}
              data-media-key={m.key}
              viewTransition
              onClick={(e) => {
                opened = m.key;
                tagForMorph(e);
              }}
            >
              <span className="nh-pic"><Art media={m} variant="backdrop" size="sm" /><b>{m.title}</b></span>
              <span className="nh-note">{[m.year, kindLabel(m.kind, m.format)].filter(Boolean).join("  ")}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
