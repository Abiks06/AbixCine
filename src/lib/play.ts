import { airingSnapshot, getTrackingState } from "./airing";
import { encodeKey } from "./catalog";
import { getEntry } from "./progress";
import { audioFor, type Audio } from "./settings";
import type { Media } from "./types";
import { isFilm } from "./types";

/** One place that builds /watch links, so every Play button carries episode and sub/dub. */
export function watchHref(key: string, s?: number, e?: number, a?: Audio) {
  const qs = new URLSearchParams({ ...(s != null ? { s: String(s) } : {}), ...(e != null ? { e: String(e) } : {}), ...(a ? { a } : {}) });
  return `/watch/${encodeKey(key)}${qs.size ? `?${qs}` : ""}`;
}

const isAnime = (m: Pick<Media, "key" | "kind">) => m.key.startsWith("anilist:") || m.kind === "anime";

/**
 * What a bare "Play" on a title should start: the saved resume / up-next point, else the first
 * episode of a series, else the film. Anime always carries the viewer's sub/dub choice.
 */
export function playTarget(
  m: Pick<Media, "key" | "kind"> & { canonicalKey?: string },
): { s?: number; e?: number; a?: Audio } {
  const canonical = m.canonicalKey ?? m.key;
  const p = getEntry(canonical, [m.key]);
  const a = isAnime(m) ? p?.audio ?? audioFor(canonical, [m.key]) : undefined;
  const isTv = m.key.startsWith("tmdb:tv:") || m.kind === "tv";
  const isAni = isAnime(m) && !isFilm(m);
  if (p) {
    // Caught up when last watched, and an episode came out since: that one, not the last one again.
    const next = p.caughtUp ? getTrackingState({ ...p.media, ...m }, p, airingSnapshot(canonical) ?? airingSnapshot(m.key)).nextPlay : undefined;
    if (next) return { s: next.season ?? p.season ?? (isTv ? 1 : undefined), e: next.episode, a };
    return {
      s: p.season ?? (isTv ? 1 : undefined),
      e: p.episode ?? (isTv || isAni ? 1 : undefined),
      a,
    };
  }
  if (isTv) return { s: 1, e: 1, a };
  if (isAni) return { e: 1, a };
  return { a };
}

export function playHref(m: Pick<Media, "key" | "kind"> & { canonicalKey?: string }) {
  const t = playTarget(m);
  return watchHref(m.canonicalKey ?? m.key, t.s, t.e, t.a);
}
