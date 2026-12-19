import { useEffect, useRef, useState } from "react";
import { getDetail, isUnreleasedMedia } from "./catalog";
import { fmtLocal } from "./format";
import type { RecommendedPick } from "./recommend";
import { isFilm, type Media } from "./types";

export type FitWindow = { id: string; label: string; /** Minutes; Infinity = no limit. */ max: number };

export const clockLabel = (d: Date) => fmtLocal(d, { hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * Runtime filter for "Picked for tonight": Any, two fixed lengths, and "Before 00:00" while
 * midnight is a sensible distance away (45 min to 15 h). Sorted shortest first after Any.
 */
export function fitWindows(now: Date): FitWindow[] {
  const midnight = new Date(now);
  midnight.setHours(24, 0, 0, 0);
  const toMidnight = Math.round((midnight.getTime() - now.getTime()) / 60000);
  const out: FitWindow[] = [
    { id: "30", label: "Under 30m", max: 30 },
    { id: "90", label: "Under 90m", max: 90 },
  ];
  if (toMidnight >= 45 && toMidnight < 15 * 60 && toMidnight !== 30 && toMidnight !== 90) {
    out.push({ id: "midnight", label: "Before 00:00", max: toMidnight });
  }
  out.sort((a, b) => a.max - b.max);
  return [{ id: "any", label: "Any length", max: Number.POSITIVE_INFINITY }, ...out];
}

/**
 * Picks that fit in `max` minutes: the recommendations first (in their order), then the wider
 * pool by rating, without repeats or unreleased titles. Pool titles say when they'd end.
 */
export function fitPicks(
  picks: readonly RecommendedPick[],
  pool: readonly Media[],
  runtimes: Readonly<Record<string, number>>,
  max: number,
  now: Date,
  limit = 5,
): RecommendedPick[] {
  if (!Number.isFinite(max)) return picks.slice(0, limit);
  const fits = (m: Media) => !isUnreleasedMedia(m) && (runtimes[m.key] ?? 0) > 0 && runtimes[m.key] <= max;
  const seen = new Set<string>();
  const out: RecommendedPick[] = [];
  const ends = (m: Media) => {
    const rt = runtimes[m.key];
    return `${isFilm(m) ? "Ends" : "Episode ends"} ${clockLabel(new Date(now.getTime() + rt * 60000))}`;
  };
  for (const p of picks) {
    if (out.length >= limit) break;
    if (seen.has(p.media.key) || !fits(p.media)) continue;
    seen.add(p.media.key);
    out.push({ ...p, reason: `${ends(p.media)} · ${p.reason}` });
  }
  const rest = pool.filter((m) => !seen.has(m.key) && fits(m)).sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
  for (const m of rest) {
    if (out.length >= limit) break;
    if (seen.has(m.key)) continue;
    seen.add(m.key);
    out.push({ media: m, score: 0, matchPct: 0, showMatchPct: false, reason: ends(m), badge: "fresh" });
  }
  return out;
}

const runtimeCache = new Map<string, number>();

/**
 * Runtimes (minutes, per episode for series) for up to 18 titles. Only looks anything up while
 * `enabled`, so Home doesn't fetch 18 title details on every visit just in case.
 */
export function useRuntimes(media: readonly Media[], enabled: boolean): { runtimes: Record<string, number>; pending: boolean } {
  const list = media.slice(0, 18);
  const keys = list.map((m) => m.key).join("|");
  const [runtimes, setRuntimes] = useState<Record<string, number>>({});
  const [settled, setSettled] = useState("");
  const listRef = useRef(list);
  listRef.current = list;

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const immediate: Record<string, number> = {};
    const toFetch: Media[] = [];
    for (const m of listRef.current) {
      const hit = runtimeCache.get(m.key);
      if (hit != null) immediate[m.key] = hit;
      else if (m.runtime && m.runtime > 0 && !isUnreleasedMedia(m)) {
        runtimeCache.set(m.key, m.runtime);
        immediate[m.key] = m.runtime;
      } else toFetch.push(m);
    }
    if (Object.keys(immediate).length) setRuntimes((r) => ({ ...r, ...immediate }));
    if (!toFetch.length) {
      setSettled(keys);
      return;
    }
    let cursor = 0;
    const worker = async () => {
      while (live && cursor < toFetch.length) {
        const m = toFetch[cursor++];
        try {
          const d = await getDetail(m.key);
          if (!live || !d.runtime || isUnreleasedMedia(d)) continue;
          if (!isFilm(d)) {
            const aired =
              [...(d.seasons ?? []), ...(d.specials ?? [])].some((s) => s.episodeCount > 0 && s.status !== "upcoming") ||
              (d.episodeCount ?? 0) > 0;
            if (!aired) continue;
          }
          runtimeCache.set(m.key, d.runtime);
          setRuntimes((r) => (r[m.key] === d.runtime ? r : { ...r, [m.key]: d.runtime! }));
        } catch {
          /* a title without details just doesn't take part */
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, toFetch.length) }, worker)).then(() => {
      if (live) setSettled(keys);
    });
    return () => {
      live = false;
    };
  }, [keys, enabled]);

  return { runtimes, pending: enabled && settled !== keys };
}
