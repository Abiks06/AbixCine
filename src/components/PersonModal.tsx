import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { anilistStaff } from "../lib/anilist";
import { directedCredits } from "../lib/credits";
import { fmtDate } from "../lib/format";
import { tmdbPerson, type PersonDetail } from "../lib/tmdb";
import { useOnlineStatus } from "../lib/online";
import { useAsync } from "../lib/useAsync";
import { say } from "../stage/look";
import { isTopModal, useModalFocusTrap } from "../lib/useModalFocusTrap";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";
import type { PersonTarget } from "../lib/person";
import { useProgressStore } from "../lib/progress";
import { isUnreleasedMedia } from "../lib/catalog";
import type { MediaKind, PersonCredit } from "../lib/types";
import { Card } from "./Card";
import { Icon } from "./Icon";

type CreditFilter = "all" | "directed" | MediaKind;

const FILTERS: { id: CreditFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "directed", label: "Directed" },
  { id: "movie", label: "Films" },
  { id: "tv", label: "Series" },
  { id: "anime", label: "Anime" },
];

/** Newest first; undated titles last. */
const byNewest = (a: PersonCredit, b: PersonCredit) => (b.releaseDate ?? String(b.year ?? "")).localeCompare(a.releaseDate ?? String(a.year ?? ""));

/**
 * Interactive Cast & Filmmaker Spotlight modal:
 * Shows actor/director bio, origin, and clickable filterable filmography cards.
 */
export function PersonModal({ person, onClose }: { person: PersonTarget | null; onClose: () => void }) {
  if (!person) return null;
  return createPortal(<PersonModalBody key={`${person.source ?? "tmdb"}:${person.id ?? person.name}`} person={person} onClose={onClose} />, document.body);
}

function PersonModalBody({ person, onClose }: { person: PersonTarget; onClose: () => void }) {
  const nav = useNavigate();
  const modalRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const filterInd = useSlidingIndicator();
  const sortInd = useSlidingIndicator();
  const [newest, setNewest] = useState(false);
  const progress = useProgressStore();
  const [filter, setFilter] = useState<CreditFilter | null>(null);
  const [bioFull, setBioFull] = useState(false);

  useModalFocusTrap(true, modalRef);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isTopModal(modalRef.current)) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const res = useAsync(
    async (): Promise<PersonDetail | null> => {
      if (!person.id) return null;
      return person.source === "anilist" ? anilistStaff(person.id, person.name) : tmdbPerson(person.id, person.name);
    },
    [person.id, person.source, person.name],
  );

  const d = res.data;
  const credits = useMemo(() => (d?.credits ?? []).filter((c) => !isUnreleasedMedia(c)), [d]);
  const upcoming = useMemo(() => (d?.credits ?? []).filter((c) => isUnreleasedMedia(c)).sort((a, b) => byNewest(b, a)), [d]);
  const seen = useMemo(() => credits.filter((c) => progress[c.key]?.finished || progress[c.key]?.caughtUp).length, [credits, progress]);
  const directed = useMemo(() => {
    const list = directedCredits(credits);
    // Worth its own filter only when it sets some titles apart from the rest.
    return list.length >= 2 && list.length < credits.length ? list : [];
  }, [credits]);
  const counts = useMemo(() => {
    const c: Record<CreditFilter, number> = { all: credits.length, directed: directed.length, movie: 0, tv: 0, anime: 0 };
    for (const item of credits) c[item.kind] += 1;
    return c;
  }, [credits, directed]);

  // A director opens on what they directed; until the viewer picks a filter themselves.
  const wanted = filter ?? (d?.knownFor === "Directing" ? "directed" : "all");
  const activeFilter: CreditFilter = counts[wanted] === 0 ? "all" : wanted;
  const shown = useMemo(
    () => {
      const xs = activeFilter === "all" ? credits : activeFilter === "directed" ? directed : credits.filter((c) => c.kind === activeFilter);
      return newest ? [...xs].sort(byNewest) : xs;
    },
    [credits, directed, activeFilter, newest],
  );

  const card = (credit: PersonCredit, i: number) => (
    <Card
      key={credit.key}
      media={credit}
      index={i}
      variant="poster"
      sub={
        credit.role || credit.year ? (
          <span className="nw-card-why" title={credit.role}>
            {[credit.year, credit.role].filter(Boolean).join(" · ")}
          </span>
        ) : undefined
      }
    />
  );

  const displayName = d?.name || person.name;
  const online = useOnlineStatus();
  const photo = d?.photo || person.photo;
  const [badPhoto, setBadPhoto] = useState<string>();
  const displayPhoto = photo === badPhoto ? undefined : photo;
  // Opened from an address, there may be no name yet, or ever without a connection.
  const them = displayName || "this person";
  const metaParts = [
    d?.knownFor || person.role,
    d?.birthday ? `Born ${fmtDate(d.birthday) ?? d.birthday}${d.deathday ? ` – ${fmtDate(d.deathday) ?? d.deathday}` : ""}` : null,
    d?.placeOfBirth,
  ].filter(Boolean);

  return (
    <div
      className="person-scrim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={modalRef}
        className="person-modal"
        role="dialog"
        aria-modal="true"
        aria-label={displayName ? `${displayName} filmography` : "Filmography"}
        tabIndex={-1}
      >
        <div className="pm-head">
          <div className="pm-profile">
            <div className="pm-avatar" style={displayPhoto ? { backgroundImage: `url(${displayPhoto})` } : undefined}>
              {displayPhoto ? <img src={displayPhoto} alt="" hidden onError={() => setBadPhoto(displayPhoto)} /> : <span>{displayName[0] ?? "?"}</span>}
            </div>
            <div className="pm-identity">
              <span className="overline">{person.source === "anilist" ? "Creator · Voice Cast" : "Cast & Crew"}</span>
              <h2>{displayName}</h2>
              {metaParts.length > 0 && <p className="pm-meta">{metaParts.join(" · ")}</p>}
              {d?.biography && (
                <div className="pm-bio-wrap">
                  <p className={`pm-bio ${bioFull ? "expanded" : ""}`}>{d.biography}</p>
                  {d.biography.length > 220 && (
                    <button type="button" className="link-btn pm-bio-toggle" onClick={() => setBioFull((x) => !x)}>
                      {bioFull ? "Show less" : "Read more"}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
          <button ref={closeRef} type="button" className="icon-btn pm-close" onClick={onClose} aria-label="Close">
            <Icon name="x" size={17} />
          </button>
        </div>

        <div className="pm-body">
          <div className="pm-bar">
            <h3>
              {newest ? "Newest first" : "Known for"} {credits.length > 0 ? <small>{credits.length} titles{seen > 0 ? ` · you've seen ${seen}` : ""}</small> : null}
            </h3>
            <div className="pm-ctrls">
            {credits.length > 3 && (
              <div className="seg-pills" role="radiogroup" aria-label="Sort credits" ref={sortInd}>
                {([[false, "Best known"], [true, "Newest"]] as const).map(([v, label]) => (
                  <button key={label} type="button" role="radio" aria-checked={newest === v} className={newest === v ? "on" : ""} onClick={() => setNewest(v)}>
                    {label}
                  </button>
                ))}
              </div>
            )}
            {credits.length > 0 && (
              <div className="seg-pills" role="tablist" aria-label="Filter credits" ref={filterInd}>
                {FILTERS.filter((f) => f.id === "all" || counts[f.id] > 0).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    role="tab"
                    aria-selected={activeFilter === f.id}
                    className={activeFilter === f.id ? "on" : ""}
                    onClick={() => setFilter(f.id)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            )}
            </div>
          </div>

          {res.loading && !credits.length ? (
            <div className="pm-grid">
              {Array.from({ length: 8 }, (_, i) => (
                <div key={i} className="pm-skel skeleton" />
              ))}
            </div>
          ) : shown.length > 0 ? (
            <div className="pm-grid">{shown.map(card)}</div>
          ) : upcoming.length ? null : (
            <div className="pm-empty">
              <p>
                {!online ? "You're offline. Their titles appear here once you're connected."
                  : res.error ? `Couldn't load what ${them} made.`
                  : say(`No detailed filmography is cached for ${them} yet.`, `There is nothing listed for ${them} yet.`)}
              </p>
              {online && Boolean(res.error) && <button type="button" className="btn glass sm" onClick={res.reload}>Try again</button>}
              {online && displayName && <button
                type="button"
                className="btn glass sm"
                onClick={() => {
                  nav(`/search?q=${encodeURIComponent(displayName)}`, { viewTransition: true });
                }}
              >
                <Icon name="search" size={14} /> {say("Search catalog for", "Search for")} {displayName}
              </button>}
            </div>
          )}
          {upcoming.length > 0 && activeFilter === "all" && (
            <>
              <div className="pm-bar pm-upcoming"><h3>Coming up</h3></div>
              <div className="pm-grid">{upcoming.slice(0, 12).map(card)}</div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
