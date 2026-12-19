import { naturalCompare } from "./downloads";
import { normTitle } from "./format";
import { cached } from "./cache";
import { searchAll } from "./search";
import type { Media } from "./types";
import { isFilm } from "./types";
import { useEffect, useMemo, useRef, useState } from "react";
import { driveGroupOf, isInsideFolder, parseEpisode, scanErrors, scanLibrary, type LibFile } from "../sources/local";
import { getDriveMatches, useDriveMatches } from "./driveMatch";
import { useSettings } from "./settings";

export { parseName } from "../sources/local";

/** One title on disk: a movie file, or every episode file of a show grouped together. */
export interface DriveTitle {
  id: string;
  title: string;
  year?: number;
  files: LibFile[];
  size: number;
  quality?: number;
  hdr?: string;
  audio?: string;
  dual: boolean;
  isShow: boolean;
  season?: number;
  media?: Media;
}

const tags = (s: string) => {
  const q = s.match(/(2160|1080|720|576|480)p|\b(4k|uhd)\b/i);
  const quality = q ? (q[1] ? Number(q[1]) : 2160) : undefined;
  const hdr = /\b(dv|dolby[ ._-]?vision)\b/i.test(s) ? "DV" : /\bhdr10\+/i.test(s) ? "HDR10+" : /\bhdr(10)?\b/i.test(s) ? "HDR10" : undefined;
  const audio = /atmos/i.test(s) ? "Atmos" : /truehd/i.test(s) ? "TrueHD" : /dts-?hd/i.test(s) ? "DTS-HD" : /\bdts\b/i.test(s) ? "DTS" : /e?ac3|ddp?5\.1/i.test(s) ? "Dolby 5.1" : /aac/i.test(s) ? "AAC" : undefined;
  return { quality, hdr, audio, dual: /dual[ ._-]?audio|multi[ ._-]?audio/i.test(s) };
};

/** Group raw files into titles: episodes collapse into their show, using the folder name when the file name is just "01.mkv". */
export function groupDrive(files: LibFile[]): DriveTitle[] {
  const map = new Map<string, DriveTitle>();
  for (const f of files) {
    const g = driveGroupOf(f);
    if (!g) continue;
    const { id, title, year, isShow, season } = g;
    const t = tags(f.path);
    const cur = map.get(id);
    if (cur) {
      cur.files.push(f);
      cur.size += f.size;
      cur.quality = Math.max(cur.quality ?? 0, t.quality ?? 0) || undefined;
      cur.hdr ??= t.hdr;
      cur.audio ??= t.audio;
      cur.dual ||= t.dual;
    } else {
      map.set(id, { id, title, year, files: [f], size: f.size, isShow, season, ...t });
    }
  }
  for (const g of map.values()) {
    g.files.sort((a, b) => {
      const ea = parseEpisode(a.name, a.path);
      const eb = parseEpisode(b.name, b.path);
      return (ea.season ?? 0) - (eb.season ?? 0) || (ea.episode ?? 0) - (eb.episode ?? 0) || naturalCompare(a.name, b.name);
    });
  }
  return [...map.values()].sort((a, b) => naturalCompare(a.title, b.title));
}

export type DriveSort = "title" | "count" | "size";

/** Sort grouped Drive library entries by natural title, episode/file count, or disk size. */
export function sortDriveGroups(titles: DriveTitle[], sortBy: DriveSort): DriveTitle[] {
  const copy = [...titles];
  switch (sortBy) {
    case "count":
      return copy.sort((a, b) => b.files.length - a.files.length || naturalCompare(a.title, b.title));
    case "size":
      return copy.sort((a, b) => b.size - a.size || naturalCompare(a.title, b.title));
    case "title":
    default:
      return copy.sort((a, b) => naturalCompare(a.title, b.title));
  }
}

/** Find the catalog entry for a title on disk, cached for a week. */
export async function matchDrive(t: DriveTitle): Promise<Media | undefined> {
  return cached(`drive:${t.id}`, 7 * 24 * 3600_000, async () => {
    const res = await searchAll(t.title);
    const n = normTitle(t.title);
    const fit = (m: Media) =>
      (normTitle(m.title) === n || normTitle(m.originalTitle ?? "") === n) && (!t.year || !m.year || Math.abs(m.year - t.year) <= 1);
    const kindOk = (m: Media) => (t.isShow ? !isFilm(m) : isFilm(m));
    // No results usually means offline: throw so the miss isn't cached for a week.
    if (!res.length) throw new Error("no results");
    // Only accept a near title (no "first result of any kind" guess, which matched Sample.mkv to random shows).
    const near = (m: Media) => {
      const mt = normTitle(m.title);
      return (mt.startsWith(n) || n.startsWith(mt)) && Math.min(mt.length, n.length) >= 3 && (!t.year || !m.year || Math.abs(m.year - t.year) <= 1);
    };
    return res.find((m) => fit(m) && kindOk(m)) ?? res.find(fit) ?? res.find((m) => near(m) && kindOk(m)) ?? null;
  }).then((m) => m ?? undefined);
}

export const fmtSize = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
export const qualityBadge = (q?: number) => (q && q >= 2160 ? "4K" : q && q >= 720 ? "HD" : "SD");


/** Everything on the user's drive, grouped and matched to the catalog. */
export function useDrive(force = 0) {
  const s = useSettings();
  const [state, setState] = useState<{ loading: boolean; titles: DriveTitle[]; files: number; at?: number; error?: string; warning?: string }>({ loading: true, titles: [], files: 0 });
  const paths = s.libraryPaths.join("|");
  const attemptedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    let live = true;
    attemptedRef.current = new Set();
    if (!s.libraryPaths.length) {
      setState({ loading: false, titles: [], files: 0 });
      return;
    }
    setState((x) => ({ ...x, loading: true }));
    const dl = s.downloadsPath;
    scanLibrary(s.libraryPaths, force > 0)
      .then((all) => {
        if (!live) return;
        // A downloads folder inside a library folder: its files show as downloads, not twice.
        const files = all.filter((f) => !isInsideFolder(f.path, dl));
        const titles = groupDrive(files);
        const errs = scanErrors();
        const warning = errs.length ? `Couldn't read ${errs.map((e) => e.path).join(", ")} (${errs[0].message})` : undefined;
        setState({ loading: false, titles, files: files.length, at: Date.now(), warning });
        const pending = new Map<string, Media>();
        let flushTimer: number | undefined;
        const flush = () => {
          flushTimer = undefined;
          if (!live || pending.size === 0) return;
          const batch = new Map(pending);
          pending.clear();
          setState((x) => ({
            ...x,
            titles: x.titles.map((y) => {
              const media = batch.get(y.id);
              return media ? { ...y, media } : y;
            }),
          }));
        };
        const queue = [...titles];
        const concurrency = Math.min(3, queue.length);
        const runWorker = async () => {
          while (live && queue.length > 0) {
            const t = queue.shift();
            if (!t) break;
            try {
              if (getDriveMatches()[t.id]) continue;
              attemptedRef.current.add(t.id);
              const media = await matchDrive(t);
              if (!live || !media) continue;
              pending.set(t.id, media);
              if (flushTimer === undefined) {
                flushTimer = window.setTimeout(flush, 150);
              }
            } catch {
              // Ignore failed metadata match for a single local title
            }
          }
        };
        void Promise.all(Array.from({ length: concurrency }, runWorker)).then(() => {
          if (flushTimer !== undefined) window.clearTimeout(flushTimer);
          flush();
        });
      })
      .catch((e) => live && setState({ loading: false, titles: [], files: 0, error: String(e?.message ?? e) }));
    return () => {
      live = false;
    };
  }, [paths, force, s.downloadsPath]); // eslint-disable-line react-hooks/exhaustive-deps
  // Titles the viewer chose win over the automatic match.
  const chosen = useDriveMatches();
  // When a viewer clears a manual override on a tile that never ran auto-matching, match it now.
  useEffect(() => {
    if (state.loading) return;
    const missing = state.titles.filter((t) => !t.media && !chosen[t.id] && !attemptedRef.current.has(t.id));
    if (!missing.length) return;
    let live = true;
    for (const t of missing) attemptedRef.current.add(t.id);
    void Promise.all(
      missing.map(async (t) => {
        try {
          const media = await matchDrive(t);
          if (!live || !media || getDriveMatches()[t.id]) return;
          setState((x) => ({
            ...x,
            titles: x.titles.map((y) => (y.id === t.id && !y.media ? { ...y, media } : y)),
          }));
        } catch {
          // Leave unmatched on error
        }
      }),
    );
    return () => {
      live = false;
    };
  }, [chosen, state.loading, state.titles]);
  return useMemo(() => ({ ...state, titles: state.titles.map((t) => (chosen[t.id] ? { ...t, media: chosen[t.id] as Media } : t)) }), [state, chosen]);
}
