import { parseEpisode } from "../sources/local";
import { encodeKey } from "../lib/catalog";
import { entryContainer, naturalCompare, type DownloadedEntry, type DownloadedTitleGroup, type DownloadVaultSort } from "../lib/downloads";
import { isUnidentified } from "../lib/foundFiles";
import type { DriveTitle } from "../lib/library";
import { getEpisodesMap, isDone, RESUME_MIN_SEC, type EpisodeProgress } from "../lib/progress";
import { isFilm as isFilmMedia, type Media, type MediaDetail } from "../lib/types";
import { vaultShelf, type VaultWatchState } from "../lib/vaultOrder";

/**
 * What is on this PC, as titles: the downloads and the viewer's own folders in one list. A film is
 * one title, a show is one title with its episodes by season. A title in both places is there once.
 */

export interface LocalFile {
  id: string;
  season?: number;
  /** Missing for a film, and for a show's file whose name doesn't say which episode it is. */
  episode?: number;
  name?: string;
  path: string;
  size: number;
  quality?: number;
  container: string;
  subtitles: boolean;
  addedAt: number;
  /** Downloads only: these can be deleted here. What is in the viewer's own folders can't. */
  entry?: DownloadedEntry;
}

export type LocalKind = "movie" | "tv" | "anime";

export interface LocalTitle {
  id: string;
  /** Set when the catalogue knows it: it has a title page. */
  key?: string;
  media: Media & Partial<MediaDetail>;
  kind: LocalKind;
  isFilm: boolean;
  files: LocalFile[];
  size: number;
  quality?: number;
  addedAt: number;
  /** Every key its progress may be stored under. */
  keys: string[];
  /** In the viewer's own folders: the name a match is chosen for. */
  drive?: DriveTitle;
}

const fromEntry = (e: DownloadedEntry): LocalFile => ({
  id: e.id,
  season: e.season,
  episode: e.isFilm ? undefined : e.episode,
  name: e.episodeTitle,
  path: e.filePath,
  size: e.fileSize || 0,
  quality: e.quality,
  container: entryContainer(e),
  subtitles: e.subtitlePaths.length > 0,
  addedAt: e.downloadedAt || 0,
  entry: e,
});

function fromDrive(t: DriveTitle): LocalFile[] {
  return t.files.map((f) => {
    const ep = t.isShow ? parseEpisode(f.name, f.path) : {};
    return {
      id: f.path,
      season: ep.season,
      episode: ep.episode,
      path: f.path,
      size: f.size,
      quality: t.quality,
      container: (f.path.match(/\.([a-z0-9]{2,5})$/i)?.[1] ?? "").toUpperCase(),
      subtitles: !!f.subs?.length,
      addedAt: f.addedAt ?? 0,
    };
  });
}

/** Specials after the seasons, a file with no number after the episodes. */
const seasonRank = (f: LocalFile) => (f.episode == null ? 1e6 : f.season === 0 ? 1e5 : f.season ?? 1);
const inOrder = (a: LocalFile, b: LocalFile) =>
  seasonRank(a) - seasonRank(b) || (a.episode ?? 0) - (b.episode ?? 0) || naturalCompare(a.name || a.path, b.name || b.path);

function finish(t: Omit<LocalTitle, "size" | "quality" | "addedAt">): LocalTitle {
  const files = [...t.files].sort(inOrder);
  return {
    ...t,
    files,
    size: files.reduce((n, f) => n + f.size, 0),
    quality: files.reduce<number | undefined>((q, f) => (f.quality ? Math.max(q ?? 0, f.quality) : q), undefined),
    addedAt: files.reduce((n, f) => Math.max(n, f.addedAt), 0),
  };
}

export function localTitles(downloads: DownloadedTitleGroup[], drive: DriveTitle[]): LocalTitle[] {
  const titles = downloads.map((g): Omit<LocalTitle, "size" | "quality" | "addedAt"> => ({
    id: g.canonicalKey,
    key: g.entries.every(isUnidentified) ? undefined : g.canonicalKey,
    media: g.media,
    kind: g.isFilm ? "movie" : g.media.kind === "anime" ? "anime" : "tv",
    isFilm: g.isFilm,
    files: g.entries.map(fromEntry),
    keys: [...new Set([g.canonicalKey, g.media.key, ...g.entries.map((e) => e.mediaKey)])],
  }));
  const byKey = new Map(titles.flatMap((t) => t.keys.map((k) => [k, t] as const)));
  for (const d of drive) {
    // A show's file matched to a film (or the other way round) is a wrong match, not that title.
    const media = d.media && isFilmMedia(d.media) !== d.isShow ? d.media : undefined;
    const canonical = (media as MediaDetail | undefined)?.canonicalKey;
    const same = media && (byKey.get(media.key) ?? (canonical ? byKey.get(canonical) : undefined));
    if (same) {
      same.files.push(...fromDrive(d));
      same.drive ??= d;
      continue;
    }
    const t = {
      id: `drive:${d.id}`,
      key: media?.key,
      media: media ?? ({ key: `drive:${d.id}`, kind: d.isShow ? "tv" : "movie", title: d.title, year: d.year, genres: [], overview: "" } as unknown as Media),
      kind: (d.isShow ? (media?.kind === "anime" ? "anime" : "tv") : "movie") as LocalKind,
      isFilm: !d.isShow,
      files: fromDrive(d),
      keys: media ? [media.key, ...(canonical ? [canonical] : [])] : [],
      drive: d,
    };
    titles.push(t);
    for (const k of t.keys) byKey.set(k, t);
  }
  return titles.map(finish);
}

/* ---------------------------------------------------------------------------- watching */

export interface FileState {
  watched: boolean;
  /** 0 to 1 while it is part-way. */
  part: number;
  at?: number;
  seconds?: number;
  minutesLeft?: number;
}

const stateOf = (ep: EpisodeProgress | undefined): FileState => {
  const watched = Boolean(ep && (ep.completed || isDone(ep.position, ep.duration)));
  if (!ep || watched || ep.position <= RESUME_MIN_SEC) return { watched, part: 0, at: ep?.updatedAt };
  return {
    watched,
    part: ep.duration > 0 ? Math.min(0.99, ep.position / ep.duration) : 0.03,
    at: ep.updatedAt,
    seconds: ep.position,
    minutesLeft: ep.duration > 0 ? Math.max(1, Math.round((ep.duration - ep.position) / 60)) : undefined,
  };
};

const NOTHING: FileState = { watched: false, part: 0 };

/** How far each file of a title was watched, in the order of its files. */
export function watchStates(t: LocalTitle): FileState[] {
  if (!t.keys.length) return t.files.map(() => NOTHING);
  const map = getEpisodesMap(t.keys[0], t.keys.slice(1));
  return t.files.map((f) => {
    if (t.isFilm) return stateOf(map.main);
    if (f.episode == null) return NOTHING;
    const s = f.season ?? 1;
    return stateOf(map[`s${s}:e${f.episode}`] ?? (f.season == null ? map[`s0:e${f.episode}`] : undefined));
  });
}

/** What Play plays: the episode left part-way, else the one after the last watched, else the first unwatched. */
export function nextFile(states: FileState[]): number {
  let part = -1;
  states.forEach((s, i) => {
    if (s.part > 0 && (part < 0 || (s.at ?? 0) > (states[part].at ?? 0))) part = i;
  });
  if (part >= 0) return part;
  const last = states.reduce((n, s, i) => (s.watched ? i : n), -1);
  const after = states.findIndex((s, i) => i > last && !s.watched);
  if (after >= 0) return after;
  return Math.max(0, states.findIndex((s) => !s.watched));
}

export const canPlay = (t: LocalTitle, f: LocalFile) => Boolean(f.entry || t.key);

export function playUrl(t: LocalTitle, f: LocalFile): string {
  const key = f.entry ? f.entry.canonicalKey || f.entry.mediaKey : t.key ?? t.media.key;
  const params = new URLSearchParams();
  if (!t.isFilm) {
    params.set("s", String(f.season ?? 1));
    if (f.episode != null) params.set("e", String(f.episode));
  }
  const audio = f.entry?.audio;
  if (audio && audio !== "dual" && audio !== "unknown") params.set("a", audio);
  params.set("srv", f.entry ? "downloads" : "local");
  return `/watch/${encodeKey(key)}?${params}`;
}

export const codeOf = (t: LocalTitle, f: LocalFile) =>
  t.isFilm || f.episode == null ? "" : f.season === 0 ? `Special ${f.episode}` : `S${f.season ?? 1} E${f.episode}`;

/* ---------------------------------------------------------------------------- seasons */

export interface LocalSeason {
  id: string;
  label: string;
  files: { file: LocalFile; at: number }[];
  /** How many episodes the season has, where the catalogue says. */
  total?: number;
  /** How many of them are here (two copies of one count once). */
  have: number;
}

export function seasonsOf(t: LocalTitle): LocalSeason[] {
  const out = new Map<string, LocalSeason>();
  t.files.forEach((file, at) => {
    const n = file.season ?? 1;
    const id = file.episode == null ? "other" : String(n);
    let s = out.get(id);
    if (!s) {
      const known = n === 0 ? t.media.specials?.[0] : t.media.seasons?.find((x) => x.number === n);
      s = { id, label: id === "other" ? "Other files" : n === 0 ? "Specials" : `Season ${n}`, files: [], total: id === "other" || n === 0 ? undefined : known?.episodeCount, have: 0 };
      out.set(id, s);
    }
    s.files.push({ file, at });
  });
  for (const s of out.values()) {
    s.have = new Set(s.files.map((x) => x.file.episode)).size;
    if (s.total && s.total < s.have) s.total = undefined;
  }
  return [...out.values()];
}

/* ---------------------------------------------------------------------------- finding */

export type LocalFilter = "all" | LocalKind;
export const SORTS: { id: DownloadVaultSort; label: string }[] = [
  { id: "watching", label: "Watching first" },
  { id: "recent", label: "Recently added" },
  { id: "title", label: "A to Z" },
  { id: "year", label: "Newest release" },
  { id: "size", label: "Largest" },
];

const watching = (states: FileState[]): VaultWatchState => ({
  lastWatchedAt: states.reduce((n, s) => Math.max(n, s.at ?? 0), 0),
  unwatched: states.filter((s) => !s.watched).length,
  inProgress: states.some((s) => s.part > 0),
});

export function sortTitles(titles: LocalTitle[], by: DownloadVaultSort, states: (t: LocalTitle) => FileState[] = watchStates): LocalTitle[] {
  const name = (a: LocalTitle, b: LocalTitle) => naturalCompare(a.media.title, b.media.title);
  const copy = [...titles];
  if (by === "title") return copy.sort(name);
  if (by === "year") return copy.sort((a, b) => (b.media.year ?? 0) - (a.media.year ?? 0) || name(a, b));
  if (by === "size") return copy.sort((a, b) => b.size - a.size || name(a, b));
  if (by === "watching") {
    const w = new Map(copy.map((t) => [t, watching(states(t))] as const));
    const recent = (t: LocalTitle) => (vaultShelf(w.get(t)!) === 1 ? t.addedAt : w.get(t)!.lastWatchedAt);
    return copy.sort((a, b) => vaultShelf(w.get(a)!) - vaultShelf(w.get(b)!) || recent(b) - recent(a) || name(a, b));
  }
  return copy.sort((a, b) => b.addedAt - a.addedAt || name(a, b));
}

const plain = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** By title, original title, year, or the name of an episode that is here. */
export function matches(t: LocalTitle, query: string): boolean {
  const words = plain(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = plain([t.media.title, t.media.originalTitle, t.media.year, ...t.files.map((f) => f.name)].filter(Boolean).join(" "));
  return words.every((w) => hay.includes(w));
}
