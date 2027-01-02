import { getDetail } from "./catalog";
import {
  compactSnapshot,
  downloadsReady,
  getDownloadedEntries,
  listFoundFiles,
  organizeDownloadedVault,
  setFileIdentity,
  sizeTmdbArt,
  type DownloadedEntry,
  type OrganizeVaultResult,
  type TitleIdentity,
} from "./downloads";
import { normTitle } from "./format";
import { searchAll } from "./search";
import { isFilm, type Media, type MediaDetail } from "./types";

/**
 * Videos the viewer put in the downloads folder themself. The engine lists them by file name under a
 * made-up `local:` key; here they are looked up in the catalogue, so they get their art, join the
 * show's other episodes, and count as saved everywhere in the app.
 *
 * Only a sure match is made without asking: the same title, of the same kind, from the same year,
 * and nothing else it could be. Everything else stays under its file name until the viewer says
 * what it is.
 */

export interface FoundTitle {
  /** The made-up key its files share. */
  key: string;
  title: string;
  year?: number;
  isFilm: boolean;
  anime: boolean;
  ids: string[];
}

const isFound = (e: DownloadedEntry) => e.providerId === "local-vault";
/** Listed by its file name only: the catalogue hasn't named it. */
export const isUnidentified = (e: DownloadedEntry) => isFound(e) && e.canonicalKey.startsWith("local:");

export function foundTitles(items: DownloadedEntry[]): FoundTitle[] {
  const by = new Map<string, FoundTitle>();
  for (const e of items) {
    if (!isUnidentified(e)) continue;
    const cur = by.get(e.canonicalKey);
    if (cur) {
      cur.ids.push(e.id);
      cur.year ??= e.year;
    } else {
      by.set(e.canonicalKey, { key: e.canonicalKey, title: e.title, year: e.year, isFilm: e.isFilm, anime: e.mediaKind === "anime", ids: [e.id] });
    }
  }
  return [...by.values()];
}

/** The one title it can be, or nothing. */
export function sureMatch(hits: readonly Media[], file: Pick<FoundTitle, "title" | "year" | "isFilm" | "anime">): Media | undefined {
  const name = normTitle(file.title);
  if (name.length < 2) return undefined;
  let fit = hits.filter(
    (m) => isFilm(m) === file.isFilm && [m.title, m.originalTitle].some((t) => !!t && normTitle(t) === name),
  );
  if (file.year) {
    const off = (m: Media) => (m.year ? Math.abs(m.year - file.year!) : 1);
    const same = fit.filter((m) => off(m) === 0);
    // A year either way: release dates differ between countries.
    fit = same.length ? same : fit.filter((m) => off(m) <= 1);
  }
  if (fit.length > 1 && file.anime) {
    const anime = fit.filter((m) => m.kind === "anime");
    if (anime.length) fit = anime;
  }
  return fit.length === 1 ? fit[0] : undefined;
}

export function identityFrom(media: Media, detail: MediaDetail): TitleIdentity {
  // A season of an anime is an entry of its own: its files belong to that season of the show.
  const season = [...(detail.seasons ?? [])].find((s) => s.key === media.key || s.cours?.some((c) => c.key === media.key))?.number;
  return {
    canonicalKey: detail.canonicalKey ?? detail.key,
    mediaKey: media.key,
    title: detail.title,
    mediaKind: detail.kind,
    isFilm: isFilm(detail),
    year: detail.year,
    posterUrl: sizeTmdbArt(detail.poster, "w500"),
    backdropUrl: sizeTmdbArt(detail.backdrop, "w1280"),
    logoUrl: sizeTmdbArt(detail.logo, "w500"),
    mediaSnapshot: compactSnapshot(detail, detail),
    // Season 1 may be numbered through the whole show, so only a later one says anything.
    season: season != null && season > 1 ? season : undefined,
  };
}

/* ------------------------------------------------------------- what the viewer said */

const NOT_KEY = "abx.foundFiles.no.v1";
const refused = (): string[] => {
  try {
    const raw = JSON.parse(localStorage.getItem(NOT_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((k) => typeof k === "string") : [];
  } catch {
    return [];
  }
};
const saveRefused = (keys: string[]) => {
  try {
    localStorage.setItem(NOT_KEY, JSON.stringify(keys.slice(-300)));
  } catch {
    /* storage full: it may be suggested again */
  }
};

/** The viewer says what these files are. Throws when it couldn't be saved. */
export async function nameFiles(ids: string[], media: Media): Promise<void> {
  const detail = await getDetail(media.key);
  await setFileIdentity(ids, identityFrom(media, detail));
}

/** "Not this title": back to the file's own name, and not looked up again. */
export async function unnameFiles(ids: string[]): Promise<void> {
  await setFileIdentity(ids, null);
  const keys = getDownloadedEntries().filter((e) => ids.includes(e.id)).map((e) => e.canonicalKey);
  saveRefused([...new Set([...refused(), ...keys])]);
}

/* ------------------------------------------------------------------------ the search */

/** Looked up since the app started: a title the catalogue doesn't have isn't asked for again. */
const tried = new Set<string>();
let naming: Promise<number> | null = null;

/** Looks up every file that only has its file name. Returns how many titles were named. */
export function identifyFoundFiles(): Promise<number> {
  naming ??= (async () => {
    let named = 0;
    const no = new Set(refused());
    for (const f of foundTitles(getDownloadedEntries())) {
      if (tried.has(f.key) || no.has(f.key) || f.title === "Untitled") continue;
      if (typeof navigator !== "undefined" && navigator.onLine === false) break;
      try {
        const match = sureMatch(await searchAll(f.title), f);
        if (match) {
          await setFileIdentity(f.ids, identityFrom(match, await getDetail(match.key)));
          named++;
        } else tried.add(f.key);
      } catch {
        // The catalogue didn't answer: the next look asks again.
      }
    }
    return named;
  })().finally(() => {
    naming = null;
  });
  return naming;
}

/** "Tidy folders": every file named first, so it goes to the right folder. */
export async function tidyFolders(): Promise<OrganizeVaultResult | null> {
  await listFoundFiles();
  await identifyFoundFiles();
  const res = await organizeDownloadedVault();
  void identifyFoundFiles();
  return res;
}

let lookedAt = 0;
const LOOK_AGAIN_MS = 60_000;

/** Lists files put in the folder since the last look, and names them. */
export async function lookForFiles(force = false): Promise<void> {
  if (!force && Date.now() - lookedAt < LOOK_AGAIN_MS) return;
  lookedAt = Date.now();
  await listFoundFiles();
  await identifyFoundFiles();
}

/** Startup comes first: this reads the whole folder and asks the catalogue. */
const FIRST_LOOK_MS = 8_000;

export function installFoundFiles(): () => void {
  const t = setTimeout(() => void downloadsReady(30_000).then(() => lookForFiles(true)), FIRST_LOOK_MS);
  return () => clearTimeout(t);
}

/** Vitest only. */
export function __resetFoundFilesForTest(): void {
  tried.clear();
  lookedAt = 0;
  naming = null;
}
