import { useEffect, useState } from "react";
import { getRawEntry } from "./progress";
import { tmdbCollection } from "./tmdb";
import type { Media, MediaDetail } from "./types";

/**
 * What to offer when a film or a finished show ends: the next part of its film series when there
 * is one, otherwise the closest recommendation that hasn't been watched.
 */
export interface NextTitle {
  media: Media;
  /** "series": the next part of the same collection. "similar": a recommendation. */
  why: "series" | "similar";
}

const released = (m: Media, today: string) => {
  if (m.releaseDate) return m.releaseDate <= today;
  return m.year == null || m.year <= Number(today.slice(0, 4));
};

export function pickNextTitle(
  current: Pick<MediaDetail, "key"> & { related?: Media[] },
  parts: Media[] | undefined,
  isFinished: (key: string) => boolean,
  today = new Date().toISOString().slice(0, 10),
): NextTitle | null {
  const at = parts?.findIndex((p) => p.key === current.key) ?? -1;
  // Only parts after this one: the earlier ones were either seen or skipped on purpose.
  const nextPart = at >= 0 ? parts!.slice(at + 1).find((p) => released(p, today) && !isFinished(p.key)) : undefined;
  if (nextPart) return { media: nextPart, why: "series" };
  const similar = current.related?.find((m) => m.key !== current.key && released(m, today) && !isFinished(m.key));
  return similar ? { media: similar, why: "similar" } : null;
}

/** Looked up only once `active` (the closing card is about to show), never at the start of a film. */
export function useNextTitle(detail: MediaDetail | null | undefined, active: boolean): NextTitle | null {
  const [next, setNext] = useState<{ key: string; value: NextTitle | null } | null>(null);
  const key = detail?.key;
  useEffect(() => {
    if (!active || !detail) return;
    let gone = false;
    const settle = (parts?: Media[]) => {
      if (!gone) setNext({ key: detail.key, value: pickNextTitle(detail, parts, (k) => getRawEntry(k)?.finished === true) });
    };
    if (detail.collectionId) void tmdbCollection(detail.collectionId).then((c) => settle(c?.parts), () => settle());
    else settle();
    return () => {
      gone = true;
    };
    // The detail object is replaced on every catalog refresh; only a different title matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, key]);
  return next && next.key === key ? next.value : null;
}
