import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { findSettings, SECTION_NAMES, type SettingRef } from "../lib/settingsIndex";
import { Icon } from "./Icon";

/** Finds a setting by name and goes to it. While something is typed, `onActive(true)`. */
export function SettingsSearch({ onActive }: { onActive: (active: boolean) => void }) {
  const nav = useNavigate();
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const active = q.trim().length >= 2;
  const hits = findSettings(q);
  const cur = Math.min(sel, hits.length - 1);
  useEffect(() => onActive(active), [active, onActive]);

  const change = (value: string) => {
    setQ(value);
    setSel(0);
  };
  const go = (ref: SettingRef) => {
    change("");
    nav(`/settings#${ref.section}`, { replace: true, state: { setting: ref.label } });
  };

  return (
    <div className="set-search">
      <div className="set-search-box">
        <Icon name="search" size={15} />
        <input
          type="text"
          value={q}
          placeholder="Find a setting"
          aria-label="Find a setting"
          spellCheck={false}
          role="combobox"
          aria-expanded={active}
          aria-controls="set-results"
          aria-autocomplete="list"
          aria-activedescendant={active && hits.length ? `set-hit-${cur}` : undefined}
          onChange={(e) => change(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && q) {
              e.preventDefault();
              e.stopPropagation();
              change("");
            } else if (e.key === "ArrowDown" && hits.length) {
              e.preventDefault();
              setSel((cur + 1) % hits.length);
            } else if (e.key === "ArrowUp" && hits.length) {
              e.preventDefault();
              setSel((cur - 1 + hits.length) % hits.length);
            } else if (e.key === "Enter" && active && hits[cur]) {
              e.preventDefault();
              go(hits[cur]);
            }
          }}
        />
        {q && (
          <button type="button" aria-label="Clear" onClick={() => change("")}>
            <Icon name="x" size={14} />
          </button>
        )}
      </div>
      {active && (
        <div className="set-results" id="set-results" role="listbox" aria-label="Settings found">
          {hits.map((ref, i) => (
            <button
              key={`${ref.section}:${ref.label}`}
              id={`set-hit-${i}`}
              type="button"
              role="option"
              aria-selected={i === cur}
              tabIndex={-1}
              className={i === cur ? "on" : ""}
              onMouseMove={() => i !== cur && setSel(i)}
              onClick={() => go(ref)}
            >
              <strong>{ref.label}</strong>
              <span>{SECTION_NAMES[ref.section]}</span>
            </button>
          ))}
        </div>
      )}
      <p className="set-none" role="status">{active && !hits.length ? `No setting matches “${q.trim()}”.` : ""}</p>
    </div>
  );
}
