import { type CSSProperties, type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../components/Icon";
import { isTopModal, useModalFocusTrap } from "../lib/useModalFocusTrap";
import { calm } from "../stage/calm";

/** What opens over a page of the new look: a panel at the side, and a short list by a button. */

const LEAVE_MS = 200;
/** Inside the app, so that the new look's type and measures reach it. */
export const place = () => document.querySelector(".app") ?? document.body;

/** Escape, for the one in front only. A list or menu open inside it goes first. */
export function useEscape(box: React.RefObject<HTMLElement>, close: () => void) {
  const now = useRef(close);
  now.current = close;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || !isTopModal(box.current)) return;
      if (box.current!.querySelector(".dl-wrap.open, .dl-prefs-wrap.open, .col-pick-wrap.open")) return;
      e.preventDefault();
      e.stopPropagation();
      now.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [box]);
}

export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [leaving, setLeaving] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const close = () => {
    if (leaving) return;
    setLeaving(true);
    timer.current = setTimeout(onClose, calm() ? 0 : LEAVE_MS);
  };
  useModalFocusTrap(true, box);
  useEscape(box, close);
  return createPortal(
    <div className={`nt-over nt-scrim dim ${leaving ? "leaving" : ""}`} onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="nt-sheet" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={box}>
        <header>
          <h2>{title}</h2>
          <button type="button" className="nh-side" onClick={close} aria-label="Close" title="Close (Esc)"><Icon name="x" size={20} /></button>
        </header>
        {children}
      </div>
    </div>,
    place(),
  );
}

export interface Choice {
  id: string;
  label: string;
  /** A few words after it: the year, how many episodes. */
  note?: string;
  on?: boolean;
  off?: boolean;
}

/** The name of what is chosen. Pressing it lists the others. */
export function Pick({ label, value, choices, onPick }: { label: string; value: string; choices: Choice[]; onPick: (id: string) => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [at, setAt] = useState<DOMRect>();
  return (
    <>
      <button type="button" ref={button} className="nt-pick" aria-haspopup="dialog" aria-expanded={Boolean(at)} aria-label={`${label}: ${value}`} onClick={() => setAt(button.current!.getBoundingClientRect())}>
        {value}
        <Icon name="chevR" size={18} />
      </button>
      {at && <PickList label={label} at={at} choices={choices} onClose={() => setAt(undefined)} onPick={onPick} />}
    </>
  );
}

function PickList({ label, at, choices, onClose, onPick }: { label: string; at: DOMRect; choices: Choice[]; onClose: () => void; onPick: (id: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  useModalFocusTrap(true, box);
  useEscape(box, onClose);
  useLayoutEffect(() => {
    box.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView?.({ block: "center" });
    window.addEventListener("resize", onClose);
    return () => window.removeEventListener("resize", onClose);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const move = (e: KeyboardEvent) => {
    const by = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!by) return;
    e.preventDefault();
    const all = [...box.current!.querySelectorAll<HTMLElement>("button:not(:disabled)")];
    all[Math.max(0, Math.min(all.length - 1, all.indexOf(document.activeElement as HTMLElement) + by))]?.focus();
  };
  // It opens towards whichever side has more room.
  const up = at.top > window.innerHeight / 2;
  const style: CSSProperties = up
    ? { left: at.left, bottom: window.innerHeight - at.top + 6, maxHeight: at.top - 24 }
    : { left: at.left, top: at.bottom + 6, maxHeight: window.innerHeight - at.bottom - 24 };
  return createPortal(
    <div className="nt-over nt-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`nt-list ${up ? "up" : ""}`} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} ref={box} style={style} onKeyDown={move}>
        {choices.map((c) => (
          <button
            key={c.id}
            type="button"
            disabled={c.off}
            aria-pressed={Boolean(c.on)}
            data-autofocus={c.on || undefined}
            onClick={() => {
              onClose();
              onPick(c.id);
            }}
          >
            <span>{c.label}</span>
            {c.note && <small>{c.note}</small>}
            {c.on && <Icon name="check" size={18} />}
          </button>
        ))}
      </div>
    </div>,
    place(),
  );
}
