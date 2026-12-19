import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { encodeKey, isUnreleasedMedia } from "../lib/catalog";
import { registerMedia } from "../lib/dossier";
import { previewLight } from "../lib/light";
import { playHref } from "../lib/play";
import { burst } from "../lib/burst";
import type { RecommendMode, RecommendedPick } from "../lib/recommend";
import { fitPicks, fitWindows, useRuntimes } from "../lib/runtimeFit";
import type { Media } from "../lib/types";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";
import { toggleList, useSaved } from "../lib/watchlist";
import { Art } from "./Art";
import { Card, CardSkeleton, kindLabel, seedState, tagForMorph } from "./Card";
import { Icon } from "./Icon";
import { SectionHead } from "./SectionHead";

/**
 * A pick's reason without the rating: the card or stats row beside it already shows the stars,
 * and "Critically acclaimed" said twice (badge and line) with "★ 9.0" three times was noise.
 */
const reasonText = (reason: string) => reason.replace(/\s*·\s*★\s*[\d.]+/g, "").trim();

/**
 * "Picked for tonight" (3.0): explanation-backed recommendations (My List queue, "because you
 * watched", taste, acclaimed, surprise) in a 1+4 spotlight, with a runtime filter that replaced
 * the separate "Fits tonight" timetable. Filtering by length also draws on the wider `pool`.
 */
export function NextWatchDeck({
  picks,
  topGenres,
  hasSignals,
  loading,
  mode,
  onMode,
  seeds,
  selectedSeedKey,
  onSelectSeed,
  seedTitle,
  hasWatchlist,
  hasBecause,
  onShuffle,
  onDismiss,
  pool = [],
  poolLoading,
}: {
  picks: RecommendedPick[];
  topGenres: string[];
  hasSignals: boolean;
  loading?: boolean;
  mode: RecommendMode;
  onMode: (m: RecommendMode) => void;
  seeds?: { key: string; title: string }[];
  selectedSeedKey?: string;
  onSelectSeed?: (key: string) => void;
  seedTitle?: string;
  hasWatchlist: boolean;
  hasBecause: boolean;
  onShuffle: () => void;
  onDismiss: (media: RecommendedPick["media"]) => void;
  /** Extra titles to fill the deck when a length filter leaves few picks. */
  pool?: Media[];
  poolLoading?: boolean;
}) {
  const nav = useNavigate();
  const modeInd = useSlidingIndicator();
  const fitInd = useSlidingIndicator();
  const [now, setNow] = useState(() => new Date());
  const [fitId, setFitId] = useState("any");
  const windows = useMemo(() => fitWindows(now), [now.getHours() * 60 + now.getMinutes()]); // eslint-disable-line react-hooks/exhaustive-deps
  const win = windows.find((w) => w.id === fitId) ?? windows[0];
  const filtering = win.id !== "any";
  // A window that ran out ("Before 00:00" under 45 minutes from midnight) falls back to Any
  // length: keep the choice in step, so the pill and the filter agree when time moves on.
  useEffect(() => {
    if (fitId !== win.id) setFitId(win.id);
  }, [fitId, win.id]);
  useEffect(() => {
    if (!filtering) return;
    setNow(new Date());
    const t = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(t);
  }, [filtering]);
  const candidates = useMemo(() => {
    const seen = new Set<string>();
    return [...picks.map((p) => p.media), ...pool].filter((m) => !seen.has(m.key) && !!seen.add(m.key));
  }, [picks, pool]);
  const { runtimes, pending } = useRuntimes(candidates, filtering);
  const shown = useMemo(() => fitPicks(picks, pool, runtimes, win.max, now), [picks, pool, runtimes, win.max, now]);
  const lead = shown[0];
  const rest = shown.slice(1, 5);
  const leadSaved = useSaved(lead?.media.key ?? "");
  const fitLoading = filtering && !shown.length && (pending || !!poolLoading);

  if (!loading && !picks.length && !filtering) return null;

  const modes: { id: RecommendMode; label: string }[] = [
    { id: "for-you", label: "For you" },
    ...(hasWatchlist ? [{ id: "queue" as const, label: "My List" }] : []),
    ...(hasBecause
      ? [
          {
            id: "because" as const,
            label: seedTitle ? `Like ${seedTitle.length > 15 ? `${seedTitle.slice(0, 14)}…` : seedTitle}` : "Similar",
          },
        ]
      : []),
    { id: "acclaimed", label: "Acclaimed" },
    { id: "surprise", label: "Surprise" },
  ];

  // Says what the picks are based on, when there is something to say.
  const eyebrow = hasSignals && topGenres.length ? `Tuned to ${topGenres.slice(0, 3).join(" · ")}` : undefined;

  const leadMedia = lead?.media;
  if (leadMedia) registerMedia(leadMedia);

  return (
    <section className="shelf next-watch" aria-label="Next watch recommendations">
      <SectionHead
        eyebrow={eyebrow}
        title="Picked"
        accentWord="for tonight"
        right={
          <div className="nw-ctrls">
            {mode === "because" && seeds && seeds.length > 1 && onSelectSeed && (
              <div className="nw-seed-pills" role="group" aria-label="Because you watched">
                {seeds.map((s) => (
                  <button
                    key={s.key}
                    type="button"
                    className={`chip ${selectedSeedKey === s.key ? "on" : ""}`}
                    onClick={() => onSelectSeed(s.key)}
                  >
                    {s.title.length > 18 ? `${s.title.slice(0, 17)}…` : s.title}
                  </button>
                ))}
              </div>
            )}
            <div className="seg-pills" role="tablist" aria-label="Recommendation focus" ref={modeInd}>
              {modes.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="tab"
                  aria-selected={mode === m.id}
                  className={mode === m.id ? "on" : ""}
                  onClick={() => onMode(m.id)}
                >
                  {m.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="nav-btn nw-shuffle"
              onClick={onShuffle}
              title="Shuffle next-watch picks"
              aria-label="Shuffle next-watch picks"
            >
              <Icon name="shuffle" size={14} />
            </button>
          </div>
        }
      />

      <div className="seg-pills nw-fit" role="radiogroup" aria-label="Length" ref={fitInd}>
        {windows.map((w) => (
          <button key={w.id} type="button" role="radio" aria-checked={w.id === win.id} className={w.id === win.id ? "on" : ""} onClick={() => setFitId(w.id)}>
            {w.label}
          </button>
        ))}
      </div>

      {(loading && !picks.length) || fitLoading ? (
        <div className="nw-layout">
          <div className="nw-spotlight skeleton" />
          <div className="nw-grid">
            {Array.from({ length: 4 }, (_, i) => <CardSkeleton key={i} />)}
          </div>
        </div>
      ) : lead && leadMedia ? (
        <div className="nw-layout">
          <article
            className="nw-spotlight"
            data-media-key={leadMedia.key}
            onMouseEnter={() => previewLight(leadMedia)}
            onMouseLeave={() => previewLight(null)}
          >
            <Link
              to={`/title/${encodeKey(leadMedia.key)}`}
              state={seedState(leadMedia)}
              viewTransition
              onClick={tagForMorph}
              className="nw-spot-art art-wrap gate-frame"
            >
              <Art media={leadMedia} variant="backdrop" hd eager />
              <span className="gate-brackets" aria-hidden><i /></span>
              {lead.showMatchPct && <span className="nw-match">{lead.matchPct}% match</span>}
            </Link>

            <div className="nw-spot-body">
              <div className="nw-why">{reasonText(lead.reason)}</div>
              <h3>
                <Link to={`/title/${encodeKey(leadMedia.key)}`} state={seedState(leadMedia)} viewTransition>
                  {leadMedia.title}
                </Link>
              </h3>
              <div className="specs">
                <span className="hi">{kindLabel(leadMedia.kind, leadMedia.format)}</span>
                {leadMedia.year && <span>{leadMedia.year}</span>}
                {leadMedia.rating ? <span className="star">★ {leadMedia.rating.toFixed(1)}</span> : null}
                {leadMedia.genres.slice(0, 2).map((g) => <span key={g}>{g}</span>)}
              </div>
              {leadMedia.overview && <p>{leadMedia.overview}</p>}

              <div className="nw-acts">
                {!isUnreleasedMedia(leadMedia) && (
                  <button
                    type="button"
                    className="btn play sm"
                    onClick={() => nav(playHref(leadMedia), { viewTransition: true, state: { from: "app" } })}
                  >
                    <Icon name="play" size={14} /> Play now
                  </button>
                )}
                <Link className="btn glass sm" to={`/title/${encodeKey(leadMedia.key)}`} state={seedState(leadMedia)} viewTransition>
                  Details <Icon name="arrowUR" size={13} />
                </Link>
                <button
                  type="button"
                  className={`btn glass sm icon ${leadSaved ? "on" : ""}`}
                  onClick={(e) => {
                    if (!leadSaved) burst(e.currentTarget);
                    toggleList(leadMedia);
                  }}
                  aria-pressed={leadSaved}
                  aria-label={leadSaved ? "Remove from My List" : "Add to My List"}
                  title={leadSaved ? "In My List" : "Add to My List"}
                >
                  <Icon name={leadSaved ? "check" : "plus"} size={15} />
                </button>
                <button
                  type="button"
                  className="btn glass sm icon nw-skip"
                  onClick={() => onDismiss(leadMedia)}
                  aria-label={`Not interested in ${leadMedia.title}`}
                  title="Not interested"
                >
                  <Icon name="x" size={14} />
                </button>
              </div>
            </div>
          </article>

          <div className="nw-grid">
            {rest.map((pick, i) => (
              <Card
                key={pick.media.key}
                media={pick.media}
                index={i}
                variant="landscape"
                extra={
                  pick.badge === "taste" && pick.showMatchPct ? (
                    <span className="nw-tag" title={pick.reason}>{pick.matchPct}% match</span>
                  ) : undefined
                }
                sub={
                  <span className="nw-card-why" title={pick.reason}>
                    {reasonText(pick.reason)}
                  </span>
                }
              />
            ))}
          </div>
        </div>
      ) : filtering ? (
        <div className="track-empty">Nothing that short right now. Try a longer length.</div>
      ) : null}
    </section>
  );
}
