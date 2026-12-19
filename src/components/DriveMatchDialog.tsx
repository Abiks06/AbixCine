import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { clearDriveMatch, setDriveMatch, useDriveMatches } from "../lib/driveMatch";
import type { DriveTitle } from "../lib/library";
import { peekSearch, searchAll } from "../lib/search";
import type { Media } from "../lib/types";
import { useModalFocusTrap } from "../lib/useModalFocusTrap";
import { Art } from "./Art";
import { kindLabel } from "./Card";
import { Icon } from "./Icon";

/** Choose the title a file on this PC belongs to, when its name didn't say or said it wrong. */
export function DriveMatchDialog({ title: t, onClose }: { title: DriveTitle; onClose: () => void }) {
  const [q, setQ] = useState(t.title);
  const [state, setState] = useState<{ busy: boolean; failed?: boolean; results: Media[] }>({ busy: true, results: [] });
  const chosen = useDriveMatches()[t.id];
  const box = useRef<HTMLDivElement>(null);
  useModalFocusTrap(true, box);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return setState({ busy: false, results: [] });
    const hit = peekSearch(term);
    if (hit) return setState({ busy: false, results: hit });
    let live = true;
    setState((s) => ({ ...s, busy: true }));
    const timer = setTimeout(
      () =>
        searchAll(term).then(
          (results) => live && setState({ busy: false, results }),
          () => live && setState({ busy: false, failed: true, results: [] }),
        ),
      250,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [q]);

  const file = t.files[0]?.name;
  return createPortal(
    <div className="dl-modal-scrim" role="dialog" aria-modal="true" aria-labelledby="dm-title" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dl-modal glass" ref={box} tabIndex={-1}>
        <div className="dl-modal-head">
          <span className="dl-modal-ic" aria-hidden><Icon name="film" size={20} /></span>
          <h2 id="dm-title">What is this?</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><Icon name="x" size={16} /></button>
        </div>
        <p className="dl-modal-copy dm-file" title={t.files[0]?.path}>{file}{t.files.length > 1 ? ` and ${t.files.length - 1} more` : ""}</p>
        <div className="dlv-search">
          <Icon name="search" size={14} />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search for the title…" aria-label="Search for the title" autoFocus />
        </div>
        <ul className="dm-results" aria-busy={state.busy}>
          {state.results.slice(0, 12).map((m) => (
            <li key={m.key}>
              <button
                type="button"
                onClick={() => {
                  setDriveMatch(t.id, m);
                  onClose();
                }}
              >
                <span className="th"><Art media={m} size="sm" /></span>
                <span><strong>{m.title}</strong><small>{[kindLabel(m.kind, m.format), m.year].filter(Boolean).join(" · ")}</small></span>
              </button>
            </li>
          ))}
        </ul>
        {!state.busy && !state.results.length && (
          <p className="muted" role="status">{state.failed ? "Search isn't available right now. Check your connection and try again." : q.trim().length < 2 ? "Type a title to search." : "Nothing found. Try the original title."}</p>
        )}
        {chosen && (
          <div className="dl-modal-acts">
            <button type="button" className="btn glass sm" onClick={() => { clearDriveMatch(t.id); onClose(); }}>Match automatically instead</button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
