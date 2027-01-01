/**
 * How many requests each catalogue had in the last minute. Both have a limit: what can wait (the rows
 * further down Home, the lettering on cards) looks here first, so that what someone asks for now is
 * never refused.
 */
export type Catalogue = "tmdb" | "anilist";
const MINUTE = 60_000;
const at: Record<Catalogue, number[]> = { tmdb: [], anilist: [] };

const recent = (to: Catalogue, now: number) => {
  const list = at[to];
  while (list.length && now - list[0] >= MINUTE) list.shift();
  return list;
};

export const countRequest = (to: Catalogue, now = Date.now()) => void recent(to, now).push(now);

/** 0 while fewer than `most` were made in the last minute, otherwise how long until that is so again. */
export function waitFor(to: Catalogue, most: number, now = Date.now()): number {
  const list = recent(to, now);
  return list.length < most ? 0 : list[list.length - most] + MINUTE - now;
}
