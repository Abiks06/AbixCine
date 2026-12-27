import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { plainReason } from "../lib/errorText";
import { peekSearch, searchAll } from "../lib/search";
import type { Media } from "../lib/types";
import { useModalFocusTrap } from "../lib/useModalFocusTrap";
import { Art } from "./Art";
import { kindLabel } from "./Card";
import { Icon } from "./Icon";

interface Props {
  /** What the file's own name says, to start the search with. */
  name: string;
  file: string;
  path?: string;
  count?: number;
  onPick: (m: Media) => void | Promise<void>;
  /** Takes back an earlier choice. */
  reset?: { label: string; run: () => void | Promise<void> };
  onClose: () => void;
}

/** Choose the title a file on this PC belongs to, when its name didn't say or said it wrong. */
export function TitlePicker({ name, file, path, count = 1, onPick, reset, onClose }: Props) {
  const [q, setQ] = useState(name);
  const [state, setState] = useState<{ busy: boolean; failed?: boolean; results: Media[] }>({ busy: true, results: [] });
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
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

  const save = async (act: () => void | Promise<void>) => {
    if (saving) return;
    setSaving(true);
    setProblem(undefined);
    try {
      await act();
      onClose();
    } catch (e) {
      setProblem(plainReason(e));
      setSaving(false);
    }
  };

  return createPortal(
    <div className="dl-modal-scrim" role="dialog" aria-modal="true" aria-labelledby="dm-title" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dl-modal glass" ref={box} tabIndex={-1}>
        <div className="dl-modal-head">
          <span className="dl-modal-ic" aria-hidden><Icon name="film" size={20} /></span>
          <h2 id="dm-title">What is this?</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><Icon name="x" size={16} /></button>
        </div>
        <p className="dl-modal-copy dm-file" title={path}>{file}{count > 1 ? ` and ${count - 1} more` : ""}</p>
        <div className="dlv-search">
          <Icon name="search" size={14} />
          <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search for the title…" aria-label="Search for the title" autoFocus />
        </div>
        <ul className="dm-results" aria-busy={state.busy || saving}>
          {state.results.slice(0, 12).map((m) => (
            <li key={m.key}>
              <button type="button" disabled={saving} onClick={() => void save(() => onPick(m))}>
                <span className="th"><Art media={m} size="sm" /></span>
                <span><strong>{m.title}</strong><small>{[kindLabel(m.kind, m.format), m.year].filter(Boolean).join(" · ")}</small></span>
              </button>
            </li>
          ))}
        </ul>
        {!state.busy && !state.results.length && (
          <p className="muted" role="status">{state.failed ? "Search isn't available right now. Check your connection and try again." : q.trim().length < 2 ? "Type a title to search." : "Nothing found. Try the original title."}</p>
        )}
        {problem && <p className="muted" role="alert">That couldn't be saved: {problem}</p>}
        {reset && (
          <div className="dl-modal-acts">
            <button type="button" className="btn glass sm" disabled={saving} onClick={() => void save(reset.run)}>{reset.label}</button>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
