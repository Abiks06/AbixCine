import { memo, useCallback, useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Art } from "../components/Art";
import { Icon } from "../components/Icon";
import { TitlePicker } from "../components/TitlePicker";
import { formatResolution } from "../lib/downloadRank";
import { ensureDownloadFolder, groupDownloadedTitles, organizeDownloadedVault, removeDownloadedItem, useDownloadedItems, useMissingDownloads, useRootMissing, type DownloadVaultSort } from "../lib/downloads";
import { clearDriveMatch, setDriveMatch, useDriveMatches } from "../lib/driveMatch";
import { lookForFiles, nameFiles, tidyFolders, unnameFiles } from "../lib/foundFiles";
import { fmtSize, useDrive } from "../lib/library";
import { useOnlineStatus } from "../lib/online";
import { useProgressStore } from "../lib/progress";
import { useSettings } from "../lib/settings";
import { toast } from "../lib/toast";
import { useGrowingList } from "../lib/useGrowingList";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";
import { loadVaultSort, saveVaultSort } from "../lib/vaultOrder";
import { LocalPanel } from "./LocalPanel";
import { canPlay, localTitles, matches, nextFile, playUrl, SORTS, sortTitles, watchStates, type LocalFilter, type LocalKind, type LocalTitle } from "./titles";
import { TwoStep } from "./TwoStep";

const SECTIONS: { id: LocalKind; label: string }[] = [
  { id: "movie", label: "Films" },
  { id: "tv", label: "Series" },
  { id: "anime", label: "Anime" },
];

const n = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** Everything on this PC: the downloads and the viewer's own folders, as one shelf. */
export function useLocalTitles(rescan = 0) {
  const items = useDownloadedItems();
  const drive = useDrive(rescan);
  const titles = useMemo(() => localTitles(groupDownloadedTitles(items), drive.titles), [items, drive.titles]);
  return { titles, loading: drive.loading, problem: drive.error ?? drive.warning };
}

/** The next card in that direction, by where it is on the screen: rows differ in length. */
function moveFocus(e: KeyboardEvent<HTMLElement>) {
  const from = e.target as HTMLElement;
  const dir = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[e.key];
  if (!dir || !from.classList.contains("lc-hit") || e.altKey || e.ctrlKey || e.metaKey) return;
  const at = from.getBoundingClientRect();
  let best: HTMLElement | undefined;
  let least = Infinity;
  for (const el of e.currentTarget.querySelectorAll<HTMLElement>(".lc-hit")) {
    const r = el.getBoundingClientRect();
    const dx = r.left - at.left;
    const dy = r.top - at.top;
    const ahead = dir[0] ? dx * dir[0] : dy * dir[1];
    const aside = Math.abs(dir[0] ? dy : dx);
    if (el === from || ahead < 8 || (dir[0] && aside > 8)) continue;
    const cost = ahead + aside * 3;
    if (cost < least) [least, best] = [cost, el];
  }
  if (!best) return;
  e.preventDefault();
  best.focus();
}

export function OnThisPc({ titles, loading, problem, onRescan }: { titles: LocalTitle[]; loading: boolean; problem?: string; onRescan: () => void }) {
  const s = useSettings();
  const online = useOnlineStatus();
  const [params, setParams] = useSearchParams();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<DownloadVaultSort>(loadVaultSort);
  const [naming, setNaming] = useState<LocalTitle>();
  const [busy, setBusy] = useState(false);
  const filters = useSlidingIndicator();
  const progress = useProgressStore();
  const filter = (SECTIONS.find((x) => x.id === params.get("kind"))?.id ?? "all") as LocalFilter;
  const openId = params.get("open");

  const set = useCallback((name: string, value: string | null, replace = true) => {
    setParams((cur) => {
      const next = new URLSearchParams(cur);
      if (value) next.set(name, value);
      else next.delete(name);
      return next;
    }, { replace });
  }, [setParams]);
  // Opening a title is a step: Back closes it.
  const toggle = useCallback((id: string) => set("open", openId === id ? null : id, openId != null), [openId, set]);
  const close = useCallback(() => set("open", null), [set]);

  useEffect(() => void lookForFiles(), []);

  const found = useMemo(() => {
    const list = titles.filter((t) => (filter === "all" || (t.kind === filter && !!t.key)) && matches(t, query));
    return sortTitles(list, sort);
    // progress: "Watching first" moves when something is watched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [titles, filter, query, sort, sort === "watching" ? progress : null]);

  const known = found.filter((t) => t.key);
  const unknown = found.filter((t) => !t.key);
  const count = (k: LocalFilter) => titles.filter((t) => k === "all" || (t.kind === k && !!t.key)).length;
  const kinds = SECTIONS.filter((x) => count(x.id) > 0);
  const size = titles.reduce((sum, t) => sum + t.size, 0);
  const card = { openId, onOpen: toggle, onClose: close, onName: setNaming, resetKey: `${filter}|${query}|${sort}` };

  const lookAgain = async () => {
    if (busy) return;
    setBusy(true);
    onRescan();
    try {
      await lookForFiles(true);
    } finally {
      setBusy(false);
    }
  };
  const tidy = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await tidyFolders();
      if (res) toast(res.movedFiles ? `${n(res.movedFiles, "file")} moved to where ${res.movedFiles === 1 ? "it belongs" : "they belong"}` : "Your folders are already tidy", { icon: "check" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ls" onKeyDown={(e) => {
      if (e.key === "Escape" && openId && !e.defaultPrevented) {
        e.stopPropagation();
        close();
      } else moveFocus(e);
    }}>
      <Missing onLook={() => void lookAgain()} />
      {problem && <p className="notice" role="status"><Icon name="info" size={16} /><span>{problem}</span></p>}

      {titles.length === 0 ? (
        loading ? <div className="lc-grid" aria-busy="true" aria-label="Looking in your folders">{Array.from({ length: 12 }, (_, i) => <div key={i} className="lc-wait skeleton" />)}</div> : <Nothing downloads={!!s.downloadsPath} folders={s.libraryPaths.length} />
      ) : (
        <>
          <div className="ls-bar">
            <div className="dlv-search">
              <Icon name="search" size={16} />
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a title or an episode" aria-label="Find on this PC" />
            </div>
            {kinds.length > 1 && (
              <div className="seg-pills" role="group" aria-label="Show" ref={filters}>
                {[{ id: "all" as LocalFilter, label: "All" }, ...kinds].map((k) => (
                  <button key={k.id} type="button" aria-pressed={filter === k.id} className={filter === k.id ? "on" : ""} onClick={() => set("kind", k.id === "all" ? null : k.id)}>
                    {k.label} <small>{count(k.id)}</small>
                  </button>
                ))}
              </div>
            )}
            <select className="dlv-sort" aria-label="Sort by" value={sort} onChange={(e) => { setSort(e.target.value as DownloadVaultSort); saveVaultSort(e.target.value as DownloadVaultSort); }}>
              {SORTS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
            </select>
            <span className="grow" />
            <span className="shelf-note">{n(titles.length, "title")} · {fmtSize(size)}</span>
            <button type="button" className="btn glass sm" disabled={busy} onClick={() => void lookAgain()} title="Look for files added outside the app"><Icon name="refresh" size={15} /> {busy ? "Looking…" : "Look for new files"}</button>
            {s.downloadsPath && <button type="button" className="btn glass sm" disabled={busy} onClick={() => void tidy()} title="Sort the downloads folder into Movies, Series and Anime">Tidy</button>}
          </div>

          {!found.length && (
            <div className="empty">
              <h3>Nothing here matches</h3>
              <p>{query ? `No title or episode on this PC has “${query}” in its name.` : "There is nothing of this kind on this PC."}</p>
              <button type="button" className="btn glass sm" onClick={() => { setQuery(""); set("kind", null); }}>Show everything</button>
            </div>
          )}
          {/* In one order when they are searching: they know what they want, not what kind it is. */}
          {query || filter !== "all" ? (
            <Shelf label={query ? "" : SECTIONS.find((x) => x.id === filter)!.label} titles={known} {...card} />
          ) : (
            SECTIONS.map((x) => <Shelf key={x.id} label={x.label} titles={known.filter((t) => t.kind === x.id)} {...card} />)
          )}
          <Shelf label="Not recognised yet" note={online ? "The name of the file didn't say enough. Tell AbixCine what it is, and it gets its picture and its place." : "These are looked up when you're online again."} titles={unknown} {...card} />
        </>
      )}
      {naming && <Name title={naming} onClose={() => setNaming(undefined)} />}
    </div>
  );
}

interface ShelfProps {
  label: string;
  note?: string;
  titles: LocalTitle[];
  openId: string | null;
  onOpen: (id: string) => void;
  onClose: () => void;
  onName: (t: LocalTitle) => void;
  resetKey: string;
}

function Shelf({ label, note, titles, openId, onOpen, onClose, onName, resetKey }: ShelfProps) {
  const list = useGrowingList(titles, resetKey, openId ? titles.findIndex((t) => t.id === openId) + 1 : 0);
  if (!titles.length) return null;
  return (
    <section className="ls-shelf" aria-label={label || "Found"}>
      {label && <h2>{label} <small>{titles.length}</small></h2>}
      {note && <p className="shelf-note">{note}</p>}
      <div className="lc-grid">
        {list.shown.map((t) => [
          <LocalCard key={t.id} title={t} open={openId === t.id} onOpen={onOpen} />,
          openId === t.id && <LocalPanel key={`${t.id}-open`} title={t} onClose={onClose} onName={canRename(t) ? () => onName(t) : undefined} />,
        ])}
        {list.more}
      </div>
    </section>
  );
}

/** A download's name comes from the title it was downloaded for; only a file's own name can be wrong. */
const canRename = (t: LocalTitle) => t.files.some((f) => !f.entry || f.entry.providerId === "local-vault");

export const LocalCard = memo(function LocalCard({ title: t, open, onOpen }: { title: LocalTitle; open: boolean; onOpen: (id: string) => void }) {
  const nav = useNavigate();
  useProgressStore();
  const states = watchStates(t);
  const next = nextFile(states);
  const file = t.files[next];
  const left = states.filter((s) => !s.watched).length;
  const part = states[next]?.part ?? 0;
  const about = t.isFilm
    ? [t.media.year, t.quality ? formatResolution(t.quality) : "", !left ? "Watched" : ""]
    : [n(t.files.length, "episode"), !left ? "Watched" : left < t.files.length ? `${left} left` : ""];
  return (
    <article className={`lc ${open ? "open" : ""}`}>
      <button type="button" className="lc-hit" aria-expanded={open} onClick={() => onOpen(t.id)}>
        <span className="lc-pic">
          {t.media.poster ? <Art media={t.media} variant="poster" size="sm" /> : <span className="lc-blank"><Icon name="film" size={26} /><b>{t.media.title}</b></span>}
          {part > 0 && <span className="prog"><i style={{ transform: `scaleX(${part})` }} /></span>}
        </span>
        <span className="lc-t">{t.media.title}</span>
        <span className="lc-m">{about.filter(Boolean).join(" · ")}</span>
      </button>
      {file && canPlay(t, file) && (
        <button type="button" className="lc-play" aria-label={`${part ? "Resume" : "Play"} ${t.media.title}`} title={part ? "Resume" : "Play"} onClick={() => nav(playUrl(t, file), { viewTransition: true, state: { from: "app", offline: true, quick: true, media: t.media } })}>
          <Icon name="play" size={18} />
        </button>
      )}
    </article>
  );
});

function Name({ title: t, onClose }: { title: LocalTitle; onClose: () => void }) {
  const picked = useDriveMatches();
  const ids = t.files.flatMap((f) => (f.entry?.providerId === "local-vault" ? [f.entry.id] : []));
  const first = t.files.find((f) => !f.entry || f.entry.providerId === "local-vault");
  const chosen = t.drive && picked[t.drive.id];
  const reset = chosen
    ? { label: "Match automatically instead", run: () => clearDriveMatch(t.drive!.id) }
    : t.key && ids.length
      ? { label: "Go back to the file's own name", run: () => unnameFiles(ids) }
      : undefined;
  return (
    <TitlePicker
      name={t.drive?.title ?? t.media.title}
      file={first?.path.split(/[\\/]/).pop() ?? t.media.title}
      path={first?.path}
      count={ids.length || t.drive?.files.length}
      onPick={async (m) => {
        if (ids.length) await nameFiles(ids, m);
        if (t.drive) setDriveMatch(t.drive.id, m);
      }}
      reset={reset}
      onClose={onClose}
    />
  );
}

/** Files that were saved and are gone, and a downloads folder that can't be reached. */
function Missing({ onLook }: { onLook: () => void }) {
  const missing = useMissingDownloads();
  const rootMissing = useRootMissing();
  const s = useSettings();
  if (rootMissing) {
    return (
      <div className="notice" role="status">
        <Icon name="drive" size={18} />
        <span><strong>Your downloads folder isn't there.</strong> {s.downloadsPath} may be on a drive that is unplugged. Nothing is lost: plug it in and look again.</span>
        <button type="button" className="btn glass sm" onClick={onLook}>Look again</button>
      </div>
    );
  }
  if (!missing.length) return null;
  const names = [...new Set(missing.map((e) => e.title))];
  return (
    <div className="notice" role="status">
      <Icon name="info" size={18} />
      <span>
        <strong>{n(missing.length, "saved file")} can't be found.</strong> {names.slice(0, 3).join(", ")}{names.length > 3 ? ` and ${names.length - 3} more` : ""}: deleted or moved outside AbixCine. If you moved {missing.length === 1 ? "it" : "them"} inside the downloads folder, looking again finds {missing.length === 1 ? "it" : "them"}.
      </span>
      <button type="button" className="btn glass sm" onClick={() => void organizeDownloadedVault({ move: false })}>Look again</button>
      <TwoStep ask={`Forget ${n(missing.length, "file")}`} onYes={() => void Promise.all(missing.map((e) => removeDownloadedItem(e.id, false, { silent: true })))}>Forget {missing.length === 1 ? "it" : "them"}</TwoStep>
    </div>
  );
}

function Nothing({ downloads, folders }: { downloads: boolean; folders: number }) {
  return (
    <div className="empty">
      <span className="empty-ic"><Icon name="drive" size={26} /></span>
      <h3>Nothing on this PC yet</h3>
      <p>
        {folders ? `No videos were found in your ${folders === 1 ? "folder" : `${folders} folders`}. ` : ""}
        Download a film or a season from its page and it waits here, ready without internet. Films and shows you already have on a drive can join it.
      </p>
      <div className="empty-acts">
        {!downloads && <button type="button" className="btn play sm" onClick={() => void ensureDownloadFolder()}><Icon name="download" size={16} /> Choose where downloads go</button>}
        <Link to="/settings#sources" className="btn glass sm" viewTransition><Icon name="folder" size={16} /> Add a folder of yours</Link>
      </div>
    </div>
  );
}
