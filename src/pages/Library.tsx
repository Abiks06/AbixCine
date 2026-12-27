import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Icon } from "../components/Icon";
import { useAuth } from "../lib/account";
import { computeActivityStats } from "../lib/activityStats";
import { useUnavailableEpisodes } from "../lib/batchDownload";
import { useDownloadTopbarSummary } from "../lib/downloads";
import { useOnlineStatus } from "../lib/online";
import { useProgressStore } from "../lib/progress";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";
import { useWatchlist } from "../lib/watchlist";
import { Downloads } from "../library/Downloads";
import { OnThisPc, useLocalTitles } from "../library/OnThisPc";
import { MyListPanel } from "./MyList";

export type LibraryTab = "offline" | "downloads" | "list" | "history";

const TABS: { id: LibraryTab; label: string }[] = [
  { id: "offline", label: "On this PC" },
  { id: "downloads", label: "Downloads" },
  { id: "list", label: "My List" },
  { id: "history", label: "History" },
];

/** `?tab=` wins; without one, what plays from this PC, unless nothing does and My List can be used. */
export function libraryTabFrom(param: string | null, online: boolean, hasLocal = false): LibraryTab {
  const asked = TABS.find((t) => t.id === param)?.id;
  return asked ?? (online && !hasLocal ? "list" : "offline");
}

/** One place for everything that is yours: what is on this PC, what is on its way, and what you saved or watched. */
export function Library() {
  const online = useOnlineStatus();
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const [rescan, setRescan] = useState(0);
  const local = useLocalTitles(rescan);
  const list = useWatchlist();
  const progress = useProgressStore();
  const history = useMemo(() => computeActivityStats(Object.values(progress), 0).history.length, [progress]);
  const d = useDownloadTopbarSummary();
  const attention = d.awaiting + d.failed + useUnavailableEpisodes().length;
  // Decided once: a scan that finishes a moment later must not move them to another tab.
  const [first] = useState(() => libraryTabFrom(null, online, local.titles.length > 0));
  const tab = libraryTabFrom(params.get("tab") ?? first, online);
  const tabInd = useSlidingIndicator();
  // Another section starts at its top, also from a link further down; an opened title brings itself into view.
  const shown = useRef(tab);
  const opened = params.has("open");
  useEffect(() => {
    if (shown.current === tab) return;
    shown.current = tab;
    if (!opened) document.querySelector(".main")?.scrollTo({ top: 0, behavior: "instant" });
  }, [tab, opened]);
  const count: Record<LibraryTab, number> = { offline: local.titles.length, downloads: d.active + d.paused + attention, list: list.length, history };

  return (
    <div className="page">
      <div className="page-head">
        <h1 className="page-title">Library</h1>
        <div className="seg-pills" role="tablist" aria-label="Library sections" ref={tabInd}>
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={tab === t.id ? "on" : ""} onClick={() => setParams({ tab: t.id }, { replace: true })}>
              {t.label}{count[t.id] > 0 && <> <small>{count[t.id]}</small></>}
            </button>
          ))}
        </div>
        <span className="grow" />
        {!online ? <span className="shelf-note">You're offline. What is on this PC still plays.</span>
        : tab === "offline" ? <Link className="btn glass sm" to="/settings#sources" viewTransition><Icon name="folder" size={16} /> Your folders</Link>
        : tab !== "downloads" && (list.length > 0 || history > 0) && <span className="shelf-note">{user ? "Synced to your account" : "Saved on this PC"}</span>}
      </div>
      {tab === "offline" ? <OnThisPc {...local} onRescan={() => setRescan((x) => x + 1)} />
      : tab === "downloads" ? <Downloads />
      : <MyListPanel tab={tab} />}
    </div>
  );
}
