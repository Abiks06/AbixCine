import { useEffect, useId, useRef, useState } from "react";
import {
  KEEP_NEXT_OPTIONS,
  SMART_OFFLINE_DEFAULTS,
  clearSmartOfflineRule,
  setSmartOfflineRule,
  useSmartOfflineRule,
  useSmartOfflineStatus,
  type CleanupPolicy,
  type SmartOfflineStatus,
} from "../lib/smartOffline";
import { ensureDownloadFolder } from "../lib/downloads";
import { Icon } from "./Icon";

const CLEANUP_OPTIONS: { id: CleanupPolicy; label: string; hint: string }[] = [
  { id: "watched", label: "After watching", hint: "Delete an episode it downloaded a couple of hours after you finish it" },
  { id: "day", label: "A day later", hint: "Delete watched episodes it downloaded after 24 hours" },
  { id: "never", label: "Never", hint: "Keep everything it downloads" },
];

function statusLine(s: SmartOfflineStatus | undefined, on: boolean): string {
  if (!on) return "Downloads the next episodes as you watch, using your download quality and format.";
  if (!s) return "Checking what's next…";
  switch (s.state) {
    case "ok":
      if (s.kept === 0) return "You're caught up. New episodes download when they air.";
      return s.queued > 0 ? `Queued ${s.queued} episode${s.queued === 1 ? "" : "s"}.` : "The next episodes are downloaded or on their way.";
    case "lowDisk":
      return `Paused: less than 5 GB would be left on the drive (${(s.freeBytes / 1024 ** 3).toFixed(1)} GB free).`;
    case "offline":
      return "Waiting for a connection.";
    case "error":
      if (s.message === "noFolder") return "Choose a downloads folder to start.";
      return "Couldn't check this show. It will try again within the hour.";
  }
}

/** Per-show "Keep next N episodes downloaded" control, beside the season download button. */
export function SmartOfflinePill({
  canonicalKey,
  mediaKey,
  title,
  align = "right",
}: {
  canonicalKey: string;
  mediaKey: string;
  title: string;
  align?: "left" | "right";
}) {
  const rule = useSmartOfflineRule(canonicalKey);
  const status = useSmartOfflineStatus(canonicalKey);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const switchId = useId();
  const on = Boolean(rule);
  const keepNext = rule?.keepNext ?? SMART_OFFLINE_DEFAULTS.keepNext;
  const cleanup = rule?.cleanup ?? SMART_OFFLINE_DEFAULTS.cleanup;
  const show = { canonicalKey, mediaKey, title };
  // Turning it on is the moment to ask for a downloads folder, never from the background.
  const arm = async (patch?: Parameters<typeof setSmartOfflineRule>[1]) => {
    if (!rule && !(await ensureDownloadFolder())) return;
    setSmartOfflineRule(show, patch);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className={`dl-prefs-wrap smart-off ${open ? "open" : ""}`} ref={wrapRef}>
      <button
        type="button"
        className={`dl-prefs-pill ${open ? "on" : ""} ${on ? "armed" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={on ? `Keeping the next ${keepNext} episodes downloaded` : "Keep the next episodes downloaded automatically"}
        onClick={() => setOpen((x) => !x)}
      >
        <Icon name="refresh" size={12} />
        <span className="dl-prefs-val">{on ? <b>Keep next {keepNext}</b> : <b>Auto</b>}</span>
      </button>

      {open && (
        <div className={`dl-prefs-pop align-${align}`} role="dialog" aria-label="Smart Offline">
          <div className="smart-off-head">
            <label htmlFor={switchId}>
              <strong>Smart Offline</strong>
              <small>Keep the next episodes on this PC</small>
            </label>
            <input
              id={switchId}
              type="checkbox"
              className="switch sm"
              checked={on}
              onChange={(e) => (e.target.checked ? void arm() : clearSmartOfflineRule(canonicalKey))}
            />
          </div>

          <div className={`dl-prefs-sec ${on ? "" : "smart-off-idle"}`}>
            <span className="dl-prefs-lbl">Episodes ahead</span>
            <div className="dl-prefs-chips" role="group" aria-label="Episodes to keep ahead">
              {KEEP_NEXT_OPTIONS.map((n) => (
                <button
                  key={n}
                  type="button"
                  className={`chip ${on && keepNext === n ? "on" : ""}`}
                  aria-pressed={on && keepNext === n}
                  onClick={() => void arm({ keepNext: n })}
                >
                  {n}
                </button>
              ))}
            </div>
          </div>

          <div className={`dl-prefs-sec ${on ? "" : "smart-off-idle"}`}>
            <span className="dl-prefs-lbl">Delete watched episodes</span>
            <div className="dl-prefs-chips" role="group" aria-label="Delete watched episodes">
              {CLEANUP_OPTIONS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`chip ${on && cleanup === c.id ? "on" : ""}`}
                  aria-pressed={on && cleanup === c.id}
                  title={c.hint}
                  onClick={() => void arm({ cleanup: c.id })}
                >
                  {c.label}
                </button>
              ))}
            </div>
          </div>

          <p className="smart-off-note" role="status">
            {statusLine(status, on)}
            {on && cleanup !== "never" ? " Only episodes it downloaded are ever deleted." : ""}
          </p>
        </div>
      )}
    </div>
  );
}
