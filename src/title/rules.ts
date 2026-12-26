import type { TrackingState } from "../lib/airing";
import { isFutureIsoDate, isUnreleasedMedia, clampEpisode } from "../lib/catalog";
import { findCrew, leadJob, type CastMember, type CrewMember } from "../lib/credits";
import { fmtAirBadge, fmtDate, fmtMoney, fmtRuntime, languageName } from "../lib/format";
import type { PersonTarget } from "../lib/person";
import { RESUME_MIN_SEC, type ProgressEntry } from "../lib/progress";
import { isFilm, type MediaDetail } from "../lib/types";

/** What a title page says, worked out from what is known. Nothing here draws or remembers anything. */

/** Every key this title goes by: its own, the franchise's, and one per season or part. */
export function titleKeys(d: MediaDetail): string[] {
  const out = new Set<string>([d.key, ...(d.canonicalKey ? [d.canonicalKey] : [])]);
  for (const s of [...(d.seasons ?? []), ...(d.specials ?? [])]) {
    if (s.key) out.add(s.key);
    for (const c of s.cours ?? []) out.add(c.key);
  }
  return [...out];
}

/** Where they were, counted in this title's seasons: an older part of a show counts its episodes from 1. */
export function placeInSeasons(d: MediaDetail | undefined, latest: ProgressEntry | undefined): ProgressEntry | undefined {
  if (!d || !latest) return undefined;
  if (latest.season != null) return latest;
  for (const s of [...(d.seasons ?? []), ...(d.specials ?? [])]) {
    const cour = s.cours?.find((c) => c.key === latest.media.key);
    if (cour) return { ...latest, season: s.number, episode: clampEpisode(s, (latest.episode ?? 1) + cour.startEpisode - 1) ?? 1 };
  }
  return latest;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "2h 0m", "3 seasons" or "12 episodes"; empty when unknown. */
export function lengthOf(d: MediaDetail): string {
  if (isFilm(d)) return fmtRuntime(d.runtime);
  const seasons = d.seasons ?? [];
  if (seasons.length > 1) return `${seasons.length} seasons`;
  const episodes = seasons[0]?.episodeCount ?? d.episodeCount;
  return seasons.length || episodes ? plural(episodes ?? 0, "episode") : "";
}

export interface Start {
  season?: number;
  episode?: number;
}

/** What Play plays, in a sentence: "this film", "S1 E3". */
export function nameOf(film: boolean, { season, episode }: Start): string {
  if (film || episode == null) return "this film";
  return `${season != null ? (season === 0 ? "Specials " : `S${season} `) : ""}E${episode}`;
}

export function playLabel(d: MediaDetail, now: { start: Start; progress?: ProgressEntry; tracking?: TrackingState; hasEpisodes: boolean }): string {
  const { start, progress, tracking, hasEpisodes } = now;
  if (tracking?.kind === "new-episode" && tracking.nextPlay) return `Play new E${tracking.nextPlay.episode}`;
  if (tracking?.kind === "caught-up") return "Caught up · Rewatch latest";
  if (progress && hasEpisodes) {
    const season = start.season != null && (d.seasons?.length ?? 0) > 1 ? `S${start.season} · ` : start.season === 0 ? "Specials · " : "";
    const tag = start.episode != null ? `${season}E${start.episode}` : "";
    return progress.upNext ? `Play ${tag}` : tag ? `Resume ${tag}` : "Resume";
  }
  if (progress && isFilm(d) && progress.position > RESUME_MIN_SEC) return "Resume";
  return hasEpisodes ? "Play E1" : "Play";
}

export interface AiringNote {
  tone: "next" | "caught-up" | "new";
  text: string | null | undefined;
}

/** The line about what airs next, or that they have seen all there is. */
export function airingNote(d: MediaDetail, tracking: TrackingState | undefined, nowMs: number): AiringNote | null {
  const next = d.nextAiring && fmtAirBadge(d.nextAiring, nowMs);
  if (tracking?.kind === "new-episode") return { tone: "new", text: tracking.detail || tracking.badge };
  if (tracking?.kind === "caught-up") return { tone: "caught-up", text: d.nextAiring ? `Caught up · Next ${next}` : "You're caught up on all aired episodes" };
  return d.nextAiring ? { tone: "next", text: `Next ${next}` } : null;
}

type Source = "tmdb" | "anilist";
export const sourceOf = (c: { source?: Source }, anime: boolean): Source => c.source ?? (anime ? "anilist" : "tmdb");

export function castPerson(c: CastMember, anime: boolean): PersonTarget {
  const source = sourceOf(c, anime);
  // AniList cast photos are the character's; the voice actor's own comes from their profile.
  return { id: c.id, source, name: c.actor || c.name, photo: source === "anilist" ? undefined : c.photo, role: c.character ? `as ${c.character}` : undefined };
}
export const crewPerson = (c: CrewMember, anime: boolean, role = c.job): PersonTarget => ({ id: c.id, source: sourceOf(c, anime), name: c.name, photo: c.photo, role });

const WRITERS = "Screenplay|Writer|Story|Novel|Series Composition|Script|Original Creator";

/** The few people a title is known by, one for each job. */
export function leads(d: MediaDetail): { role: string; person: CrewMember }[] {
  const lead = leadJob(d);
  const jobs: [string, RegExp][] = [
    [lead.label, lead.re],
    ["Written by", new RegExp(WRITERS, "i")],
    ["Cinematography", /Director of Photography|Cinematography/i],
    ["Score", /Music|Composer/i],
  ];
  return jobs.flatMap(([role, re]) => findCrew(d.crew, re).slice(0, 1).map((person) => ({ role, person })));
}

/** What a film cost and made, when both are known. */
export function boxOffice(d: MediaDetail): { budget: number; revenue: number; ratio: number } | null {
  return isFilm(d) && d.budget && d.revenue ? { budget: d.budget, revenue: d.revenue, ratio: d.revenue / d.budget } : null;
}

export const niceStatus = (status: string) => status.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

/** The technical sheet. What isn't known is left out. */
export function factsOf(d: MediaDetail, anime: boolean): [label: string, value: string][] {
  const film = isFilm(d);
  const people = (jobs: RegExp) => [...new Set(findCrew(d.crew, jobs).map((c) => c.name))].join(", ");
  const lead = leadJob(d);
  const ep = (e?: MediaDetail["lastEpisode"]) => (e ? `S${e.season} · E${e.episode}${e.name ? ` · ${e.name}` : ""}${e.airDate ? ` (${fmtDate(e.airDate)})` : ""}` : "");
  const multiple = d.budget && d.revenue ? d.revenue / d.budget : 0;
  const ended = !!d.status && !/return|airing|production|releasing|planned/i.test(d.status);
  const rows: [string, string | undefined | null][] = [
    [film ? (isUnreleasedMedia(d) ? "Releases" : "Released") : "First aired", fmtDate(d.releaseDate)],
    ["In cinemas", film && d.theatricalReleaseDate && d.theatricalReleaseDate !== d.releaseDate?.slice(0, 10) ? fmtDate(d.theatricalReleaseDate) : ""],
    [film && isFutureIsoDate(d.digitalReleaseDate) ? "Digital release" : "On digital", film ? fmtDate(d.digitalReleaseDate) : ""],
    ["Last aired", !film && ended ? fmtDate(d.endDate) : ""],
    ["Season", d.seasonLabel],
    ["Format", d.format],
    ["Runtime", d.runtime ? (film ? fmtRuntime(d.runtime) : `${d.runtime} min per episode`) : ""],
    ["Episodes", d.totalEpisodes ? String(d.totalEpisodes) : d.episodeCount ? String(d.episodeCount) : ""],
    ["Last episode", ep(d.lastEpisode)],
    ["Next episode", ep(d.nextEpisode) || (d.nextAiring ? fmtAirBadge(d.nextAiring) : "")],
    ["Status", d.status ? niceStatus(d.status) : ""],
    ["Budget", fmtMoney(d.budget)],
    ["Box office", d.revenue ? `${fmtMoney(d.revenue)}${multiple ? ` · ${multiple.toFixed(1)}× budget` : ""}` : ""],
    [lead.label, people(lead.re)],
    ["Written by", people(new RegExp(WRITERS))],
    ["Music", people(/Music|Composer/)],
    ["Source material", d.source],
    [anime ? "Studio" : "Production", d.companies?.slice(0, 4).join(", ")],
    ["Network", d.networks?.join(", ")],
    ["Country", d.countries?.join(", ")],
    ["Original language", languageName(d.originalLanguage)],
    ["Age rating", d.certification],
    ["Collection", d.collection],
    ["Original title", d.originalTitle && d.originalTitle !== d.title ? d.originalTitle : ""],
    ["Votes", d.voteCount ? d.voteCount.toLocaleString() : ""],
  ];
  return rows.filter((r): r is [string, string] => Boolean(r[1]));
}
