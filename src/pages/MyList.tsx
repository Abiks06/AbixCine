import { useMemo, useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { Card } from "../components/Card";
import { Icon } from "../components/Icon";
import { useAuth } from "../lib/account";
import { computeActivityStats } from "../lib/activityStats";
import { getTrackingState, useAiringRadar, type TrackingKind } from "../lib/airing";
import { createCollection, deleteCollection, restoreCollection, toggleInCollection, useCollections } from "../lib/collections";
import { fmtAgo, fmtEpCode, toAiringMs } from "../lib/format";
import { getDetail } from "../lib/catalog";
import { useProgressStore, type ProgressEntry } from "../lib/progress";
import { toast } from "../lib/toast";
import { isFilm, type MediaKind } from "../lib/types";
import { useAsync } from "../lib/useAsync";
import { useGrowingList } from "../lib/useGrowingList";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";
import { toggleList, useWatchlist } from "../lib/watchlist";

export type ListTab = "list" | "history";
type Kind = "all" | MediaKind;
type StatusFilter = "all" | TrackingKind;
type HistoryFilter = "all" | "watching" | "caught-up" | "completed";

const KINDS: { id: Kind; label: string }[] = [
  { id: "all", label: "All" },
  { id: "movie", label: "Films" },
  { id: "tv", label: "Series" },
  { id: "anime", label: "Anime" },
];
const STATUSES: { id: StatusFilter; label: string }[] = [
  { id: "all", label: "Watched or not" },
  { id: "new-episode", label: "New episode" },
  { id: "watching", label: "Watching" },
  { id: "caught-up", label: "Caught up" },
  { id: "unstarted", label: "Not started" },
  { id: "completed", label: "Completed" },
];
const SORTS = [
  { id: "recent", label: "Recently added" },
  { id: "airing", label: "Next airing" },
  { id: "watched", label: "Last watched" },
  { id: "title", label: "A–Z" },
  { id: "rating", label: "Top rated" },
] as const;
type Sort = (typeof SORTS)[number]["id"];

const SORT_KEY = "abx.mylist.sort.v1";
/** Titles of a collection looked up at the same time. */
const AT_ONCE = 12;

const HISTORY_FILTERS: { id: HistoryFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "watching", label: "In progress" },
  { id: "caught-up", label: "Caught up" },
  { id: "completed", label: "Completed" },
];

/** Old `/list` links (bookmarks, other builds) land on the matching Library tab. */
export function MyList() {
  const [params] = useSearchParams();
  return <Navigate to={`/library?tab=${params.get("tab") === "history" ? "history" : "list"}`} replace />;
}

/** My List (saved titles + collections) or watch History, shown as a tab of the Library. */
export function MyListPanel({ tab: mainTab }: { tab: ListTab }) {
  const kindInd = useSlidingIndicator();
  const histInd = useSlidingIndicator();

  const list = useWatchlist();
  const progressStore = useProgressStore();
  const collections = useCollections();
  const { user } = useAuth();
  // Kept in the address, so Back from a title returns to the list as it was.
  const [params, setParams] = useSearchParams();
  const pick = <T extends string>(name: string, among: readonly { id: T }[], none: T): [T, (v: T) => void] => [
    among.find((x) => x.id === params.get(name))?.id ?? none,
    (v) => setParam(name, v, none),
  ];
  const setParam = (name: string, v: string, none: string) =>
    setParams(
      (cur) => {
        const next = new URLSearchParams(cur);
        if (v === none) next.delete(name);
        else next.set(name, v);
        return next;
      },
      { replace: true },
    );
  const [kind, setKind] = pick("kind", KINDS, "all");
  const [statusFilter, setStatusFilter] = pick("status", STATUSES, "all");
  // The order they like is kept for next time.
  const [kept, keep] = useState<Sort>(() => SORTS.find((x) => x.id === localStorage.getItem(SORT_KEY))?.id ?? "recent");
  const [sort, setPlace] = pick<Sort>("sort", SORTS, kept);
  const setSort = (v: Sort) => {
    try {
      localStorage.setItem(SORT_KEY, v);
    } catch {
      /* it holds until the app closes */
    }
    keep(v);
    setPlace(v);
  };
  const activeCollectionId = params.get("collection") ?? "all";
  const setActiveCollectionId = (id: string) => setParam("collection", id, "all");
  const [addingCol, setAddingCol] = useState(false);
  const [newColName, setNewColName] = useState("");
  const [historyFilter, setHistoryFilter] = pick("show", HISTORY_FILTERS, "all");

  const stats = useMemo(
    () => computeActivityStats(Object.values(progressStore), list.length),
    [progressStore, list.length],
  );

  const selectedCollection = collections.find((c) => c.id === activeCollectionId) ?? null;
  const effectiveCollectionId = selectedCollection ? selectedCollection.id : "all";

  // What the open collection holds that is neither in My List nor watched is looked up.
  const extraCollectionKeys = useMemo(() => {
    const wlKeys = new Set(list.map((e) => e.media.key));
    return [...new Set(selectedCollection?.keys)].filter((k) => !wlKeys.has(k) && !progressStore[k]);
  }, [selectedCollection, list, progressStore]);

  const extraSig = extraCollectionKeys.join("|");
  const extraMediaRes = useAsync(
    async () => {
      const map: Record<string, ProgressEntry["media"]> = {};
      for (let i = 0; i < extraCollectionKeys.length; i += AT_ONCE) {
        await Promise.all(
          extraCollectionKeys.slice(i, i + AT_ONCE).map(async (k) => {
            const d = await getDetail(k).catch(() => null);
            // Under the key it was collected by: a season of an anime answers with the whole show's.
            if (d) map[k] = { ...d, key: k };
          }),
        );
      }
      return map;
    },
    [extraSig],
    { keepPrevious: true },
  );

  const collectionMediaEntries = useMemo(() => {
    if (!selectedCollection) return list;
    const byKey = new Map(list.map((e) => [e.media.key, e]));
    const extraMap = extraMediaRes.data ?? {};
    return selectedCollection.keys
      .map((k) => {
        const wl = byKey.get(k);
        if (wl) return wl;
        const fromProg = progressStore[k]?.media;
        const fromExtra = extraMap[k];
        const media = fromProg ?? fromExtra;
        return media ? { media, addedAt: selectedCollection.updatedAt } : null;
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
  }, [selectedCollection, list, progressStore, extraMediaRes.data]);

  const radarMedia = useMemo(() => {
    const seen = new Set<string>();
    const out: ProgressEntry["media"][] = [];
    for (const e of collectionMediaEntries) {
      if (!seen.has(e.media.key)) {
        seen.add(e.media.key);
        out.push(e.media);
      }
    }
    for (const p of stats.history) {
      if (!seen.has(p.media.key)) {
        seen.add(p.media.key);
        out.push(p.media);
      }
    }
    return out;
  }, [collectionMediaEntries, stats.history]);
  const { airingMap, nowMs } = useAiringRadar(radarMedia);

  const enriched = useMemo(
    () =>
      collectionMediaEntries.map((e) => {
        const entry = progressStore[e.media.key];
        const tracking = getTrackingState(e.media, entry, airingMap[e.media.key], nowMs);
        const pct =
          entry && !entry.finished && !entry.caughtUp && !entry.upNext && entry.duration > 0
            ? Math.round((entry.position / entry.duration) * 100)
            : undefined;
        return { ...e, entry, tracking, pct };
      }),
    [collectionMediaEntries, progressStore, airingMap, nowMs],
  );

  const count = (k: Kind) => (k === "all" ? enriched.length : enriched.filter((e) => e.media.kind === k).length);
  const active: Kind = kind !== "all" && count(kind) === 0 ? "all" : kind;

  const statusCount = (s: StatusFilter) =>
    s === "all"
      ? enriched.filter((e) => active === "all" || e.media.kind === active).length
      : enriched.filter((e) => (active === "all" || e.media.kind === active) && e.tracking.kind === s).length;
  const activeStatus: StatusFilter = statusFilter !== "all" && statusCount(statusFilter) === 0 ? "all" : statusFilter;

  const kinds = KINDS.filter((k) => k.id === "all" || count(k.id) > 0);
  const statuses = STATUSES.filter((s) => s.id === "all" || statusCount(s.id) > 0);

  const shown = useMemo(() => {
    const out = enriched.filter(
      (e) =>
        (active === "all" || e.media.kind === active) &&
        (activeStatus === "all" || e.tracking.kind === activeStatus),
    );
    if (sort === "title") out.sort((a, b) => a.media.title.localeCompare(b.media.title));
    else if (sort === "rating") out.sort((a, b) => (b.media.rating ?? 0) - (a.media.rating ?? 0));
    else if (sort === "watched") out.sort((a, b) => (b.entry?.updatedAt ?? 0) - (a.entry?.updatedAt ?? 0) || b.addedAt - a.addedAt);
    else if (sort === "airing") {
      out.sort((a, b) => {
        const ta = a.tracking.kind === "new-episode" ? 0 : (a.tracking.nextAiring ? toAiringMs(a.tracking.nextAiring.at) : Number.MAX_SAFE_INTEGER);
        const tb = b.tracking.kind === "new-episode" ? 0 : (b.tracking.nextAiring ? toAiringMs(b.tracking.nextAiring.at) : Number.MAX_SAFE_INTEGER);
        return ta - tb || b.addedAt - a.addedAt;
      });
    } else out.sort((a, b) => b.addedAt - a.addedAt);
    return out;
  }, [enriched, active, activeStatus, sort]);

  const enrichedHistory = useMemo(
    () =>
      stats.history.map((entry) => {
        const tracking = getTrackingState(entry.media, entry, airingMap[entry.media.key], nowMs);
        const pct =
          !entry.finished && !entry.caughtUp && !entry.upNext && entry.duration > 0
            ? Math.round((entry.position / entry.duration) * 100)
            : entry.finished
              ? 100
              : undefined;
        const bucket: HistoryFilter = entry.finished
          ? "completed"
          : entry.caughtUp
            ? "caught-up"
            : "watching";
        return { entry, tracking, pct, bucket };
      }),
    [stats.history, airingMap, nowMs],
  );

  const shownHistory = useMemo(
    () =>
      historyFilter === "all"
        ? enrichedHistory
        : enrichedHistory.filter((h) => h.bucket === historyFilter),
    [enrichedHistory, historyFilter],
  );

  const listGrid = useGrowingList(shown, `${activeCollectionId}|${active}|${activeStatus}|${sort}`);
  const historyGrid = useGrowingList(shownHistory, historyFilter);

  const handleCreateCollection = (e: React.FormEvent) => {
    e.preventDefault();
    const created = createCollection(newColName);
    if (!created) return;
    setNewColName("");
    setAddingCol(false);
    setActiveCollectionId(created.id);
    toast(`Created collection “${created.name}”`, { icon: "folder" });
  };

  const films = `${stats.finishedFilms} film${stats.finishedFilms === 1 ? "" : "s"}`;
  const eps = `${stats.completedEpisodes} episode${stats.completedEpisodes === 1 ? "" : "s"}`;
  const summary = [
    stats.totalHours > 0 && `${stats.totalHours} hours watched`,
    (stats.finishedFilms > 0 || stats.completedEpisodes > 0) && `${[stats.finishedFilms > 0 && films, stats.completedEpisodes > 0 && eps].filter(Boolean).join(" and ")} finished`,
    stats.topGenres[0] && `mostly ${stats.topGenres.slice(0, 2).map((g) => g.genre).join(" and ")}`,
  ].filter(Boolean).join(" · ");

  return (
    <>
      {mainTab === "list" ? (
        <>
          <div className="ml-collections" aria-label="Custom collections">
            <button
              type="button"
              className={`chip ml-col-chip ${effectiveCollectionId === "all" ? "on" : ""}`}
              onClick={() => setActiveCollectionId("all")}
            >
              All saved <small>{list.length}</small>
            </button>
            {collections.map((c) => {
              const on = effectiveCollectionId === c.id;
              return (
                <span key={c.id} className={`ml-col-pill ${on ? "on" : ""}`}>
                  <button
                    type="button"
                    className={`chip ml-col-chip ${on ? "on" : ""}`}
                    onClick={() => setActiveCollectionId(c.id)}
                  >
                    <Icon name="folder" size={12} />
                    <span>{c.name}</span>
                    <small>{c.keys.length}</small>
                  </button>
                  <button
                    type="button"
                    className="ml-col-del"
                    aria-label={`Delete collection ${c.name}`}
                    title={`Delete ${c.name}`}
                    onClick={() => {
                      const index = collections.indexOf(c);
                      if (!deleteCollection(c.id)) return;
                      if (effectiveCollectionId === c.id) setActiveCollectionId("all");
                      toast(`Deleted collection “${c.name}”`, { icon: "trash", action: { label: "Undo", run: () => void restoreCollection(c, index) } });
                    }}
                  >
                    <Icon name="x" size={11} />
                  </button>
                </span>
              );
            })}
            {addingCol ? (
              <form className="ml-col-form" onSubmit={handleCreateCollection}>
                <input
                  type="text"
                  autoFocus
                  value={newColName}
                  onChange={(e) => setNewColName(e.target.value)}
                  aria-label="Collection name" placeholder="Collection name…"
                  maxLength={48}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setAddingCol(false);
                      setNewColName("");
                    }
                  }}
                />
                <button type="submit" className="btn glass sm" disabled={!newColName.trim()}>Create</button>
              </form>
            ) : (
              <button type="button" className="chip ml-col-new" onClick={() => setAddingCol(true)}>
                <Icon name="plus" size={12} /> New collection
              </button>
            )}
          </div>

          {collectionMediaEntries.length === 0 ? (
            <div className="empty">
              <span className="empty-ic"><Icon name={selectedCollection ? "folder" : "bookmark"} size={26} /></span>
              <h3>{selectedCollection ? `Nothing in “${selectedCollection.name}” yet` : "Nothing saved yet"}</h3>
              <p>
                {selectedCollection
                  ? "Open any title and click Collect to add films, series, or anime to this collection."
                  : `Press the + button on any title and it shows up here${user ? ", on every device you sign in to" : ""}.`}
              </p>
              <Link to="/" className="btn play sm" viewTransition>Find something to watch</Link>
            </div>
          ) : (
            <>
              <div className="ls-bar ml-bar">
                {kinds.length > 2 && (
                  <div className="seg-pills" role="group" aria-label="Show" ref={kindInd}>
                    {kinds.map((k) => (
                      <button key={k.id} type="button" aria-pressed={active === k.id} className={active === k.id ? "on" : ""} onClick={() => setKind(k.id)}>
                        {k.label} <small>{count(k.id)}</small>
                      </button>
                    ))}
                  </div>
                )}
                {statuses.length > 2 && (
                  <select className="dlv-sort" aria-label="Watched or not" value={activeStatus} onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}>
                    {statuses.map((s) => <option key={s.id} value={s.id}>{s.id === "all" ? s.label : `${s.label} (${statusCount(s.id)})`}</option>)}
                  </select>
                )}
                <select className="dlv-sort" aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                  {SORTS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                </select>
              </div>
              <div className="grid">
                {listGrid.shown.map((e, i) => (
                  <Card
                    key={e.media.key}
                    media={e.media}
                    index={i}
                    progress={e.pct}
                    tracking={e.tracking}
                    onRemove={() =>
                      selectedCollection
                        ? toggleInCollection(selectedCollection.id, e.media.key)
                        : toggleList(e.media)
                    }
                    removeLabel={
                      selectedCollection
                        ? `Remove ${e.media.title} from ${selectedCollection.name}`
                        : `Remove ${e.media.title} from My List`
                    }
                  />
                ))}
                {listGrid.more}
              </div>
            </>
          )}
        </>
      ) : stats.history.length === 0 ? (
        <div className="empty">
          <span className="empty-ic"><Icon name="clock" size={26} /></span>
          <h3>No watch history yet</h3>
          <p>Start watching a film, series, or anime and your activity, hours watched, and episode positions will appear here.</p>
          <Link to="/" className="btn play sm" viewTransition>Browse something to watch</Link>
        </div>
      ) : (
        <>
          <div className="ls-bar ml-bar">
            <div className="seg-pills" role="tablist" aria-label="Filter watch history" ref={histInd}>
              {HISTORY_FILTERS.map((f) => {
                const n = f.id === "all" ? enrichedHistory.length : enrichedHistory.filter((h) => h.bucket === f.id).length;
                return (
                  <button
                    key={f.id}
                    type="button"
                    role="tab"
                    aria-selected={historyFilter === f.id}
                    className={historyFilter === f.id ? "on" : ""}
                    onClick={() => setHistoryFilter(f.id)}
                  >
                    {f.label} <small>{n}</small>
                  </button>
                );
              })}
            </div>
            <span className="grow" />
            {summary && <span className="shelf-note">{summary}</span>}
          </div>
          <div className="grid">
            {historyGrid.shown.map(({ entry, tracking, pct }, i) => {
              const epText = !isFilm(entry.media) && entry.episode != null ? fmtEpCode(entry.season, entry.episode) : null;
              return (
                <Card
                  key={entry.media.key}
                  media={entry.media}
                  index={i}
                  progress={pct}
                  tracking={tracking}
                  sub={
                    <span>
                      {[epText, entry.finished ? "Completed" : null, entry.updatedAt ? fmtAgo(entry.updatedAt) : null]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  }
                />
              );
            })}
            {historyGrid.more}
          </div>
        </>
      )}
    </>
  );
}
