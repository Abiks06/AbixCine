import { useEffect, useId, useRef, useState } from "react";
import {
  KEEP_NEXT_OPTIONS,
  clearSmartOfflineRule,
  setSmartOfflineRule,
  smartOfflineDefaults,
  useSmartOfflineRule,
  useSmartOfflineStatus,
  type CleanupPolicy,
  type SmartOfflineStatus,
} from "../lib/smartOffline";
import { ensureDownloadFolder } from "../lib/downloads";
import { usePopoverAlign } from "../lib/popoverAlign";
import { Icon } from "./Icon";

export const CLEANUP_OPTIONS: { id: CleanupPolicy; label: string; hint: string }[] = [
  { id: "watched", label: "After watching", hint: "Delete an episode it downloaded a couple of hours after you finish it" },
  { id: "day", label: "A day later", hint: "Delete watched episodes it downloaded after 24 hours" },
  { id: "never", label: "Never", hint: "Keep everything it downloads" },
];

export function smartOfflineStatusLine(s: SmartOfflineStatus | undefined, on: boolean, cleanup?: CleanupPolicy): string {
  if (!on) return "Downloads the next episodes as you watch, using your download quality and format.";
  if (!s) return "Checking what's next…";
  switch (s.state) {
    case "ok":
      if (s.kept === 0) return "You're caught up. New episodes download when they air.";
      return s.queued > 0 ? `Queued ${s.queued} episode${s.queued === 1 ? "" : "s"}.` : "The next episodes are downloaded or on their way.";
    case "lowDisk": {
      const free = `${(s.freeBytes / 1024 ** 3).toFixed(1)} GB free`;
      return s.queued > 0
        ? `Queued ${s.queued}; the rest wait so 5 GB stays free on the drive (${free}).`
        : `Paused: less than 5 GB would be left on the drive (${free}).`;
    }
    case "overCap":
      return s.queued > 0
        ? `Queued ${s.queued}; the rest wait for room under your ${s.maxGb} GB limit.`
        : cleanup === "never"
          ? `Waiting for room under your ${s.maxGb} GB limit.`
          : `Waiting for room under your ${s.maxGb} GB limit. Watched episodes free it up.`;
    case "offline":
      return "Waiting for a connection.";
    case "error":
      if (s.message === "noFolder") return "Choose a downloads folder to start.";
      if (s.message === "notReady") return "Waiting for the downloads folder to load.";
      if (s.message === "noSpaceInfo") return "Couldn't read the free space on the downloads drive. It will try again within the hour.";
      if (s.message === "noEpisodes") return "Couldn't load this season's episodes. It will try again within the hour.";
      return "Couldn't check this show. It will try again within the hour.";
  }
}

/** Per-show "Keep next N episodes downloaded" control, beside the season download button. */
export function SmartOfflinePill({
  canonicalKey,
  mediaKey,
  title,
  align = "right",
  label = "Auto",
}: {
  canonicalKey: string;
  mediaKey: string;
  title: string;
  align?: "left" | "right";
  /** What it says while it is off. */
  label?: string;
}) {
  const rule = useSmartOfflineRule(canonicalKey);
  const status = useSmartOfflineStatus(canonicalKey);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  const switchRef = useRef<HTMLInputElement>(null);
  const side = usePopoverAlign(open, wrapRef, align);
  const switchId = useId();
  const on = Boolean(rule);
  const defaults = smartOfflineDefaults();
  const keepNext = rule?.keepNext ?? defaults.keepNext;
  const cleanup = rule?.cleanup ?? defaults.cleanup;
  const show = { canonicalKey, mediaKey, title };
  // Turning it on is the moment to ask for a downloads folder, never from the background. Each
  // arm or disarm bumps `intent`: a choice made while the folder dialog was open (turning it off,
  // another chip) or leaving the page wins over the arm still waiting on it.
  const intent = useRef(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      intent.current++;
    };
  }, []);
  const arm = async (patch?: Parameters<typeof setSmartOfflineRule>[1]) => {
    const mine = ++intent.current;
    if (!rule && !(await ensureDownloadFolder())) return;
    if (!alive.current || intent.current !== mine) return;
    setSmartOfflineRule(show, patch);
  };
  const disarm = () => {
    intent.current++;
    clearSmartOfflineRule(canonicalKey);
  };

  // Keyboard: focus moves into the popover on open and back to the pill on Escape.
  useEffect(() => {
    if (open) switchRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      pillRef.current?.focus();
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
        ref={pillRef}
        className={`dl-prefs-pill ${open ? "on" : ""} ${on ? "armed" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={on ? `Keeping the next ${keepNext} episodes downloaded` : "Keep the next episodes downloaded automatically"}
        onClick={() => setOpen((x) => !x)}
      >
        <Icon name="refresh" size={12} />
        <span className="dl-prefs-val">{on ? <b>Keep next {keepNext}</b> : <b>{label}</b>}</span>
      </button>

      {open && (
        <div className={`dl-prefs-pop align-${side}`} role="dialog" aria-label="Smart Offline">
          <div className="smart-off-head">
            <label htmlFor={switchId}>
              <strong>Smart Offline</strong>
              <small>Keep the next episodes on this PC</small>
            </label>
            <input
              id={switchId}
              ref={switchRef}
              type="checkbox"
              className="switch sm"
              checked={on}
              onChange={(e) => (e.target.checked ? void arm() : disarm())}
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
            {smartOfflineStatusLine(status, on, cleanup)}
            {on && cleanup !== "never" ? " Only episodes it downloaded are ever deleted." : ""}
          </p>
        </div>
      )}
    </div>
  );
}
