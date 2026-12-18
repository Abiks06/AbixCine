import { useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../lib/account";
import { toggleTasteSeed, useTasteSeeds } from "../lib/dismissed";
import { useAllProgress } from "../lib/progress";
import type { Lane } from "../lib/taste";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";
import { useWatchlist } from "../lib/watchlist";
import { Icon } from "./Icon";

export type HomeLens = "all" | Lane;

const LENSES: { id: HomeLens; label: string }[] = [
  { id: "all", label: "All" },
  { id: "film", label: "Films" },
  { id: "series", label: "Series" },
  { id: "anime", label: "Anime" },
];

const STARTER_MOODS = ["Sci-Fi", "Thriller", "Action", "Drama", "Fantasy", "Comedy", "Mystery", "Romance", "Horror"] as const;

/** Set once the genre picker has been put away, so it stays a pill on later visits. */
const SEEDS_CLOSED_KEY = "abx.home.seedsClosed.v1";
function seedsClosed(): boolean {
  try {
    return localStorage.getItem(SEEDS_CLOSED_KEY) === "1";
  } catch {
    return false;
  }
}

function greetingForHour(h: number): string {
  if (h >= 5 && h < 12) return "Good morning";
  if (h >= 12 && h < 17) return "Good afternoon";
  if (h >= 17 && h < 22) return "Good evening";
  return "Late-night screening";
}

/**
 * The Home lens switcher (All · Films · Series · Anime). On a first visit (nothing watched or
 * saved yet) it also greets and offers the genre picker; returning viewers get the lens alone,
 * since the reel above and the Library tab already cover what the old status pills pointed at.
 */
export function HomeWelcome({
  lens,
  onLens,
  catalog,
  topGenres,
  hasDownloads,
}: {
  lens: HomeLens;
  onLens: (l: HomeLens) => void;
  catalog: boolean;
  topGenres: string[];
  hasDownloads: boolean;
}) {
  const { user } = useAuth();
  const lensInd = useSlidingIndicator();
  const allProgress = useAllProgress();
  const watchlist = useWatchlist();
  const seeds = useTasteSeeds();
  // The picker is for a first visit. Once genres are chosen (or it's waved off) it folds into a
  // pill instead of sitting above the programme every time.
  const [pickerOpen, setPickerOpen] = useState(() => seeds.length === 0 && !seedsClosed());
  const closePicker = () => {
    setPickerOpen(false);
    try {
      localStorage.setItem(SEEDS_CLOSED_KEY, "1");
    } catch {
      /* storage unavailable: it simply opens again next visit */
    }
  };

  const coldStart = isColdStart(allProgress.length, watchlist.length);
  const lensBar = (
    <div className="seg-pills" role="tablist" aria-label="Filter home programme" ref={lensInd}>
      {LENSES.filter((l) => catalog || l.id === "all" || l.id === "anime").map((l) => (
        <button key={l.id} role="tab" aria-selected={lens === l.id} className={lens === l.id ? "on" : ""} onClick={() => onLens(l.id)}>
          {l.label}
        </button>
      ))}
    </div>
  );

  if (!coldStart) {
    return (
      <section className="home-welcome home-lens pad" aria-label="Filter Home">
        <div className="hw-top">{lensBar}</div>
      </section>
    );
  }

  const firstName = user?.name?.trim().split(/\s+/)[0];
  const greeting = greetingForHour(new Date().getHours());

  return (
    <section className="home-welcome pad" aria-label="Your screening room">
      <div className="hw-top">
        <div className="hw-greeting">
          <div className="hw-hello">
            <h2>
              {greeting}
              {firstName ? `, ${firstName}` : ""}
            </h2>
            {topGenres.length > 0 && (
              <span className="taste-genres">
                {topGenres.slice(0, 3).map((g) => (
                  <span key={g} className="badge dim">
                    {g}
                  </span>
                ))}
              </span>
            )}
          </div>

          <div className="hw-pulse">
            {hasDownloads && (
              <Link to="/library?tab=offline" viewTransition className="hw-pill offline">
                <Icon name="download" size={12} /> Downloads ready
              </Link>
            )}
            {!pickerOpen && (
              <button type="button" className="hw-pill" aria-expanded={false} onClick={() => setPickerOpen(true)}>
                <Icon name="sliders" size={12} /> {seeds.length ? "Edit taste" : "Personalize Home"}
              </button>
            )}
          </div>
        </div>

        {lensBar}
      </div>

      {pickerOpen && (
        <div className="hw-seeds" aria-label="Shape your initial recommendations">
          <span className="hw-seeds-lbl">Pick genres you love to personalize Home:</span>
          <div className="hw-seeds-list">
            {STARTER_MOODS.map((g) => {
              const on = seeds.includes(g);
              return (
                <button
                  key={g}
                  type="button"
                  className={`chip ${on ? "on" : ""}`}
                  aria-pressed={on}
                  onClick={() => toggleTasteSeed(g)}
                >
                  {on && <Icon name="check" size={11} />}
                  {g}
                </button>
              );
            })}
          </div>
          <button type="button" className="btn glass sm hw-seeds-done" onClick={closePicker}>
            {seeds.length ? "Done" : "Not now"}
          </button>
        </div>
      )}
    </section>
  );
}

/** First visit: nothing watched and nothing saved yet. */
export const isColdStart = (progressCount: number, savedCount: number) => progressCount === 0 && savedCount === 0;
