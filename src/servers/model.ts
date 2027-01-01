import { isKnownOffline } from "../lib/connectivity";
import { circuitRemainingMs } from "../sources/health";
import { isBelowHd, isOwnSource } from "../sources/hd";
import { candKey, streamOf } from "../sources/registry";
import type { SessionSnapshot } from "../sources/session";
import { shareKey, type StreamCandidate } from "../sources/types";
import { audioLabel, drawbacks, failureWords, foundLabel, isSuspect, laneWords, qualityLabel, sizeLabel, speedLabel, subtitleLabel, suspectNote, viaLabel } from "./words";

/**
 * What a source session looks like to a viewer. A session holds streams, and one server may return
 * a dozen of them, or the same one as its neighbour; a viewer chooses between servers. So: one
 * entry per server that has something of its own, its best stream in front and its other sizes
 * inside, and beside them what is still being asked and what isn't available, and why.
 *
 * Nothing here draws anything or keeps any state, except that `settle` is given what is on screen
 * so the list doesn't move under the pointer.
 */

export type EntryState = "playing" | "ready" | "checking" | "waiting" | "failed";

/** One stream of a server that has several. */
export interface Version {
  key: string;
  label: string;
  state: EntryState;
  c: StreamCandidate;
}

export interface ServerEntry {
  /** The same for this server however its streams change. */
  id: string;
  name: string;
  state: EntryState;
  /** Its best stream. Missing for a server that never got as far as one. */
  c?: StreamCandidate;
  /** "4K", "1080p". */
  quality?: string;
  /** Audio, subtitles, speed: what tells it from the others. */
  facts: string[];
  /** What may spoil it, worst first; for one that isn't available, why. */
  note?: string;
  /** Plays, but probably isn't this title. Never chosen by itself. */
  suspect?: boolean;
  /** Two or more when there is something to choose between. */
  versions: Version[];
  /** Other servers that lead to this very stream. */
  also: string[];
  /** For a server that never answered: the provider to ask again. */
  ask?: string;
}

export interface Recommended extends ServerEntry {
  /** Playing now, chosen by the viewer for this show, or AbixCine's own choice. */
  kind: "playing" | "choice" | "best";
  /** Why this one, in one plain line. */
  reason: string;
}

export interface ServerView {
  recommended?: Recommended;
  /** Working ones, best first. */
  others: ServerEntry[];
  /** Found, but not checked yet or being checked. */
  pending: ServerEntry[];
  /** Asked, and it didn't work out. */
  unavailable: ServerEntry[];
  /** Names of the servers still being asked. */
  asking: string[];
  /** Names of the servers that answered that they don't have this. */
  missing: string[];
  /** Names of the servers that weren't asked, because what is here is enough. */
  notAsked: string[];
  /** Anything still running. */
  busy: boolean;
  /** Where things stand, in one line. */
  summary: string;
}

export interface ViewOptions {
  /** candKey of the stream on screen, in the player. */
  playingKey?: string;
  /** The quality the viewer asked for in Settings. */
  wanted?: number;
  /** The viewer's subtitle language. */
  subtitles?: string;
  offline?: boolean;
  /** How much longer a server rests. */
  restMs?: (providerId: string) => number;
  /** Providers the viewer asked again from this list: they keep their row while they answer. */
  asked?: ReadonlySet<string>;
}

const isFile = (c?: StreamCandidate) => c?.providerId === "downloads" || c?.providerId === "local";
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Some servers are asked in two ways, directly and through their web player. To a viewer that is one server. */
const oneOf = (providerId: string) => providerId.replace(/-direct$/, "");

/** Two addons come through one provider and are two servers; so are two plugins. */
export const serverId = (c: StreamCandidate) => `${oneOf(shareKey(c))}|${c.providerName}`;

export function serverView(snap: SessionSnapshot, opts: ViewOptions = {}): ServerView {
  const { playingKey, wanted = 1080, subtitles = "en", offline = isKnownOffline(), restMs = circuitRemainingMs, asked } = opts;
  const anime = snap.req.media.kind === "anime" || snap.req.media.key.startsWith("anilist:");
  const pickKey = snap.pick ? candKey(snap.pick) : undefined;
  const topKey = playingKey && snap.candidates.some((c) => candKey(c) === playingKey && c.probe?.ok) ? playingKey : pickKey;

  const stateOf = (c: StreamCandidate): EntryState => {
    const key = candKey(c);
    if (c.probe?.ok) return key === playingKey ? "playing" : "ready";
    return snap.checking.has(key) ? "checking" : c.probe ? "failed" : "waiting";
  };

  // SD is only worth showing when it is all there is, or what is playing.
  const hasHd = snap.candidates.some((c) => c.probe?.ok && !isBelowHd(c) && !isSuspect(c));
  const shown = snap.candidates.filter((c) => !hasHd || !isBelowHd(c) || candKey(c) === topKey);
  // The session lists the best first; what is on screen goes before that.
  const ordered = topKey ? [...shown.filter((c) => candKey(c) === topKey), ...shown.filter((c) => candKey(c) !== topKey)] : shown;

  const servers = new Map<string, { list: StreamCandidate[]; also: Set<string> }>();
  /** Which server got a working stream first: any other server with it is only another way to it. */
  const owner = new Map<string, string>();
  for (const c of ordered) {
    const id = serverId(c);
    if (c.probe?.ok) {
      const stream = streamOf(c);
      const first = owner.get(stream);
      if (first) {
        if (first !== id) servers.get(first)!.also.add(c.providerName);
        continue;
      }
      owner.set(stream, id);
    }
    const mine = servers.get(id) ?? { list: [], also: new Set<string>() };
    mine.list.push(c);
    servers.set(id, mine);
  }
  // Named beside its twin already: what else it has must be worth a row of its own.
  for (const [id, { list }] of servers) {
    const twinned = [...servers.values()].some((o) => o.also.has(list[0].providerName));
    if (twinned && list.every((c) => c.probe && !c.probe.ok)) servers.delete(id);
  }

  const factsOf = (c: StreamCandidate) =>
    [c.probe?.ok ? viaLabel(c) : null, audioLabel(c, anime), subtitleLabel(c, subtitles), speedLabel(c)].filter((x): x is string => !!x);

  const entryOf = (id: string, list: StreamCandidate[], also: Set<string>): ServerEntry => {
    const c = list[0];
    const state = stateOf(c);
    const works = state === "ready" || state === "playing";
    const suspect = isSuspect(c);
    const found = foundLabel(c);
    const note = suspect
      ? suspectNote(c)
      : works
        ? (drawbacks(c)[0] ?? (snap.verifying?.has(candKey(c)) ? "Checking that it's the right title" : undefined))
        : state === "failed"
          ? failureWords(c)
          : undefined;
    const versions = versionsOf(list, stateOf, anime);
    return {
      id,
      name: c.providerName,
      state,
      c,
      ...(qualityLabel(c) ? { quality: qualityLabel(c)! } : {}),
      // One that searched by name says what it found, as long as it is in doubt.
      facts: [...factsOf(c), ...(found && works && !suspect && c.identity?.status !== "match" ? [`Found as ${found}`] : [])],
      ...(note ? { note } : {}),
      ...(suspect ? { suspect } : {}),
      versions: versions.length > 1 ? versions : [],
      also: [...also],
    };
  };

  const entries = [...servers].map(([id, s]) => entryOf(id, s.list, s.also));
  const top = topKey ? entries.find((e) => e.c && candKey(e.c) === topKey) : undefined;
  const others: ServerEntry[] = [];
  const pending: ServerEntry[] = [];
  const unavailable: ServerEntry[] = [];
  for (const e of entries) {
    if (e === top) continue;
    if (e.state === "ready" || e.state === "playing") others.push(e);
    else if (e.state === "failed") unavailable.push(e);
    else pending.push(e);
  }
  // Probably another title: still there to be tried, after everything that isn't.
  others.sort((a, b) => Number(!!a.suspect) - Number(!!b.suspect));

  const heard = new Set(snap.candidates.map((c) => c.providerId));
  const listed = new Set(snap.candidates.map((c) => oneOf(c.providerId)));
  const asking: string[] = [];
  const missing: string[] = [];
  const notAsked = [...(snap.notAsked?.values() ?? [])];
  for (const lane of snap.lanes) {
    if (heard.has(lane.providerId) || snap.notAsked?.has(lane.providerId)) continue;
    // Its other way in has a row already: this one failing or coming up empty is no news.
    if (lane.status !== "searching" && listed.has(oneOf(lane.providerId))) continue;
    const again = asked?.has(lane.providerId);
    if (lane.status === "searching" && !again) asking.push(lane.name);
    else if (again || lane.status === "error" || lane.status === "timeout" || lane.error === "offline") {
      const note = lane.status === "searching" ? undefined : lane.status === "empty" && !lane.error ? "Doesn't have this one" : laneWords(lane, offline, restMs(lane.providerId));
      unavailable.push({
        id: `lane:${lane.providerId}`,
        name: lane.name,
        state: lane.status === "searching" ? "checking" : "failed",
        facts: [],
        ...(note ? { note } : {}),
        versions: [],
        also: [],
        ask: lane.providerId,
      });
    } else if (lane.category !== "local") missing.push(lane.name);
  }

  const view = { others, pending, unavailable, asking, missing, notAsked, busy: snap.busy };
  const kind = top?.state === "playing" ? "playing" : top?.c?.why?.includes("your choice for this show") ? "choice" : "best";
  const recommended: Recommended | undefined = top && {
    ...top,
    kind,
    reason: reasonFor(top.c!, { wanted, subtitles, busy: snap.busy, named: kind === "choice" }),
  };
  return { ...(recommended ? { recommended } : {}), ...view, summary: summaryOf(snap, view, recommended, offline) };
}

/**
 * What can be chosen between within one server: sizes and languages, each once, with its best
 * stream. On the viewer's own PC or server every file is one of theirs, and goes by its name.
 */
function versionsOf(list: StreamCandidate[], stateOf: (c: StreamCandidate) => EntryState, anime: boolean): Version[] {
  const usable = list.filter((c) => stateOf(c) !== "failed");
  const audios = new Set(usable.map((c) => c.audio ?? ""));
  const seen = new Set<string>();
  const out: Version[] = [];
  for (const c of usable) {
    const own = isOwnSource(c.providerId);
    const size = qualityLabel(c);
    const label = own && c.label ? [c.label, size].filter(Boolean).join(", ") : [size ?? "Size not known", audios.size > 1 ? audioLabel(c, anime) : null].filter(Boolean).join(", ");
    if (seen.has(label)) continue;
    seen.add(label);
    out.push({ key: candKey(c), label, state: stateOf(c), c });
  }
  return out;
}

/**
 * Why this one: its picture, what is known of it, and how soon it starts. Three things at most.
 * `named` when the heading over it already says that it is the viewer's choice.
 */
export function reasonFor(c: StreamCandidate, { wanted, subtitles = "en", busy = false, named = false }: { wanted: number; subtitles?: string; busy?: boolean; named?: boolean }): string {
  const q = c.probe?.quality ?? c.quality;
  const why = new Set(c.why);
  if (isFile(c)) return [c.providerId === "downloads" ? "Saved on this PC" : "A file on this PC", q ? sizeLabel(q) : null, "plays without a connection"].filter(Boolean).join(" · ");
  if (isSuspect(c)) return suspectNote(c);
  const picture = !q
    ? null
    : q === wanted
      ? `${sizeLabel(q)}, as you asked`
      : q > wanted
        ? `${sizeLabel(q)}, sharper than you asked for`
        : `${sizeLabel(q)}, the best ${busy ? "so far" : "there is right now"}`;
  const parts = [
    c.providerId === "jellyfin" ? "From your own server" : null,
    !named && why.has("your choice for this show") ? "Your choice for this show" : null,
    picture,
    why.has("played this show before") ? "played this show before" : null,
    speedLabel(c),
    why.has("your subtitles") ? `has ${subtitleLabel(c, subtitles)?.replace(/ and \d+ more$/, "")}` : null,
    why.has("reliable") ? "has been reliable" : null,
  ].filter((x): x is string => !!x);
  // Said first when it is the only thing against it: a slow or doubtful pick isn't dressed up.
  const against = drawbacks(c)[0];
  const line = [...parts.slice(0, against ? 2 : 3), ...(against ? [against.charAt(0).toLowerCase() + against.slice(1)] : [])].join(" · ");
  return line ? line.charAt(0).toUpperCase() + line.slice(1) : "The first one that works";
}

/** Said plainly to someone who asked for 4K and gets less: it was looked for, and this is all there is. */
function notIn4k(snap: SessionSnapshot): string {
  if (snap.uhd !== "none") return "";
  return ` Looked for 4K and found none${snap.candidates.some((c) => (c.probe?.quality ?? c.quality ?? 0) >= 2160) ? " that plays well here" : ""}.`;
}

function summaryOf(
  snap: SessionSnapshot,
  view: Pick<ServerView, "others" | "asking" | "pending" | "unavailable">,
  top: Recommended | undefined,
  offline: boolean,
): string {
  if (!snap.lanes.length && !snap.candidates.length) return "Every server is switched off.";
  const checking = snap.checking.size;
  const still = view.asking.length ? `still asking ${view.asking.length} more` : checking ? "still checking" : null;
  if (top && isFile(top.c)) return "Plays from this PC. No connection needed.";
  const awaited = snap.awaitingChoice && snap.lanes.find((l) => l.providerId === snap.awaitingChoice)?.name;
  if (awaited) return `Waiting for ${awaited}, your choice for this show.`;
  const ready = view.others.filter((e) => !e.suspect).length + (top && !top.suspect ? 1 : 0);
  if (ready > 0) return `${plural(ready, "server")} ready${snap.uhd === "looking" ? ", still looking for 4K" : snap.busy && still ? `, ${still}` : ""}.${notIn4k(snap)}`;
  if (snap.offline || (offline && !snap.busy)) return "You're offline. Files on this PC still play.";
  if (view.asking.length) return `Asking ${plural(view.asking.length, "server")}…`;
  if (snap.busy) return checking ? `Checking what ${checking === 1 ? "a server" : `${checking} servers`} found…` : "Looking…";
  if (snap.suspect > 0) return "What was found might be a different title.";
  if (view.pending.length) return `${plural(view.pending.length, "server")} not checked yet.`;
  if (view.unavailable.length) return "No server could play this just now.";
  return "No server has this yet.";
}

/* ------------------------------------------------------------- staying put */

export type Group = "others" | "pending" | "unavailable";
const GROUPS: Group[] = ["others", "pending", "unavailable"];

/** Which server is where on screen. */
export interface Layout {
  top?: string;
  others: string[];
  pending: string[];
  unavailable: string[];
}

/**
 * Where everything goes now, given where it was. A row that can be seen stays where it is, whatever
 * became of it, and new ones go below: nobody should press one server and get another because a
 * check finished in between. `open` are the lists on screen; a folded one is sorted afresh.
 */
export function settle(prev: Layout | null, view: ServerView, open: ReadonlySet<Group>, busyId?: string | null): Layout {
  const top = view.recommended?.id;
  const next: Layout = { ...(top ? { top } : {}), others: [], pending: [], unavailable: [] };
  const alive = new Set(GROUPS.flatMap((g) => view[g].map((e) => e.id)));
  const placed = new Set<string>(top ? [top] : []);
  if (prev) {
    for (const g of GROUPS) {
      for (const id of prev[g]) {
        // The one that was chosen changes places with the one it takes over from.
        const here = id === top && prev.top && prev.top !== top ? prev.top : id;
        if (!alive.has(here) || placed.has(here) || !(open.has(g) || here === busyId)) continue;
        next[g].push(here);
        placed.add(here);
      }
    }
  }
  for (const g of GROUPS) {
    for (const e of view[g]) {
      if (placed.has(e.id)) continue;
      next[g].push(e.id);
      placed.add(e.id);
    }
  }
  return next;
}

/** The entries of a view, by id. */
export const byId = (view: ServerView) => new Map(GROUPS.flatMap((g) => view[g]).map((e) => [e.id, e]));
