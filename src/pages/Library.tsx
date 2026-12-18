import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { DownloadsVault } from "../components/DownloadsVault";
import { DriveSection } from "../components/Drive";
import { Icon } from "../components/Icon";
import { folderLabel } from "../components/TitleBar";
import { useAuth } from "../lib/account";
import { computeActivityStats } from "../lib/activityStats";
import { useOnlineStatus } from "../lib/online";
import { useProgressStore } from "../lib/progress";
import { useSettings } from "../lib/settings";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";
import { useWatchlist } from "../lib/watchlist";
import { MyListPanel } from "./MyList";

export type LibraryTab = "list" | "history" | "offline";

const TABS: { id: LibraryTab; label: string; icon: "bookmark" | "clock" | "drive" }[] = [
  { id: "list", label: "My List", icon: "bookmark" },
  { id: "history", label: "History", icon: "clock" },
  { id: "offline", label: "On this PC", icon: "drive" },
];

/** `?tab=` wins; without one, offline opens on what still plays, online on what you saved. */
export function libraryTabFrom(param: string | null, online: boolean): LibraryTab {
  if (param === "list" || param === "history" || param === "offline") return param;
  return online ? "list" : "offline";
}

/**
 * One place for everything that is yours: saved titles and collections, watch history, and
 * what plays from this PC (downloads + local folders). Replaces the separate Vault and My List
 * tabs, so the top bar keeps five sections and people look in one place.
 */
export function Library() {
  const s = useSettings();
  const online = useOnlineStatus();
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const tab = libraryTabFrom(params.get("tab"), online);
  const tabInd = useSlidingIndicator();
  const [rescan, setRescan] = useState(0);
  const list = useWatchlist();
  const progress = useProgressStore();
  const historyCount = useMemo(() => computeActivityStats(Object.values(progress), 0).history.length, [progress]);
  const count: Record<LibraryTab, number | null> = { list: list.length, history: historyCount, offline: null };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          {!online && <p className="overline">Offline mode · Ready on this PC</p>}
          <h1 className="page-title">Your <em>library</em></h1>
        </div>
        <div className="seg-pills" role="tablist" aria-label="Library sections" ref={tabInd}>
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={tab === t.id ? "on" : ""}
              onClick={() => setParams({ tab: t.id }, { replace: true })}
            >
              <Icon name={t.icon} size={14} /> {t.label}{count[t.id] != null && <> <small>{count[t.id]}</small></>}
            </button>
          ))}
        </div>
        <span className="grow" />
        {tab === "offline" ? (
          <>
            {s.libraryPaths.map((p) => (
              <span key={p} className="chip path" title={p}><Icon name="folder" size={14} /> <span>{folderLabel(p)}</span></span>
            ))}
            {s.libraryPaths.length > 0 && (
              <>
                <button className="btn glass sm" onClick={() => setRescan((n) => n + 1)}><Icon name="refresh" size={16} /> Rescan</button>
                <Link className="btn glass sm" to="/settings#sources" viewTransition><Icon name="plus" size={16} /> Add folder</Link>
              </>
            )}
          </>
        ) : (
          (list.length > 0 || historyCount > 0) && (
            <span className="shelf-note">{user ? "Synced to your account" : "Saved on this PC"}</span>
          )
        )}
      </div>
      {tab === "offline" ? (
        <>
          <DownloadsVault showSetupWhenEmpty />
          <DriveSection rescan={rescan} bare />
        </>
      ) : (
        <MyListPanel tab={tab} />
      )}
    </div>
  );
}
