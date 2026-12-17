/**
 * "Hot right now": what people are watching this week, ranked. Pure so the ranking rules can be
 * tested; the loaders in tmdb.ts and anilist.ts feed it.
 *
 * Raw trending lists are noisy: a 1990s film trends for a day after news, talk shows and soaps
 * fill the series charts, and AniList's trending counts activity on shows that ended years ago.
 * Heat blends today's and this week's rank (staying power counts), then weighs freshness, so the
 * chart reads as what's out and hot now.
 */
import type { Media } from "./types";

export interface HotEntry {
  media: Media;
  /** 0..~1.4, only meaningful within one lane. */
  heat: number;
  /** Short reason shown next to the rank: "New", "In cinemas", "New episodes"… */
  tag?: string;
}

export interface TmdbHotSignal {
  media: Media;
  /** 0-based position in today's trending list. */
  dayRank?: number;
  /** 0-based position in this week's trending list. */
  weekRank?: number;
  /** Series: airing an episode in the next week. Films: playing in cinemas. */
  current?: boolean;
  popularity?: number;
}

export interface AnimeHotSignal {
  media: Media;
  /** AniList's trending score (recent activity). */
  trending: number;
  /** How many people have it on their lists: big shows count for more than obscure ones trending briefly. */
  popularity?: number;
  /** ISO date the show finished airing, when it has. */
  endDate?: string;
}

const DAY = 86_400_000;
/** Series genres that aren't what people mean by "the hottest shows". */
const NOT_SHOWS = new Set(["News", "Talk", "Reality", "Soap", "Kids"]);

function ageDays(iso: string | undefined, now: Date): number | undefined {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return undefined;
  const t = new Date(`${iso.slice(0, 10)}T12:00:00Z`).getTime();
  return Number.isFinite(t) ? (now.getTime() - t) / DAY : undefined;
}

const LIST = 20;
const minRank = (a?: number, b?: number) => (a == null ? b : b == null ? a : Math.min(a, b));
const rankScore = (r: number | undefined) => (r == null ? 0 : Math.max(0, 1 - r / LIST));

/** Rank TMDB films or series by heat: trending today and this week, freshness, and noise removed. */
export function rankHotTmdb(kind: "movie" | "tv", signals: readonly TmdbHotSignal[], now = new Date(), limit = 20): HotEntry[] {
  const byKey = new Map<string, TmdbHotSignal>();
  for (const s of signals) {
    const cur = byKey.get(s.media.key);
    byKey.set(
      s.media.key,
      cur
        ? {
            media: cur.media,
            dayRank: minRank(cur.dayRank, s.dayRank),
            weekRank: minRank(cur.weekRank, s.weekRank),
            current: cur.current || s.current,
            popularity: Math.max(cur.popularity ?? 0, s.popularity ?? 0),
          }
        : s,
    );
  }

  const out: (HotEntry & { pop: number })[] = [];
  for (const s of byKey.values()) {
    const m = s.media;
    if (!(m.poster || m.backdrop)) continue;
    const age = ageDays(m.releaseDate, now);
    if (age != null && age < 0) continue; // not out yet
    if (kind === "tv" && m.genres.some((g) => NOT_SHOWS.has(g))) continue;
    const day = rankScore(s.dayRank);
    const week = rankScore(s.weekRank);
    if (!day && !week) continue; // only "now playing" / "on the air": not a trending signal on its own
    const base = day * 0.6 + week * 0.4 + (day && week ? 0.1 : 0) + (s.current ? (kind === "tv" ? 0.12 : 0.05) : 0);
    let fresh: number;
    let tag: string | undefined;
    if (kind === "movie") {
      fresh = age == null ? 0.6 : age <= 120 ? 1 : age <= 365 ? 0.8 : 0.5;
      if (s.current && age != null && age <= 60) tag = "In cinemas";
      else if (age != null && age <= 30) tag = "New";
    } else {
      fresh = s.current || (age != null && age <= 365) ? 1 : 0.72;
      if (age != null && age <= 60) tag = "New series";
      else if (s.current) tag = "New episodes";
    }
    out.push({ media: m, heat: Math.round(base * fresh * 1000) / 1000, ...(tag ? { tag } : {}), pop: s.popularity ?? 0 });
  }
  return out
    .sort((a, b) => b.heat - a.heat || b.pop - a.pop)
    .slice(0, limit)
    .map(({ pop: _p, ...e }) => e);
}

/**
 * Rank anime by heat: AniList's trending score blended with popularity, weighted toward what's airing this season or just
 * finished. Long-running shows still airing keep a place, but don't crowd out new ones.
 */
export function rankHotAnime(signals: readonly AnimeHotSignal[], now = new Date(), limit = 20): HotEntry[] {
  const top = Math.max(1, ...signals.map((s) => s.trending));
  const topPop = Math.log10(Math.max(10, ...signals.map((s) => s.popularity ?? 0)) + 1);
  const seen = new Set<string>();
  const out: HotEntry[] = [];
  for (const s of signals) {
    const m = s.media;
    if (seen.has(m.key) || !(m.poster || m.backdrop)) continue;
    seen.add(m.key);
    const status = m.status?.toUpperCase();
    const started = ageDays(m.releaseDate, now);
    if (status === "NOT_YET_RELEASED" || (started != null && started < 0)) continue;
    const ended = ageDays(s.endDate, now);
    let fresh: number;
    let tag: string | undefined;
    if (status === "RELEASING") {
      const longRunner = started != null && started > 548;
      fresh = longRunner ? 0.72 : 1;
      tag = started != null && started <= 100 ? "New this season" : "Airing";
    } else if (ended != null && ended <= 45) {
      fresh = 0.85;
      tag = "Just finished";
    } else if (ended != null && ended <= 120) fresh = 0.6;
    else fresh = 0.35;
    const base = (s.trending / top) * 0.7 + (Math.log10((s.popularity ?? 0) + 1) / topPop) * 0.3;
    out.push({ media: m, heat: Math.round(base * fresh * 1000) / 1000, ...(tag ? { tag } : {}) });
  }
  return out.sort((a, b) => b.heat - a.heat).slice(0, limit);
}

/**
 * One chart across films, series and anime. Each lane is scaled so its hottest title is 1, then
 * they're interleaved by heat; no lane takes more than half the chart.
 */
export function mergeHot(lanes: readonly (readonly HotEntry[] | undefined)[], limit = 10): HotEntry[] {
  const scaled = lanes
    .filter((l): l is readonly HotEntry[] => Boolean(l?.length))
    .flatMap((l, laneIdx) => {
      const top = l[0].heat || 1;
      return l.map((e, i) => ({ e, lane: laneIdx, s: e.heat / top - i * 0.002 }));
    })
    .sort((a, b) => b.s - a.s);
  const cap = Math.ceil(limit / 2);
  const perLane = new Map<number, number>();
  const out: HotEntry[] = [];
  const seen = new Set<string>();
  for (const x of scaled) {
    if (out.length >= limit) break;
    if (seen.has(x.e.media.key) || (perLane.get(x.lane) ?? 0) >= cap) continue;
    seen.add(x.e.media.key);
    perLane.set(x.lane, (perLane.get(x.lane) ?? 0) + 1);
    out.push(x.e);
  }
  return out;
}

/** The chart's labels keyed by media key, for the ledger. */
export const hotTags = (entries: readonly HotEntry[] | undefined) =>
  Object.fromEntries((entries ?? []).filter((e) => e.tag).map((e) => [e.media.key, e.tag!]));
