import { isTauri } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { useBatchDownloads } from "../lib/batchDownload";
import { useDownloadTopbarSummary } from "../lib/downloads";
import { DownloadsGlance } from "../library/DownloadsGlance";
import { Icon } from "./Icon";

/**
 * Compact topbar Downloads indicator & live transfer queue popover.
 * Hidden until the user has at least one active, queued, paused, or saved download.
 */
export function DownloadsPopover({
  open: controlledOpen,
  onOpenChange,
}: {
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
} = {}) {
  const desktop = isTauri();
  const summary = useDownloadTopbarSummary();
  const batch = useBatchDownloads();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const setOpen = (next: boolean | ((cur: boolean) => boolean)) => {
    const val = typeof next === "function" ? next(open) : next;
    if (controlledOpen === undefined) setInternalOpen(val);
    onOpenChange?.(val);
  };

  // A page change (palette, keyboard, back) closes the queue; it otherwise floated over the next page.
  const { pathname } = useLocation();
  const lastPath = useRef(pathname);
  useEffect(() => {
    if (lastPath.current === pathname) return;
    lastPath.current = pathname;
    if (open) setOpen(false);
  }, [pathname]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!desktop) return null;

  const visibleCount = summary.active + summary.awaiting + summary.paused + summary.failed;
  if (visibleCount === 0 && !batch.active && summary.savedCount === 0) return null;

  const ringCirc = 2 * Math.PI * 6;
  const ringOffset = ringCirc * (1 - Math.min(1, Math.max(0.04, summary.avgPct / 100)));

  return (
    <div className="dlq-wrap">
      <button
        type="button"
        className={`topbar-dl ${summary.active > 0 || batch.active ? "active" : ""} ${summary.awaiting > 0 && summary.active === 0 ? "has-awaiting" : ""} ${summary.failed > 0 && summary.active === 0 ? "has-failed" : ""} ${open ? "on" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Downloads queue"
        title={
          summary.active > 0
            ? `${summary.active} downloading · ${summary.avgPct}%${summary.speedText ? ` (${summary.speedText})` : ""}`
            : batch.active
              ? `Finding servers for ${batch.title ?? "season"}`
              : summary.awaiting > 0
                ? `${summary.awaiting} download${summary.awaiting === 1 ? "" : "s"} waiting for your answer`
                : summary.failed > 0
                  ? `${summary.failed} download${summary.failed === 1 ? "" : "s"} need attention`
                  : `${summary.savedCount} saved offline`
        }
        onClick={() => setOpen((o) => !o)}
      >
        {summary.active > 0 || batch.active ? (
          <>
            <svg className="dl-ring" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
              <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.6" opacity="0.22" />
              <circle
                cx="8"
                cy="8"
                r="6"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeDasharray={ringCirc}
                strokeDashoffset={batch.active && summary.active === 0 ? ringCirc * 0.65 : ringOffset}
                transform="rotate(-90 8 8)"
              />
            </svg>
            <span className="dl-pct">
              {summary.active > 0 ? `${summary.avgPct}%` : `${batch.queued}/${batch.total}`}
            </span>
            {summary.speedText && <span className="dl-spd">{summary.speedText}</span>}
          </>
        ) : summary.awaiting > 0 ? (
          <>
            <Icon name="info" size={13} />
            <span className="dl-pct">
              {summary.awaiting} {summary.awaiting === 1 ? "choice" : "choices"}
            </span>
          </>
        ) : summary.failed > 0 ? (
          <>
            <Icon name="info" size={13} />
            <span className="dl-pct">{summary.failed} failed</span>
          </>
        ) : summary.paused > 0 ? (
          <>
            <Icon name="pause" size={13} />
            <span className="dl-pct">{summary.paused}</span>
          </>
        ) : (
          <>
            <Icon name="download" size={14} />
            <span className="dl-pct">{summary.savedCount}</span>
          </>
        )}
      </button>

      {open && <DownloadsGlance onClose={() => setOpen(false)} />}
    </div>
  );
}
