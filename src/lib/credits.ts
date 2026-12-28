/**
 * Pure cast / crew / filmography shaping for TMDB and AniList payloads. Kept free of network and
 * cache code so the rules that decide "who directed this" and "what is this person known for"
 * can be unit tested.
 */
import type { Media, MediaDetail, PersonCredit } from "./types";

export type CrewMember = MediaDetail["crew"][number];
export type CastMember = MediaDetail["cast"][number];

/** Every job a crew entry holds. Older cached records only carry the merged `job` string. */
export const crewJobs = (c: Pick<CrewMember, "job" | "jobs">): string[] =>
  c.jobs?.length ? c.jobs : c.job.split(/\s*,\s*/).filter(Boolean);

/** Whether any one of the person's jobs matches (exact jobs, not the merged display string). */
export const hasJob = (c: Pick<CrewMember, "job" | "jobs">, re: RegExp) => crewJobs(c).some((j) => re.test(j));

export const findCrew = (crew: readonly CrewMember[], re: RegExp) => crew.filter((c) => hasJob(c, re));

/**
 * Which job leads the credits: AniList entries have a series (or chief) director, films have a
 * director, and TMDB series (including anime stored on TMDB) have creators instead.
 */
export function leadJob(d: Pick<Media, "key" | "kind" | "format">): { re: RegExp; label: "Director" | "Created by" } {
  if (d.key.startsWith("anilist:")) return { re: /^(Chief )?Director$/i, label: "Director" };
  const film = d.kind === "movie" || d.format?.toUpperCase() === "MOVIE";
  return film ? { re: /^Director$/i, label: "Director" } : { re: /^Creator$/i, label: "Created by" };
}

// ---------------------------------------------------------------------------------------------
// TMDB detail credits

const FILM_JOBS = ["Director", "Screenplay", "Writer", "Story", "Novel", "Creator", "Original Music Composer", "Director of Photography", "Producer"];
const TV_JOBS = ["Creator", "Novel", "Writer", "Screenplay", "Story", "Director", "Original Music Composer", "Director of Photography", "Producer"];
/** Per-episode jobs on a series: one episode doesn't make someone a key person behind the show. */
const EPISODIC_JOBS = new Set(["Director", "Writer", "Screenplay", "Story", "Director of Photography"]);

export interface TmdbCrewRaw {
  id?: number;
  name?: string;
  profile_path?: string | null;
  job?: string;
  /** aggregate_credits (series): one entry per person with every job and its episode count. */
  jobs?: { job?: string; episode_count?: number }[];
  total_episode_count?: number;
}

export interface TmdbCastRaw {
  id?: number;
  name?: string;
  profile_path?: string | null;
  character?: string;
  order?: number;
  /** aggregate_credits (series). */
  roles?: { character?: string; episode_count?: number }[];
  total_episode_count?: number;
}

type ImgFn = (p: string | null | undefined, size: string) => string | undefined;

/**
 * Key people behind a TMDB title: one entry per person (keyed by id, so two people who share a
 * name stay apart), with every job kept in `jobs` and the display string in `job`.
 */
export function buildTmdbCrew(
  kind: "movie" | "tv",
  createdBy: { id?: number; name?: string; profile_path?: string | null }[] | undefined,
  rawCrew: TmdbCrewRaw[] | undefined,
  img: ImgFn,
  limit = 12,
): CrewMember[] {
  const order = kind === "movie" ? FILM_JOBS : TV_JOBS;
  const byPerson = new Map<string, { id?: number; name: string; jobs: string[]; photo?: string; rank: number; episodes: number }>();
  const add = (p: { id?: number; name?: string; profile_path?: string | null }, job: string | undefined, episodes: number) => {
    if (!p.name || !job) return;
    const rank = order.indexOf(job);
    if (rank < 0) return;
    if (kind === "tv" && EPISODIC_JOBS.has(job) && episodes < 2) return;
    const k = String(p.id ?? p.name);
    const cur = byPerson.get(k);
    if (cur) {
      if (!cur.jobs.includes(job)) cur.jobs.push(job);
      cur.rank = Math.min(cur.rank, rank);
      cur.episodes = Math.max(cur.episodes, episodes);
      if (!cur.photo && p.profile_path) cur.photo = img(p.profile_path, "w185");
    } else {
      byPerson.set(k, { id: p.id, name: p.name, jobs: [job], photo: img(p.profile_path, "w185"), rank, episodes });
    }
  };
  // Creators count as running the whole show.
  for (const c of createdBy ?? []) add(c, "Creator", Number.MAX_SAFE_INTEGER);
  for (const c of rawCrew ?? []) {
    if (c.jobs?.length) for (const j of c.jobs) add(c, j.job, j.episode_count ?? c.total_episode_count ?? 0);
    else add(c, c.job, kind === "tv" ? (c.total_episode_count ?? 2) : 1);
  }
  return [...byPerson.values()]
    .sort((a, b) => a.rank - b.rank || b.episodes - a.episodes)
    .slice(0, limit)
    .map((p) => {
      const jobs = [...p.jobs].sort((x, y) => order.indexOf(x) - order.indexOf(y));
      return {
        ...(p.id != null ? { id: p.id } : {}),
        source: "tmdb" as const,
        name: p.name,
        job: jobs.join(", "),
        jobs,
        ...(p.photo ? { photo: p.photo } : {}),
      };
    });
}

/**
 * Cast for a TMDB title. Series use aggregate_credits (every season, not just the latest):
 * ordered by episodes appeared in, with one-episode guests dropped once the list is long.
 */
export function buildTmdbCast(kind: "movie" | "tv", rawCast: TmdbCastRaw[] | undefined, img: ImgFn, limit = 24): CastMember[] {
  let list = (rawCast ?? []).filter((c): c is TmdbCastRaw & { name: string } => Boolean(c.name));
  const aggregate = kind === "tv" && list.some((c) => c.roles || c.total_episode_count != null);
  if (aggregate) {
    list = [...list].sort(
      (a, b) => (b.total_episode_count ?? 0) - (a.total_episode_count ?? 0) || (a.order ?? 999) - (b.order ?? 999),
    );
    if (list.length > 12) {
      // Nobody is a guest in a show of one episode.
      const regulars = list.filter((c) => (c.total_episode_count ?? 0) >= 2);
      if (regulars.length) list = regulars;
    }
  }
  return list.slice(0, limit).map((c) => {
    const character = aggregate
      ? [...(c.roles ?? [])].sort((a, b) => (b.episode_count ?? 0) - (a.episode_count ?? 0)).find((r) => r.character?.trim())?.character
      : c.character;
    return {
      ...(c.id != null ? { id: c.id } : {}),
      source: "tmdb" as const,
      name: c.name,
      ...(character ? { character } : {}),
      photo: img(c.profile_path, "w185"),
    };
  });
}

// ---------------------------------------------------------------------------------------------
// TMDB person filmography ("Known for")

export interface TmdbPersonCreditRaw {
  id?: number | string;
  media_type?: string;
  character?: string;
  job?: string;
  department?: string;
  order?: number;
  episode_count?: number;
  vote_count?: number;
  vote_average?: number;
  genre_ids?: number[];
  /** A DVD extra, making-of or concert rather than a released film. */
  video?: boolean;
}

const PERSON_CREW_JOBS = ["Director", "Creator", "Screenplay", "Writer", "Story", "Novel", "Original Music Composer", "Director of Photography", "Producer"];
/**
 * Not a part they played: themselves in any wording ("Self - Director", "Himself (voice)",
 * "Self / Host"), archive footage. A character called "Herself the Elf" is still a part.
 */
const NOT_A_ROLE = /^(?:self|himself|herself|themselves|themself)(?=$|\s+[-–—]|\s*[/(:,|])|^narrator \(voice\)$|archive footage|uncredited/i;
const SELF_ROLE = /\b(self|himself|herself|themselves)\b/i;
const CREW_DEPARTMENTS = new Set(["Directing", "Writing", "Production"]);

/**
 * Curate a person's combined credits into what they're known for: the jobs that define a career
 * (no executive-producer, thanks or archive-footage padding, no talk-show appearances), ranked by
 * how much the work was seen and rated rather than by this week's popularity.
 */
export function curatePersonCredits<R extends TmdbPersonCreditRaw>(
  knownForDepartment: string | undefined,
  cast: R[] | undefined,
  crew: R[] | undefined,
  toMedia: (raw: R) => Media | null,
  limit = 80,
): PersonCredit[] {
  const dept = knownForDepartment?.trim() || "Acting";
  const crewLeads = CREW_DEPARTMENTS.has(dept);
  const byKey = new Map<string, { media: Media; roles: { text: string; primary: boolean; rank: number; job?: boolean }[]; score: number; primary: boolean }>();

  const push = (raw: R, text: string | undefined, primary: boolean, rank: number, billing: number, job = false) => {
    if (raw.video) return;
    if (raw.genre_ids?.some((g) => g === 10763 || g === 10767)) return; // News / Talk
    const media = toMedia(raw);
    if (!media || !(media.poster || media.backdrop)) return;
    const votes = raw.vote_count ?? 0;
    const score = Math.log10(votes + 1) * 3 + (raw.vote_average ?? media.rating ?? 0) * 0.6 + (primary ? 4 : 0) + billing;
    const cleanText = text?.trim();
    const prev = byKey.get(media.key);
    if (prev) {
      prev.score = Math.max(prev.score, score);
      prev.primary ||= primary;
      if (cleanText && !prev.roles.some((r) => r.text === cleanText)) prev.roles.push({ text: cleanText, primary, rank, job });
    } else {
      byKey.set(media.key, { media, roles: cleanText ? [{ text: cleanText, primary, rank, job }] : [], score, primary });
    }
  };

  for (const c of cast ?? []) {
    const role = c.character?.trim() ?? "";
    if (role && NOT_A_ROLE.test(role)) continue;
    if (c.genre_ids?.includes(99) && (!role || SELF_ROLE.test(role))) continue; // documentaries as themselves
    if (c.media_type === "tv" && (c.episode_count ?? 0) <= 1) continue; // one-off guest spots
    const billing = (c.order ?? 99) <= 3 ? 2 : 0;
    // Cast credits lead for actors; for filmmakers a cameo shouldn't outrank their own films.
    push(c, role || undefined, !crewLeads, crewLeads ? 50 : 0, billing);
  }

  for (const c of crew ?? []) {
    const job = c.job?.trim();
    if (!job) continue;
    const rank = PERSON_CREW_JOBS.indexOf(job);
    if (rank < 0) continue;
    if (job === "Producer" && dept !== "Production") continue;
    if (c.media_type === "tv" && job === "Director" && (c.episode_count ?? 0) <= 1) continue;
    const primary = crewLeads && c.department === dept;
    push(c, job, primary, primary ? rank : rank + 20, 0, true);
  }

  return [...byKey.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ media, roles }) => {
      const ordered = [...roles].sort((a, b) => Number(b.primary) - Number(a.primary) || a.rank - b.rank);
      const role = ordered.map((r) => r.text).join(" · ");
      const jobs = ordered.filter((r) => r.job).map((r) => r.text);
      return { ...media, ...(role ? { role } : {}), ...(jobs.length ? { jobs } : {}) };
    });
}

const hasCredit = (c: PersonCredit, re: RegExp) => !!c.jobs?.some((j) => re.test(j));

/** Films and series they directed. Exact jobs only: not "Director of Photography", not "Director (ep 5)". */
export const directedCredits = (credits: readonly PersonCredit[]) => credits.filter((c) => hasCredit(c, /^(?:Chief )?Director$/));

/** Titles they appear in, whatever else they did on them. */
export const actingCredits = (credits: readonly PersonCredit[]) => credits.filter((c) => !c.jobs?.length || c.role !== c.jobs.join(" · "));

/**
 * What a "More from <director or creator>" row may hold (TMDB): films they directed and series they
 * created. Someone followed for a series counts as its writer too when that leaves the row short.
 */
export function authoredCredits(credits: readonly PersonCredit[], creator = false): PersonCredit[] {
  const film = (c: PersonCredit) => c.key.startsWith("tmdb:movie:");
  const own = credits.filter((c) => hasCredit(c, film(c) ? /^Director$/ : /^Creator$/));
  if (!creator || own.length >= 4) return own;
  return credits.filter((c) => own.includes(c) || (!film(c) && hasCredit(c, /^(?:Writer|Screenplay)$/)));
}

// ---------------------------------------------------------------------------------------------
// AniList staff

/** Series-level staff worth listing. Per-episode animation directors are left out. */
export const ANILIST_STAFF_ROLE = /^(Director|Original Creator|Original Story|Series Composition|Music|Character Design|Script|Chief Director)/;
const ANILIST_JOB_ORDER = ["Chief Director", "Director", "Original Creator", "Original Story", "Series Composition", "Script", "Character Design", "Music"];
const EPISODE_QUALIFIED = /\((ep|eps|episode)/i;

export interface AnilistStaffEdgeRaw {
  role?: string | null;
  node?: { id?: number | null; name?: { full?: string | null } | null; image?: { medium?: string | null } | null } | null;
}

/** One entry per staff member (by id), every series-level role in `jobs`, directors first. */
export function buildAnilistCrew(edges: readonly (AnilistStaffEdgeRaw | null | undefined)[] | null | undefined): CrewMember[] {
  const byPerson = new Map<string, { id?: number; name: string; jobs: string[]; photo?: string; rank: number; first: number }>();
  (edges ?? []).forEach((e, idx) => {
    const name = e?.node?.name?.full;
    const role = e?.role?.trim();
    if (!name || !role || !ANILIST_STAFF_ROLE.test(role)) return;
    // "Director (ep 5)" is an episode director, not the series director.
    if (EPISODE_QUALIFIED.test(role) && !/^Music/i.test(role)) return;
    const job = role.replace(/\s*\(.*\)$/, "");
    const rankIdx = ANILIST_JOB_ORDER.findIndex((j) => job.startsWith(j));
    const rank = rankIdx < 0 ? ANILIST_JOB_ORDER.length : rankIdx;
    const id = e?.node?.id ?? undefined;
    const k = String(id ?? name);
    const cur = byPerson.get(k);
    if (cur) {
      if (!cur.jobs.includes(job)) cur.jobs.push(job);
      cur.rank = Math.min(cur.rank, rank);
    } else {
      byPerson.set(k, { id, name, jobs: [job], photo: e?.node?.image?.medium ?? undefined, rank, first: idx });
    }
  });
  return [...byPerson.values()]
    .sort((a, b) => a.rank - b.rank || a.first - b.first)
    .map((p) => {
      const jobs = [...p.jobs].sort((x, y) => {
        const rx = ANILIST_JOB_ORDER.findIndex((j) => x.startsWith(j));
        const ry = ANILIST_JOB_ORDER.findIndex((j) => y.startsWith(j));
        return (rx < 0 ? 99 : rx) - (ry < 0 ? 99 : ry);
      });
      return {
        ...(p.id != null ? { id: p.id } : {}),
        source: "anilist" as const,
        name: p.name,
        job: jobs.join(", "),
        jobs,
        ...(p.photo ? { photo: p.photo } : {}),
      };
    });
}
