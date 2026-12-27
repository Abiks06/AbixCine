import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { Icon } from "../components/Icon";
import { useSettings } from "../lib/settings";
import { candKey } from "../sources/registry";
import { sessionOf, type SessionSnapshot } from "../sources/session";
import type { StreamCandidate } from "../sources/types";
import { DownloadButton } from "./DownloadButton";
import { byId, serverView, settle, type Group, type Layout, type ServerEntry } from "./model";
import { nameList } from "./words";

/**
 * The one server picker: the title page, the loading screen and the player all show a session
 * through this. The server AbixCine would use is large and says why; the other working ones are a
 * plain list under it; what isn't checked and what isn't available are folded away with a count.
 */

interface Props {
  snap: SessionSnapshot;
  /** candKey of the stream on screen, in the player. */
  playingKey?: string;
  /** The stream the parent is checking or connecting to, and which of the two. */
  busyKey?: string | null;
  busyNote?: string;
  onPick: (c: StreamCandidate) => void;
  /** Save a stream to this PC (desktop only; left out where a download makes no sense). */
  onDownload?: (c: StreamCandidate) => void;
  /** Check every server that was found but not looked at yet. */
  onCheckAll?: () => void;
  onStop?: () => void;
  /** Throw the results away and look again. */
  onLookAgain?: () => void;
  /** Show at most this many of the other working servers until asked for more. */
  limit?: number;
}

/** Arrow keys, Home and End move between everything that can be pressed for a server. */
function moveFocus(e: KeyboardEvent<HTMLElement>) {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const stops = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-stop]")];
  if (!stops.length) return;
  const row = (document.activeElement as HTMLElement | null)?.closest("[data-row]")?.querySelector<HTMLButtonElement>("button[data-stop]");
  const at = stops.indexOf(row ?? (document.activeElement as HTMLButtonElement));
  const last = stops.length - 1;
  const to = e.key === "Home" ? 0 : e.key === "End" ? last : e.key === "ArrowDown" ? Math.min(last, at + 1) : at < 0 ? last : Math.max(0, at - 1);
  e.preventDefault();
  stops[to].focus();
}

/** What changes several times a second is read out once it has stood still for a moment. */
function useCalm(text: string, ms = 1200) {
  const [calm, setCalm] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setCalm(text), ms);
    return () => clearTimeout(t);
  }, [text, ms]);
  return calm;
}

/** Keeps the keyboard where it was when the row it was on becomes another element (a server moving to the top). */
function useKeepFocus() {
  const root = useRef<HTMLElement>(null);
  const last = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (last.current && document.activeElement === document.body)
      [...(root.current?.querySelectorAll<HTMLElement>("[data-stop]") ?? [])].find((b) => b.dataset.stop === last.current)?.focus({ preventScroll: true });
  });
  const onFocus = (e: FocusEvent) => {
    last.current = (e.target as HTMLElement).dataset.stop ?? null;
  };
  const onBlur = (e: FocusEvent) => {
    const from = e.target;
    // Left on purpose, not because the row was replaced.
    queueMicrotask(() => {
      if (from.isConnected && !root.current?.contains(document.activeElement)) last.current = null;
    });
  };
  return { root, onFocus, onBlur };
}

export function ServerPicker({ snap, playingKey, busyKey, busyNote = "Checking…", onPick, onDownload, onCheckAll, onStop, onLookAgain, limit }: Props) {
  const settings = useSettings();
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());
  const view = useMemo(
    () => serverView(snap, { playingKey, wanted: settings.preferredQuality, subtitles: settings.subtitlePref?.lang, asked }),
    [snap, playingKey, settings.preferredQuality, settings.subtitlePref?.lang, asked],
  );
  // With nothing to play, what went wrong is the news: it opens by itself, until the viewer says otherwise.
  // Offline it is the same for all of them, and said once above.
  const nothing = !view.recommended && !view.others.length && !view.busy;
  const [folds, setFolds] = useState<Partial<Record<Group, boolean>>>({});
  const isOpen = (g: Group) => folds[g] ?? (nothing && !snap.offline && (g === "pending" ? view.pending.length > 0 : !view.pending.length));
  const openPending = isOpen("pending");
  const openUnavailable = isOpen("unavailable");
  const [all, setAll] = useState(false);

  const entries = useMemo(() => byId(view), [view]);
  const busyId = busyKey ? [...entries.values()].find((e) => (e.c && candKey(e.c) === busyKey) || e.versions.some((v) => v.key === busyKey))?.id : undefined;
  const placed = useRef<Layout | null>(null);
  const layout = useMemo(() => {
    const open = new Set<Group>(["others"]);
    if (openPending) open.add("pending");
    if (openUnavailable) open.add("unavailable");
    return settle(placed.current, view, open, busyId);
  }, [view, openPending, openUnavailable, busyId]);
  useLayoutEffect(() => {
    placed.current = layout;
  }, [layout]);

  const keep = useKeepFocus();
  const spoken = useCalm(view.summary);

  const ask = useCallback(
    (providerId: string) => {
      setAsked((s) => new Set(s).add(providerId));
      sessionOf(snap)?.retry(providerId);
    },
    [snap],
  );

  const rowsOf = (ids: string[]) => ids.flatMap((id) => entries.get(id) ?? []);
  const row = (e: ServerEntry) => (
    <Row key={e.id} e={e} req={snap.req} busy={busyId === e.id} busyKey={busyKey} busyNote={busyNote} onPick={onPick} onAsk={ask} onDownload={onDownload} />
  );
  const others = rowsOf(layout.others);
  const shown = limit && !all ? others.slice(0, limit) : others;
  const pending = rowsOf(layout.pending);
  const unavailable = rowsOf(layout.unavailable);
  const checking = snap.busy && snap.checking.size > 0;
  const top = view.recommended;

  return (
    <section className="sv" ref={keep.root} aria-label="Servers" onKeyDown={moveFocus} onFocus={keep.onFocus} onBlur={keep.onBlur}>
      <p className="sr-only" role="status">{spoken}</p>
      {top && (
        <Top e={top} req={snap.req} busy={!!busyKey && !!top.c && candKey(top.c) === busyKey} busyKey={busyKey} busyNote={busyNote} onPick={onPick} onDownload={onDownload} />
      )}
      <p className="sv-status" aria-hidden>
        {view.busy && <span className="mini-spin" />}
        <span>{view.summary}</span>
      </p>

      {shown.length > 0 && (
        <div className="sv-list" role="group" aria-label={top ? "Other working servers" : "Working servers"}>
          {shown.map(row)}
        </div>
      )}
      {!!limit && others.length > limit && (
        <button type="button" className="sv-link" data-stop="more" onClick={() => setAll((x) => !x)}>
          {all ? "Show fewer" : `Show ${others.length - limit} more`}
        </button>
      )}

      {pending.length > 0 && (
        <Fold
          label={`${pending.length} not checked yet`}
          open={openPending}
          toggle={() => setFolds((f) => ({ ...f, pending: !openPending }))}
          id="pending"
          action={
            checking && onStop ? (
              <button type="button" className="sv-link" onClick={onStop}>Stop checking</button>
            ) : onCheckAll && !checking ? (
              <button type="button" className="sv-link" onClick={onCheckAll}>Check them all</button>
            ) : null
          }
        >
          {pending.map(row)}
        </Fold>
      )}

      {(unavailable.length > 0 || view.missing.length > 0) && (
        <Fold
          label={unavailable.length ? `${unavailable.length} not available` : `${view.missing.length} without this`}
          open={openUnavailable}
          toggle={() => setFolds((f) => ({ ...f, unavailable: !openUnavailable }))}
          id="unavailable"
        >
          {unavailable.map(row)}
          {view.missing.length > 0 && <p className="sv-missing">{nameList(view.missing, 6)} {view.missing.length === 1 ? "doesn't" : "don't"} have this.</p>}
        </Fold>
      )}

      {(view.notAsked.length > 0 || onLookAgain) && (
        <div className="sv-foot">
          {view.notAsked.length > 0 && (
            <button type="button" className="sv-link" data-stop="others" title="What is playing or chosen stays as it is" onClick={() => sessionOf(snap)?.askOthers()}>
              Ask {view.notAsked.length} more {view.notAsked.length === 1 ? "server" : "servers"}
            </button>
          )}
          {onLookAgain && (
            <button type="button" className="sv-link" data-stop="again" title="Forget these results and ask every server again" onClick={onLookAgain}>
              Look again
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function Fold({ id, label, open, toggle, action, children }: { id: string; label: string; open: boolean; toggle: () => void; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="sv-fold">
      <div className="sv-fold-head">
        <button type="button" data-stop={id} aria-expanded={open} onClick={toggle}>
          <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden>
            <path d="M4.5 2.5 8 6l-3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {label}
        </button>
        {action}
      </div>
      {open && <div className="sv-list" role="group" aria-label={label}>{children}</div>}
    </div>
  );
}

interface RowProps {
  e: ServerEntry;
  req: SessionSnapshot["req"];
  /** The parent is acting on this one. */
  busy: boolean;
  busyKey?: string | null;
  busyNote: string;
  onPick: (c: StreamCandidate) => void;
  onAsk?: (providerId: string) => void;
  onDownload?: (c: StreamCandidate) => void;
}

/** What pressing a server does, said for a screen reader and in the tooltip. */
function deed(e: ServerEntry): string {
  if (e.state === "playing") return "Playing now";
  if (e.state === "failed") return `Try ${e.name} again`;
  if (e.suspect) return `Play from ${e.name} anyway`;
  return e.state === "ready" ? `Play from ${e.name}` : `Check ${e.name} and play`;
}

/** The server in use, or the one that will be: what it is, why this one, and a press plays it. */
function Top({ e, req, busy, busyKey, busyNote, onPick, onDownload }: RowProps & { e: ServerEntry & { kind: string; reason: string } }) {
  const playing = e.state === "playing";
  const still = playing || busy;
  return (
    <div className="sv-top" data-row data-suspect={e.suspect || undefined}>
      <div className="sv-line">
        <button type="button" className="sv-main" data-stop={e.id} aria-disabled={still || undefined} title={deed(e)} onClick={() => !still && e.c && onPick(e.c)}>
          <span className="sv-text">
            <span className="sv-kicker">{playing ? "Playing now" : e.kind === "choice" ? "Your server for this show" : "Recommended"}</span>
            <span className="sv-name">{e.name}</span>
            <span className={e.suspect ? "sv-note" : "sv-facts"}>{busy ? busyNote : e.reason}</span>
            {e.facts.length > 0 && <span className="sv-facts">{topFacts(e)}</span>}
          </span>
          <span className="sv-do" aria-hidden>
            {busy ? <span className="mini-spin" /> : playing ? <span className="eq"><i /><i /><i /><i /></span> : <Icon name="play" size={18} />}
          </span>
          <span className="sr-only">. {deed(e)}</span>
        </button>
        {onDownload && e.c && <DownloadButton req={req} c={e.c} name={e.name} onDownload={onDownload} />}
      </div>
      <More e={e} req={req} busyKey={busyKey} onPick={onPick} onDownload={onDownload} />
    </div>
  );
}

/** What its reason hasn't said already. */
const topFacts = (e: ServerEntry & { reason: string }) => lineOf(e.facts.filter((f) => !e.reason.toLowerCase().includes(f.toLowerCase())));

/** Facts in one line, which starts with a capital. */
function lineOf(facts: string[]) {
  const line = facts.join(" · ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}

function Row({ e, req, busy, busyKey, busyNote, onPick, onAsk, onDownload }: RowProps) {
  const working = busy || e.state === "checking";
  const failed = e.state === "failed";
  const still = working || e.state === "playing";
  const press = () => {
    if (still) return;
    if (e.c) onPick(e.c);
    else if (e.ask) onAsk?.(e.ask);
  };
  const facts = failed ? "" : lineOf(e.facts);
  return (
    <div className="sv-row" data-row data-state={busy ? "checking" : e.state}>
      <div className="sv-line">
        <button type="button" className="sv-main" data-stop={e.id} aria-disabled={still || undefined} title={deed(e)} onClick={press}>
          <span className="sv-text">
            <span className="sv-name">{e.name}</span>
            {working ? <span className="sv-facts">{busy ? busyNote : e.ask ? "Asking again…" : "Checking…"}</span> : facts ? <span className="sv-facts">{facts}</span> : null}
            {!working && e.note && <span className={failed ? "sv-facts" : "sv-note"}>{e.note}</span>}
            {!working && e.also.length > 0 && <span className="sv-facts">Same stream as {nameList(e.also)}</span>}
          </span>
          {e.quality && !failed && <span className="sv-size">{e.quality}</span>}
          {failed && !working && <span className="sv-again">Try again</span>}
          {(working || !failed) && <span className="sv-do" aria-hidden>{working ? <span className="mini-spin" /> : <Icon name="play" size={14} />}</span>}
          <span className="sr-only">. {deed(e)}</span>
        </button>
        {onDownload && e.c && !failed && <DownloadButton req={req} c={e.c} name={e.name} onDownload={onDownload} />}
      </div>
      <More e={e} req={req} busyKey={busyKey} onPick={onPick} onDownload={onDownload} />
    </div>
  );
}

/** The other sizes and languages one server has. */
function More({ e, req, busyKey, onPick, onDownload }: Pick<RowProps, "e" | "req" | "busyKey" | "onPick" | "onDownload">) {
  const [open, setOpen] = useState(false);
  const rest = e.versions.filter((v) => !e.c || v.key !== candKey(e.c));
  if (!rest.length || e.state === "failed") return null;
  return (
    <div className="sv-more">
      <button type="button" className="sv-link" aria-expanded={open} onClick={() => setOpen((x) => !x)}>
        {open ? "Hide the others" : rest.length <= 2 ? `Also ${rest.map((v) => v.label).join(" and ")}` : `${rest.length} other versions`}
      </button>
      {open &&
        rest.map((v) => (
          <div className="sv-line" key={v.key}>
            <button type="button" className="sv-version" aria-disabled={v.key === busyKey || undefined} onClick={() => v.key !== busyKey && onPick(v.c)}>
              <span>{v.label}</span>
              <span className="sv-facts">{v.key === busyKey || v.state === "checking" ? "Checking…" : v.state === "waiting" ? "Not checked yet" : v.state === "playing" ? "Playing now" : "Ready"}</span>
              <span className="sr-only">. Play this version from {e.name}</span>
            </button>
            {onDownload && <DownloadButton req={req} c={v.c} name={`${e.name}, ${v.label}`} onDownload={onDownload} />}
          </div>
        ))}
    </div>
  );
}
