import { length } from "../../home/words";
import { fmtDate, fmtLocal, toAiringMs } from "../../lib/format";
import type { MediaDetail } from "../../lib/types";
import type { EpisodeRow } from "../season";
import type { TitleModel } from "../useTitle";

/** What the new title page says. Whole words where the old one had codes: "episode 3", not "S1 · E3". */

export function playWords(label: string): string {
  if (label.startsWith("Caught up")) return "Watch the latest again";
  const m = label.match(/^(Play new|Play|Resume) (?:S\d+ · )?(Specials · )?E(\d+)$/);
  return m ? `${m[1]} ${m[2] ? "special" : "episode"} ${m[3]}` : label;
}

/** Why it couldn't be loaded. A server's bare number says nothing to them. */
export function whyWords(why: string): string {
  const code = why.match(/^\w+ (\d{3})$/)?.[1];
  if (!code) return why;
  return code === "404" ? "The catalog doesn't have it any more." : "The catalog isn't answering right now. Try again in a moment.";
}

/** How far they are in what Play goes on with. Nothing when Play starts something else. */
export const partWay = (t: TitleModel) => (t.playLabel.startsWith("Resume") ? t.resume : null);

const DAY = 86_400_000;
const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/** "tomorrow", "on Friday", "on 3 March" */
export function whenWords(at: number, dateOnly = false, now = new Date()): string {
  const d = new Date(toAiringMs(at));
  if (Number.isNaN(+d)) return "";
  const days = Math.round((midnight(d) - midnight(now)) / DAY);
  if (days <= 0) return dateOnly || +d <= +now ? "today" : `today at ${fmtLocal(d, { hour: "2-digit", minute: "2-digit", hour12: false })}`;
  if (days === 1) return "tomorrow";
  return `on ${days < 7 ? fmtLocal(d, { weekday: "long" }) : fmtLocal(d, { day: "numeric", month: "long" })}`;
}

const nextEpisode = (d: MediaDetail) => (d.nextAiring ? `Episode ${d.nextAiring.episode} ${whenWords(d.nextAiring.at, d.nextAiring.dateOnly)}` : "");

/** What matters most about it right now, before the plain facts. */
export function newsOf(t: TitleModel): string[] {
  const { d } = t;
  if (t.unreleased) return [d.releaseDate ? `Out ${fmtDate(d.releaseDate)}` : "Not out yet"];
  if (t.cinemaOnly) return [d.digitalReleaseDate ? `In cinemas now, streaming from ${fmtDate(d.digitalReleaseDate)}` : "In cinemas now, no streaming date yet"];
  const out: string[] = [];
  const resume = partWay(t);
  if (resume) {
    const season = t.req?.season;
    const where = resume.episode == null ? "" : season != null && season > 1 ? `Season ${season}, episode ${resume.episode}, ` : `Episode ${resume.episode}, `;
    out.push(`${where}${length(resume.minutesLeft)} left`);
  }
  if (t.airing?.tone === "new") out.push("New episode");
  else if (t.airing?.tone === "caught-up") out.push(d.nextAiring ? `You're up to date. ${nextEpisode(d)}` : "You've seen every episode so far");
  else if (t.airing) out.push(nextEpisode(d));
  return out;
}

/** "2017", "2019 to 2023", or "2021 to now" */
export function yearsOf(d: MediaDetail, film: boolean): string {
  if (!d.year) return "";
  if (film) return String(d.year);
  if (/return|airing|releasing|production/i.test(d.status ?? "")) return `${d.year} to now`;
  const end = Number(d.endDate?.slice(0, 4));
  return end > d.year ? `${d.year} to ${end}` : String(d.year);
}

export const endsWords = (at: Date) => `Ends at ${fmtLocal(at, { hour: "2-digit", minute: "2-digit", hour12: false })}`;

/** "3. The Long Night", or "Episode 3" while it has no name of its own. */
export function nameOfEpisode({ ep }: Pick<EpisodeRow, "ep">): string {
  const title = ep.title?.trim();
  return !title || /^episode \d+$/i.test(title) ? `Episode ${ep.number}` : `${ep.number}. ${title}`;
}

/** What it is about. A date stands in on episodes that are out; the others have theirs in the line above. */
export const aboutEpisode = ({ ep, aired, note }: EpisodeRow): string => (aired || ep.overview ? note : "");

/** What the button for the whole season says. */
export const getWords = ({ missing, whole }: { missing: number; whole: boolean }, held: number): string =>
  whole ? "Download season" : held ? `Download ${missing} more` : `Download ${missing} episode${missing === 1 ? "" : "s"}`;

/** The line under an episode: where they are in it, or when it is on, and how long it is. */
export function stateOfEpisode(row: EpisodeRow): string {
  if (!row.aired) return row.airs === "TBA" ? "No date yet" : row.airs;
  const minutes = row.ep.runtime ? length(row.ep.runtime) : "";
  const state = row.minutesLeft != null ? `${length(row.minutesLeft)} left` : row.ribbon === "Caught up" ? "You're up to date" : row.ribbon === "Resume" ? "Started" : row.watched ? "Watched" : row.ribbon ?? "";
  return [state, row.minutesLeft == null && minutes].filter(Boolean).join(", ");
}
