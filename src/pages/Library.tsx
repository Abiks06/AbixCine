import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { DownloadsVault } from "../components/DownloadsVault";
import { DriveSection } from "../components/Drive";
import { Icon } from "../components/Icon";
import { folderLabel } from "../components/TitleBar";
import { useAuth } from "../lib/account";
import { computeActivityStats } from "../lib/activityStats";
import { useDownloadedItems } from "../lib/downloads";
import { groupDrive } from "../lib/library";
import { useOnlineStatus } from "../lib/online";
import { useProgressStore } from "../lib/progress";
import { useSettings } from "../lib/settings";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";
import { useWatchlist } from "../lib/watchlist";
import { scanLibrary } from "../sources/local";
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
 * Titles that play from this PC: downloaded titles plus titles in the library folders (from the
 * shared, cached folder scan; no catalog lookups), so the tab counts titles like the other two.
 * Files inside the downloads folder are already counted as downloads. Null until the scan answers.
 */
function useOnThisPcCount(rescan: number): number | null {
  const s = useSettings();
  const downloads = useDownloadedItems();
  const [folderTitles, setFolderTitles] = useState<number | null>(null);
  const paths = s.libraryPaths.join("|");
  useEffect(() => {
    let live = true;
    if (!s.libraryPaths.length) {
      setFolderTitles(0);
      return;
    }
    const dl = s.downloadsPath?.toLowerCase();
    scanLibrary(s.libraryPaths)
      .then((files) => {
        if (!live) return;
        const own = dl ? files.filter((f) => !f.path.toLowerCase().startsWith(dl)) : files;
        setFolderTitles(groupDrive(own).length);
      })
      .catch(() => live && setFolderTitles(null));
    return () => {
      live = false;
    };
  }, [paths, s.downloadsPath, rescan]); // eslint-disable-line react-hooks/exhaustive-deps
  const downloadedTitles = useMemo(() => new Set(downloads.map((e) => e.canonicalKey || e.mediaKey)).size, [downloads]);
  return folderTitles == null ? null : downloadedTitles + folderTitles;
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
  const offlineCount = useOnThisPcCount(rescan);
  const count: Record<LibraryTab, number | null> = { list: list.length, history: historyCount, offline: offlineCount };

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
