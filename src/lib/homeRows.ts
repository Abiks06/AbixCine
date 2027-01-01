import type { ProgressEntry } from "./progress";
import type { HotEntry } from "./hot";
import { isUnreleasedMedia } from "./normalizer";
import type { RecommendationRow, RecommendedPick } from "./recommend";
import type { PersonHit } from "./tmdb";
import { mixByTaste, type Lane, type Taste } from "./taste";
import { baseTitle } from "./titleBase";
import { isFilm, type Media } from "./types";

/** Home's first rows, in the order they are shown. What follows is made while someone goes down (lib/moreRows.ts). */
export const HOME_ROWS = ["next", "new", "because", "episodes", "hot", "maker", "gems", "list"] as const;
export type HomeRowId = (typeof HOME_ROWS)[number];

export interface HomeItem {
  media: Media;
  /** Where they stopped, for something already started. */
  entry?: ProgressEntry;
  /** The episode to open, for a show with a new one out. */
  play?: { season?: number; episode: number };
  /** Why it is here, in a few words. */
  note?: string;
  /** Someone rather than a title. `media` is then only their name and face (`asMedia`). */
  person?: PersonHit;
}

/** A row on any page of the new look. */
export interface TitleRow {
  id: string;
  title: string;
  items: HomeItem[];
  /** Which of its versions this is, for a row they can change: other titles, not more of them. */
  of?: string;
  /** What else it could show, listed behind its name. */
  pick?: { label: string; choices: { id: string; label: string; on: boolean }[]; onPick: (id: string) => void };
}

export interface HomeRow extends TitleRow {
  id: HomeRowId;
  /** What it was made from (`RecommendationRow.id`), so that no row further down is made from the same. */
  reason?: string;
}

export interface HomeRowsInput {
  offline: boolean;
  /** Nothing watched, saved, rated or chosen yet. */
  newcomer: boolean;
  taste: Taste;
  /** Started and unfinished, latest first. */
  going: readonly ProgressEntry[];
  picks: readonly RecommendedPick[];
  /** Lately released, best first for this viewer. */
  fresh: Partial<Record<Lane, Media[]>>;
  /** Shows they follow with an episode they haven't seen. */
  episodes: readonly HomeItem[];
  hot: readonly HotEntry[];
  /**
   * The rows made from their history (`buildRecommendationRows`), asked for with what the rows above
   * them already hold so they can fill up with something else.
   */
  personal: (taken: (m: Media) => boolean) => readonly RecommendationRow[];
  /** My List, last saved first. */
  saved: readonly { media: Media }[];
  /** Finished, in progress, or turned away with "Not interested". */
  seen: (m: Media) => boolean;
  /** Titles with a file on this PC, and which of their episodes are here. */
  onDisk: readonly { media: Media; canonicalKey: string; entries: readonly { mediaKey: string; season?: number; episode?: number }[] }[];
  now?: number;
}

const ROW_MAX = 14;
/** Beside what they've started. A handful: choosing between more is work. */
const PICKS_MAX = 6;
const JUST_OUT_DAYS = 45;
const DAY = 86_400_000;

/** One film or show can come from two catalogues under two keys, so its name counts as well. */
function namesOf(m: Media): string[] {
  const title = m.title.trim().toLowerCase();
  const names = [m.key, `${isFilm(m) ? "film" : "show"}|${title}|${m.year ?? ""}`];
  const base = m.kind === "anime" ? baseTitle(m.title) : "";
  if (base) names.push(`anime|${base}`);
  return names;
}

export class Names {
  private held = new Set<string>();
  has = (m: Media) => namesOf(m).some((n) => this.held.has(n));
  add = (m: Media) => namesOf(m).forEach((n) => this.held.add(n));
}

/** These titles, each of them once even when two catalogues list it. */
export function distinctTitles(list: readonly Media[], max: number): Media[] {
  const seen = new Names();
  const out: Media[] = [];
  for (const m of list) {
    if (out.length >= max) break;
    if (seen.has(m)) continue;
    seen.add(m);
    out.push(m);
  }
  return out;
}

/** The first of one, the first of the other, and so on, so neither is buried under the other. */
function alternate<T>(a: readonly T[], b: readonly T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i < a.length) out.push(a[i]);
    if (i < b.length) out.push(b[i]);
  }
  return out;
}

export function justOut(m: Media, now = Date.now()): boolean {
  const at = m.releaseDate ? Date.parse(m.releaseDate) : NaN;
  return at <= now && now - at <= JUST_OUT_DAYS * DAY;
}

/** With no connection only the files on this PC can play, so nothing else is offered. */
export function offlineRows({ going, onDisk }: Pick<HomeRowsInput, "going" | "onDisk">): HomeRow[] {
  const startedAt = (g: HomeRowsInput["onDisk"][number]) => {
    const i = going.findIndex((p) => [g.media.key, g.canonicalKey, ...g.entries.map((e) => e.mediaKey)].includes(p.media.key));
    return i < 0 ? going.length : i;
  };
  const items = onDisk
    .map((g) => ({ g, i: startedAt(g) }))
    .sort((a, b) => a.i - b.i)
    .map(({ g, i }): HomeItem => {
      const entry: ProgressEntry | undefined = going[i];
      // Mid-series, but on an episode that was never downloaded: offer the show, not a dead Resume.
      const here = entry && (entry.episode == null || g.entries.some((e) => e.episode === entry.episode && (e.season ?? 1) === (entry.season ?? 1)));
      return { media: g.media, ...(here ? { entry } : {}), note: "On this PC" };
    });
  return items.length ? [{ id: "next", title: "Next up", items }] : [];
}

/**
 * Home without internet: what plays from this PC (`offlineRows`), then what is already known of its
 * other rows, to look at and save. Nothing in those can play now, so what they started isn't offered.
 */
export function rowsWithoutInternet(here: readonly HomeRow[], known: readonly HomeRow[]): HomeRow[] {
  const on = new Names();
  for (const r of here) for (const it of r.items) on.add(it.media);
  const rest = known.filter((r) => r.id !== "next" && r.id !== "episodes").map((r) => ({ ...r, items: r.items.filter((it) => !on.has(it.media)) }));
  return [...here, ...rest.filter((r) => r.items.length)];
}

/**
 * The first rows of the new Home: at most eight, always in the same order, none of them empty and no
 * title in two of them. A saved title stays under My List, so what someone saves is always where they put
 * it; only starting it, or a new episode, moves it up.
 */
export function buildHomeRows(input: HomeRowsInput): HomeRow[] {
  if (input.offline) return offlineRows(input);
  const { newcomer, taste, going, picks, fresh, episodes, hot, saved, seen, now = Date.now() } = input;
  const used = new Names();
  const list = new Names();
  saved.forEach((s) => list.add(s.media));

  const rows: Partial<Record<HomeRowId, HomeRow>> = {};
  const put = (id: HomeRowId, title: string, items: readonly HomeItem[], max = ROW_MAX, reason?: string) => {
    const kept: HomeItem[] = [];
    for (const it of items) {
      if (kept.length >= max) break;
      if (used.has(it.media)) continue;
      used.add(it.media);
      kept.push(it);
    }
    if (kept.length) rows[id] = { id, title, items: kept, ...(reason ? { reason } : {}) };
  };
  const offered = (m: Media) => !list.has(m) && !seen(m) && !isUnreleasedMedia(m, new Date(now)) && Boolean(m.poster || m.backdrop);

  // What they do themselves is placed first: a show with a new episode isn't also a suggestion.
  const waiting = new Names();
  episodes.forEach((e) => waiting.add(e.media));
  const suggested = newcomer ? [] : picks.filter((p) => offered(p.media) && !waiting.has(p.media)).slice(0, PICKS_MAX).map((p): HomeItem => ({ media: p.media, note: p.reason }));
  const started = going.filter((p) => !waiting.has(p.media)).map((entry): HomeItem => ({ media: entry.media, entry }));
  put("next", "Next up", alternate(started, suggested), Infinity);
  put("episodes", "New episodes", episodes);

  const open = Object.fromEntries(Object.entries(fresh).map(([lane, xs]) => [lane, xs.filter((m) => offered(m) && !used.has(m))]));
  put("new", newcomer ? "New" : "New for you", mixByTaste(open, taste, ROW_MAX).map((media) => ({ media })));

  // Made from what is still free, then placed around the chart they sit either side of.
  const personal = input.personal((m) => used.has(m) || list.has(m));
  const row = (...kinds: RecommendationRow["kind"][]) => personal.find((r) => kinds.includes(r.kind));
  const items = (r: RecommendationRow) => r.items.map((media) => ({ media }));
  const because = row("because");
  if (because) put("because", `${because.eyebrow} ${because.accentWord}`, items(because), ROW_MAX, because.id);
  const maker = row("director", "studio");
  if (maker) put("maker", `${maker.title} ${maker.accentWord}`, items(maker), ROW_MAX, maker.id);
  const gems = row("gems");
  if (gems) put("gems", "Hidden gems", items(gems));
  put("hot", "Hot right now", hot.filter((h) => offered(h.media)).map((h) => ({ media: h.media, note: h.tag })));

  const rank = (m: Media) => (isUnreleasedMedia(m, new Date(now)) ? 2 : justOut(m, now) ? 0 : 1);
  put(
    "list",
    "My List",
    saved.map((s) => s.media).sort((a, b) => rank(a) - rank(b)).map((media) => ({ media, ...(rank(media) === 0 ? { note: "Just out" } : {}) })),
    Infinity,
  );

  return HOME_ROWS.flatMap((id) => rows[id] ?? []);
}
