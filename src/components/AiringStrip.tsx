import { Link } from "react-router-dom";
import { encodeKey } from "../lib/catalog";
import { openDossier, registerMedia } from "../lib/dossier";
import { fmtAirBadge } from "../lib/format";
import { previewLight } from "../lib/light";
import { useTrackedShows } from "../lib/useTracked";
import { Art } from "./Art";
import { kindLabel, seedState } from "./Card";
import { Icon } from "./Icon";
import { SectionHead } from "./SectionHead";

/**
 * Compact weekly airing schedule strip: surfaces every ongoing show you follow (watching,
 * caught up, or in My List) with its next episode countdown and your caught-up / behind status.
 */
export function AiringStrip({ lens = "all" }: { lens?: "all" | "film" | "series" | "anime" }) {
  const { shows, nowMs } = useTrackedShows(lens);
  const schedule = shows.slice(0, 10);

  if (lens === "film" || !schedule.length) return null;

  return (
    <section className="shelf airing-shelf" id="airing-schedule" aria-label="Airing schedule">
      <SectionHead
        title="Airing"
        accentWord="this week"
        to="/library?tab=list"
        right={<span className="shelf-note">{schedule.length} tracked</span>}
      />
      <div className="airing-strip">
        {schedule.map(({ media, state }) => {
          registerMedia(media);
          const airBadge = state.nextAiring ? fmtAirBadge(state.nextAiring, nowMs) : state.detail;
          return (
            <article
              key={media.key}
              className={`airing-item ${state.kind}`}
              data-media-key={media.key}
              onMouseEnter={() => previewLight(media)}
              onMouseLeave={() => previewLight(null)}
            >
              <Link to={`/title/${encodeKey(media.key)}`} state={seedState(media)} viewTransition className="airing-hit">
                <span className="airing-th">
                  <Art media={media} variant="poster" size="xs" eager />
                </span>
                <span className="airing-copy">
                  <span className="airing-top">
                    <span className={`airing-pill ${state.kind}`}>
                      {state.kind === "new-episode"
                        ? state.badge
                        : state.kind === "caught-up"
                          ? "Caught up"
                          : kindLabel(media.kind, media.format)}
                    </span>
                  </span>
                  <strong>{media.title}</strong>
                  <small>{airBadge || "Waiting for next date"}</small>
                </span>
              </Link>
              <button
                type="button"
                className="icon-btn"
                title={`Quick view ${media.title}`}
                aria-label={`Quick view ${media.title}`}
                onClick={() => openDossier(media)}
              >
                <Icon name="layers" size={13} />
              </button>
            </article>
          );
        })}
      </div>
    </section>
  );
}
