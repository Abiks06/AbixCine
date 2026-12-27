import type { DriveMatch } from "../lib/driveMatch";
import type { Media, MediaDetail } from "../lib/types";

/** Links to a file on this PC name one of these as the server to play from (library/titles.ts `playUrl`). */
export const isOwnFileLink = (server?: string) => server === "downloads" || server === "local";

/**
 * Enough about a title to find and play its file in the viewer's own folders before the catalogue
 * has answered, or without it: what the link brought along, or the title they chose for the file.
 */
export function detailOfOwnFile(key: string, brought: unknown, matches: Record<string, DriveMatch>): MediaDetail | undefined {
  const m = brought as (Partial<Media> & { canonicalKey?: string }) | undefined;
  const given = m?.title && m.kind && (m.key === key || m.canonicalKey === key) ? (m as Media) : undefined;
  const media = given ?? Object.values(matches).find((x) => x.key === key);
  return media ? ({ cast: [], crew: [], related: [], ...media } as MediaDetail) : undefined;
}
