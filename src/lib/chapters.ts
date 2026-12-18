/**
 * Chapter markers carried by a local file (MKV/MP4), read by `probe_local_chapters`.
 * They mark the seek bar, name the stretch under the pointer, and, when they are titled like an
 * opening or ending, stand in for Skip Intro / Skip Credits. A file's own chapters are exact for
 * that file, so they win over AniSkip/TheIntroDB, which match a release by episode length.
 */
import type { SkipRange, SkipSegments } from "./skipSegments";

export interface Chapter {
  startSec: number;
  endSec: number;
  title?: string | null;
}

export type ChapterKind = "intro" | "outro" | "recap" | "preview";

const n = "(?:\\s*\\d+)?"; // "OP 2", "Ending1"
const KINDS: [ChapterKind, RegExp][] = [
  ["intro", new RegExp(`^(?:op${n}|opening${n}(?: (?:song|theme|credits|titles))?|intro|title sequence|main titles?)$`)],
  ["outro", new RegExp(`^(?:ed${n}|ending${n}(?: (?:song|theme|credits))?|end credits|ending credits|closing credits|credits|outro)$`)],
  ["preview", /^(?:preview|next episode preview|next episode|next time|episode preview|yokoku)$/],
  ["recap", /^(?:recap|previously|previously on.*|summary)$/],
];

/** What a chapter title says the stretch is, if it's one the player can skip. */
export function chapterKind(title?: string | null): ChapterKind | null {
  if (!title) return null;
  const t = title
    .toLowerCase()
    .replace(/[_\-–—:.()[\]]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  for (const [kind, re] of KINDS) if (re.test(t)) return kind;
  return null;
}

const INTRO_LEN: [number, number] = [15, 240];
const OUTRO_LEN: [number, number] = [15, 420];

/**
 * Skip ranges from chapter titles. Sanity bounds keep a mislabelled chapter from skipping half an
 * episode: an intro is 15 s to 4 min in the first 40%, credits 15 s to 7 min in the last 40%.
 */
export function skipFromChapters(chapters: Chapter[], durationSec?: number): Pick<SkipSegments, "intro" | "outro"> {
  const dur = durationSec && durationSec > 0 ? durationSec : Math.max(0, ...chapters.map((c) => c.endSec));
  if (!dur) return {};
  const fits = (c: Chapter, [min, max]: [number, number]) => {
    const len = Math.min(c.endSec, dur) - c.startSec;
    return len >= min && len <= max;
  };
  const intro = chapters.find((c) => chapterKind(c.title) === "intro" && c.startSec <= dur * 0.4 && fits(c, INTRO_LEN));
  const outro = [...chapters].reverse().find((c) => chapterKind(c.title) === "outro" && c.startSec >= dur * 0.6 && fits(c, OUTRO_LEN));
  const range = (c: Chapter): SkipRange => [c.startSec, Math.min(c.endSec, dur)];
  return { ...(intro ? { intro: range(intro) } : {}), ...(outro ? { outro: range(outro) } : {}) };
}

/** The file's own ranges first, then the looked-up ones, per part. */
export function preferFileSkip(file: Pick<SkipSegments, "intro" | "outro">, fetched: SkipSegments | null): SkipSegments | null {
  if (!file.intro && !file.outro) return fetched;
  return { ...(fetched ?? {}), intro: file.intro ?? fetched?.intro, outro: file.outro ?? fetched?.outro };
}

/** The chapter under a time, by title; untitled chapters read as nothing. */
export function chapterTitleAt(chapters: Chapter[], t: number): string | null {
  for (let i = chapters.length - 1; i >= 0; i--) {
    const c = chapters[i];
    if (t >= c.startSec && t < c.endSec) return c.title?.trim() || null;
  }
  return null;
}

/** Seek-bar tick positions: chapter starts, not the one at 0 or any in the last second. */
export function chapterTicks(chapters: Chapter[], durationSec: number): number[] {
  if (!(durationSec > 0) || chapters.length < 2) return [];
  const out: number[] = [];
  for (const c of chapters) {
    if (c.startSec > 1 && c.startSec < durationSec - 1 && !out.some((t) => Math.abs(t - c.startSec) < 1)) out.push(c.startSec);
  }
  return out;
}
