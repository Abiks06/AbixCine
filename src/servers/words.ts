import { langLabel, normalizeSubLang } from "../lib/subtitles";
import { fmtRuntime } from "../sources/identity";
import type { Lane } from "../sources/session";
import type { StreamCandidate } from "../sources/types";

/** Everything said about a server and its stream, in words a viewer uses. No codes, no shorthand. */

const isFile = (c: StreamCandidate) => c.providerId === "downloads" || c.providerId === "local";

export const qualityLabel = (c: StreamCandidate) => {
  const q = c.probe?.quality ?? c.quality;
  return q ? sizeLabel(q) : null;
};

export const sizeLabel = (q: number) => (q >= 2160 ? "4K" : `${q}p`);

/** What it sounds like. "Unknown" is a server that can't be told which language to give. */
export function audioLabel(c: StreamCandidate, anime = true): string | null {
  if (c.audio === "dub") return "English dub";
  if (c.audio === "sub") return anime ? "Japanese with subtitles" : "Original audio with subtitles";
  if (c.audio === "dual") return anime ? "Japanese and English" : "Original and English audio";
  if (c.audio === "unknown") return "Audio language not known";
  return null;
}

/** The subtitles that come with it, the viewer's language first: "English subtitles and 4 more". */
export function subtitleLabel(c: StreamCandidate, lang = "en"): string | null {
  const langs = [...new Set((c.subtitles ?? []).filter((t) => !t.isForced).map((t) => normalizeSubLang(t.lang)))].filter((l) => l !== "und");
  if (!langs.length) return c.subtitles?.length ? "Has subtitles" : null;
  const mine = normalizeSubLang(lang);
  const first = langs.includes(mine) ? mine : langs[0];
  return `${langLabel(first)} subtitles${langs.length > 1 ? ` and ${langs.length - 1} more` : ""}`;
}

/**
 * How soon it should start. For a stream caught from a page the time to catch it is past and says
 * nothing; only its first piece of video does. Null when nothing was measured.
 */
export function speedLabel(c: StreamCandidate): string | null {
  if (!c.probe?.ok || isFile(c)) return null;
  const seg = c.probe.segTtfbMs ?? 0;
  const ms = (c.via === "sniffed" ? 0 : c.probe.latencyMs) + seg;
  if (ms <= 0) return null;
  return ms < 1200 ? "starts fast" : ms < 4000 ? "starts in a few seconds" : "slow to start";
}

/** How the stream reaches the screen, when that is worth knowing. */
export function viaLabel(c: StreamCandidate): string | null {
  if (c.providerId === "downloads") return "Saved on this PC";
  if (c.providerId === "local") return "On this PC";
  if (c.providerId === "jellyfin") return "Your own server";
  if (c.providerId === "manual") return "Your link";
  if (/^magnet:/i.test(c.url)) return "Torrent";
  if (c.kind === "embed" && c.probe?.ok) return "Plays on the server's own page";
  return null;
}

/** Things that may spoil it on this PC, worst first. The words on the left are the engine's own (registry `score`). */
const DRAWBACKS: [string, string][] = [
  ["needs HEVC, which this PC can't play", "This PC can't play its video format"],
  ["format may not play", "This PC may not play its format"],
  ["wouldn't play last time", "Wouldn't play last time"],
  ["French source for non-French title", "May be in French"],
  ["failed recently", "Had trouble lately"],
  ["low bitrate", "Softer picture than its size suggests"],
  ["converted while it plays", "Converted as it plays, which works this PC harder"],
];
export const drawbacks = (c: StreamCandidate): string[] => DRAWBACKS.filter(([why]) => c.why?.includes(why)).map(([, words]) => words);

/** Plays, but its length is far off the catalog runtime: probably another title, or a trailer. */
export const isSuspect = (c: StreamCandidate) => !!c.probe?.ok && c.identity?.status === "mismatch";

/** What a search-based server found: “The Odyssey” (2026). */
export const foundLabel = (c: StreamCandidate) => (c.matched?.title ? `“${c.matched.title}”${c.matched.year ? ` (${c.matched.year})` : ""}` : null);

/** "Might be a different title: runs 1 h 32 min, should be 2 h 30 min". */
export function suspectNote(c: StreamCandidate) {
  const id = c.identity;
  const runs = fmtRuntime(id?.durationSec);
  const should = fmtRuntime(id?.expectedSec);
  const detail = runs && should ? `runs ${runs}, should be ${should}` : id?.off === "short" ? "much too short" : "much too long";
  const found = foundLabel(c);
  return `Might be a different title: ${detail}${found ? `, listed as ${found}` : ""}`;
}

const FAILURES: [RegExp, string][] = [
  [/no stream|not found|not on this server/i, "Doesn't have this one"],
  [/abort/i, "The check was stopped"],
  [/expired/i, "Its link ran out"],
  [/time(?:d)? ?-?out/i, "Didn't answer in time"],
  [/unreachable|dns|connect|fetch failed|failed to fetch|network/i, "Couldn't be reached"],
  [/captcha|HTML/i, "Asks for a browser check AbixCine can't pass"],
  [/\b(?:401|403|451)\b|refused/i, "Refused to play"],
  [/\b429\b/, "Asked too often, needs a break"],
  [/\b(?:404|410)\b/, "Its video is gone"],
  [/\b5\d\d\b|API error/i, "Has an error on its side"],
  [/aren't video|not a video/i, "What it sent isn't a video"],
  [/playlist|manifest|segments/i, "Its stream is broken"],
  [/wasn't playing right/i, "Wasn't playing right"],
  [/stall/i, "Stopped partway"],
  [/format|codec|decode|no picture/i, "This PC couldn't play its format"],
];

/** Why a stream won't play. */
export function failureWords(c: StreamCandidate): string {
  const error = c.probe?.error ?? "";
  // The Debrid service's and this PC's own messages are written for the viewer already.
  if (/^Your Debrid /.test(error)) return error;
  if (isFile(c)) return /^(?:file|no permission) /i.test(error) ? error.charAt(0).toUpperCase() + error.slice(1) : "This file couldn't be opened";
  return FAILURES.find(([rx]) => rx.test(error))?.[1] ?? "Wouldn't play";
}

/** "4 minutes", "less than a minute". */
export const restLabel = (ms: number) => {
  const min = Math.ceil(ms / 60_000);
  return ms < 60_000 ? "less than a minute" : min === 1 ? "a minute" : `${min} minutes`;
};

const isLocalLane = (lane: Lane) => lane.category === "local" || lane.providerId === "downloads" || lane.providerId === "local";

export const isResting = (lane: Lane) => /circuit open|cooling down/i.test(lane.error ?? "");

/** Why a server that gave nothing is listed as unavailable. `restMs`: how much longer it rests. */
export function laneWords(lane: Lane, offline: boolean, restMs: number): string {
  // Files on this PC have nothing to do with the connection.
  if (isLocalLane(lane)) return lane.status === "timeout" ? "Your folders took too long to read" : "Your folders couldn't be read";
  // Every lookup fails when the viewer's connection is down: say that, not that the server is.
  if (offline || lane.error === "offline") return "Not asked, because you're offline";
  if (isResting(lane)) return restMs > 0 ? `Resting after errors, asked again in ${restLabel(restMs)}` : "Resting after errors, and due to be asked again";
  if (lane.status === "timeout") return "Didn't answer in time";
  const e = lane.error ?? "";
  if (/^Your Debrid /.test(e)) return e;
  if (/enc-dec\.app unavailable/i.test(e)) return "A service it depends on is down";
  if (/\b(?:401|403)\b/.test(e)) return "Refused the request";
  return FAILURES.find(([rx, words]) => rx.test(e) && words !== "Doesn't have this one")?.[1] ?? "Couldn't be reached";
}

/** "a", "a and b", "a, b and 3 more". */
export function nameList(names: string[], max = 3): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length <= max) return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${names.slice(0, max - 1).join(", ")} and ${names.length - max + 1} more`;
}
