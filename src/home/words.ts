import { playHref, watchHref } from "../lib/play";
import { justOut, type HomeItem } from "../lib/homeRows";
import { isUnreleasedMedia } from "../lib/normalizer";
import type { PersonHit } from "../lib/tmdb";
import { isFilm, type Media } from "../lib/types";
import type { Known } from "./details";

/**
 * What the new Home says about a title. Short and in everyday words: the recommender's own reasons
 * are written for the old look, and some of them read like a lab report.
 */
const PLAIN: [RegExp, string | ((m: RegExpMatchArray) => string)][] = [
  [/^Matches your (.+) taste$/, (m) => `Because you like ${m[1].replace(/ & /g, " and ").toLowerCase()}`],
  [/^Picked for your (.+) affinity$/, (m) => `Because you like ${m[1].toLowerCase()}`],
  [/^(.+?)(?: · .+)? for your taste$/, (m) => `Because you like ${m[1].toLowerCase()}`],
  [/^Fresh arrival/, "New, and close to what you like"],
  [/^Simulcast Episode (\d+)/, (m) => `Episode ${m[1]} is out soon`],
  [/^Airing weekly/, "New episodes every week"],
  [/^Critically acclaimed/, "Highly rated"],
  [/^(Featured|Trending|Popular) \w+ pick$/, "Popular right now"],
];

export function plainReason(reason: string): string {
  for (const [shape, say] of PLAIN) {
    const m = reason.match(shape);
    if (m) return typeof say === "string" ? say : say(m);
  }
  return reason;
}

const DAY = 86_400_000;
/** "2h 46m" */
export const length = (min: number) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ""}`);
/** Shows with more than one season name it; "Season 1" on everything else is noise. */
const episode = (e: { season?: number; episode?: number }) => (e.season != null && e.season > 1 ? `Season ${e.season}, episode ${e.episode}` : `Episode ${e.episode}`);

/** Why it is here, or how far they are. Undefined for a title that needs no reason. */
export function noteFor({ media, entry, play, note }: HomeItem, now = Date.now()): string | undefined {
  if (play) return `${episode({ season: play.season ?? entry?.season, episode: play.episode })} is out`;
  if (entry && note !== "On this PC") {
    const show = entry.episode != null && !isFilm(entry.media);
    if (entry.upNext) return show ? `${episode(entry)} is next` : "Up next";
    const left = entry.duration > 0 ? `${length(Math.max(1, Math.round((entry.duration - entry.position) / 60)))} left` : "Started";
    return show ? `${episode(entry)}, ${left}` : left;
  }
  if (note) return plainReason(note);
  if (justOut(media, now)) {
    const at = Date.parse(media.releaseDate!);
    return now - at < 14 * DAY ? "Just released" : `New, ${new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "long" })}`;
  }
  return undefined;
}

/** How long it is: a film's running time, a show's seasons. */
export function lengthOf(m: Media, known?: Known): string {
  if (isFilm(m)) {
    const min = known?.runtime ?? m.runtime;
    return min ? length(min) : "";
  }
  if (known?.seasons && known.seasons > 1) return `${known.seasons} seasons`;
  const n = known?.episodes ?? m.episodeCount;
  return n ? `${n} episode${n === 1 ? "" : "s"}` : "";
}

export const isStarted = (it: HomeItem) => Boolean(it.entry && !it.play);

export interface PlayButton {
  label: string;
  to: string;
}

/** What the main button does. None for something not out yet, or a show whose episodes aren't on this PC offline. */
export function playButton({ media, entry, play }: HomeItem, offline = false): PlayButton | null {
  if (play) return { label: `Play episode ${play.episode}`, to: watchHref(media.key, play.season ?? entry?.season, play.episode, entry?.audio) };
  if (entry) {
    const n = !isFilm(entry.media) && entry.episode != null ? ` episode ${entry.episode}` : "";
    return { label: `${entry.upNext && n ? "Play" : "Resume"}${n}`, to: watchHref(entry.media.key, entry.season, entry.episode, entry.audio) };
  }
  if (isUnreleasedMedia(media) || (offline && !isFilm(media))) return null;
  return { label: "Play", to: playHref(media) };
}

/** Someone as an item of a row: their photo is the picture, large enough to fill the window. */
export const asMedia = (p: PersonHit): Media => ({ key: `person:${p.id}`, kind: "movie", title: p.name, overview: "", genres: [], poster: p.photo?.replace("/w185/", "/h632/") });
