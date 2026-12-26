import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { Art } from "../components/Art";
import { seedState, tagForMorph } from "../components/Card";
import { somethingOpen } from "../home/Preview";
import { encodeKey } from "../lib/catalog";
import { openDossier } from "../lib/dossier";
import type { Media } from "../lib/types";

/** The title they opened from here, for coming back. */
let opened: string | null = null;

/** Titles side by side, as many as there are, over the page they belong to. */
export function TitleGrid({ name, titles, noteOf, tools, none, foot, onOpen, onClose }: {
  name: string;
  titles: readonly Media[];
  /** The few words under a title. */
  noteOf: (m: Media) => string;
  /** What to list, and in what order. */
  tools?: ReactNode;
  /** In place of the titles while there are none. */
  none: ReactNode;
  /** After the last one. */
  foot?: ReactNode;
  onOpen?: (m: Media) => void;
  onClose: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const now = useRef({ titles, onClose });
  now.current = { titles, onClose };
  const cards = () => [...(box.current?.querySelectorAll<HTMLElement>(".nh-card") ?? [])];

  const any = titles.length > 0;
  useLayoutEffect(() => {
    if (!any) return;
    const all = cards();
    const back = all.find((c) => c.dataset.mediaKey === opened);
    opened = null;
    back?.scrollIntoView({ block: "center" });
    // Someone choosing what is listed keeps hold of what they chose it with.
    if (back || !box.current?.contains(document.activeElement)) (back ?? all[0])?.focus({ preventScroll: true });
  }, [any]);

  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented || somethingOpen()) return;
      const on = document.activeElement as HTMLElement | null;
      if (on?.matches("input, textarea, select")) return;
      if (e.key === "Escape" || e.key === "Backspace") {
        e.preventDefault();
        return now.current.onClose();
      }
      const all = cards();
      const i = all.indexOf(on!);
      if ((e.key === "i" || e.key === "I") && i >= 0) {
        e.preventDefault();
        const m = now.current.titles.find((x) => x.key === all[i].dataset.mediaKey);
        return m && openDossier(m);
      }
      const across = all.filter((c) => c.offsetTop === all[0].offsetTop).length || 1;
      const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -across, ArrowDown: across }[e.key];
      if (!by) return;
      const bar = document.querySelector<HTMLElement>(".topbar");
      const head = box.current?.querySelector<HTMLElement>("header");
      const inHead = () => head?.querySelector<HTMLElement>("button");
      const toBar = () => (bar?.querySelector<HTMLElement>("nav a.active") ?? bar?.querySelector<HTMLElement>("nav a"))?.focus();
      const place = [head, bar].find((p) => p?.contains(on));
      if (place) {
        e.preventDefault();
        const there = [...place.querySelectorAll<HTMLElement>("a[href], button:not(:disabled)")].filter((b) => b.offsetWidth);
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") there[there.indexOf(on!) + by]?.focus();
        else if (e.key === "ArrowUp") {
          if (place === head) toBar();
        } else ((place === bar && inHead()) || all[0])?.focus();
        return;
      }
      if (e.key === "ArrowUp" && i >= 0 && i < across) {
        e.preventDefault();
        box.current?.scrollTo({ top: 0 });
        return inHead() ? inHead()!.focus() : toBar();
      }
      // Past the last title there can be a button: "Try again".
      const after = box.current?.querySelector<HTMLElement>("ul ~ * button");
      const past = e.key === "ArrowDown" ? (i < 0 || i === all.length - 1 ? after : undefined) ?? all[all.length - 1] : undefined;
      const to = i < 0 ? (after === on && e.key === "ArrowUp" ? all[all.length - 1] : all[0] ?? after) : all[i + by] ?? past;
      if (!to) return;
      e.preventDefault();
      to.focus({ preventScroll: true });
      to.scrollIntoView({ block: "nearest" });
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  }, []);

  return (
    <section className="nh-all" ref={box} aria-label={name}>
      <header>
        <h2>{name}</h2>
        {tools}
      </header>
      {!any && none}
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
                onOpen?.(m);
                tagForMorph(e);
              }}
            >
              <span className="nh-pic"><Art media={m} variant="backdrop" size="sm" /><b>{m.title}</b></span>
              <span className="nh-note">{noteOf(m)}</span>
            </Link>
          </li>
        ))}
      </ul>
      {foot}
    </section>
  );
}
