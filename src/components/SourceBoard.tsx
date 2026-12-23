import { isTauri } from "@tauri-apps/api/core";
import type { KeyboardEvent } from "react";
import { isDownloadableCandidate } from "../lib/downloadRank";
import { isKnownOffline } from "../lib/connectivity";
import {
  findDownloadedEntries,
  findDownloadJob,
  pauseDownload,
  resumeDownload,
  useDownloads,
} from "../lib/downloads";
import { isBelowHd } from "../sources/hd";
import { fmtRuntime } from "../sources/identity";
import { candKey, candLine } from "../sources/registry";
import type { Lane, SessionSnapshot } from "../sources/session";
import type { StreamCandidate } from "../sources/types";
import { Icon } from "./Icon";

/**
 * The one server list. The title page, the loading screen and the player all render a source
 * session through this, so a server looks and behaves the same wherever you meet it.
 */

export type RowState = "playing" | "ready" | "checking" | "waiting" | "failed" | "searching";

export interface BoardRow {
  id: string;
  name: string;
  state: RowState;
  /** Missing for a provider that is still searching or never answered. */
  c?: StreamCandidate;
  note: string;
  /** Plays, but probably isn't this title (far off the catalog runtime). Never picked automatically. */
  suspect?: boolean;
}

const fmtMs = (ms?: number) => (ms == null || ms <= 0 ? null : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`);

/** How this stream reaches the screen, in two words or fewer. */
export function viaLabel(c: StreamCandidate) {
  if (c.providerId === "downloads") return "Offline";
  if (c.providerId === "local") return "This PC";
  if (c.providerId === "jellyfin") return "Jellyfin";
  if (c.providerId === "manual") return "Link";
  if (/^magnet:/i.test(c.url)) return "Torrent";
  if (c.kind === "embed") return c.probe?.ok ? "Web player" : "Online";
  return c.via === "sniffed" ? "Ad-free" : "Direct";
}

export const qualityLabel = (c: StreamCandidate) => {
  const q = c.probe?.quality ?? c.quality;
  return q ? (q >= 2160 ? "4K" : `${q}p`) : null;
};

export const audioLabel = (c: StreamCandidate) =>
  c.audio === "dub" ? "DUB" : c.audio === "sub" ? "SUB" : c.audio === "dual" ? "DUAL" : c.audio === "unknown" ? "JP?" : null;

/** Plays, but its length is far off the catalog runtime: probably another title, or a trailer. */
export const isSuspect = (c: StreamCandidate) => !!c.probe?.ok && c.identity?.status === "mismatch";

/** What a search-based server found: “The Odyssey” (2026). */
export const foundLabel = (c: StreamCandidate) =>
  c.matched?.title ? `“${c.matched.title}”${c.matched.year ? ` (${c.matched.year})` : ""}` : null;

/** "Might be a different title · runs 1 h 32 min, should be 2 h 30 min". */
export function suspectNote(c: StreamCandidate) {
  const id = c.identity;
  const runs = fmtRuntime(id?.durationSec);
  const should = fmtRuntime(id?.expectedSec);
  const detail = runs && should ? `runs ${runs}, should be ${should}` : id?.off === "short" ? "much too short" : "much too long";
  return `Might be a different title · ${detail}`;
}

/** Why a provider that returned nothing is listed as unavailable, in words. */
function laneNote(lane: Lane, offline = isKnownOffline()) {
  // Every lookup fails when the viewer's connection is down: say that, not that the server is.
  if (offline) return "You're offline";
  if (lane.status === "timeout") return "Didn't answer in time";
  const e = lane.error ?? "";
  if (/^Your Debrid /.test(e)) return e;
  if (/circuit open|cooling down/i.test(e)) return "Resting after recent errors";
  if (/enc-dec\.app unavailable/i.test(e)) return "Its decoding service is down";
  if (/\b(?:401|403)\b/.test(e)) return "Refused the request";
  if (/\btime(?:d)? ?out\b/i.test(e)) return "Didn't answer in time";
  return "Couldn't be reached";
}

/** 0-3 bars from how quickly the stream answered. An unmeasured stream gets two, not a full house it didn't earn. */
const bars = (c: StreamCandidate) => {
  const ms = c.probe?.latencyMs;
  if (!c.probe?.ok) return 0;
  if (ms == null || ms <= 0) return 2;
  return ms < 1500 ? 3 : ms < 5000 ? 2 : 1;
};

export function boardRows(snap: SessionSnapshot, playingKey?: string): BoardRow[] {
  const rows: BoardRow[] = [];
  const listed = new Set<string>();
  // A provider with several streams (files in a folder, an addon's results) names each one.
  const perProvider = new Map<string, number>();
  const pickKey = snap.pick ? candKey(snap.pick) : undefined;
  // SD is only worth showing when it is all there is (or what is playing).
  const hasHd = snap.candidates.some((c) => c.probe?.ok && !isBelowHd(c) && !isSuspect(c));
  const shown = snap.candidates.filter((c) => !hasHd || !isBelowHd(c) || candKey(c) === playingKey || candKey(c) === pickKey);
  if (hasHd) for (const c of snap.candidates) listed.add(c.providerId);
  for (const c of shown) perProvider.set(c.providerId, (perProvider.get(c.providerId) ?? 0) + 1);

  for (const c of shown) {
    const key = candKey(c);
    listed.add(c.providerId);
    const checking = snap.checking.has(key);
    const state: RowState = key === playingKey && c.probe?.ok ? "playing" : c.probe?.ok ? "ready" : checking ? "checking" : !c.probe ? "waiting" : "failed";
    const many = (perProvider.get(c.providerId) ?? 0) > 1 && c.label && c.label !== c.providerName;
    const suspect = isSuspect(c);
    const why = c.why?.filter((w) => w !== "might be a different title");
    let note =
      state === "playing"
        ? ["Playing now", fmtMs(c.probe?.latencyMs)].filter(Boolean).join(" · ")
        : state === "ready"
          ? suspect
            ? suspectNote(c)
            : snap.verifying?.has(key)
              ? "Checking it's the right title…"
              : c.identity?.status === "match"
                ? ["Right title (runtime checks out)", fmtMs(c.probe?.latencyMs)].filter(Boolean).join(" · ")
                : why?.length
                  ? why.slice(0, 2).join(" · ")
                  : (fmtMs(c.probe?.latencyMs) ?? "ready")
          : state === "checking"
            ? c.kind === "embed"
              ? "Capturing the stream…"
              : "Checking…"
            : state === "waiting"
              ? "On standby"
              : candLine(c);
    // A server that found the title by searching its catalog by name says what it found.
    const found = foundLabel(c);
    if (found && suspect) note = `${note} · found ${found}`;
    else if (found && state !== "checking") note = `${found} · ${note}`;
    rows.push({ id: key, name: many ? c.label : c.providerName, state, c, note, ...(suspect ? { suspect } : {}) });
  }
  for (const lane of snap.lanes) {
    if (listed.has(lane.providerId)) continue;
    if (lane.status === "searching") rows.push({ id: `lane:${lane.providerId}`, name: lane.name, state: "searching", note: "Looking…" });
    else if (lane.status === "timeout" || lane.status === "error")
      rows.push({ id: `lane:${lane.providerId}`, name: lane.name, state: "failed", note: laneNote(lane) });
  }
  return rows;
}

/**
 * Within a group, the rows most likely to be the right title come first: files on this PC, then
 * streams whose runtime was checked against the catalog, then unchecked ones, suspects last. The
 * order the providers answered in says nothing about which one is right.
 */
function trustRank(r: BoardRow): number {
  const c = r.c;
  if (!c) return 3;
  if (c.providerId === "downloads" || c.providerId === "local") return 0;
  if (r.suspect) return 4;
  if (c.identity?.status === "match") return 1;
  return 2;
}

const isSdRow = (r: BoardRow) => r.state === "ready" && !!r.c && isBelowHd(r.c);

const GROUPS: [RowState[], string][] = [
  [["playing", "ready"], "Ready"],
  [["checking", "searching"], "Checking"],
  [["waiting"], "On standby"],
  [["failed"], "Unavailable"],
];

interface Props {
  snap: SessionSnapshot;
  /** candKey of the stream on screen, in the player. */
  playingKey?: string;
  /** A row the parent is acting on (verifying before play, or connecting to). */
  busyKey?: string | null;
  /** What that row is doing. */
  busyNote?: string;
  onPick: (c: StreamCandidate) => void;
  /** Trigger download from a downloadable server row (renders sibling action button). */
  onDownload?: (c: StreamCandidate) => void;
  /** Show at most this many rows, ready ones first. */
  limit?: number;
  /** Group headings (off for the compact title-page card). */
  grouped?: boolean;
  /** Rows the parent already derived from this snapshot, so they aren't built twice per render. */
  rows?: BoardRow[];
}

/** Arrow keys, Home and End move between the servers that can be picked. */
function moveFocus(e: KeyboardEvent<HTMLDivElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button.sb-row:not(:disabled)")];
  if (!rows.length) return;
  const at = rows.indexOf(document.activeElement as HTMLButtonElement);
  const last = rows.length - 1;
  const next =
    e.key === "Home" ? 0 : e.key === "End" ? last : e.key === "ArrowDown" ? (at < 0 ? 0 : Math.min(last, at + 1)) : at < 0 ? last : Math.max(0, at - 1);
  e.preventDefault();
  rows[next].focus();
}

export function SourceBoard({ snap, playingKey, busyKey, busyNote = "Checking…", onPick, onDownload, limit, grouped = true, rows: given }: Props) {
  const { jobs, items } = useDownloads();
  const desktop = isTauri();
  const savedItems = findDownloadedEntries(snap.req, items);
  const all = given ?? boardRows(snap, playingKey);
  const pickKey = snap.pick ? candKey(snap.pick) : undefined;
  const order: RowState[] = ["playing", "ready", "checking", "searching", "waiting", "failed"];
  const sorted = [...all].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || trustRank(a) - trustRank(b));
  const rows = limit ? sorted.slice(0, limit) : sorted;

  const row = (r: BoardRow, i: number) => {
    const c = r.c;
    const busy = r.state === "checking" || r.state === "searching" || (!!busyKey && busyKey === r.id);
    const q = c && (r.state === "ready" || r.state === "playing") ? qualityLabel(c) : null;
    const audio = c ? audioLabel(c) : null;
    const via = c && (r.state === "ready" || r.state === "playing") ? viaLabel(c) : null;
    const downloadable = Boolean(onDownload && desktop && c && isDownloadableCandidate(c));
    const dlJob = downloadable && c ? findDownloadJob(snap.req, c, jobs) : undefined;
    const dlBusy =
      dlJob && (dlJob.status === "queued" || dlJob.status === "downloading" || dlJob.status === "remuxing");
    const dlPaused = dlJob?.status === "paused";
    const dlFailed = dlJob?.status === "failed";
    const dlSaved = Boolean(c && savedItems.some((it) => it.providerId === c.providerId));

    const title =
      !c
        ? r.note
        : r.state === "playing"
          ? r.suspect
            ? `Playing now. ${r.note}`
            : "Playing now"
          : r.suspect
            ? `${r.note}. Probably another title or a trailer: play it anyway?`
            : r.state === "ready"
              ? `Play from ${r.name}`
              : r.state === "failed"
                ? `Try ${r.name} again`
                : `Check ${r.name} and play`;

    const playBtn = (
      <button
        key={downloadable ? undefined : r.id}
        type="button"
        className={`sb-row ${r.state}${r.suspect ? " suspect" : ""} ${c && candKey(c) === pickKey ? "pick" : ""}`}
        disabled={!c || busy || r.state === "playing"}
        onClick={() => c && onPick(c)}
        style={{ ["--i" as string]: Math.min(i, 14) }}
        title={title}
      >
        <span className={`sb-sig b${c ? bars(c) : 0}`} aria-hidden><i /><i /><i /></span>
        <span className="sb-main">
          <span className="sb-name">
            <span className="sb-name-tx">{r.name}</span>
            {c && candKey(c) === pickKey && r.state !== "playing" && <em className="sb-auto">AUTO</em>}
          </span>
          <span className={`sb-note${r.suspect ? " warn" : ""}`}>{busyKey === r.id ? busyNote : r.note}</span>
        </span>
        <span className="sb-tags">
          {q && <b>{q}</b>}
          {audio && <b className={audio === "JP?" ? "warn" : ""} title={audio === "JP?" ? "This server can't switch audio" : undefined}>{audio}</b>}
          {r.suspect ? (
            <b className="warn">Other title?</b>
          ) : (
            via && <b className={`via ${via === "Offline" ? "offline" : ""}`}>{via}</b>
          )}
        </span>
        <span className="sb-act">
          {busy ? (
            <span className="mini-spin" />
          ) : r.state === "playing" ? (
            <span className="eq" aria-label="Playing"><i /><i /><i /><i /></span>
          ) : !c ? null : r.state === "failed" ? (
            <Icon name="refresh" size={13} />
          ) : (
            <Icon name="play" size={12} />
          )}
        </span>
      </button>
    );

    if (!downloadable || !c || !onDownload) return playBtn;

    const dlLabel = dlBusy
      ? dlJob.status === "remuxing"
        ? "Saving…"
        : `Pause download (${Math.round(dlJob.percent)}%)`
      : dlPaused
        ? `Resume download (${Math.round(dlJob.percent)}%)`
        : dlFailed
          ? `Retry download from ${r.name}`
          : dlSaved
            ? `Saved from ${r.name} (click to download again)`
            : `Download from ${r.name}`;

    return (
      <div className="sb-item" key={r.id}>
        {playBtn}
        <button
          type="button"
          className={`sb-dl ${dlBusy ? "busy" : ""} ${dlPaused ? "paused" : ""} ${dlSaved && !dlBusy && !dlPaused ? "saved" : ""}`}
          title={dlLabel}
          aria-label={dlLabel}
          disabled={dlJob?.status === "remuxing"}
          onClick={() => {
            if (dlBusy && dlJob) {
              void pauseDownload(dlJob.id);
            } else if ((dlPaused || dlFailed) && dlJob) {
              void resumeDownload(dlJob.id);
            } else {
              onDownload(c);
            }
          }}
        >
          {dlBusy ? (
            <span className="sb-dl-pct">{dlJob.status === "remuxing" ? "…" : `${Math.round(dlJob.percent)}%`}</span>
          ) : dlPaused ? (
            <Icon name="play" size={12} />
          ) : dlSaved ? (
            <Icon name="check" size={13} />
          ) : (
            <Icon name="download" size={13} />
          )}
        </button>
      </div>
    );
  };

  if (!grouped) return <div className="sb" role="group" aria-label="Servers" onKeyDown={moveFocus}>{rows.map(row)}</div>;
  let n = 0;
  const group = (label: string, mine: BoardRow[]) =>
    mine.length > 0 && (
      <div className="sb-group" key={label}>
        <div className="sb-h">{label}<span>{mine.length}</span></div>
        {mine.map((r) => row(r, n++))}
      </div>
    );
  return (
    <div className="sb" role="group" aria-label="Servers" onKeyDown={moveFocus}>
      {GROUPS.map(([states, label], i) => [
        group(label, rows.filter((r) => states.includes(r.state) && !isSdRow(r))),
        i === 0 && group(snap.busy ? "Standard definition (still looking for HD)" : "Standard definition only (no HD found)", rows.filter(isSdRow)),
      ])}
    </div>
  );
}
