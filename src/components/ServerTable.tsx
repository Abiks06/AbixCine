import { useState } from "react";
import { availableSources, DIRECT_SOURCES } from "../sources/registry";
import { circuitRemainingMs, getHealth, isCircuitHalfOpen, isCircuitOpen, reliability, resetHealth } from "../sources/health";
import { isSourceEnabled, toggleSource, updateSettings, useSettings } from "../lib/settings";

/**
 * Settings → Servers as one table: every server once, with its switch and what AbixCine has
 * measured about it side by side. It replaces a wall of identical checkbox tiles plus a second
 * list that repeated every name just to show its track record. Every number shown is measured
 * (probe and playback history); a server with no history says so instead of showing a guess.
 */

interface Row {
  id: string;
  name: string;
  note?: string;
  tags: string[];
  extra: boolean;
}

const GROUPS: { key: string; title: string; hint: string; rows: Row[] }[] = [
  {
    key: "direct",
    title: "Direct",
    hint: "Hand AbixCine the stream itself. Fastest to start.",
    rows: DIRECT_SOURCES.map((s) => ({ id: s.id, name: s.name, note: s.note, tags: [], extra: false })),
  },
  {
    key: "web",
    title: "Web players",
    hint: "Opened off-screen; their stream is captured and played here without ads.",
    rows: availableSources
      .filter((s) => !s.extra)
      .map((s) => ({ id: s.id, name: s.name, tags: [...(s.urls.anime ? ["SUB/DUB"] : []), ...(s.isFrench ? ["FR"] : [])], extra: false })),
  },
  {
    key: "extra",
    title: "Extra",
    hint: "Asked last. Slow or unreachable ones rest automatically.",
    rows: availableSources
      .filter((s) => s.extra)
      .map((s) => ({ id: s.id, name: s.name, tags: s.isFrench ? ["FR"] : [], extra: true })),
  },
];

const ALL_IDS = GROUPS.flatMap((g) => g.rows.map((r) => r.id));
const EXTRA_IDS = GROUPS.find((g) => g.key === "extra")!.rows.map((r) => r.id);

const fmtCooldown = (ms: number) => (ms >= 60_000 ? `${Math.ceil(ms / 60_000)} min` : `${Math.max(1, Math.ceil(ms / 1000))} s`);
const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

function HealthCells({ id, onReset }: { id: string; onReset: () => void }) {
  const h = getHealth(id);
  const seen = h.ok + h.fail > 0.5;
  const lat = h.latencyMs ?? h.latency;
  const open = isCircuitOpen(id);
  const halfOpen = !open && isCircuitHalfOpen(id);
  const pct = Math.round(reliability(id) * 100);
  const level = !seen ? "none" : pct >= 75 ? "good" : pct >= 45 ? "fair" : "poor";
  const hasData = seen || lat != null || h.lookupMs != null || open || (h.streak ?? 0) > 0;
  return (
    <>
      <span className="srv-rel" data-level={level}>
        {seen ? (
          <>
            <span className="srv-meter" aria-hidden><i style={{ width: `${pct}%` }} /></span>
            <span className="srv-num">{pct}%</span>
          </>
        ) : (
          <span className="srv-none">No history</span>
        )}
      </span>
      <span className="srv-lat">{lat != null ? fmtMs(lat) : <span className="srv-none">—</span>}</span>
      <span className="srv-state">
        {open ? (
          <button type="button" className="srv-flag rest" onClick={onReset} title="Failed several times in a row, so it's asked last for now. Click to clear and try it normally again.">
            Resting {fmtCooldown(circuitRemainingMs(id))}
          </button>
        ) : halfOpen ? (
          <span className="srv-flag trial" title="Its rest is over: the next request tests whether it recovered">On trial</span>
        ) : hasData ? (
          <button type="button" className="srv-clear" onClick={onReset} title="Forget this server's history">Clear</button>
        ) : null}
      </span>
    </>
  );
}

export function ServerTable() {
  useSettings(); // re-render when servers are switched on or off
  const [, setTick] = useState(0);
  const refresh = () => setTick((n) => n + 1);
  const onCount = ALL_IDS.filter(isSourceEnabled).length;

  return (
    <div className="srv">
      <div className="srv-bar">
        <span className="srv-count"><b>{onCount}</b> of {ALL_IDS.length} on</span>
        <span className="srv-bar-acts">
          <button type="button" className="btn btn-glass sm" onClick={() => updateSettings({ disabledSources: [], enabledExtras: EXTRA_IDS })}>All on</button>
          <button type="button" className="btn btn-glass sm" onClick={() => updateSettings({ disabledSources: ALL_IDS, enabledExtras: [] })}>All off</button>
          <button type="button" className="btn btn-glass sm" onClick={() => { resetHealth(); refresh(); }} title="Forget every server's reliability and speed history">Clear history</button>
        </span>
      </div>

      <div className="srv-table" role="table" aria-label="Servers">
        <div className="srv-head" role="row">
          <span role="columnheader">Server</span>
          <span role="columnheader" title="Share of recent checks and plays that worked">Reliability</span>
          <span role="columnheader" title="Average time for its stream to answer">Response</span>
          <span role="columnheader"><span className="sr-only">Status</span></span>
        </div>
        {GROUPS.map((g) => (
          <div key={g.key} className="srv-group" role="rowgroup">
            <div className="srv-group-h" role="row">
              <span role="cell"><b>{g.title}</b> {g.hint}</span>
            </div>
            {g.rows.map((r) => {
              const on = isSourceEnabled(r.id);
              return (
                <div key={r.id} className={`srv-row ${on ? "" : "off"}`} role="row">
                  <label className="srv-name" role="cell" title={r.note}>
                    <input type="checkbox" className="switch sm" checked={on} onChange={(e) => toggleSource(r.id, e.target.checked, r.extra)} aria-label={`${r.name} ${on ? "on" : "off"}`} />
                    <span className="srv-label">
                      <span className="srv-title">{r.name}{r.tags.map((t) => <small key={t} className="srv-tag">{t}</small>)}</span>
                      {r.note && <span className="srv-note">{r.note}</span>}
                    </span>
                  </label>
                  <HealthCells id={r.id} onReset={() => { resetHealth(r.id); refresh(); }} />
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
