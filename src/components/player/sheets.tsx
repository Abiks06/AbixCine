/**
 * The player's side-sheet lists (servers, episodes) and the Up next card.
 * Split out of Player.tsx (PERF-06); behaviour is unchanged.
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { isNextAiringInFuture, isUnairedEpisode } from "../../lib/catalog";
import { fmtAirBadge } from "../../lib/format";
import { UP_NEXT_AT } from "../../lib/playerControls";
import { getEpisodeProgress, getResumePosition, isEpisodeWatched, useProgressStore } from "../../lib/progress";
import { isFilm, type Episode, type Media } from "../../lib/types";
import type { NextTitle } from "../../lib/franchise";
import type { SessionSnapshot } from "../../sources/session";
import type { StreamCandidate } from "../../sources/types";
import { Icon } from "../Icon";
import { SourceBoard } from "../SourceBoard";
import { revealIn, type EpisodeNav } from "./shared";

/* ------------------------------------------------------------------ servers */

export const ServerSheet = memo(function ServerSheet({
  snap,
  playingKey,
  busyKey,
  busyNote,
  onPick,
  onCheckAll,
  onStop,
  onRefreshList,
}: {
  snap: SessionSnapshot;
  /** The stream on screen, once it is actually playing. */
  playingKey?: string;
  busyKey: string | null;
  busyNote: string;
  onPick: (c: StreamCandidate) => void;
  onCheckAll: () => void;
  onStop: () => void;
  onRefreshList?: () => void;
}) {
  const checkingMore = snap.busy && snap.checking.size > 0;
  return (
    <div className="ps-section">
      <p className="ps-note">Switching keeps your place. The one you pick sticks for this show.</p>
      {(snap.waiting > 0 || checkingMore || onRefreshList) && (
        <div className="srv-actions">
          {(snap.waiting > 0 || checkingMore) && (
            <button
              type="button"
              className={`srv-act ${checkingMore ? "busy" : ""}`}
              onClick={checkingMore ? onStop : onCheckAll}
              title={checkingMore ? "Stop checking" : "Check the servers on standby without interrupting playback"}
            >
              {checkingMore ? (
                <>
                  <span className="mini-spin" />
                  <span>Checking {snap.checking.size}… stop</span>
                </>
              ) : (
                <>
                  <Icon name="layers" size={14} />
                  <span>Check standby servers ({snap.waiting})</span>
                </>
              )}
            </button>
          )}
          {onRefreshList && (
            <button type="button" className="srv-act" onClick={onRefreshList} title="Throw the list away and look for servers again">
              <Icon name="refresh" size={14} />
              <span>Look again</span>
            </button>
          )}
        </div>
      )}
      <SourceBoard snap={snap} playingKey={playingKey} busyKey={busyKey} busyNote={busyNote} onPick={onPick} />
    </div>
  );
});

/* ----------------------------------------------------------------- episodes */

const PAGE = 50;

export const EpisodeSheet = memo(function EpisodeSheet({ nav, onPick }: { nav: EpisodeNav; onPick: (s: number | undefined, e: number) => void }) {
  useProgressStore();
  const validSeasons = useMemo(() => (nav.seasons ?? []).filter((s) => s.episodeCount > 0), [nav.seasons]);
  const initialSeason = useMemo(() => {
    if (!validSeasons.length) return nav.season;
    if (nav.season != null && validSeasons.some((s) => s.number === nav.season)) return nav.season;
    return validSeasons[0].number;
  }, [validSeasons, nav.season]);

  const [season, setSeason] = useState(initialSeason);
  const activeSeasonObj = useMemo(() => validSeasons.find((s) => s.number === season), [validSeasons, season]);
  const [eps, setEps] = useState<Episode[] | null>(null);
  const curRef = useRef<HTMLButtonElement>(null);
  const scrolledSeasonRef = useRef<number | undefined>(undefined);
  const total = nav.count ?? 0;
  const safeNavEp = Number.isFinite(nav.episode) && nav.episode >= 1 ? Math.floor(nav.episode) : 1;
  // Long-running anime (1000+ episodes) is paged in blocks of 50 around the current one.
  const [page, setPage] = useState(() => Math.max(0, Math.floor((safeNavEp - 1) / PAGE)));
  const [known, setKnown] = useState<Map<number, Episode>>(new Map());
  useEffect(() => {
    if (season != null || !nav.loadAll) return;
    let live = true;
    nav.loadAll().then((list) => live && setKnown(new Map(list.map((e) => [e.number, e])))).catch(() => {});
    return () => {
      live = false;
    };
  }, [season, nav.loadAll]);

  useEffect(() => {
    if (season == null || !nav.loadSeason) return setEps(null);
    let live = true;
    setEps(null);
    nav.loadSeason(season).then((r) => live && setEps(r)).catch(() => live && setEps([]));
    return () => {
      live = false;
    };
  }, [season, nav.loadSeason]);
  useEffect(() => {
    if (scrolledSeasonRef.current === season) return;
    if (!curRef.current) return;
    scrolledSeasonRef.current = season;
    revealIn(curRef.current.closest<HTMLElement>(".ps-body"), curRef.current, "center");
  }, [eps, season]);

  const fullList: Episode[] =
    season != null
      ? eps ?? []
      : Array.from({ length: Math.max(0, total) }, (_, i) => known.get(i + 1) ?? { season: 0, number: i + 1, title: `Episode ${i + 1}` });
  const pages = Math.max(1, Math.ceil(fullList.length / PAGE));
  const safePage = Math.max(0, Math.min(page, pages - 1));
  const list = fullList.length > PAGE ? fullList.slice(safePage * PAGE, (safePage + 1) * PAGE) : fullList;

  return (
    <div className="ps-section">
      {validSeasons.length > 1 && (
        <div className="season-strip">
          {validSeasons.map((s) => (
            <button
              key={s.number}
              className={s.number === season ? "on" : ""}
              onClick={() => {
                setSeason(s.number);
                setPage(0);
              }}
            >
              {s.number === 0 ? "Specials" : s.name.length <= 10 ? s.name : `S${s.number}`}
            </button>
          ))}
        </div>
      )}
      {pages > 1 && (
        <div className="season-strip">
          {Array.from({ length: pages }, (_, p) => (
            <button key={p} className={p === safePage ? "on" : ""} onClick={() => setPage(p)}>
              {p * PAGE + 1}–{Math.min(fullList.length, (p + 1) * PAGE)}
            </button>
          ))}
        </div>
      )}
      <div className="ep-list">
        {season != null && !eps && Array.from({ length: 5 }, (_, i) => <div key={i} className="ep-row skeleton" />)}
        {season != null && eps && list.length === 0 && <p className="ps-note">No episodes available for this season.</p>}
        {list.map((e, i) => {
          const isCur = e.number === safeNavEp && (season ?? undefined) === nav.season;
          const unaired = isUnairedEpisode(e, {
            airedCount: activeSeasonObj?.episodeCount ?? nav.count,
            airedCountAuthoritative: Boolean(activeSeasonObj?.airedCountVerified ?? nav.airedCountVerified),
          });
          const still = e.still ?? nav.fallbackStill;
          const epProg = nav.mediaKey ? getEpisodeProgress(nav.mediaKey, season, e.number, nav.aliasKeys) : undefined;
          const watched = nav.mediaKey ? isEpisodeWatched(nav.mediaKey, season, e.number, nav.aliasKeys) : false;
          const resumeSec = nav.mediaKey && !isCur ? getResumePosition(nav.mediaKey, season, e.number, nav.aliasKeys) : undefined;
          const leftMin = resumeSec != null && epProg && epProg.duration > 0 ? Math.max(1, Math.round((epProg.duration - resumeSec) / 60)) : null;
          const barPct = epProg && epProg.duration > 0 ? (watched ? 100 : Math.min(99, Math.max(4, Math.round((epProg.position / epProg.duration) * 100)))) : 0;
          return (
            <button
              key={e.number}
              ref={isCur ? curRef : undefined}
              disabled={unaired}
              className={`ep-row ${isCur ? "cur" : ""} ${watched ? "seen" : ""} ${unaired ? "unaired" : ""}`}
              style={{ ["--i" as any]: Math.min(i, 10) }}
              title={unaired ? `Not aired yet${e.airDate ? ` (${e.airDate})` : ""}` : undefined}
              onClick={() => !isCur && !unaired && onPick(season, e.number)}
            >
              {/* Until an episode's own still arrives (or if its link is dead) the show's backdrop
                  fills the frame, so the list never shows a column of black boxes. */}
              <span className="ep-th" style={e.still && nav.fallbackStill ? { backgroundImage: `url("${nav.fallbackStill}")` } : undefined}>
                {still ? <img src={still} alt="" loading="lazy" onError={(ev) => { ev.currentTarget.style.display = "none"; }} /> : null}
                <b>{e.number}</b>
                {isCur && <span className="eq small" aria-label="Playing"><i /><i /><i /><i /></span>}
                {!isCur && watched && <span className="ep-seen" aria-label="Watched"><Icon name="check" size={11} /></span>}
                {barPct > 0 && !isCur && <span className="ep-prog" aria-hidden><i style={{ transform: `scaleX(${barPct / 100})` }} /></span>}
              </span>
              <span className="ep-tx">
                <span className="ep-t">
                  {e.title}
                  {unaired ? " · Upcoming" : watched && !isCur ? " · Watched" : leftMin != null ? ` · ${leftMin}m left` : ""}
                </span>
                <span className="ep-d">{unaired && e.airDate ? `Airs ${e.airDate}` : [e.runtime ? `${e.runtime}m` : null, e.overview].filter(Boolean).join(" · ")}</span>
              </span>
            </button>
          );
        })}
        {nav.nextAiring &&
          isNextAiringInFuture(nav.nextAiring) &&
          (season == null || nav.nextAiring.season == null || nav.nextAiring.season === season) &&
          !fullList.some((e) => e.number === nav.nextAiring!.episode) && (
          <div className="ep-row unaired ep-airing-row" aria-disabled="true">
            <span className="ep-th">
              <b>{nav.nextAiring.episode}</b>
            </span>
            <span className="ep-tx">
              <span className="ep-t">{nav.nextAiring.title || `Episode ${nav.nextAiring.episode}`} · Coming next</span>
              <span className="ep-d">Airs {fmtAirBadge(nav.nextAiring)}</span>
            </span>
          </div>
        )}
      </div>
    </div>
  );
});

/* ------------------------------------------------------------------ up next */

export function UpNext({ label, still, seconds, auto, onPlay, onDismiss }: { label: string; still?: string; seconds: number; auto: boolean; onPlay: () => void; onDismiss: () => void }) {
  return (
    <div className="upnext" onClick={(e) => e.stopPropagation()}>
      <div className="un-th" style={still ? { backgroundImage: `url(${still})` } : undefined}>
        <button className="un-play" onClick={onPlay} aria-label="Play next episode">
          <svg viewBox="0 0 36 36" className="un-ring" aria-hidden>
            <circle cx="18" cy="18" r="16" style={{ ["--p" as any]: auto ? Math.max(0, Math.min(1, seconds / UP_NEXT_AT)) : 1 }} />
          </svg>
          <Icon name="play" size={16} />
        </button>
      </div>
      <div className="un-tx">
        <small>{auto ? `Up next in ${seconds}s` : "Up next"}</small>
        <strong>{label}</strong>
        <div className="un-acts">
          <button className="btn play sm" onClick={onPlay}>Play now</button>
          <button className="btn glass sm" onClick={onDismiss}>Keep watching</button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ caught up */

/** Shown instead of the next autoplay after a few episodes ran with nobody touching the app. */
export function StillWatchingCard({
  title,
  count,
  still,
  onContinue,
  onStop,
}: {
  title: string;
  count: number;
  still?: string;
  onContinue: () => void;
  onStop: () => void;
}) {
  // While it is up, keys belong to the card: Escape stops, Tab/Enter/Space work its buttons, and
  // nothing reaches the player's shortcuts behind it (Space would restart the finished episode).
  const stopRef = useRef(onStop);
  stopRef.current = onStop;
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        stopRef.current();
      }
      // Focus stays on the card's two buttons (it is modal): Tab and Shift+Tab cycle them.
      if (e.key === "Tab") {
        const btns = [...(card.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
        if (btns.length) {
          e.preventDefault();
          const at = btns.indexOf(document.activeElement as HTMLButtonElement);
          const next = at < 0 ? 0 : (at + (e.shiftKey ? btns.length - 1 : 1)) % btns.length;
          btns[next].focus();
        }
      }
      // Default actions (Enter/Space on the focused button, Tab) still happen.
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return (
    <div
      className="sw-scrim"
      onClick={(e) => {
        e.stopPropagation();
        // A click on the dimmed area mustn't leave focus nowhere.
        if (e.target === e.currentTarget) card.current?.querySelector<HTMLButtonElement>("button")?.focus();
      }}
      onDoubleClick={(e) => e.stopPropagation()}
    >
    <div className="still-watching" role="dialog" aria-modal="true" aria-labelledby="sw-h" ref={card}>
      {still && <div className="sw-art" style={{ backgroundImage: `url(${still})` }} aria-hidden />}
      <div className="sw-body">
        <h2 id="sw-h">Still watching {title}?</h2>
        <p>{count} episodes have played in a row. The next one waits until you say so.</p>
        <div className="sw-acts">
          <button className="btn play" onClick={onContinue} autoFocus>
            <Icon name="play" size={15} /> Continue watching
          </button>
          <button className="btn glass" onClick={onStop}>Done for now</button>
        </div>
      </div>
    </div>
    </div>
  );
}

/** Closure at the end of the last available episode of a finished show. */
export function FinaleCard({
  title,
  season,
  still,
  film,
  next,
  onOpenNext,
  onBackToShow,
  onDismiss,
}: {
  title: string;
  season?: number;
  still?: string;
  /** A film ended (not the last episode of a show). */
  film?: boolean;
  /** What to watch after this: the next film of the series, or a recommendation. */
  next?: NextTitle | null;
  onOpenNext?: (m: Media) => void;
  onBackToShow: () => void;
  onDismiss: () => void;
}) {
  const offer = onOpenNext ? next : null;
  const art = offer?.media.backdrop ?? offer?.media.poster ?? still;
  const done = film ? "" : season != null && season > 0 ? `Season ${season} complete · ` : "All caught up · ";
  return (
    <div className="upnext finale" onClick={(e) => e.stopPropagation()}>
      <div className="un-th" style={art ? { backgroundImage: `url(${art})` } : undefined}>
        <span className="un-play" aria-hidden>
          <Icon name={offer ? "film" : "check"} size={18} />
        </span>
      </div>
      <div className="un-tx">
        <small>{offer ? `${done}${offer.why === "series" ? "Next in the series" : "You might like"}` : done.replace(/ · $/, "")}</small>
        <strong title={offer?.media.title}>{offer ? offer.media.title : `That's the last episode of ${title} available`}</strong>
        <div className="un-acts">
          {offer && onOpenNext && <button className="btn play sm" onClick={() => onOpenNext(offer.media)}>View {isFilm(offer.media) ? "film" : "show"}</button>}
          <button className={`btn ${offer ? "glass" : "play"} sm`} onClick={onBackToShow}>{film ? "Details" : "Back to show"}</button>
          <button className="btn glass sm" onClick={onDismiss}>Close</button>
        </div>
      </div>
    </div>
  );
}

export function CaughtUpCard({
  nextAiring,
  still,
  onBackToShow,
  onDismiss,
}: {
  nextAiring?: Media["nextAiring"];
  still?: string;
  onBackToShow: () => void;
  onDismiss: () => void;
}) {
  const airLine = nextAiring ? `Next ${fmtAirBadge(nextAiring)}` : "Waiting for the next episode";
  return (
    <div className="upnext caught-up" onClick={(e) => e.stopPropagation()}>
      <div className="un-th" style={still ? { backgroundImage: `url(${still})` } : undefined}>
        <span className="un-play" aria-hidden>
          <Icon name={nextAiring ? "clock" : "check"} size={18} />
        </span>
      </div>
      <div className="un-tx">
        <small>You're caught up</small>
        <strong>{airLine}</strong>
        <div className="un-acts">
          <button className="btn play sm" onClick={onBackToShow}>Back to show</button>
          <button className="btn glass sm" onClick={onDismiss}>Keep watching</button>
        </div>
      </div>
    </div>
  );
}
