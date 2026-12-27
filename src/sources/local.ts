import { invoke, convertFileSrc, isTauri } from "@tauri-apps/api/core";
import { getDriveMatches, isMatchFor } from "../lib/driveMatch";
import { normTitle } from "../lib/format";
import type { PlaybackRequest } from "../lib/types";
import { isFilm } from "../lib/types";
import {
  codecToSubtitleFormat,
  inferSubtitleMeta,
  type EmbeddedSubtitle,
  type SourceProvider,
  type StreamCandidate,
  type SubtitleTrack,
} from "./types";

export interface LibFile {
  path: string;
  name: string;
  size: number;
  /** When it was put there (milliseconds), where Windows says. */
  addedAt?: number;
  /** Sidecar .srt/.vtt/.ass/.ssa files found next to the video (or in Subs/ subfolders). */
  subs?: string[];
}

export interface ScanError {
  path: string;
  message: string;
}

interface IndexCacheEntry {
  at: number;
  files: LibFile[];
  errors: ScanError[];
}

/** Files added to a library folder outside the app show up after this long, without a Rescan. */
const SCAN_FRESH_MS = 5 * 60_000;
const indexCache = new Map<string, IndexCacheEntry>();
const scanningCache = new Map<string, Promise<LibFile[]>>();
/** In-flight scans that were forced (a Rescan): another forced ask joins rather than re-walking. */
const forcedScans = new Set<Promise<LibFile[]>>();
let lastScanErrors: ScanError[] = [];

function normalizeScanKey(paths: string[]): string {
  return [...new Set(paths.map((p) => p.replace(/[\\/]+$/, "").toLowerCase()).filter(Boolean))]
    .sort()
    .join("|");
}

/** Folders that failed on the last scan (unplugged drive, permissions). */
export const scanErrors = () => lastScanErrors;

/** Forget the directory scan cache so the next lookup re-walks the library folders. */
export function clearLocalScanCache() {
  indexCache.clear();
  lastScanErrors = [];
}

/** Scan the library folders (Rust side walks the disk) with a 5 minute cache per root set. */
export async function scanLibrary(
  paths: string[],
  force = false,
  opts?: { registerRoots?: boolean },
): Promise<LibFile[]> {
  if (!isTauri() || !paths.length) return [];
  const registerRoots = opts?.registerRoots ?? true;
  const key = normalizeScanKey(paths);
  const inflight = scanningCache.get(key);
  // Every source and screen asking for the same roots shares one walk of the disk, and one
  // already under way is fresher than the cache (a Rescan elsewhere on the screen started it).
  if (inflight && (!force || forcedScans.has(inflight))) return inflight;
  const cached = indexCache.get(key);
  if (!force && cached && Date.now() - cached.at < SCAN_FRESH_MS) {
    lastScanErrors = cached.errors;
    return cached.files;
  }
  const p = invoke<{ files: LibFile[]; errors: ScanError[] }>("scan_library", { paths, registerRoots })
    .then((r) => {
      // A scan where every folder failed (drive unplugged) isn't cached: plugging it back in works at once.
      const allFailed = !r.files.length && r.errors.length > 0;
      const entry: IndexCacheEntry = {
        at: allFailed ? 0 : Date.now(),
        files: r.files,
        errors: r.errors,
      };
      indexCache.set(key, entry);
      if (registerRoots) lastScanErrors = r.errors;
      return r.files;
    })
    .finally(() => {
      if (scanningCache.get(key) === p) scanningCache.delete(key);
      forcedScans.delete(p);
    });
  scanningCache.set(key, p);
  if (force) forcedScans.add(p);
  return p;
}

/** `path` is `folder` itself or inside it (not merely a name that starts the same, "Media2"). */
export function isInsideFolder(path: string, folder: string | null | undefined): boolean {
  if (!folder) return false;
  const norm = (s: string) => s.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const p = norm(path);
  const f = norm(folder);
  return !!f && (p === f || p.startsWith(f + "\\"));
}

/** The part of a path below whichever library folder holds it ("D:\Media\Show\01.mkv" → "Show\01.mkv"). */
export function relativeToLibrary(path: string, roots: string[]) {
  const norm = (s: string) => s.replace(/[\\/]+$/, "").toLowerCase();
  const lower = path.toLowerCase();
  const root = roots.map(norm).filter((r) => lower.startsWith(r + "\\") || lower.startsWith(r + "/")).sort((a, b) => b.length - a.length)[0];
  return root ? path.slice(root.length + 1) : path;
}

/** Strip a real video extension only ("Dune.2021" is a stem, not "Dune" + ".2021"). */
export const stripExt = (name: string) => name.replace(/\.(mkv|mp4|m4v|webm|mov|ts|m3u8|avi)$/i, "");

const QUALITY_RX = /(2160|1080|720|576|480)p|\b4k\b/i;
export function qualityOf(name: string) {
  const m = name.match(QUALITY_RX);
  if (!m) return undefined;
  return m[0].toLowerCase() === "4k" ? 2160 : Number(m[1]);
}

export interface EpisodeInfo {
  season?: number;
  episode?: number;
  /** Last episode in a multi-episode file ("S01E01E02", "S01E01-E03"). */
  last?: number;
}

/**
 * Pull season/episode from common naming schemes:
 * "S01E02", "S01E01E02", "1x02", "Show - 02", "[Group] Show - 02 [1080p]", "Ep 02", and a bare
 * "01.mkv" inside a "Season 1" folder (pass the full path so the folder can supply the season).
 * Years ("Stargate.1994") and codec tags ("x264") are never read as episode numbers.
 */
export function parseEpisode(name: string, path = ""): EpisodeInfo {
  const base = stripExt(name).replace(/_/g, " ").replace(/\[[^\]]*\]/g, " ");
  let m = base.match(/\bs(\d{1,2})[ ._-]*e(\d{1,4})(?:[ ._-]*-?[ ._-]*e(\d{1,4}))?(?!\d)/i)
    || base.match(/(?<![a-z\d])(\d{1,2})x(\d{2,3})(?:-(\d{2,3}))?\b/i);
  if (m) return { season: Number(m[1]), episode: Number(m[2]), ...(m[3] ? { last: Number(m[3]) } : {}) };
  const folder = path.match(/[\\/](?:season|series|s)[ ._-]*(\d{1,2})[\\/][^\\/]*$/i)?.[1];
  const season = folder ? Number(folder) : undefined;
  const notYear = (n: string) => !/^(19|20)\d{2}$/.test(n);
  m = base.match(/(?<![a-z])(?:ep(?:isode)?|e)[ .]?(\d{1,4})\b/i) || base.match(/ - (\d{1,4})(?:v\d)?\b/)
    || base.trim().match(/^(\d{1,3})(?:v\d)?$/)
    || (season != null ? base.trim().match(/^(\d{1,3})\b/) : null);
  if (m && notYear(m[1])) return { ...(season != null ? { season } : {}), episode: Number(m[1]) };
  return season != null ? { season } : {};
}

const TAG_RX = /\b(2160p|1080p|720p|576p|480p|4k|uhd|hdr10\+?|hdr|dv|dolby[ ._-]?vision|x26[45]|h\.?26[45]|hevc|avc|web[ ._-]?(dl|rip)?|blu[ ._-]?ray|bdrip|brrip|remux|dts(-?hd)?|truehd|atmos|aac|ac3|eac3|ddp?5\.1|5\.1|7\.1|dual[ ._-]?audio|multi|dub(bed)?|proper|repack|extended|10bit|s\d{1,2}e\d{1,4}|s\d{1,2}|e\d{1,4}|\d{1,2}x\d{2,3})\b.*$/i;

/** "Neon.Ronin.S01E04.1080p.WEB.x265-GRP.mkv" → { title: "Neon Ronin" }, "Dust Prophet (2024).mkv" → { title, year } */
export function parseName(file: string) {
  let base = stripExt(file).replace(/\[[^\]]*\]/g, " ").replace(/_/g, " ");
  let year: number | undefined;
  // The release year is the LAST plausible year: "Blade Runner 2049 (2017)" is from 2017.
  const ys = [...base.matchAll(/[ ._([-]((?:19|20)\d{2})(?=[ ._)\]-]|$)/g)].filter((m) => Number(m[1]) <= new Date().getFullYear() + 1);
  const y = ys.at(-1);
  if (y && y.index != null && y.index > 0) {
    year = Number(y[1]);
    base = base.slice(0, y.index);
  }
  base = base.replace(TAG_RX, "").replace(/ - \d{1,4}(v\d)?\b.*$/, "");
  const title = base.replace(/[._]+/g, " ").replace(/\s*[-(]+\s*$/, "").replace(/\s+/g, " ").trim();
  return { title, year };
}

/**
 * Which title on disk a file belongs to, from its name: a film, or a show that its episodes share.
 * Uses the folder's name when the file is just "01.mkv". Null when there is no name to go by.
 */
export function driveGroupOf(f: Pick<LibFile, "name" | "path">): { id: string; title: string; year?: number; isShow: boolean; season?: number } | null {
  const ep = parseEpisode(f.name, f.path);
  const isShow = ep.episode != null;
  let { title, year } = parseName(f.name);
  if (isShow && title.length < 2) {
    // "Show/Season 1/01.mkv": walk up past "Season N" folders.
    const folder = f.path.split(/[\\/]/).slice(0, -1).reverse().find((p) => !/^(season|s)\s*\d+$/i.test(p.trim()));
    ({ title, year } = parseName(folder ?? f.name));
  }
  if (title.length < 2) return null;
  return { id: normTitle(title) + (isShow ? ":show" : `:${year ?? ""}`), title, year, isShow, season: ep.season };
}

/** Title appears in the file/folder names as whole words ("Up" doesn't match "Upgrade" or "Backup"). */
export function titleMatches(hay: string, req: Pick<PlaybackRequest, "media">) {
  const f = ` ${normTitle(hay)} `;
  return [req.media.title, req.media.originalTitle, ...(req.media.synonyms ?? [])]
    .filter((t): t is string => Boolean(t))
    .some((t) => {
      const n = normTitle(t);
      if (!n) return false;
      // One-letter titles ("X", "M") would match any stray letter: require them to lead the name.
      return n.length > 1 ? f.includes(` ${n} `) : f.startsWith(` ${n} `);
    });
}

/** "Show.S01E02.en.forced.ass" next to "Show.S01E02.mkv" -> English · Forced (ass, sidecar). */
export function sidecarTrack(subPath: string, videoName: string): SubtitleTrack {
  const file = subPath.split(/[\\/]/).pop() ?? subPath;
  const dot = file.lastIndexOf(".");
  const stem = dot >= 0 ? file.slice(0, dot) : file;
  const ext = dot >= 0 ? file.slice(dot) : "";
  const videoStem = stripExt(videoName);
  // Only the part after the video's own name says anything about the track.
  const rest = stem.toLowerCase().startsWith(videoStem.toLowerCase()) ? stem.slice(videoStem.length) : stem;
  const cleanedRest = rest.replace(/^[ ._-]+/, "");
  const meta = inferSubtitleMeta(`${cleanedRest || "sub"}${ext}`);
  const isTagOnly = /^(?:forced|sdh|hi|cc|signs|default)$/i.test(cleanedRest);
  const label = meta.lang === "und" && cleanedRest && !isTagOnly ? cleanedRest : meta.label;
  return {
    lang: meta.lang,
    label,
    url: convertFileSrc(subPath),
    ...(meta.format ? { format: meta.format } : {}),
    isDefault: meta.isDefault,
    isForced: meta.isForced,
    isHearingImpaired: meta.isHearingImpaired,
    source: "sidecar",
  };
}

function embeddedTrack(s: EmbeddedSubtitle): SubtitleTrack {
  const rawTitle = s.title?.trim() || undefined;
  const meta = inferSubtitleMeta("", s.lang ?? undefined, rawTitle);
  const format = codecToSubtitleFormat(s.codec) ?? meta.format;
  const isDefault = Boolean(s.isDefault || meta.isDefault);
  const isForced = Boolean(s.isForced || meta.isForced);
  const isHearingImpaired = Boolean(s.isHearingImpaired || meta.isHearingImpaired);

  const langOnlyLabel = meta.lang !== "und" ? inferSubtitleMeta("", meta.lang).label : "Subtitles";
  let label = meta.label;
  if (rawTitle && meta.lang !== "und" && !rawTitle.toLowerCase().includes(langOnlyLabel.toLowerCase())) {
    label = `${langOnlyLabel} · ${rawTitle}`;
  }
  if (isForced && !/forced|signs/i.test(label)) label = `${label} · Forced`;
  if (isHearingImpaired && !/\b(?:sdh|hi|cc)\b|hearing/i.test(label)) label = `${label} · SDH`;

  return {
    lang: meta.lang,
    label,
    url: `embedded://${s.index}`,
    ...(format ? { format } : {}),
    isDefault,
    isForced,
    isHearingImpaired,
    source: "embedded",
    streamIndex: s.index,
  };
}

/** Does this file hold the requested episode? Handles multi-episode files and anime absolute numbering. */
export function episodeMatches(ep: EpisodeInfo, req: Pick<PlaybackRequest, "season" | "episode" | "absolute">) {
  const epNum = ep.episode;
  if (req.episode == null || epNum == null) return false;
  const inFile = (n: number) => n >= epNum && n <= (ep.last ?? epNum);
  if (ep.season != null && req.season != null) return ep.season === req.season && inFile(req.episode);
  // File has no season ("Show - 26.mkv"): it's absolute numbering, or season 1.
  if (ep.season == null && req.season != null && req.season > 1) return req.absolute != null && inFile(req.absolute);
  return inFile(req.episode) || (req.absolute != null && inFile(req.absolute));
}

const YEAR_RX = /[ ._([-]((?:19|20)\d{2})(?=[ ._)\]-]|$)/g;
const fileYear = (name: string) => {
  const ys = [...name.matchAll(YEAR_RX)].map((m) => Number(m[1])).filter((y) => y <= new Date().getFullYear() + 1);
  return ys.at(-1);
};
const DUB_RX = /\b(dub|dubbed|eng(lish)?[ ._-]?dub)\b/i;
const DUAL_RX = /\b(dual[ ._-]?audio|multi[ ._-]?audio)\b/i;
const SUB_RX = /\b(sub|subbed|raw|jpn|japanese)\b/i;

const SUB_PROBE_CACHE = new Map<string, EmbeddedSubtitle[]>();
const MAX_SUB_PROBE_CACHE = 500;
const SUB_PROBE_TIMEOUT_MS = 1500;

async function probeEmbeddedSubtitles(file: LibFile, signal?: AbortSignal): Promise<EmbeddedSubtitle[]> {
  const cacheKey = `${file.path}|${file.size}`;
  const hit = SUB_PROBE_CACHE.get(cacheKey);
  if (hit) {
    SUB_PROBE_CACHE.delete(cacheKey);
    SUB_PROBE_CACHE.set(cacheKey, hit);
    return hit;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timed = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), SUB_PROBE_TIMEOUT_MS);
  });
  const aborted = signal
    ? new Promise<"aborted">((resolve) => {
        if (signal.aborted) return resolve("aborted");
        signal.addEventListener("abort", () => resolve("aborted"), { once: true });
      })
    : null;
  try {
    const call = invoke<EmbeddedSubtitle[]>("probe_local_subtitles", { path: file.path }).then(
      (r) => ({ ok: true as const, value: r }),
      () => ({ ok: false as const }),
    );
    const racers: Promise<unknown>[] = [call, timed];
    if (aborted) racers.push(aborted);
    const winner = await Promise.race(racers);
    if (winner === "timeout" || winner === "aborted") return [];
    const res = winner as { ok: true; value: EmbeddedSubtitle[] } | { ok: false };
    if (!res.ok || !Array.isArray(res.value)) return [];
    if (SUB_PROBE_CACHE.size >= MAX_SUB_PROBE_CACHE) {
      const oldest = SUB_PROBE_CACHE.keys().next().value;
      if (oldest !== undefined) SUB_PROBE_CACHE.delete(oldest);
    }
    SUB_PROBE_CACHE.set(cacheKey, res.value);
    return res.value;
  } finally {
    clearTimeout(timer);
  }
}

/** What audio a file (or its folder) carries, from common release naming. */
export function audioOf(path: string): "sub" | "dub" | "dual" {
  if (DUAL_RX.test(path)) return "dual";
  return DUB_RX.test(path) ? "dub" : "sub";
}

/** Build a playable local StreamCandidate with sidecar and embedded text subtitle probing. */
export async function buildLocalStreamCandidate(
  file: LibFile,
  opts: {
    providerId: string;
    providerName: string;
    label?: string;
    quality?: number;
    audio?: "sub" | "dub" | "dual";
    signal?: AbortSignal;
    skipSubtitleProbe?: boolean;
    localWebReady?: boolean;
    localVideoCodec?: string;
  },
): Promise<StreamCandidate> {
  const canProbe = isTauri();
  const isHls = file.path.toLowerCase().endsWith(".m3u8");
  const sidecars = file.subs?.map((p) => sidecarTrack(p, file.name)) ?? [];
  const rawEmbedded =
    canProbe && !isHls && !opts.skipSubtitleProbe && !opts.signal?.aborted
      ? await probeEmbeddedSubtitles(file, opts.signal)
      : [];
  const embedded = Array.isArray(rawEmbedded)
    ? rawEmbedded
        .filter((sub) => sub && sub.isText !== false && typeof sub.index === "number")
        .map(embeddedTrack)
    : [];
  const subtitles = [...sidecars, ...embedded];
  return {
    providerId: opts.providerId,
    providerName: opts.providerName,
    label: opts.label ?? file.name + (opts.audio ? (opts.audio === "dual" ? " · dual audio" : ` · ${opts.audio}`) : ""),
    url: convertFileSrc(file.path),
    kind: isHls ? "hls" : "file",
    via: "direct",
    ...(isHls ? {} : { localPath: file.path }),
    ...(opts.localWebReady ? { localWebReady: true } : {}),
    ...(opts.localVideoCodec ? { localVideoCodec: opts.localVideoCodec } : {}),
    quality: opts.quality ?? qualityOf(file.name),
    ...(opts.audio ? { audio: opts.audio } : {}),
    ...(file.subs !== undefined || subtitles.length ? { subtitles } : {}),
  };
}

export const localProvider: SourceProvider = {
  id: "local",
  name: "Local library",
  category: "local",
  priority: 60,
  isEnabled: (s) => s.libraryPaths.length > 0,
  async find(req, s, signal) {
    if (signal?.aborted) return [];
    const files = await scanLibrary(s.libraryPaths);
    if (signal?.aborted) return [];
    const picks = getDriveMatches();
    const anyChosen = Object.keys(picks).length > 0;
    const matched: { file: LibFile; audio?: "sub" | "dub" | "dual" }[] = [];
    const dubFallbacks: { file: LibFile }[] = [];
    for (const f of files) {
      // Match against the file name plus its parent folders, since many libraries are "Show/Season 1/01.mkv".
      // Only folders inside the library count: the library's own location ("D:\Home\…") is not a title.
      const hay = relativeToLibrary(f.path, s.libraryPaths).split(/[\\/]/).slice(-3).join(" ");
      const group = anyChosen ? driveGroupOf(f) : null;
      const pick = group ? picks[group.id] : undefined;
      // The viewer said what this file is: that decides, whatever its name looks like.
      if (pick ? !isMatchFor(pick, req.media) : !titleMatches(hay, req)) continue;
      const ep = parseEpisode(f.name, f.path);
      // An anime film (kind "anime", format "MOVIE") is a film even if a stale link passed ?e=1.
      if (req.episode != null && !isFilm(req.media)) {
        if (!episodeMatches(ep, req)) continue;
      } else if (!pick) {
        // A film request never plays an episode file, nor a same-named film from another year (Dune 1984 vs 2021).
        if (ep.episode != null) continue;
        const y = fileYear(hay);
        if (y && req.media.year && Math.abs(y - req.media.year) > 1) continue;
      }
      // One anime entry, two audio tracks: keep explicit audio matches first, and fall back to
      // untagged local files (e.g. dual/embedded-audio MKVs) if a dub is requested with no explicit dub file.
      const audio = audioOf(hay);
      const untagged = !DUAL_RX.test(hay) && !DUB_RX.test(hay) && !SUB_RX.test(hay);
      if (req.audio && audio !== "dual" && audio !== req.audio) {
        if (req.audio === "dub" && untagged) dubFallbacks.push({ file: f });
        continue;
      }
      matched.push({ file: f, audio: req.audio ? audio : undefined });
    }
    const chosen = matched.length ? matched : dubFallbacks.map(({ file }) => ({ file, audio: undefined }));

    return Promise.all(
      chosen.map(({ file: f, audio }) =>
        buildLocalStreamCandidate(f, {
          providerId: "local",
          providerName: "Local library",
          audio,
          signal,
        }),
      ),
    );
  },
};
