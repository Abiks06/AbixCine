import { getDownloadQuality, getSettings, type Settings } from "../lib/settings";
import { findDownloadedEntries, onDownloadsChanged } from "../lib/downloads";
import { checkReachable, isKnownOffline, onReachabilityChange } from "../lib/connectivity";
import { SEARCH_LIMIT_MS } from "../lib/serverSearch";
import { reqKey, type PlaybackRequest } from "../lib/types";
import {
  chance4k,
  chosenServer,
  getHealth,
  isCircuitOpen,
  isStaleStreamUrl,
  lastPick,
  lookupTimeout,
  pickedForThis,
  recentlyFailed,
  record4k,
  recordLookup,
  recordLookupFailure,
  recordPlayback,
  recordProbe,
  rememberedSize,
  rememberSize,
  usualAnswerMs,
} from "./health";
import { checkStreamIdentity, expectedRuntime, identityApplies, judgeRuntime, type RuntimeExpectation } from "./identity";
import { isBelowHd, isBelowWanted, isOwnSource, STARVED } from "./hd";
import { isUrlTokenExpired, native } from "./native";
import { clearLocalScanCache } from "./local";
import {
  candKey,
  isAbortedProbe,
  learnedRank,
  linkSignal,
  manualCandidate,
  playCheck,
  probeCandidate,
  PROVIDER_TIMEOUT,
  PROVIDERS,
  recordWin,
  score,
  streamOf,
  tryHostAgain,
  verifyEmbed,
  withTimeout,
} from "./registry";
import { shareKey, type SourceProvider, type StreamCandidate, type StreamIdentity } from "./types";

/**
 * One source session per thing-to-play. The title page, the loading screen and the player all
 * read the same session, so there is exactly one list of servers, one pick, and one place where
 * a server's state changes. (Previously each screen kept and reconciled its own copy.)
 *
 * How a session finds a stream:
 *  1. Every enabled provider is asked at once. Lookups are cheap. For anime, the servers made for
 *     it go first: the movie and TV ones are only asked when those come up short (see WAVE_MS).
 *  2. Direct streams (files, media servers, API extractors) are checked as they arrive.
 *  3. Embed servers need a hidden browser page each (4-10 s, four at most), so they are held back
 *     briefly: if a direct stream is ready first, none is captured until a backup is wanted.
 *  4. The first ready stream becomes the pick as soon as nothing still in flight could beat it,
 *     after its first segment has been fetched for real (a playlist that answers isn't proof).
 *     A stream known to be below 720p only counts once nothing else is left to try. One below the
 *     quality the viewer asked for (720p instead of 1080p) waits a few seconds for a fuller one.
 *  5. Backups keep being checked quietly until `want` ready streams exist, so failover is instant.
 *  6. For a viewer who asks for 4K, a pick that isn't 4K doesn't end the search: see `seeking4k`. What
 *     it finds replaces the pick until something plays, and after that the player moves over to it.
 */

export type LaneStatus = "searching" | "found" | "empty" | "error" | "timeout";

export interface Lane {
  providerId: string;
  name: string;
  category: SourceProvider["category"];
  status: LaneStatus;
  /** Candidates this provider returned. */
  count: number;
  error?: string;
}

export type SessionPhase =
  /** Looking, nothing chosen yet. */
  | "racing"
  /** A stream is chosen; backups may still be checking. */
  | "picked"
  /** Everything answered and nothing is playable. */
  | "empty";

export interface SessionSnapshot {
  req: PlaybackRequest;
  phase: SessionPhase;
  /** Ready first (the pick, then by score), then being checked, then waiting, then failed. */
  candidates: StreamCandidate[];
  /** Keys (candKey) with a check in flight. */
  checking: ReadonlySet<string>;
  /** Ready streams whose length is being compared with the catalog runtime. */
  verifying: ReadonlySet<string>;
  lanes: Lane[];
  /** The stream the session committed to. Stable until it fails. */
  pick?: StreamCandidate;
  /** Ready streams that are this title as far as anyone can tell (probable mismatches excluded). */
  ready: number;
  /** Streams that play but are probably a different title (far off the catalog runtime). Never auto-picked. */
  suspect: number;
  /** Found but not checked yet, or (anime) servers not asked yet. */
  waiting: number;
  failed: number;
  /** Lookups or checks still running. */
  busy: boolean;
  /** ms from start to the pick. */
  pickMs?: number;
  /** A ready stream exists, but the server chosen by hand for this show is still coming: its provider id. */
  awaitingChoice?: string;
  /** The viewer's connection was down while servers were being asked: what's missing may just be unreachable. */
  offline?: boolean;
  /** Servers not asked, because what is here already is enough (a saved file, or the anime servers): id and name. */
  notAsked?: ReadonlyMap<string, string>;
  /** For a viewer who asks for 4K: it is still being looked for, it is there, or no server had it. */
  uhd?: "looking" | "found" | "none";
}

export interface SessionDeps {
  providers: SourceProvider[];
  settings: Settings;
  /** Check one candidate (captures embeds). */
  probe: (c: StreamCandidate, signal: AbortSignal) => Promise<StreamCandidate>;
  /** Segment-level proof that a stream plays, run on the would-be pick. */
  confirm: (c: StreamCandidate, signal: AbortSignal) => Promise<{ ok: boolean; quality?: number; error?: string; segTtfbMs?: number; thin?: number; worksUpTo?: number }>;
  /** Re-capture an embed page (stream links expire). */
  capture: (c: StreamCandidate, signal: AbortSignal) => Promise<StreamCandidate>;
  /**
   * Is a ready stream really this title (its length against the catalog runtime)? Null: nothing to
   * compare. Defaults to the playlist-duration check when the request's runtime can be known.
   */
  identity?: (c: StreamCandidate, signal: AbortSignal) => Promise<StreamIdentity | null>;
}

/** Direct checks are plain HTTP: several at once is fine. */
const DIRECT_POOL = 6;
/** A provider (a Stremio addon, say) can return dozens of streams; check the best few, keep the rest on standby. */
const AUTO_DIRECT_CHECKS = 24;
/**
 * Automatic checks one provider gets while others still have candidates waiting, so one source
 * returning a dozen dead links can't use up the whole budget before anyone else is tried.
 */
const AUTO_DIRECT_PER_PROVIDER = 3;

/** A list or first piece of video that isn't there (yet). */
const MISSING_PART_RX = /^(?:variant|segment) HTTP 404$/;
const SECOND_LOOK_MS = 5_000;
const MAX_SECOND_LOOKS = 3;
/** Hidden-browser captures before a pick, and while only filling backups. */
const CAPTURE_POOL = 3;
const CAPTURE_POOL_BACKUP = 2;
/** The native side allows four pages at once; the fourth is a hedge when the first three are slow. */
const CAPTURE_POOL_HEDGED = 4;
const HEDGE_DELAY_MS = 2500;
/** How long embeds wait for a direct stream to show up before any page is captured. */
const CAPTURE_HOLD_MS = 1500;
/** Once playing, let the stream start before spending bandwidth on backups. */
const BACKUP_DELAY_MS = 4000;
/** After the first ready stream, how long something better still in flight is given to land. */
const GRACE_MS = 350;
/**
 * Only a stream below the wanted quality is ready, and a server that may have better is still
 * answering. The quickest servers need one request, the better ones often three or four.
 */
const FULLER_GRACE_MS = 6000;
/** Up to this many wanted streams, nobody is playing yet: a title page asks for 1, the next episode for 2, playback for 3. */
const PREVIEW_WANT = 2;
/** The viewer prefers 4K and a 4K stream is still being checked: worth more than a blink. */
const UHD_GRACE_MS = 2500;
/** A server whose usual pace is known gets that long and a bit, but nobody waits longer than this. */
const UHD_MOST_MS = 6000;
/** One that hardly ever has 4K is waited for only if it is quick: this long at most if it always had it. */
const UHD_WORTH_MS = 12_000;
/** What is known of a server's pace before it was ever measured: several requests in a row, 4 to 7 s. */
const UHD_FIRST_PACE: Record<string, number> = { cinejoy: 5600 };
/** A 4K stream's first piece is several times the size: beside a stream that is there, it gets this long. */
const CONFIRM_4K_MS = 8000;
/** Pages opened at once to look for 4K: while a film plays, and while nobody is watching. */
const UHD_PAGES_PLAYING = 1;
const UHD_PAGES_IDLE = 2;
/** The same for streams that only need a request or two. */
const UHD_CHECKS_PLAYING = 2;
/** A page that gives 4K less often than this isn't opened to look for it. */
const UHD_MIN_CHANCE = 0.015;
/** One this likely is left to finish when the stream to play has been picked meanwhile. */
const UHD_LIKELY = 0.25;
/** Extra head start given to the user's local library before committing to an online stream. */
const LOCAL_GRACE_MS = 2500;
/** ...unless it is the server the viewer chose by hand for this show, which gets a real chance. */
const CHOICE_GRACE_MS = 9000;
/** The pick's first-segment check may not hold playback up longer than this. */
const CONFIRM_MS = 3500;
/**
 * A stream whose first segment didn't arrive in time may still play, but anything that proved
 * itself goes first. This is how long the others get before the slow one is given its chance.
 */
const SLOW_WAIT_MS = 4000;
/** A first segment slower than this makes it worth looking whether another ready stream starts sooner. */
const SLOW_SEGMENT_MS = 1500;
/** How long a session prepared ahead (the next episode) may wait to be used: links rarely outlive it. */
const HELD_FRESH_MS = 45 * 60_000;
/** A "yes, the internet works" this recent settles whose fault a failure was. */
const ONLINE_FOR_MS = 8000;
/** A session's stream links are trusted this long before a fresh session replaces it. */
const SESSION_FRESH_MS = 4 * 60_000;
/** Nobody watching: stop background captures after this, keep the results. */
const IDLE_STOP_MS = 1500;
/** How long the would-be pick's runtime check may hold the pick up; past it, "unknown". */
const IDENTITY_MS = 3000;
/**
 * Hard ceilings for one check. Every check has its own timeouts; these only make sure a check that
 * somehow never settles can't leave a server "Checking…" (and the session busy) forever.
 */
const DIRECT_CHECK_CAP_MS = 20_000;
const CAPTURE_CHECK_CAP_MS = 35_000;

/** Errors that mean "we stopped asking", not "the stream is broken". */
const SOFT_CONFIRM_ERRORS = /^(?:timeout|AbortError)$/i;

const isLocalProvider = (id?: string) => id === "local" || id === "downloads";
const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;
const isEmbed = (c: StreamCandidate) => c.kind === "embed";
const isMagnet = (c: StreamCandidate) => /^magnet:/i.test(c.url);
const sizeOf = (c: StreamCandidate) => c.probe?.quality ?? c.quality;
/** 4K, more than in name, and in a format this PC can show. */
const is4k = (c: StreamCandidate) => (sizeOf(c) ?? 0) >= 2160 && (c.probe?.thin ?? 0) < STARVED && (c.formatPenalty ?? 0) < 60;
/** Probably a different title: plays, but nowhere near the catalog runtime. */
const isSuspect = (c: StreamCandidate) => c.identity?.status === "mismatch";
/** Ready, not another title, and not already token-expired. */
const isUsable = (c: StreamCandidate) => !!c.probe?.ok && !isSuspect(c) && (isLocalProvider(c.providerId) || !isUrlTokenExpired(c.url));
/** Resolves when `signal` aborts: raced against work that may never settle by itself. */
const cutShort = (signal: AbortSignal) =>
  new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve(), { once: true })));

const ANIME_ONLY_DIRECT_IDS = new Set(["hianime", "megaplay", "anizone", "kickassanime", "anikoto"]);
/** TMDB-keyed movie/TV extractors that only carry the original audio, so never an anime dub. */
const NO_ANIME_DUB_DIRECT_IDS = new Set([
  "vixsrc", "castle", "flixnest", "hexa-direct", "cinejoy", "meowtv", "zxcstreams", "vidrock", "vidlink-direct",
]);
/**
 * Servers asked by the title's exact id. They answer with this title or with nothing, so their
 * runtime check can finish after playback has started; servers that search by name still wait for it.
 */
const EXACT_ID_PROVIDERS = new Set([
  "vidlink-direct", "vidrock", "zxcstreams", "vixsrc", "hexa-direct", "meowtv", "megaplay", "hianime",
  "vidfast", "vidnest", "vidlink", "vidmario", "vidsrcsu", "vidcore",
]);
const foundByExactId = (c: StreamCandidate) => EXACT_ID_PROVIDERS.has(c.providerId) && !c.matched;
/**
 * Asked first for anime: they number episodes the way anime is listed. The movie and TV servers go
 * by TMDB numbering and rarely add anything once these have answered.
 */
const ANIME_FIRST_IDS = new Set([...ANIME_ONLY_DIRECT_IDS, "vidnest", "vidlink"]);
/** The viewer's own files, server, addons and plugins are never held back. */
const OWN_IDS = new Set(["jellyfin", "stremio", "plugins"]);
/** How long the anime servers get before the rest are asked as well. */
const WAVE_MS = 4000;
/** This many ready streams from the anime servers is enough: one to play, one to fall back on. */
const WAVE_ENOUGH = 2;
const ASIAN_DRAMA_DIRECT_IDS = new Set(["kisskh", "onetouchtv"]);
const ASIAN_DRAMA_LANGS = new Set(["ko", "zh", "cn", "ja", "th", "tw", "tl", "id", "vi"]);

const TIER_SD = 0;
const TIER_SLOW = 1;
const TIER_READY = 2;

type Inflight = {
  ctl: AbortController;
  at: number;
  promise: Promise<StreamCandidate>;
  user: boolean;
  capture: boolean;
  /** Started by `verify()` (not by `pump()`): only then may its callers cancel it. */
  ownedByVerify?: boolean;
  /** `verify()` callers still waiting with a signal; cancelled only when the last one leaves. */
  waiters?: number;
  /** A `verify()` caller without a signal is waiting: never cancel on another caller's abort. */
  pinned?: boolean;
  /** A page opened only to look for 4K: having enough other streams is no reason to stop it. */
  for4k?: boolean;
};

/** Errors from a shared dependency (e.g. enc-dec.app) that say nothing about the provider itself. */
const isDependencyOutage = (e: unknown) => (e as { dependencyOutage?: unknown } | null)?.dependencyOutage === true;

type Confirmed = Awaited<ReturnType<SessionDeps["confirm"]>>;

/** Which session a snapshot came from, so a list drawn from one can ask a server again. */
const owners = new WeakMap<SessionSnapshot, SourceSession>();
export const sessionOf = (snap: SessionSnapshot) => owners.get(snap);

export class SourceSession {
  readonly req: PlaybackRequest;
  readonly createdAt = Date.now();
  private readonly s: Settings;
  private readonly providers: SourceProvider[];
  private readonly prio: Record<string, number>;
  private readonly deps: SessionDeps;

  private cands = new Map<string, StreamCandidate>();
  private lanes = new Map<string, Lane>();
  private inflight = new Map<string, Inflight>();
  private directQueue: string[] = [];
  private captureQueue: string[] = [];
  /** `locked` streams, which cost something to check: queued one at a time, as they are needed. */
  private heldQueue: string[] = [];
  private autoDirect = 0;
  /** Providers looked up in warm (preview) mode, to be asked again for real when play is requested. */
  private warmLookups = new Set<string>();
  private autoByProvider = new Map<string, number>();
  private lookupsPending = 0;
  /** When each server was asked. */
  private askedAt = new Map<string, number>();

  private target = 1;
  private pickKey?: string;
  private playedKey?: string;
  private pickMs?: number;
  private confirming?: string;
  private skippedCircuit = new Set<string>();
  /** Servers left out because there was no connection: asked as soon as there is one. */
  private skippedOffline = new Set<string>();
  /** The connection came back while nobody was watching: the next screen starts a fresh search. */
  private outdated = false;
  /** Addresses that died while playing. Another server with the same one has no other stream to offer. */
  private deadStreams = new Set<string>();
  /** Every stream each provider has returned, over all its lookups. */
  private foundBy = new Map<string, Set<string>>();
  /** Non-download providers held back when a local downloaded copy is already indexed for instant start. */
  private deferredRemote: SourceProvider[] = [];
  /** `deferredRemote` is the second wave of an anime lookup: asked only if the first comes up short. */
  private waveHeld = false;
  private waveTimer?: ReturnType<typeof setTimeout>;
  private confirmCtl?: AbortController;
  private commitGen = 0;
  private failoverToken = 0;
  private confirmed = new Set<string>();
  /** Ready streams whose first segment didn't arrive in time: not proof either way. */
  private slow = new Set<string>();
  /** When the first of them turned up. */
  private slowAt?: number;
  /** Servers with a vote this session, and which way it went. */
  private recorded = new Map<string, boolean>();
  /** Servers whose pick already failed its last check: more dead mirrors say nothing new about them. */
  private confirmFailed = new Set<string>();
  /** The viewer asked to look again: servers resting after failures are asked too. */
  askResting = false;
  /** Keys the viewer chose by hand, so a successful play is remembered as their choice. */
  private manual = new Set<string>();
  /** Runtime checks in flight, by candKey. */
  private identityInflight = new Map<string, AbortController>();
  private readonly identityCheck?: (c: StreamCandidate, signal: AbortSignal) => Promise<StreamIdentity | null>;
  private expected?: Promise<RuntimeExpectation | null>;
  /** "Play now": take the best ready stream as it is, without waiting on its runtime check. */
  private pickAny = false;

  private started = false;
  private disposed = false;
  private captureOpen = false;
  private hedged = false;
  private firstReadyAt?: number;
  private t0 = 0;
  private holdTimer?: ReturnType<typeof setTimeout>;
  private graceTimer?: ReturnType<typeof setTimeout>;
  private hedgeTimer?: ReturnType<typeof setTimeout>;
  private backupTimer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private backupsHeld = false;
  /** Streams given a second look after a 404, and the looks still to come. */
  private lookedAgain = new Set<string>();
  private secondLooks = new Set<ReturnType<typeof setTimeout>>();
  /** Nobody is watching this session: nothing new starts until a screen comes back for it. */
  private backgroundStopped = false;
  /** Dropped from the session table while a screen still held it: disposed when that screen lets go. */
  private invalidated = false;
  private root = new AbortController();

  private refs = 0;
  private listeners = new Set<() => void>();
  private dirty = true;
  private notifyQueued = false;
  private snap!: SessionSnapshot;

  /** Some servers were skipped or failed while the viewer was offline (see SessionSnapshot.offline). */
  private offlineHit = false;

  /** The search for 4K beside a pick that isn't: not begun, going on, or finished without. */
  private hunt: "idle" | "on" | "over" = "idle";
  private huntTimer?: ReturnType<typeof setTimeout>;
  /** The stream that was picked has had its time to start: pages may be opened beside it. */
  private huntPages = false;
  private huntPagesTimer?: ReturnType<typeof setTimeout>;
  /** The film that plays needs the connection for itself. */
  private easedOff = false;
  /** The 4K stream whose first piece is being fetched beside the pick. */
  private proving?: string;
  /** 4K streams that were too slow, or that the player couldn't move to. */
  private rejected4k = new Set<string>();
  /** What was noted this session about each server: did it have this title in 4K? */
  private votes4k = new Map<string, boolean>();

  constructor(req: PlaybackRequest, deps: Partial<SessionDeps> = {}) {
    this.req = req;
    this.s = deps.settings ?? getSettings();
    this.deps = {
      settings: this.s,
      providers: deps.providers ?? PROVIDERS,
      probe: deps.probe ?? probeCandidate,
      confirm: deps.confirm ?? playCheck,
      capture: deps.capture ?? verifyEmbed,
      identity: deps.identity,
    };
    // Without a runtime to compare with there is nothing to check, and the session runs as before.
    this.identityCheck =
      deps.identity ?? (identityApplies(req) ? (c, signal) => this.expectation().then((exp) => checkStreamIdentity(c, exp, signal)) : undefined);
    this.providers = this.deps.providers.filter((p) => p.isEnabled(this.s) && this.isProviderApplicable(p));
    this.prio = Object.fromEntries(this.deps.providers.map((p) => [p.id, p.priority]));
    for (const p of this.providers) {
      this.lanes.set(p.id, { providerId: p.id, name: p.name, category: p.category, status: "searching", count: 0 });
    }
    const offChange = onReachabilityChange((up) => up && this.backOnline());
    const online = () => void checkReachable({ fresh: true }).then((up) => up && this.backOnline());
    if (typeof window !== "undefined") window.addEventListener("online", online, { signal: this.root.signal });
    this.root.signal.addEventListener("abort", offChange, { once: true });
  }

  /* ------------------------------------------------------------ observing */

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = (): SessionSnapshot => {
    if (this.dirty) this.rebuild();
    return this.snap;
  };

  private changed() {
    this.dirty = true;
    if (this.notifyQueued) return;
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      for (const fn of [...this.listeners]) fn();
    });
  }

  private rebuild() {
    this.dirty = false;
    const all = [...this.cands.values()];
    const checking = new Set(this.inflight.keys());
    if (this.confirming) checking.add(this.confirming);
    const pick = this.pickKey ? this.cands.get(this.pickKey) : undefined;
    const group = (c: StreamCandidate) =>
      c.probe?.ok ? (candKey(c) === this.pickKey ? 0 : 1) : checking.has(candKey(c)) ? 2 : !c.probe ? 3 : 4;
    const rank = (c: StreamCandidate) => (c.probe?.ok ? (c.score ?? 0) + (isSuspect(c) ? 0 : this.tier(c) * 1000) : this.rankOf(c));
    const candidates = all.sort((a, b) => group(a) - group(b) || rank(b) - rank(a));
    // With HD around, SD streams aren't listed, so they aren't counted either.
    const usable = all.filter(isUsable);
    // One stream reached through two servers is one stream.
    const distinct = (list: StreamCandidate[]) => new Set(list.map(streamOf)).size;
    const ready = distinct(usable.filter((c) => !isBelowHd(c))) || distinct(usable);
    const busy = this.isBusy();
    this.snap = {
      req: this.req,
      // Streams that are probably another title don't count: with nothing else, there is no stream
      // for this title (they stay listed, with a warning, for the viewer to choose deliberately).
      phase: pick?.probe?.ok ? "picked" : !busy && ready === 0 && this.started ? "empty" : "racing",
      candidates,
      checking,
      verifying: new Set(this.identityInflight.keys()),
      lanes: this.waveHeld ? [...this.lanes.values()].filter((l) => !this.isHeld(l.providerId)) : [...this.lanes.values()],
      pick: pick?.probe?.ok ? pick : undefined,
      ready,
      suspect: all.filter((c) => c.probe?.ok && isSuspect(c)).length,
      waiting: all.filter((c) => !c.probe && !checking.has(candKey(c))).length + (this.waveHeld ? this.deferredRemote.length : 0),
      failed: all.filter((c) => c.probe && !c.probe.ok).length,
      busy,
      pickMs: this.pickMs,
      awaitingChoice: this.awaitingChoice,
      ...(this.offlineHit ? { offline: true } : {}),
      ...(this.deferredRemote.length ? { notAsked: new Map(this.deferredRemote.map((p) => [p.id, p.name])) } : {}),
      ...this.outlook4k(),
    };
    owners.set(this.snap, this);
  }

  /** Is anything running, or about to be started by the scheduler? */
  private isBusy() {
    if (!this.started) return true;
    if (this.lookupsPending > 0 || this.inflight.size > 0 || this.confirming || this.identityInflight.size > 0) return true;
    if (this.backgroundStopped) return false;
    if (this.waveTimer && this.waveShort()) return true;
    if (this.hunt === "on" && this.seeking4k()) return true;
    if (this.directQueue.length > 0 && this.autoDirect < AUTO_DIRECT_CHECKS && (this.readyCount() < Math.max(this.target, 1) || !this.hasFull())) return true;
    return this.captureQueue.length > 0 && this.readyCount() < this.target && !this.backupsHeld;
  }

  /* ------------------------------------------------------------- lifetime */

  retain() {
    this.refs++;
    clearTimeout(this.idleTimer);
    this.resume();
  }

  /** Lift a background stop (a screen is using the session again). */
  private resume() {
    if (!this.backgroundStopped) return;
    this.backgroundStopped = false;
    if (this.started && !this.disposed) {
      this.target = Math.max(this.target, 1);
      if (!this.captureOpen && !this.holdTimer) {
        const direct = this.providers.filter((p) => p.category !== "embed");
        const hold = this.holdMs(direct);
        if (hold <= 0 || this.directSettled()) this.captureOpen = true;
        else this.holdTimer = setTimeout(() => this.openCapture(), hold);
      }
      this.pump();
      // Its time ran out while nobody was watching.
      this.wakeWave();
    }
  }

  /** The session table let go of it. In use: finish serving that screen, then clean up. */
  invalidate() {
    if (this.refs > 0) this.invalidated = true;
    else this.dispose();
  }

  release() {
    this.refs = Math.max(0, this.refs - 1);
    if (this.refs > 0) return;
    clearTimeout(this.idleTimer);
    if (this.invalidated) return this.dispose();
    // Leaving a page and arriving on the next releases then retains within a frame; only a
    // session nobody came back to stops working.
    this.idleTimer = setTimeout(() => this.refs === 0 && this.stopBackground(), IDLE_STOP_MS);
  }

  get inUse() {
    return this.refs > 0;
  }

  /** Still good to hand to a new screen: recent, and no ready stream has gone stale. */
  isFresh() {
    if (this.disposed || this.outdated) return false;
    if (Date.now() - this.createdAt > SESSION_FRESH_MS) return false;
    return this.linksLive();
  }

  /** May another screen join this session? One that is playing, yes; one held for later, while its links live. */
  isShareable() {
    if (!this.inUse) return this.isFresh();
    return !this.disposed && (!!this.playedKey || (Date.now() - this.createdAt < HELD_FRESH_MS && this.linksLive()));
  }

  private linksLive() {
    return ![...this.cands.values()].some((c) => c.probe?.ok && !isLocalProvider(c.providerId) && isStaleStreamUrl(c.url));
  }

  dispose() {
    this.disposed = true;
    this.cancelPendingCommit();
    this.root.abort();
    for (const t of [this.holdTimer, this.graceTimer, this.hedgeTimer, this.backupTimer, this.idleTimer, this.waveTimer, this.huntTimer, this.huntPagesTimer, ...this.secondLooks]) clearTimeout(t);
    this.inflight.clear();
    this.identityInflight.clear();
    this.listeners.clear();
  }

  /* --------------------------------------------------------------- start */

  /**
   * Begin (once). `want` is how many ready streams to aim for: 1 to preview, 3 to play with backups.
   * `ownFirst`: a file on this PC was asked for, so no server is asked unless there is none.
   */
  start(want = 1, { ownFirst = false }: { ownFirst?: boolean } = {}) {
    this.want(want);
    if (this.started || this.disposed) return this;
    this.backgroundStopped = false;
    this.started = true;
    this.t0 = performance.now();

    const pinned = lastPick(this.req);
    const chosen = chosenServer(this.req);
    const offline = isOffline();
    let runnable: SourceProvider[] = [];
    this.skippedCircuit.clear();
    for (const p of this.providers) {
      if (offline && p.category !== "local" && p.id !== "jellyfin") {
        this.offlineHit = true;
        this.skippedOffline.add(p.id);
        const lane = this.lanes.get(p.id);
        if (lane) this.lanes.set(p.id, { ...lane, status: "empty", error: "offline" });
        continue;
      }
      const bypassCircuit = isLocalProvider(p.id) || p.id === "jellyfin" || chosen === p.id;
      if (!bypassCircuit && !this.askResting && isCircuitOpen(p.id)) {
        this.skippedCircuit.add(p.id);
        const lane = this.lanes.get(p.id);
        if (lane) this.lanes.set(p.id, { ...lane, status: "error", error: "circuit open" });
        continue;
      }
      runnable.push(p);
    }

    // Asked for by name (Library), or the last episode came from this PC: look here first, though
    // the list of downloads may not have been read yet and a folder has no list at all.
    const own = runnable.filter((p) => isLocalProvider(p.id));
    if (want < 6 && own.length && (ownFirst || isLocalProvider(pinned?.providerId))) {
      this.deferredRemote = runnable.filter((p) => !isLocalProvider(p.id));
      for (const p of this.deferredRemote) {
        const lane = this.lanes.get(p.id);
        if (lane) this.lanes.set(p.id, { ...lane, status: "empty" });
      }
      this.lookupsPending = own.length;
      for (const p of own) void this.lookup(p, false);
      this.changed();
      return this;
    }

    // Fast-path: when an indexed downloaded file already matches this request and the caller
    // didn't explicitly ask to probe all online servers (e.g. DownloadMenu / checkAll), check
    // `downloads` alone first so playback starts in milliseconds with zero network/WebView2 load.
    const downloadsProv = runnable.find((p) => p.id === "downloads");
    const hasIndexedDownload =
      !offline &&
      want < 6 &&
      !!downloadsProv &&
      findDownloadedEntries(this.req).length > 0;

    if (hasIndexedDownload && downloadsProv) {
      this.deferredRemote = runnable.filter((p) => p.id !== "downloads");
      for (const p of this.deferredRemote) {
        const lane = this.lanes.get(p.id);
        if (lane) this.lanes.set(p.id, { ...lane, status: "empty" });
      }
      this.lookupsPending = 1;
      void this.lookup(downloadsProv, false);
      this.changed();
      return this;
    }

    this.deferredRemote = [];
    if (this.isAnime() && want < 6 && runnable.some((p) => ANIME_FIRST_IDS.has(p.id))) {
      const first = (p: SourceProvider) =>
        ANIME_FIRST_IDS.has(p.id) || OWN_IDS.has(p.id) || p.category === "local" || p.id === pinned?.providerId;
      this.deferredRemote = runnable.filter((p) => !first(p));
      runnable = runnable.filter(first);
      if (this.deferredRemote.length) {
        this.waveHeld = true;
        for (const p of this.deferredRemote) {
          const lane = this.lanes.get(p.id);
          if (lane) this.lanes.set(p.id, { ...lane, status: "empty" });
        }
        this.waveTimer = setTimeout(() => {
          this.waveTimer = undefined;
          this.wakeWave();
          // Nothing more is coming by itself: whoever waits for "not busy" has to hear it.
          this.evaluate();
          this.changed();
        }, WAVE_MS);
      }
    }
    this.lookupsPending = runnable.length;

    const direct = runnable.filter((p) => p.category !== "embed");
    const hold = this.holdMs(direct);
    if (hold <= 0) this.captureOpen = true;
    else this.holdTimer = setTimeout(() => this.openCapture(), hold);

    // A preview (want 1, the Title page) must not touch the user's accounts: providers with side
    // effects (Debrid magnets) are asked in warm mode until playback is requested.
    const warm = want <= 1;
    for (const p of runnable) void this.lookup(p, warm && !!p.sideEffectsOnLookup?.(this.s));
    if (!runnable.length) this.evaluate();
    this.changed();
    return this;
  }

  private isHeld(providerId: string) {
    return this.waveHeld && this.deferredRemote.some((p) => p.id === providerId);
  }

  /** The anime servers haven't delivered what is wanted (a file on this PC is always enough). */
  private waveShort() {
    if (!this.waveHeld) return false;
    if (this.pickKey && isLocalProvider(this.cands.get(this.pickKey)?.providerId)) return false;
    return this.readyCount() < Math.max(1, Math.min(this.target, WAVE_ENOUGH));
  }

  /** Ask the servers held back for anime, once the first ones had their time or have nothing left to try. */
  private wakeWave() {
    if (!this.waveShort() || this.disposed || this.backgroundStopped) return;
    if (this.waveTimer && !this.settled()) return;
    this.launchDeferredRemote(this.target <= 1);
  }

  /** The viewer asked for this server by name: true when it was being held back and is asked now. */
  ask(providerId: string): boolean {
    if (!this.isHeld(providerId) || this.disposed) return false;
    this.launchDeferredRemote(this.target <= 1);
    return true;
  }

  /**
   * The viewer asked for this server again: it is looked up whatever kept it out before (it was
   * resting, it failed, it wasn't needed), and what it has is checked at once.
   */
  retry(providerId: string): boolean {
    const p = this.providers.find((x) => x.id === providerId);
    if (!p || this.disposed || !this.started || this.lanes.get(providerId)?.status === "searching") return false;
    this.resume();
    this.deferredRemote = this.deferredRemote.filter((x) => x.id !== providerId);
    if (!this.deferredRemote.length) this.waveHeld = false;
    this.skippedCircuit.delete(providerId);
    this.skippedOffline.delete(providerId);
    void this.askAgain(p, false).then(() => {
      if (this.disposed) return;
      const mine = [...this.cands.values()].filter((c) => c.providerId === providerId);
      const best = mine.sort((a, b) => Number(!!a.probe) - Number(!!b.probe) || this.rankOf(b) - this.rankOf(a))[0];
      if (best && !mine.some((c) => c.probe?.ok)) void this.verify(candKey(best));
    });
    this.changed();
    return true;
  }

  /** Ask one server for its streams again: the links it gave may be spent. */
  async askServerAgain(providerId: string) {
    const p = this.providers.find((x) => x.id === providerId);
    if (p && this.started && !this.disposed) await this.askAgain(p, false);
  }

  private askAgain(p: SourceProvider, warm: boolean) {
    const lane = this.lanes.get(p.id);
    if (lane) this.lanes.set(p.id, { ...lane, status: "searching", error: undefined });
    this.lookupsPending++;
    return this.lookup(p, warm && !!p.sideEffectsOnLookup?.(this.s));
  }

  /**
   * The connection is back. Whatever failed or wasn't asked without it says nothing about the
   * servers, so they are asked now; a stream that is playing or chosen is left alone.
   */
  backOnline() {
    if (this.disposed || !this.started || !this.offlineHit) return;
    this.offlineHit = false;
    if (!this.inUse) {
      this.outdated = true;
      return;
    }
    // A file on this PC is enough: the others are there to be asked, and aren't asked by themselves.
    if (this.pickKey && isLocalProvider(this.cands.get(this.pickKey)?.providerId)) {
      this.deferredRemote.push(...this.providers.filter((p) => this.skippedOffline.has(p.id)));
      this.skippedOffline.clear();
      this.changed();
      return;
    }
    const warm = this.target <= 1;
    for (const p of this.providers) {
      const lane = this.lanes.get(p.id);
      if (this.skippedOffline.has(p.id) || lane?.status === "error" || lane?.status === "timeout") {
        if (!this.skippedCircuit.has(p.id)) void this.askAgain(p, warm);
      }
    }
    this.skippedOffline.clear();
    if (!this.pickKey) {
      for (const [k, c] of [...this.cands]) {
        if (!c.probe || c.probe.ok || this.inflight.has(k) || isLocalProvider(c.providerId)) continue;
        this.put({ ...c, probe: undefined });
        this.unproven(k);
        (isEmbed(c) ? this.captureQueue : this.directQueue).push(k);
      }
      this.pump();
    }
    this.changed();
  }

  /** The saved file that was to be enough won't play: ask the servers that were left out for it. */
  private wakeDeferred() {
    if (!this.deferredRemote.length || this.waveHeld || this.lookupsPending > 0 || this.inflight.size > 0 || this.directQueue.length > 0) return;
    if (!this.bestReady()) this.launchDeferredRemote(this.target <= 1);
  }

  /** Ask the servers left out because what was here was enough (SessionSnapshot.notAsked). What plays stays. */
  askOthers() {
    this.resume();
    this.launchDeferredRemote(this.target <= 1);
  }

  /** Launch the providers that were deferred: a local download was indexed, or (anime) others went first. */
  private launchDeferredRemote(warm = false) {
    if (!this.deferredRemote.length || this.disposed) return;
    const pending = this.deferredRemote;
    this.deferredRemote = [];
    this.waveHeld = false;
    clearTimeout(this.waveTimer);
    this.waveTimer = undefined;
    const direct = pending.filter((p) => p.category !== "embed");
    if (!this.captureOpen) {
      const hold = this.holdMs(direct);
      if (hold <= 0) this.captureOpen = true;
      else if (!this.holdTimer) this.holdTimer = setTimeout(() => this.openCapture(), hold);
    }
    for (const p of pending) void this.askAgain(p, warm);
    this.changed();
  }

  /** Raise the number of ready streams to aim for (never lowers it). */
  want(n: number) {
    this.resume();
    if (n >= 6 && this.started && this.deferredRemote.length) this.launchDeferredRemote(false);
    if (n > 1 && this.started && this.warmLookups.size) this.activateWarmLookups();
    if (n > this.target) {
      const played = this.target <= PREVIEW_WANT && n > PREVIEW_WANT;
      this.target = n;
      // From looking at a title to watching it: the time to look starts again, for what is left.
      if (played && this.pickKey) this.look4k(true);
      if (this.started) {
        const pickedIsLocal = !!(this.pickKey && isLocalProvider(this.cands.get(this.pickKey)?.providerId));
        if (pickedIsLocal && n < Number.MAX_SAFE_INTEGER) {
          this.cancelSurplus();
        } else {
          if (
            this.pickKey &&
            !pickedIsLocal &&
            !this.backgroundStopped &&
            this.readyCount() < this.target &&
            this.captureQueue.length &&
            !this.backupTimer &&
            !this.backupsHeld
          ) {
            this.backupsHeld = true;
            this.captureOpen = true;
            this.backupTimer = setTimeout(() => {
              this.backupTimer = undefined;
              this.backupsHeld = false;
              this.pump();
              this.changed();
            }, BACKUP_DELAY_MS);
          }
          this.pump();
          this.wakeWave();
        }
        this.changed();
      }
    }
    return this;
  }

  /** Check every server that hasn't been checked (including providers whose circuit breaker was open). */
  checkAll() {
    this.backgroundStopped = false;
    this.autoDirect = -Infinity;
    this.backupsHeld = false;
    this.captureOpen = true;
    if (this.deferredRemote.length) this.launchDeferredRemote(false);
    this.askSkipped();
    return this.want(Number.MAX_SAFE_INTEGER);
  }

  /** Ask the servers left out because they kept failing lately. */
  private askSkipped() {
    const skipped = [...this.skippedCircuit];
    this.skippedCircuit.clear();
    const warm = this.target <= 1;
    for (const id of skipped) {
      const p = this.providers.find((x) => x.id === id);
      if (p && !this.disposed) void this.askAgain(p, warm);
    }
  }

  /** Stop background checks (ones the viewer asked for keep going). */
  stopBackground() {
    // The flag is what actually stops it. Lowering the target alone wasn't enough: with nothing
    // ready the target stayed at 1, every aborted check went back on its queue, and pump()
    // relaunched it at once, forever.
    this.backgroundStopped = true;
    this.target = this.readyCount();
    for (const t of [this.holdTimer, this.hedgeTimer, this.backupTimer, this.waveTimer]) clearTimeout(t);
    this.waveTimer = undefined;
    this.holdTimer = undefined;
    this.hedgeTimer = undefined;
    this.backupTimer = undefined;
    this.backupsHeld = false;
    for (const f of this.inflight.values()) if (!f.user) f.ctl.abort();
    this.changed();
  }

  private isProviderApplicable(p: SourceProvider): boolean {
    if (p.category === "embed") return true;
    return this.isApplicableDirect(p);
  }

  private isAnime() {
    return this.req.media.kind === "anime" || this.req.media.key.startsWith("anilist:");
  }

  private isApplicableDirect(p: SourceProvider): boolean {
    if (p.category === "embed") return false;
    const isAnime = this.isAnime();
    if (ANIME_ONLY_DIRECT_IDS.has(p.id)) return isAnime;
    if (ASIAN_DRAMA_DIRECT_IDS.has(p.id)) {
      if (isAnime) return false;
      const lang =
        "originalLanguage" in this.req.media && typeof this.req.media.originalLanguage === "string"
          ? this.req.media.originalLanguage.toLowerCase().split(/[-_]/)[0]
          : undefined;
      return !!lang && ASIAN_DRAMA_LANGS.has(lang);
    }
    if (NO_ANIME_DUB_DIRECT_IDS.has(p.id) && isAnime && (this.req.audio ?? "sub") === "dub") return false;
    return true;
  }

  private applicableDirectExhausted(direct: SourceProvider[]) {
    const anySearching = direct.some((p) => this.lanes.get(p.id)?.status === "searching");
    return !anySearching && this.running(false) === 0 && (!this.directQueue.length || this.autoDirect >= AUTO_DIRECT_CHECKS);
  }

  /**
   * How long embeds wait for direct sources. No applicable direct providers (or all exhausted
   * with zero ready candidates / circuit-open): don't wait. Direct providers that rarely deliver
   * this kind of title: barely wait. Otherwise give them a head start.
   */
  private holdMs(direct: SourceProvider[]) {
    if (!direct.length || !native) return 0;
    const applicable = direct.filter((p) => this.isApplicableDirect(p));
    if (!applicable.length) return 0;
    if (this.readyCount() === 0 && this.applicableDirectExhausted(applicable)) return 0;
    if (applicable.every((p) => isCircuitOpen(p.id))) return 0;
    const kind = this.req.media.kind;
    const best = Math.max(...applicable.map((p) => learnedRank(p.id, kind, 0)));
    // learnedRank(…, 0) is about -14 for a provider that keeps failing and +10 for a dependable one.
    return best < -6 ? 300 : CAPTURE_HOLD_MS;
  }

  private openCapture() {
    if (this.captureOpen) return;
    this.captureOpen = true;
    clearTimeout(this.holdTimer);
    this.pump();
  }

  /** Playback was requested: ask the providers that only previewed again, for real. */
  private activateWarmLookups() {
    const ids = [...this.warmLookups];
    this.warmLookups.clear();
    for (const id of ids) {
      const p = this.providers.find((x) => x.id === id);
      if (!p || this.disposed) continue;
      const lane = this.lanes.get(id);
      if (lane) this.lanes.set(id, { ...lane, status: "searching" });
      this.lookupsPending++;
      void this.lookup(p, false);
    }
  }

  /**
   * Hold a failure against a server, unless it was the viewer's own connection that failed. Without
   * asking, a dropped Wi-Fi put every server to rest at once.
   */
  private blame(record: () => void) {
    void checkReachable({ okForMs: ONLINE_FOR_MS }).then((up) => {
      if (up) return record();
      this.offlineHit = true;
      if (!this.disposed) this.changed();
    });
  }

  /**
   * A download was added or removed: look at the files on this PC again. Only that, and never the
   * stream being watched: starting over here used to restart the film when a download finished.
   */
  refreshLocal() {
    if (this.disposed || !this.started) return;
    for (const p of this.providers) {
      if (!isLocalProvider(p.id) || this.lanes.get(p.id)?.status === "searching") continue;
      for (const [k, c] of this.cands) {
        if (c.providerId !== p.id || k === this.playedKey || k === this.pickKey || this.inflight.has(k)) continue;
        this.cands.delete(k);
        this.confirmed.delete(k);
        this.directQueue = this.directQueue.filter((q) => q !== k);
      }
      this.lanes.set(p.id, { ...this.lanes.get(p.id)!, status: "searching", error: undefined });
      this.lookupsPending++;
      void this.lookup(p);
    }
    this.changed();
  }

  private async lookup(p: SourceProvider, warm = false) {
    if (warm) this.warmLookups.add(p.id);
    const { ctl, cleanup } = linkSignal(this.root.signal);
    const t0 = performance.now();
    this.askedAt.set(p.id, t0);
    // Asked while it rests (nobody else had it, or the viewer wanted to): failing again is no news.
    const resting = isCircuitOpen(p.id);
    const mine = this.foundBy.get(p.id) ?? new Set<string>();
    this.foundBy.set(p.id, mine);
    let found: StreamCandidate[] = [];
    let failure: { status: "timeout" | "error"; error?: string } | undefined;
    let added = 0;
    let over = false;
    const add = (streams: StreamCandidate[]) => {
      const lookupMs = Math.round(performance.now() - t0);
      const before = added;
      for (const raw of streams) {
        const key = candKey(raw);
        mine.add(key);
        if (this.cands.has(key)) continue;
        added++;
        const c = this.put({ ...raw, lookupMs });
        if (isEmbed(c)) this.captureQueue.push(key);
        else if (c.locked) this.heldQueue.push(key);
        else this.directQueue.push(key);
      }
      this.queueHeld();
      return added > before;
    };
    const early = (streams: StreamCandidate[]) => {
      if (over || this.disposed || ctl.signal.aborted || !add(streams)) return;
      this.pump();
      this.evaluate();
      this.changed();
    };
    try {
      found = await withTimeout(p.find(this.req, this.s, ctl.signal, { warm, found: early }), lookupTimeout(p.id, p.timeoutMs ?? PROVIDER_TIMEOUT), ctl);
      // Learn the time a real search takes. A quick "not here" says nothing about it, and learning
      // from those shrank the timeout until the searches that do find something were cut off.
      if (found.length) recordLookup(p.id, performance.now() - t0);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : undefined;
      failure = { status: msg === "timeout" ? "timeout" : "error", error: msg };
      if (!this.root.signal.aborted && isKnownOffline()) this.offlineHit = true;
      const ms = Math.round(performance.now() - t0);
      if (!this.root.signal.aborted && !isDependencyOutage(e) && !resting) this.blame(() => recordLookupFailure(p.id, ms));
    } finally {
      over = true;
      cleanup();
    }
    if (this.disposed) return;

    add(found);
    // What it has, not what is new: asked a second time, it returns the streams already listed.
    const count = [...mine].filter((k) => this.cands.has(k)).length;
    // It ran out of time, but not before some of its servers had answered.
    if (count) failure = undefined;
    const lane = this.lanes.get(p.id)!;
    this.lanes.set(p.id, failure ? { ...lane, ...failure } : { ...lane, status: count ? "found" : "empty", count, error: undefined });
    // Without the title it has no 4K either: a server that seldom has anything isn't worth a wait.
    if (!failure && !count && !warm) this.vote4k(p.id, false);

    this.lookupsPending--;
    this.pump();
    this.evaluate();
    this.changed();
  }

  /* ----------------------------------------------------------- scheduler */

  /** Distinct ready streams that count: duplicate mirrors, wrong titles and unproven streams are no backups. */
  private readyCount() {
    const seen = new Set<string>();
    for (const c of this.cands.values()) {
      if (isUsable(c) && this.tier(c) === TIER_READY) seen.add(streamOf(c));
    }
    return seen.size;
  }

  /** How far a ready stream can be trusted to be what the viewer wants; a higher tier always goes first. */
  private tier(c: StreamCandidate) {
    // A server the viewer chose by hand for this show is what they want, whatever its quality.
    if (isBelowHd(c) && !this.manual.has(candKey(c)) && !this.chosenForShow(c)) return TIER_SD;
    // The same address died already, through another server: only when there is nothing else.
    return this.slow.has(candKey(c)) || this.deadStreams.has(streamOf(c)) ? TIER_SLOW : TIER_READY;
  }

  /** Smaller than the viewer asked for (or that size in name only), and not a server they chose themselves. */
  private isShort(c: StreamCandidate) {
    return (isBelowWanted(c, this.s.preferredQuality) || (c.probe?.thin ?? 0) >= STARVED) && !this.manual.has(candKey(c)) && !this.chosenForShow(c);
  }

  /** Is a stream in the wanted quality ready? Until one is, direct servers keep being checked. */
  private hasFull() {
    for (const c of this.cands.values()) if (isUsable(c) && this.tier(c) === TIER_READY && !this.isShort(c)) return true;
    return false;
  }

  private chosenForShow(c: StreamCandidate) {
    const pinned = lastPick(this.req);
    return !!pinned?.manual && pinned.providerId === c.providerId;
  }

  /** Did the viewer choose this server themselves, now or earlier for this show? */
  byHand(key: string) {
    const c = this.cands.get(key);
    return !!c && (this.manual.has(key) || this.chosenForShow(c));
  }

  /* ------------------------------------------------------ looking for 4K */

  private get wants4k() {
    return this.s.preferredQuality >= 2160;
  }

  private chance(c: Pick<StreamCandidate, "providerId">) {
    return chance4k(c.providerId, this.req.media.kind);
  }

  /** Not checked yet, and it may be 4K. */
  private could4k(c: StreamCandidate | undefined) {
    return !!c && !c.probe && (c.quality == null ? !isEmbed(c) || this.chance(c) >= UHD_MIN_CHANCE : c.quality >= 2160);
  }

  /** The best 4K stream whose first piece has been fetched: as sure as it gets without playing it. */
  private proven4k(): StreamCandidate | undefined {
    let best: StreamCandidate | undefined;
    for (const [k, c] of this.cands) {
      if (!is4k(c) || !isUsable(c) || isEmbed(c) || c.otherAudio || this.tier(c) !== TIER_READY) continue;
      if (this.needsConfirm(c) || this.identityInflight.has(k) || this.rejected4k.has(k)) continue;
      if (!best || (c.score ?? 0) > (best.score ?? 0)) best = c;
    }
    return best;
  }

  /** A pick is there, it isn't the 4K that was asked for, and none has turned up since. */
  private seeking4k() {
    const pick = this.wants4k && this.hunt !== "over" && this.pickKey ? this.cands.get(this.pickKey) : undefined;
    return !!pick && !isOwnSource(pick.providerId) && !is4k(pick) && !this.proven4k();
  }

  /**
   * The pick isn't 4K: go on looking beside it, for a limited time. Checks go on at once. Pages are
   * opened only once the stream that was picked has had its time to start, and never for anime, which
   * hardly exists in 4K.
   */
  private look4k(again = false) {
    if (again && this.hunt !== "idle") {
      this.hunt = "idle";
      this.huntPages = false;
    }
    if (this.hunt !== "idle" || this.isAnime() || this.backgroundStopped || !this.seeking4k()) return;
    this.hunt = "on";
    clearTimeout(this.huntTimer);
    this.huntTimer = setTimeout(() => this.endHunt(), SEARCH_LIMIT_MS);
    clearTimeout(this.huntPagesTimer);
    if (this.target <= PREVIEW_WANT) this.huntPages = true;
    else
      this.huntPagesTimer = setTimeout(() => {
        this.huntPages = true;
        this.pump();
      }, BACKUP_DELAY_MS);
  }

  private endHunt() {
    if (this.hunt !== "on") return;
    this.hunt = "over";
    clearTimeout(this.huntTimer);
    clearTimeout(this.huntPagesTimer);
    for (const f of this.inflight.values()) if (f.capture && f.for4k && !f.user) f.ctl.abort();
    this.changed();
  }

  /** May a page be opened only to see whether it has 4K? */
  private mayOpenFor4k() {
    if (this.hunt !== "on" || !this.huntPages || this.lineBusy() || this.proving) return false;
    // In the player, not before the film is on screen.
    return (!!this.playedKey || this.target <= PREVIEW_WANT) && this.seeking4k() && !this.unproven4k();
  }

  /** A 4K stream that passed its check, but whose first piece hasn't been fetched (or didn't come in time). */
  private unproven4k(): StreamCandidate | undefined {
    let best: StreamCandidate | undefined;
    for (const [k, c] of this.cands) {
      if (!is4k(c) || !isUsable(c) || isEmbed(c) || c.otherAudio || isBelowHd(c) || this.rejected4k.has(k) || this.deadStreams.has(streamOf(c))) continue;
      if (!this.needsConfirm(c) && !this.slow.has(k)) continue;
      if (!best || (c.score ?? 0) > (best.score ?? 0)) best = c;
    }
    return best;
  }

  /** A 4K stream that didn't answer its first check in time, which says nothing about it: worth asking once more. */
  private unanswered4k(): StreamCandidate | undefined {
    for (const [k, c] of this.cands) {
      if ((c.quality ?? 0) < 2160 || c.probe?.ok !== false || !SOFT_CONFIRM_ERRORS.test(c.probe.error ?? "")) continue;
      if (!isEmbed(c) && !c.locked && !this.lookedAgain.has(k) && !this.rejected4k.has(k) && !this.deadStreams.has(streamOf(c))) return c;
    }
    return undefined;
  }

  /** Fetch the first piece of a 4K stream beside the pick, with the time that takes. Then see whether anything is left to do. */
  private tend4k() {
    if (this.disposed || this.backgroundStopped || !this.seeking4k()) return;
    // In the player, not before the film is on screen, and not while it is short of buffer.
    const may = !this.proving && !this.lineBusy() && (this.target <= PREVIEW_WANT || !!this.playedKey);
    const next = may ? this.unproven4k() : undefined;
    if (next) return this.prove4k(candKey(next));
    const late = may && this.hunt === "on" ? this.unanswered4k() : undefined;
    if (late) {
      this.lookedAgain.add(candKey(late));
      this.directQueue.push(candKey(this.put({ ...late, probe: undefined })));
      return this.pump();
    }
    if (this.hunt === "on" && !this.left4k()) this.endHunt();
  }

  /** Is there still a server that could turn out to have it? */
  private left4k() {
    if (this.lookupsPending > 0 || this.proving || this.identityInflight.size > 0 || this.unproven4k() || this.unanswered4k()) return true;
    for (const k of this.inflight.keys()) if (this.could4k(this.cands.get(k))) return true;
    if (this.autoDirect < AUTO_DIRECT_CHECKS && this.directQueue.some((k) => this.could4k(this.cands.get(k)))) return true;
    return this.captureQueue.some((k) => this.could4k(this.cands.get(k)));
  }

  private prove4k(key: string) {
    const c = this.cands.get(key)!;
    this.proving = key;
    const { ctl, cleanup } = linkSignal(this.root.signal);
    const timer = setTimeout(() => ctl.abort(), CONFIRM_4K_MS);
    void this.firstPiece(c, ctl.signal).then((res) => {
      clearTimeout(timer);
      cleanup();
      if (this.disposed) return;
      this.proving = undefined;
      const cur = this.cands.get(key);
      if (cur?.probe?.ok && cur.url === c.url) {
        this.confirmed.add(key);
        if (res.ok) {
          this.slow.delete(key);
          this.proved(cur, res);
        } else if (this.isUnsure(res, ctl.signal)) {
          this.slow.add(key);
          this.slowAt ??= performance.now();
          this.rejected4k.add(key);
        } else this.fell(cur, res.error);
      }
      this.evaluate();
      this.pump();
      this.changed();
    });
  }

  /**
   * A 4K stream to go on with instead of the smaller one that is playing: this title as far as anyone
   * can tell, and its first piece has arrived. Whether the line and this PC can carry it, the player finds out.
   */
  better4k(): StreamCandidate | undefined {
    const now = this.wants4k && this.playedKey ? this.cands.get(this.playedKey) : undefined;
    return now && !isOwnSource(now.providerId) && !is4k(now) ? this.proven4k() : undefined;
  }

  /** The player couldn't move to this one: look for another, while there is time. */
  reject4k(key: string) {
    this.rejected4k.add(key);
    this.pump();
    this.changed();
  }

  /** The film that plays is short of buffer, whichever search it came from: the next episode's waits for it too. */
  private lineBusy() {
    return this.easedOff || [...sessions.values()].some((s) => s.easedOff && !!s.playedKey && s.refs > 0);
  }

  /** The film that plays is short of buffer (or has enough again): nothing new is opened beside it meanwhile. */
  easeOff(on: boolean) {
    if (this.easedOff === on) return;
    this.easedOff = on;
    if (on) return;
    this.pump();
    for (const s of sessions.values()) if (s !== this && s.hunt === "on") s.pump();
  }

  /** For the same film on another server: the subtitle files that came with the old stream go along. */
  carrySubtitles(from: string, to: string) {
    const extra = this.cands.get(from)?.subtitles ?? [];
    const c = this.cands.get(to);
    if (!c || !extra.length) return;
    const own = c.subtitles ?? [];
    const more = extra.filter((t) => t.streamIndex == null && !t.url.startsWith("embedded://") && !own.some((o) => o.url === t.url));
    if (!more.length) return;
    this.put({ ...c, subtitles: [...own, ...more] });
    this.changed();
  }

  /**
   * Remember whether this server had the title in 4K, once per search. `seen` is what a stream turned
   * out to be; without it, a server that has nothing left to check and only smaller streams said no.
   */
  private vote4k(providerId: string, seen?: boolean) {
    if (!this.wants4k || isOwnSource(providerId)) return;
    let gave = seen;
    if (gave == null && !this.hasPendingFor(providerId, "")) {
      const works = [...this.cands.values()].filter((c) => c.providerId === providerId && isUsable(c));
      if (works.some((c) => sizeOf(c)) && !works.some(is4k)) gave = false;
    }
    const before = this.votes4k.get(providerId);
    if (gave == null || gave === before) return;
    this.votes4k.set(providerId, gave);
    record4k(providerId, this.req.media.kind, gave, before != null);
  }

  private outlook4k(): Pick<SessionSnapshot, "uhd"> {
    const pick = this.wants4k && this.pickKey ? this.cands.get(this.pickKey) : undefined;
    if (!pick || isOwnSource(pick.providerId)) return {};
    if (is4k(pick) || this.proven4k()) return { uhd: "found" };
    if (this.hunt === "over") return { uhd: "none" };
    return this.hunt === "on" && !this.backgroundStopped ? { uhd: "looking" } : {};
  }

  /** Every server has answered and every check has run: what is ready now is all there is. */
  private nothingLeft() {
    return !this.waveHeld && this.settled();
  }

  /** Every server asked so far has answered, and every check has run. */
  private settled() {
    if (!this.started || this.lookupsPending > 0 || this.inflight.size > 0 || this.confirming) return false;
    if (this.directQueue.length > 0 && this.autoDirect < AUTO_DIRECT_CHECKS) return false;
    return this.captureQueue.length === 0;
  }

  /** Order for checking: what has worked lately for this kind of title, and for this show. */
  private rankOf(c: StreamCandidate) {
    const pinned = lastPick(this.req);
    const affinity =
      pinned?.providerId === c.providerId && !isCircuitOpen(c.providerId) && !recentlyFailed(c.providerId) ? (pinned.manual ? 40 : 20) : 0;
    // Checked last when it already says it is SD: it can only be a fallback.
    const sd = isBelowHd(c) && !this.chosenForShow(c) ? 100 : 0;
    // Settles the order among one server's streams, hardly ever between servers.
    const want = this.s.preferredQuality;
    const fit = c.quality ? 2 * (c.quality <= want ? c.quality / want : want / c.quality) : 0;
    return learnedRank(c.providerId, this.req.media.kind, this.prio[c.providerId] ?? 0) + affinity + fit - sd;
  }

  private hasQueuedLocal() {
    return this.directQueue.some((k) => isLocalProvider(this.cands.get(k)?.providerId));
  }

  private takeBest(queue: string[], eligible?: (c: StreamCandidate) => boolean, rank = (c: StreamCandidate) => this.rankOf(c)) {
    let bi = -1;
    let best = -Infinity;
    for (let i = 0; i < queue.length; i++) {
      const c = this.cands.get(queue[i]);
      const r = c && (!eligible || eligible(c)) ? rank(c) : -Infinity;
      if (r > best) {
        best = r;
        bi = i;
      }
    }
    return bi >= 0 ? queue.splice(bi, 1)[0] : undefined;
  }

  /**
   * Queue the locked streams that are needed now: the best one, and the next only once that one has
   * failed. Checking every server (to download) also needs one in the download quality.
   */
  private queueHeld(): boolean {
    if (!this.heldQueue.length || this.disposed || this.backgroundStopped) return false;
    const wants = new Set([this.s.preferredQuality]);
    if (this.target >= Number.MAX_SAFE_INTEGER) wants.add(getDownloadQuality(this.s));
    let queued = false;
    for (const want of wants) {
      const held = this.heldQueue.flatMap((k) => this.cands.get(k) ?? []);
      const exact = held.filter((c) => sizeOf(c) === want);
      const heldHd = held.some((c) => !isBelowHd(c));
      // One that is another title, or poor while a better one waits, is no reason to hold the rest back.
      const live = [...this.cands.entries()].filter(
        ([k, c]) => c.lockKey && c.probe?.ok !== false && !isSuspect(c) && !(heldHd && this.tier(c) === TIER_SD) && !this.heldQueue.includes(k),
      );
      if (live.some(([, c]) => !exact.length || sizeOf(c) === want)) continue;
      // One that doesn't say its size goes after those that do.
      const hope = (c: StreamCandidate) => this.hopeOf(c) - (c.quality ? 0 : 1000);
      const next = (exact.length ? exact : held).reduce<StreamCandidate | undefined>((best, c) => (best && hope(best) >= hope(c) ? best : c), undefined);
      if (!next) continue;
      const key = candKey(next);
      this.heldQueue = this.heldQueue.filter((k) => k !== key);
      this.directQueue.push(key);
      queued = true;
    }
    return queued;
  }

  private running(capture: boolean) {
    let n = 0;
    for (const f of this.inflight.values()) if (f.capture === capture) n++;
    return n;
  }

  private pump() {
    if (this.disposed || !this.started || this.backgroundStopped) return;
    this.queueHeld();
    // Once a downloaded/local file is locked in as the pick, stop background probing of remote
    // servers unless the user explicitly requested all servers (checkAll / DownloadMenu).
    if (this.pickKey && isLocalProvider(this.cands.get(this.pickKey)?.providerId) && this.target < 6) return;
    const wantMore = () => this.readyCount() < this.target;
    const needLocal = () => !this.playedKey && this.hasQueuedLocal();
    const directWanted = () => this.autoDirect < AUTO_DIRECT_CHECKS && (!this.pickKey || wantMore() || !this.hasFull());
    // Enough to play, but none of it the 4K that was asked for: only what may be 4K is checked then.
    const maybe4k = () =>
      this.autoDirect < AUTO_DIRECT_CHECKS &&
      (!this.playedKey || this.running(false) < UHD_CHECKS_PLAYING) &&
      this.seeking4k() &&
      this.directQueue.some((k) => this.could4k(this.cands.get(k)));

    // Direct streams: cheap, so check them as they arrive, best first (and always check late local files).
    while (
      this.directQueue.length &&
      this.running(false) < DIRECT_POOL &&
      (directWanted() || needLocal() || maybe4k())
    ) {
      const wanted = directWanted();
      const onlyLocal = !wanted && needLocal();
      const may = (c: StreamCandidate) => (onlyLocal ? isLocalProvider(c.providerId) : wanted || this.could4k(c));
      this.autoDirect++;
      // Round-robin-ish: prefer providers still under their share; past that, the best candidate wins.
      const underShare = (c: StreamCandidate) => may(c) && (this.autoByProvider.get(shareKey(c)) ?? 0) < AUTO_DIRECT_PER_PROVIDER;
      const fair =
        !onlyLocal &&
        this.directQueue.some((k) => {
          const c = this.cands.get(k);
          return !!c && underShare(c);
        });
      const key = this.takeBest(this.directQueue, fair ? underShare : may);
      if (!key) break;
      const taken = this.cands.get(key);
      if (taken) this.autoByProvider.set(shareKey(taken), (this.autoByProvider.get(shareKey(taken)) ?? 0) + 1);
      this.launch(key, false);
    }

    // Embeds: held until direct sources had their chance, or everything direct has answered.
    const fastLane = this.fastLaneKey();
    if (fastLane && wantMore() && this.running(true) === 0) {
      this.captureQueue.splice(this.captureQueue.indexOf(fastLane), 1);
      this.launch(fastLane, false);
    }
    // Before the pick, a ready stream means the pick is a moment away: capturing now would only
    // compete with it. After a Local pick, skip automatic embed backups completely.
    const ready = this.readyCount();
    // Unless every server is wanted: that is for a download, which has no use for a pick.
    const all = this.target >= Number.MAX_SAFE_INTEGER && !this.filmPlaying();
    if (!this.pickKey && ready > 0 && !all) return;
    if (this.pickKey && isLocalProvider(this.cands.get(this.pickKey)?.providerId) && this.target < Number.MAX_SAFE_INTEGER) return;
    if (!this.captureOpen && this.directSettled()) this.captureOpen = true;
    if (this.captureOpen && !this.backupsHeld) {
      // Racing for a first stream: several pages at once. Filling backups: no more than are still needed.
      const limit = all ? CAPTURE_POOL_HEDGED : this.pickKey ? Math.min(CAPTURE_POOL_BACKUP, this.target - ready) : this.hedged ? CAPTURE_POOL_HEDGED : CAPTURE_POOL;
      // Six or more are only ever wanted for a download. And a backup may as well be the 4K that is missing.
      const uhd = this.target >= 6 ? Math.max(this.s.preferredQuality, getDownloadQuality(this.s)) >= 2160 : this.seeking4k();
      const likeliest = (c: StreamCandidate) => this.chance(c) * 1000 + this.rankOf(c) / 1000;
      while (this.captureQueue.length && this.running(true) < limit && wantMore()) {
        const key = this.takeBest(this.captureQueue, undefined, uhd ? likeliest : undefined);
        if (!key) break;
        this.launch(key, false);
      }
      this.armHedge();
      // Enough streams to fall back on, but none in 4K: a page at a time, the likeliest first.
      while (this.mayOpenFor4k() && this.running(true) < (this.filmPlaying() ? UHD_PAGES_PLAYING : UHD_PAGES_IDLE)) {
        const key = this.takeBest(this.captureQueue, (c) => this.could4k(c), likeliest);
        if (!key) break;
        this.launch(key, false);
        this.inflight.get(key)!.for4k = true;
      }
    }
    this.tend4k();
  }

  /** The server this show last played from skips the hold (unless Local library is still scanning). */
  private fastLaneKey() {
    if (this.captureOpen || this.pickKey) return undefined;
    const pinned = lastPick(this.req);
    if (!pinned) return undefined;
    if ((this.lanes.get("local")?.status === "searching" || this.lanes.get("downloads")?.status === "searching") && !pinned.manual) return undefined;
    return this.captureQueue.find((k) => this.cands.get(k)?.providerId === pinned.providerId);
  }

  /** A stream is being watched, from this search or another: it needs the connection and the PC more. */
  private filmPlaying() {
    if (this.playedKey) return true;
    for (const s of sessions.values()) if (s.playedKey && s.refs > 0) return true;
    return false;
  }

  private directSettled() {
    const applicable = this.providers.filter((p) => this.isApplicableDirect(p));
    return this.applicableDirectExhausted(applicable);
  }

  private armHedge() {
    clearTimeout(this.hedgeTimer);
    if (this.hedged || this.pickKey || this.readyCount() > 0 || !this.captureQueue.length || this.running(true) < CAPTURE_POOL) return;
    this.hedgeTimer = setTimeout(() => {
      if (this.disposed || this.readyCount() > 0) return;
      this.hedged = true;
      this.pump();
    }, HEDGE_DELAY_MS);
  }

  /** Get a locked stream's address, then check it like any other. */
  private async unlockAndCheck(c: StreamCandidate, signal: AbortSignal): Promise<StreamCandidate> {
    let open: StreamCandidate;
    try {
      const unlock = this.providers.find((p) => p.id === c.providerId)?.unlock;
      if (!unlock) throw new Error("no stream");
      open = await unlock(c, this.s, signal);
    } catch (e: unknown) {
      return { ...c, probe: { ok: false, latencyMs: 0, error: signal.aborted ? "AbortError" : e instanceof Error ? e.message : "check failed" } };
    }
    // Kept even if the check is stopped now: unlocking it again would add it again.
    if (!this.disposed) this.put(open);
    return this.deps.probe(open, signal);
  }

  /**
   * Check one candidate. `recapture` is for a stream that came from a page and has gone bad:
   * its page is captured again instead of re-fetching the dead link.
   */
  private launch(key: string, user: boolean, recapture = false): Promise<StreamCandidate> {
    const c = this.cands.get(key)!;
    const capture = isEmbed(c) || recapture;
    const { ctl, cleanup } = linkSignal(this.root.signal);
    const run = recapture ? this.deps.capture(c, ctl.signal) : c.locked ? this.unlockAndCheck(c, ctl.signal) : this.deps.probe(c, ctl.signal);
    // A check that never settles (a hung native call) is a timed-out check, not one to retry.
    let timedOut = false;
    let capTimer: ReturnType<typeof setTimeout> | undefined;
    const capMs = capture ? CAPTURE_CHECK_CAP_MS : DIRECT_CHECK_CAP_MS;
    const capped = new Promise<StreamCandidate>((resolve) => {
      capTimer = setTimeout(() => {
        timedOut = true;
        ctl.abort();
        resolve({ ...(this.cands.get(key) ?? c), probe: { ok: false, latencyMs: capMs, error: "timeout" } });
      }, capMs);
    });
    const promise = Promise.race([
      run.catch((e: unknown): StreamCandidate => ({ ...c, probe: { ok: false, latencyMs: 0, error: e instanceof Error ? e.message : "check failed" } })),
      capped,
    ])
      .then((r) => {
        clearTimeout(capTimer);
        cleanup();
        const mine = this.inflight.get(key);
        if (mine?.promise === promise) this.inflight.delete(key);
        if (this.disposed) return r;
        const cancelled = ctl.signal.aborted && !r.probe?.ok && !timedOut;
        if (cancelled) {
          // Stopped because enough streams were ready: it goes back to waiting, not to failed.
          const back = this.cands.get(key);
          if (back && !back.probe && isEmbed(back) && !this.captureQueue.includes(key)) this.captureQueue.unshift(key);
          else if (back && !back.probe && !isEmbed(back) && !this.directQueue.includes(key)) this.directQueue.unshift(key);
        } else {
          this.learn(r);
          this.put({ ...r, lookupMs: r.lookupMs ?? c.lookupMs });
          this.vote4k(r.providerId);
          if (r.probe?.ok) this.startIdentity(key);
          if (r.probe?.ok && isLocalProvider(r.providerId)) {
            this.cancelSurplus(this.target < 6);
            const confirmCand = this.confirming ? this.cands.get(this.confirming) : undefined;
            if (confirmCand && !isLocalProvider(confirmCand.providerId)) this.cancelPendingCommit();
            const curPick = this.pickKey ? this.cands.get(this.pickKey) : undefined;
            if (curPick && !isLocalProvider(curPick.providerId) && !this.playedKey && !this.manual.has(this.pickKey!)) {
              this.pickKey = undefined;
              this.setPick(key);
            }
          } else if (r.probe?.ok && this.pickKey && this.readyCount() >= this.target) {
            // Only once a pick exists: before that, a capture still running may be the better stream.
            this.cancelSurplus();
          }
        }
        this.evaluate();
        this.pump();
        this.changed();
        return this.cands.get(key) ?? r;
      });
    this.inflight.set(key, { ctl, at: performance.now(), promise, user, capture, ownedByVerify: user });
    this.changed();
    return promise;
  }

  /** Enough streams are ready: stop background checks nobody asked for by hand. */
  private cancelSurplus(includeDirect = false) {
    const nearly4k = includeDirect ? undefined : this.likeliest4k();
    for (const [k, f] of this.inflight.entries()) {
      if (f.user) continue;
      if (f.capture) {
        if (!includeDirect && (f.for4k || k === nearly4k)) continue;
        f.ctl.abort();
      } else if (includeDirect && !isLocalProvider(this.cands.get(k)?.providerId)) {
        f.ctl.abort();
      }
    }
  }

  /** The page on its way that is most likely to have the 4K the pick lacks: seconds in, it may as well finish. */
  private likeliest4k(): string | undefined {
    if (!this.seeking4k() || this.isAnime()) return undefined;
    let best: string | undefined;
    let chance = UHD_LIKELY;
    for (const [k, f] of this.inflight) {
      const c = this.cands.get(k);
      if (!f.capture || !c || !this.could4k(c) || this.chance(c) < chance) continue;
      best = k;
      chance = this.chance(c);
    }
    return best;
  }

  private learn(r: StreamCandidate) {
    if (!r.probe || r.providerId === "manual" || isAbortedProbe(r, this.root.signal)) return;
    // It never got as far as a stream: that is the Debrid service's answer, not the server's.
    if (r.locked) return;
    const { ok } = r.probe;
    const record = (fn: () => void) => (ok ? fn() : this.blame(fn));
    record(() => recordWin(r.providerId, this.req.media.kind, ok));
    // One vote per provider per session, however many files it returned. A success counts at once;
    // a failure only once none of the provider's other mirrors is still waiting or being checked,
    // so mirror #1 dying 50 ms before mirror #2 plays doesn't mark the provider as broken.
    // A server that failed and then delivers has recovered: that counts, or it would stay marked down.
    const prior = this.recorded.get(r.providerId);
    if (prior != null && (prior || !ok)) return;
    if (!ok && this.hasPendingFor(r.providerId, candKey(r))) return;
    this.recorded.set(r.providerId, ok);
    if (ok) recordProbe(r);
    // Asking whose fault it was takes a moment, and it may have delivered in that moment.
    else this.blame(() => !this.recorded.get(r.providerId) && recordProbe(r));
  }

  private hasPendingFor(providerId: string, exceptKey: string) {
    const pending = (k: string) => k !== exceptKey && this.cands.get(k)?.providerId === providerId;
    if (this.directQueue.some(pending) || this.captureQueue.some(pending) || this.heldQueue.some(pending)) return true;
    for (const k of this.inflight.keys()) if (pending(k)) return true;
    return false;
  }

  /** Its size when it last played beats what its server calls it, unless it lists several this time. */
  private trueSize(c: StreamCandidate): StreamCandidate {
    if (isOwnSource(c.providerId) || (c.probe?.qualities ?? c.qualities ?? []).length > 1) return c;
    const q = rememberedSize(this.req, c);
    return q == null ? c : { ...c, quality: q, ...(c.probe?.ok ? { probe: { ...c.probe, quality: q } } : {}) };
  }

  private put(raw: StreamCandidate) {
    const c = this.trueSize(raw);
    const scored = score(c, this.s.preferredQuality, this.prio[c.providerId] ?? 0, this.req);
    this.cands.set(candKey(c), scored);
    this.dirty = true;
    return scored;
  }

  /* ------------------------------------------------------ is it this title? */

  private expectation() {
    return (this.expected ??= expectedRuntime(this.req).catch(() => null));
  }

  private wantsIdentity(c: StreamCandidate) {
    return (
      !!this.identityCheck &&
      !!c.probe?.ok &&
      !c.identity &&
      (c.kind === "hls" || c.kind === "dash") &&
      !isLocalProvider(c.providerId) &&
      c.providerId !== "manual" &&
      !isMagnet(c)
    );
  }

  /**
   * A stream is ready: compare its length with the catalog runtime. A probable mismatch is demoted,
   * never auto-picked and never used as a backup; the viewer can still choose it from the list.
   */
  private startIdentity(key: string) {
    const c = this.cands.get(key);
    if (!c || this.disposed || this.identityInflight.has(key) || !this.wantsIdentity(c)) return;
    const { ctl, cleanup } = linkSignal(this.root.signal);
    this.identityInflight.set(key, ctl);
    const timer = setTimeout(() => ctl.abort(), IDENTITY_MS);
    const url = c.url;
    // Cut short by the timer whatever the check does: the pick may be waiting for this.
    void Promise.race([this.identityCheck!(c, ctl.signal).catch(() => null), cutShort(ctl.signal).then(() => null)])
      .then((verdict) => {
        clearTimeout(timer);
        cleanup();
        if (this.identityInflight.get(key) === ctl) this.identityInflight.delete(key);
        if (this.disposed) return;
        const cur = this.cands.get(key);
        // Nothing to compare, or a check cut short: "unknown", which never holds anything up again.
        if (cur && cur.url === url && !cur.identity) this.put({ ...cur, identity: verdict ?? { status: "unknown" } });
        // Picked before its length was known, and it is another title after all: move on if it isn't playing yet.
        if (verdict?.status === "mismatch" && this.pickKey === key && !this.playedKey && !this.manual.has(key) && this.bestReady(key)) {
          this.pickKey = undefined;
        }
        this.evaluate();
        this.pump();
        this.changed();
      });
    this.changed();
  }

  /* ------------------------------------------------------------- picking */

  /** Best ready stream. A probable different title only with `any` (the viewer said "play now"). */
  private bestReady(except?: string, any = false) {
    let best: StreamCandidate | undefined;
    let bestTier = -Infinity;
    const lowest = any ? -Infinity : this.lowestTier();
    for (const c of this.cands.values()) {
      if (!c.probe?.ok || candKey(c) === except) continue;
      if (!any && isSuspect(c)) continue;
      const tier = isSuspect(c) ? -1 : this.tier(c);
      if (tier < lowest) continue;
      if (tier > bestTier || (tier === bestTier && (c.score ?? 0) > (best?.score ?? 0))) {
        best = c;
        bestTier = tier;
      }
    }
    return best;
  }

  /** The least trusted tier that may be picked by itself right now. */
  private lowestTier() {
    if (this.nothingLeft()) return TIER_SD;
    return this.slowLeft() <= 0 ? TIER_SLOW : TIER_READY;
  }

  /** How much longer an unproven stream waits for a proven one. */
  private slowLeft() {
    return this.slowAt == null ? Infinity : SLOW_WAIT_MS - (performance.now() - this.slowAt);
  }

  /** What `c` would score if its check goes well. */
  private hopeOf(c: StreamCandidate) {
    const quality = c.quality ?? this.s.preferredQuality;
    return score({ ...c, probe: { ok: true, latencyMs: 600, quality } }, this.s.preferredQuality, this.prio[c.providerId] ?? 0, this.req).score ?? 0;
  }

  /** Could anything still running plausibly outrank `best`? Then it's worth a short wait. */
  private canBeBeaten(best: StreamCandidate) {
    // A verified downloaded/local file on disk should play immediately with zero grace wait.
    if (isLocalProvider(best.providerId)) return false;
    const bar = (best.score ?? 0) + 3;
    const hope = (c: StreamCandidate) => this.hopeOf(c);
    for (const key of this.inflight.keys()) {
      const c = this.cands.get(key);
      if (c && hope(isEmbed(c) ? { ...c, via: "sniffed", kind: "hls" } : c) > bar) return true;
    }
    for (const lane of this.lanes.values()) {
      if (lane.status !== "searching" || lane.category === "embed") continue;
      const ghost: StreamCandidate = { providerId: lane.providerId, providerName: lane.name, label: lane.name, url: "pending:", kind: "hls", via: "direct" };
      if (hope(ghost) > bar) return true;
    }
    return false;
  }

  /**
   * `best` is smaller than the viewer asked for, and a direct server that would beat it with the
   * wanted quality is still coming. A server that has just been failing isn't waited for.
   */
  private fullerPending(best: StreamCandidate) {
    if (!this.isShort(best)) return false;
    const promising = (c: StreamCandidate | undefined) => !!c && !recentlyFailed(c.providerId) && !this.isShort(c) && this.hopeOf(c) > (best.score ?? 0);
    for (const key of this.inflight.keys()) {
      const c = this.cands.get(key);
      if (promising(c && isEmbed(c) ? { ...c, via: "sniffed", kind: "hls" } : c)) return true;
    }
    if (this.autoDirect < AUTO_DIRECT_CHECKS && this.directQueue.some((k) => promising(this.cands.get(k)))) return true;
    for (const lane of this.lanes.values()) {
      if (lane.status !== "searching" || lane.category === "embed") continue;
      if (promising({ providerId: lane.providerId, providerName: lane.name, label: lane.name, url: "pending:", kind: "hls", via: "direct" })) return true;
    }
    return false;
  }

  /** The pick is smaller than wanted, nothing is playing yet, and a stream in the wanted quality has turned up since. */
  private pickOutgrown() {
    const pick = this.pickKey ? this.cands.get(this.pickKey) : undefined;
    if (!pick || this.playedKey || this.target > PREVIEW_WANT || !this.isShort(pick)) return false;
    const best = this.bestReady();
    return !!best && this.tier(best) === TIER_READY && !this.isShort(best);
  }

  /** The same for 4K: the stream to put in the pick's place. Never for a server the viewer chose themselves. */
  private pickOutgrown4k(): StreamCandidate | undefined {
    const pick = this.wants4k && this.pickKey && !this.playedKey && this.target <= PREVIEW_WANT ? this.cands.get(this.pickKey) : undefined;
    if (!pick || is4k(pick) || isOwnSource(pick.providerId)) return undefined;
    const mine = lastPick(this.req);
    if (this.manual.has(candKey(pick)) || (this.chosenForShow(pick) && mine && pickedForThis(this.req, mine))) return undefined;
    return this.proven4k();
  }

  /**
   * 4K was asked for and `best` isn't: until when (performance.now) a stream that may be is waited for.
   * Each server gets the time it usually takes, if it has 4K often enough to be worth that, and if it
   * would be there before `UHD_MOST_MS` is up. One that usually takes longer isn't waited for at all: what
   * it has is found while the smaller stream plays. 0 when there is nothing to wait for.
   */
  private uhdDue(best: StreamCandidate): number {
    if (!this.wants4k || isLocalProvider(best.providerId) || (sizeOf(best) ?? 0) >= 2160) return 0;
    const since = this.firstReadyAt ?? performance.now();
    const latest = since + UHD_MOST_MS;
    let due = 0;
    /** `pace`: from `askedAt` to a checked stream, as far as that is known. */
    const hope = (c: StreamCandidate, askedAt: number, pace: number | undefined) => {
      const chance = c.quality == null ? this.chance(c) : c.quality >= 2160 ? 1 : 0;
      if ((pace ?? UHD_GRACE_MS) > chance * UHD_WORTH_MS || (pace != null && askedAt + pace > latest)) return;
      if (this.hopeOf({ ...c, quality: 2160 }) <= (best.score ?? 0)) return;
      due = Math.max(due, Math.min(latest, Math.max(since + UHD_GRACE_MS, pace == null ? 0 : askedAt + pace * 1.25 + 500)));
    };
    for (const [key, f] of this.inflight) {
      const c = this.cands.get(key);
      // A page takes seconds to give its stream away: that one is left to finish beside what plays.
      if (c && !f.capture) hope(c, f.at, getHealth(c.providerId).latencyMs ?? 600);
    }
    if (this.autoDirect < AUTO_DIRECT_CHECKS) {
      for (const key of this.directQueue) {
        const c = this.cands.get(key);
        if (c) hope(c, since, undefined);
      }
    }
    for (const lane of this.lanes.values()) {
      if (lane.status !== "searching" || lane.category === "embed") continue;
      const pace = usualAnswerMs(lane.providerId) ?? UHD_FIRST_PACE[lane.providerId];
      hope({ providerId: lane.providerId, providerName: lane.name, label: lane.name, url: "pending:", kind: "hls", via: "direct" }, this.askedAt.get(lane.providerId) ?? since, pace);
    }
    return due;
  }

  /** Local library or saved downloads are still scanning or probing on this PC: hold off before locking an online stream. */
  private localPending(best: StreamCandidate) {
    if (isLocalProvider(best.providerId)) return false;
    if (this.lanes.get("local")?.status === "searching" || this.lanes.get("downloads")?.status === "searching") return true;
    for (const k of this.directQueue) if (isLocalProvider(this.cands.get(k)?.providerId)) return true;
    for (const k of this.inflight.keys()) if (isLocalProvider(this.cands.get(k)?.providerId)) return true;
    return false;
  }

  /**
   * The server the viewer chose by hand for this show is still being looked up or captured.
   * It gets real time to arrive (a capture takes seconds), where a merely better-scoring stream
   * gets a moment.
   */
  private chosenPending(best: StreamCandidate) {
    // Never hold a ready local/downloaded file for up to 9s waiting on an old remote server choice.
    if (isLocalProvider(best.providerId)) return false;
    const pinned = lastPick(this.req);
    if (!pinned?.manual || pinned.providerId === best.providerId) return false;
    // It was their choice for another episode, and the 4K they ask for is here.
    if (this.wants4k && is4k(best) && !pickedForThis(this.req, pinned)) return false;
    if (this.lanes.get(pinned.providerId)?.status === "searching") return true;
    for (const key of this.inflight.keys()) if (this.cands.get(key)?.providerId === pinned.providerId) return true;
    return false;
  }

  /** The provider being waited for because the viewer chose it for this show, if any. */
  get awaitingChoice(): string | undefined {
    if (this.pickKey) return undefined;
    const best = this.bestReady();
    return best && this.chosenPending(best) ? lastPick(this.req)?.providerId : undefined;
  }

  /** Stop waiting for anything better: play the best ready stream now. */
  pickNow() {
    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
    this.firstReadyAt = -Infinity;
    this.pickAny = true;
    this.commit();
  }

  private evaluate() {
    if (this.queueHeld()) this.pump();
    // Nobody else has it: better to ask the resting servers than to say no server does. A bad
    // connection can have put all of them to rest.
    if (this.skippedCircuit.size && !this.disposed && !this.backgroundStopped && this.nothingLeft() && ![...this.cands.values()].some(isUsable)) {
      this.askSkipped();
      this.changed();
      return;
    }
    if (this.disposed || !this.started) return;
    this.wakeWave();
    this.wakeDeferred();
    if (this.pickKey && (!this.cands.get(this.pickKey)?.probe?.ok || this.pickOutgrown())) this.pickKey = undefined;
    const sharper = this.pickOutgrown4k();
    if (sharper) this.setPick(candKey(sharper));
    if (this.pickKey) return this.tend4k();
    if (this.confirming) return;
    const best = this.bestReady();
    if (!best) {
      const left = this.slowLeft();
      if (left > 0 && left < Infinity) {
        clearTimeout(this.graceTimer);
        this.graceTimer = setTimeout(() => this.evaluate(), left);
      }
      return;
    }
    this.firstReadyAt ??= performance.now();
    const waited = performance.now() - this.firstReadyAt;
    const grace = this.localPending(best)
      ? LOCAL_GRACE_MS
      : this.chosenPending(best)
        ? CHOICE_GRACE_MS
        : this.canBeBeaten(best)
          ? GRACE_MS
          : 0;
    const left = Math.max(Math.max(grace, this.fullerPending(best) ? FULLER_GRACE_MS : 0) - waited, this.uhdDue(best) - performance.now());
    clearTimeout(this.graceTimer);
    if (left > 0) {
      this.graceTimer = setTimeout(() => this.commit(), left);
      return;
    }
    this.commit();
  }

  private cancelPendingCommit() {
    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
    this.commitGen++;
    if (this.confirmCtl) {
      this.confirmCtl.abort();
      this.confirmCtl = undefined;
    }
    this.confirming = undefined;
  }

  /** Does the would-be pick still need its first segment fetched for real? */
  private needsConfirm(c: StreamCandidate) {
    if (this.confirmed.has(candKey(c))) return false;
    if (isLocalProvider(c.providerId) || c.providerId === "manual" || isEmbed(c) || isMagnet(c)) return false;
    // Files had their first bytes read when they were checked. A captured page only proved its
    // playlist, so it needs this as much as any other.
    return c.kind === "hls";
  }

  private commit() {
    if (this.disposed || this.pickKey || this.confirming) return;
    const best = this.bestReady(undefined, this.pickAny);
    if (!best) return;
    const key = candKey(best);
    // Its runtime check finishing (or giving up) re-evaluates, and commits then.
    const identityPending = () => !this.pickAny && !foundByExactId(best) && this.identityInflight.has(key);
    if (!this.needsConfirm(best)) {
      if (identityPending()) return;
      return this.setPick(key);
    }

    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
    const gen = ++this.commitGen;
    this.confirming = key;
    const { ctl, cleanup } = linkSignal(this.root.signal);
    this.confirmCtl = ctl;
    this.changed();
    const timer = setTimeout(() => ctl.abort(), CONFIRM_MS);
    void this.firstPiece(best, ctl.signal).then((res) => {
      clearTimeout(timer);
      cleanup();
      if (this.disposed || gen !== this.commitGen) return;
      this.confirmCtl = undefined;
      this.confirming = undefined;
      this.confirmed.add(key);
      if (this.pickKey) return;
      const cur = this.cands.get(key);
      if (!cur?.probe?.ok || (isSuspect(cur) && !this.pickAny)) return this.evaluate();
      // Too slow to say is not a no, but it isn't a yes either: proven streams go first.
      const unsure = this.isUnsure(res, ctl.signal);
      if (unsure && !this.pickAny) {
        this.slow.add(key);
        this.slowAt ??= performance.now();
        this.pump();
        this.evaluate();
        this.changed();
        return;
      }
      if (res.ok || unsure) {
        if (res.ok) {
          const wasShort = this.isShort(cur);
          const now = this.proved(cur, res);
          // What it really is only just became known, or it starts slowly: another stream may be better now.
          const doubtful = !this.pickAny && (this.tier(now) === TIER_SD || (res.segTtfbMs ?? 0) > SLOW_SEGMENT_MS || (!wasShort && this.isShort(now)));
          const better = doubtful ? this.bestReady() : undefined;
          if (doubtful && (!better || candKey(better) !== key || (!wasShort && this.fullerPending(better)))) {
            this.pump();
            this.evaluate();
            this.changed();
            return;
          }
        }
        if (identityPending()) {
          this.changed();
          return;
        }
        return this.setPick(key);
      }
      this.fell(cur, res.error);
      this.pump();
      this.evaluate();
      this.changed();
    });
  }

  /** Fetch a stream's first piece. Never fails, and never outlives the signal. */
  private firstPiece(c: StreamCandidate, signal: AbortSignal): Promise<Confirmed> {
    return Promise.race([
      this.deps.confirm(c, signal).catch((e: unknown): Confirmed => ({ ok: false, error: e instanceof Error ? e.message : "timeout" })),
      cutShort(signal).then((): Confirmed => ({ ok: false, error: "timeout" })),
    ]);
  }

  /** It ran out of time, which says neither yes nor no. */
  private isUnsure(res: Confirmed, signal: AbortSignal) {
    return !res.ok && (SOFT_CONFIRM_ERRORS.test(res.error ?? "") || signal.aborted);
  }

  /** Its first piece arrived: note what the stream really is. */
  private proved(cur: StreamCandidate, res: Confirmed): StreamCandidate {
    const probe = cur.probe!;
    // Its best version turned out dead: it is only as good as the best one that plays.
    const top = res.worksUpTo;
    // Or smaller than its list says: the 4K version is one this PC can't show.
    const cap = top ?? (res.quality && res.quality < (sizeOf(cur) ?? 0) ? res.quality : undefined);
    const quality = cap ?? probe.quality ?? res.quality;
    const working = (list?: number[]) => (cap != null && list ? { qualities: list.filter((q) => q <= cap) } : {});
    const now = this.put({
      ...cur,
      quality: cap ?? cur.quality ?? quality,
      ...working(cur.qualities),
      probe: {
        ...probe,
        quality,
        ...working(probe.qualities),
        thin: res.thin ?? (top != null ? undefined : probe.thin),
        ...(top != null ? { worksUpTo: top } : {}),
        ...(res.segTtfbMs != null ? { segTtfbMs: res.segTtfbMs } : {}),
      },
    });
    this.vote4k(cur.providerId, (res.quality ?? 0) >= 2160 && is4k(now) ? true : undefined);
    return now;
  }

  /** Its first piece can't be had: it doesn't play, whatever its playlist says. */
  private fell(cur: StreamCandidate, error?: string) {
    const dead = { ...cur, probe: { ok: false, latencyMs: cur.probe!.latencyMs, error: error ?? "won't play" } };
    if (!this.checkAgainLater(cur, dead)) this.blameConfirm(dead);
    this.put(dead);
  }

  /** One vote per provider, however many of its mirrors turned out dead. */
  private blameConfirm(dead: StreamCandidate) {
    if (this.confirmFailed.has(dead.providerId)) return;
    this.confirmFailed.add(dead.providerId);
    this.blame(() => {
      recordWin(dead.providerId, this.req.media.kind, false);
      recordProbe(dead);
    });
  }

  /**
   * A playlist or first segment that wasn't there (404) may only have been a moment late: the search
   * moves on at once, and the stream is looked at once more as a backup. True when it will be; its
   * server is blamed only if that fails too.
   */
  private checkAgainLater(was: StreamCandidate, dead: StreamCandidate): boolean {
    const key = candKey(dead);
    if (!MISSING_PART_RX.test(dead.probe?.error ?? "") || this.lookedAgain.has(key) || this.lookedAgain.size >= MAX_SECOND_LOOKS) return false;
    this.lookedAgain.add(key);
    const timer = setTimeout(() => {
      this.secondLooks.delete(timer);
      const untouched = () => !this.disposed && this.cands.get(key)?.probe?.ok === false && !this.inflight.has(key);
      if (!untouched()) return;
      const { ctl, cleanup } = linkSignal(this.root.signal);
      const limit = setTimeout(() => ctl.abort(), CONFIRM_MS);
      void this.deps
        .confirm(was, ctl.signal)
        .catch(() => ({ ok: false }))
        .then((res) => {
          clearTimeout(limit);
          cleanup();
          if (!untouched()) return;
          if (!res.ok) return this.blameConfirm(dead);
          this.put(was);
          this.confirmed.add(key);
          this.evaluate();
          this.changed();
        });
    }, SECOND_LOOK_MS);
    this.secondLooks.add(timer);
    return true;
  }

  private setPick(key: string) {
    if (this.disposed || this.pickKey === key) return;
    this.pickKey = key;
    this.pickAny = false;
    this.pickMs ??= Math.round(performance.now() - this.t0);
    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
    clearTimeout(this.hedgeTimer);
    this.hedgeTimer = undefined;
    // Backups wait a moment so the stream that's about to start gets the bandwidth.
    // Local files play directly from disk, so never spin up background embed captures for them.
    const pickedIsLocal = isLocalProvider(this.cands.get(key)?.providerId);
    if (!pickedIsLocal && !this.backgroundStopped && this.readyCount() < this.target && this.captureQueue.length) {
      this.backupsHeld = true;
      this.captureOpen = true;
      clearTimeout(this.backupTimer);
      this.backupTimer = setTimeout(() => {
        this.backupTimer = undefined;
        this.backupsHeld = false;
        this.pump();
        this.changed();
      }, BACKUP_DELAY_MS);
    }
    this.look4k();
    if (pickedIsLocal) this.cancelSurplus(this.target < 6);
    else if (this.readyCount() >= this.target) this.cancelSurplus();
    // Nothing else would start the pages when there are enough streams to fall back on.
    if (this.hunt === "on") queueMicrotask(() => this.pump());
    this.changed();
  }

  /* ----------------------------------------------------- used by screens */

  get(key: string) {
    return this.cands.get(key);
  }

  /** Find by key, stream URL, page URL or provider id (how other screens name a server). */
  find(ref?: string) {
    if (!ref) return undefined;
    const direct = this.cands.get(ref);
    if (direct) return direct;
    const all = [...this.cands.values()];
    return (
      all.find((c) => c.url === ref || c.pageUrl === ref) ??
      all.filter((c) => c.providerId === ref).sort((a, b) => Number(!!b.probe?.ok) - Number(!!a.probe?.ok) || (b.score ?? 0) - (a.score ?? 0))[0]
    );
  }

  /** Resolves with the pick, or null once everything answered and nothing plays. */
  picked(signal?: AbortSignal): Promise<StreamCandidate | null> {
    return this.until((s) => (s.pick ? s.pick : s.phase === "empty" ? null : undefined), signal);
  }

  private until<T>(test: (s: SessionSnapshot) => T | undefined, signal?: AbortSignal): Promise<T | null> {
    return new Promise((resolve) => {
      const check = () => {
        if (signal?.aborted || this.disposed) return done(null);
        const v = test(this.getSnapshot());
        if (v !== undefined) done(v);
      };
      const done = (v: T | null) => {
        off();
        signal?.removeEventListener("abort", check);
        resolve(v);
      };
      const off = this.subscribe(check);
      signal?.addEventListener("abort", check, { once: true });
      check();
    });
  }

  /**
   * Check one server now because the viewer asked for it. Embeds are captured; a server whose
   * check failed earlier is tried again.
   */
  verify(key: string, signal?: AbortSignal): Promise<StreamCandidate | null> {
    const c = this.cands.get(key);
    if (!c || this.disposed) return Promise.resolve(null);
    this.start();
    let f = this.inflight.get(key);
    if (f) f.user = true;
    else {
      for (const q of [this.captureQueue, this.directQueue, this.heldQueue]) {
        const i = q.indexOf(key);
        if (i >= 0) q.splice(i, 1);
      }
      // A failed stream that was captured from a page is re-captured from that page, not
      // re-fetched. Only captured ones: a direct extractor's `pageUrl` is just its site address.
      const recapture = !isEmbed(c) && c.via === "sniffed" && !!c.pageUrl && !!c.probe && !c.probe.ok;
      // Asked for by name, it gets a real try and not the answer from a minute ago.
      if (isEmbed(c) || recapture) tryHostAgain(c.pageUrl ?? c.url);
      this.deadStreams.delete(streamOf(c));
      if (c.probe && !c.probe.ok) this.put({ ...c, probe: undefined });
      this.unproven(key);
      void this.launch(key, true, recapture);
      f = this.inflight.get(key)!;
    }
    const mine = f;
    if (!signal) {
      mine.pinned = true;
      return mine.promise;
    }
    mine.waiters = (mine.waiters ?? 0) + 1;
    return new Promise((resolve) => {
      let left = false;
      const leave = () => {
        if (left) return;
        left = true;
        mine.waiters = Math.max(0, (mine.waiters ?? 1) - 1);
      };
      const onAbort = () => {
        leave();
        // Cancel only a check `verify()` started, and only once nobody else is waiting on it.
        if (mine.ownedByVerify && !mine.pinned && mine.waiters === 0) mine.ctl.abort();
        resolve(null);
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      void mine.promise.then((r) => {
        signal.removeEventListener("abort", onAbort);
        leave();
        resolve(signal.aborted ? null : r);
      });
    });
  }

  /**
   * A sniffed stream's link expired mid-play: capture its page again. A direct extractor's
   * `pageUrl` is an API or site address, not a player page, so it is never captured: the stream is
   * reported expired and the player fails over to the next ready candidate.
   */
  async refresh(key: string, signal?: AbortSignal): Promise<StreamCandidate | null> {
    const c = this.cands.get(key);
    if (!c?.pageUrl) return null;
    if (!isEmbed(c) && c.via !== "sniffed") {
      return { ...c, probe: { ok: false, latencyMs: c.probe?.latencyMs ?? 0, error: "expired stream" } };
    }
    const { ctl, cleanup } = linkSignal(signal ?? this.root.signal);
    const cap = setTimeout(() => ctl.abort(), CAPTURE_CHECK_CAP_MS);
    try {
      const r = await Promise.race([this.deps.capture(c, ctl.signal), cutShort(ctl.signal)]);
      if (!r || ctl.signal.aborted || this.disposed) return null;
      this.unproven(key);
      return this.put({ ...r, lookupMs: c.lookupMs });
    } finally {
      clearTimeout(cap);
      cleanup();
      this.changed();
    }
  }

  /** Its link is new: nothing learned from the old one's first segment applies. */
  private unproven(key: string) {
    this.confirmed.delete(key);
    this.slow.delete(key);
  }

  /** The viewer chose this server by hand: if it plays, it becomes this show's server. */
  choose(key: string) {
    this.manual.add(key);
  }

  /**
   * What the player saw: the strongest signal there is. A stream that started is ready whatever
   * its check said; one that died is failed, and the pick moves on. `onlySize`: the stream has just
   * the one version, so the size seen is the size it is.
   */
  report(key: string, ok: boolean, info: { latencyMs?: number; quality?: number; onlySize?: boolean; error?: string; durationSec?: number } = {}) {
    const c = this.cands.get(key);
    if (!c) return;
    if (ok) {
      const seen = info.onlySize && info.quality && !isOwnSource(c.providerId) ? info.quality : undefined;
      if (seen) rememberSize(this.req, c, seen);
      const quality = seen ?? c.probe?.quality ?? info.quality ?? c.quality;
      const latencyMs = c.probe?.ok && c.probe.latencyMs > 0 ? c.probe.latencyMs : (info.latencyMs ?? 0);
      const { thin, worksUpTo } = c.probe ?? {};
      const live = this.put({
        ...c,
        quality,
        probe: { ok: true, latencyMs, quality, ...(thin ? { thin } : {}), ...(worksUpTo ? { worksUpTo } : {}) },
      });
      // The player's own duration is the best evidence of what is really playing. The viewer's own
      // files are what the viewer says they are: another cut is no reason to doubt one.
      if (this.identityCheck && !isLocalProvider(c.providerId) && info.durationSec && Number.isFinite(info.durationSec) && info.durationSec > 0) {
        const durationSec = info.durationSec;
        void this.expectation().then((exp) => {
          const cur = this.cands.get(key);
          if (!exp || !cur || this.disposed) return;
          this.put({ ...cur, identity: judgeRuntime(durationSec, exp) });
          this.changed();
        });
      }
      this.confirmed.add(key);
      this.slow.delete(key);
      this.deadStreams.delete(streamOf(live));
      this.playedKey = key;
      // What plays is the pick, whoever chose it: backups are for this one now.
      if (this.pickKey !== key) {
        this.cancelPendingCommit();
        this.pickKey = key;
      }
      recordPlayback(this.req, live, true, this.manual.has(key) ? { manual: true } : {});
      recordWin(live.providerId, this.req.media.kind, true);
      // What was on screen, and what it can be no more than: the surest word on whether it has 4K.
      this.vote4k(live.providerId, (info.quality ?? 0) >= 2160 ? true : info.onlySize && info.quality ? false : undefined);
      if (this.wants4k) {
        this.look4k();
        this.pump();
      }
    } else {
      if (this.confirming === key) this.cancelPendingCommit();
      this.put({ ...c, probe: { ok: false, latencyMs: c.probe?.latencyMs ?? 0, error: info.error || "won't play" } });
      this.manual.delete(key);
      if (this.playedKey === key) this.playedKey = undefined;
      // Links run out while a film is paused; that isn't the server failing.
      if (/expired/i.test(info.error ?? "")) recordProbe({ ...c, probe: { ok: false, latencyMs: 0, error: "expired" } });
      else {
        recordPlayback(this.req, c, false);
        recordWin(c.providerId, this.req.media.kind, false);
      }
      if (!isLocalProvider(c.providerId)) this.deadStreams.add(streamOf(c));
      // The next pick goes by what was just learned about this server, not by scores from before it.
      for (const [k, other] of [...this.cands]) if (k !== key && other.providerId === c.providerId) this.put(other);
      if (this.pickKey === key) {
        this.pickKey = undefined;
        this.firstReadyAt = undefined;
      }
      this.evaluate();
    }
    this.changed();
  }

  /**
   * The best ready stream to go on with once this one is given up. Two servers often capture the very
   * same CDN playlist: when it dies, its twin is no backup.
   */
  private nextAfter(deadKey: string): StreamCandidate | undefined {
    const dead = this.cands.get(deadKey);
    const deadStream = dead && !isEmbed(dead) ? streamOf(dead) : undefined;
    // Nor is the twin of one that died before it.
    const gone = (c: StreamCandidate) => streamOf(c) === deadStream || this.deadStreams.has(streamOf(c));
    return [...this.cands.values()]
      .filter((c) => candKey(c) !== deadKey && isUsable(c) && !isEmbed(c) && !gone(c))
      .sort((a, b) => this.tier(b) - this.tier(a) || (b.score ?? 0) - (a.score ?? 0))[0];
  }

  /** Whether `failover` would have a stream at once, should this one be given up now. */
  hasBackup(key: string): boolean {
    return this.nextAfter(key) !== undefined;
  }

  /**
   * The stream that was playing died. Returns the next one to play: the best ready stream that
   * plays in AbixCine's own player, checking waiting servers if none is ready. Null when out of options.
   * `back`: the stream that played well before the dead one took over from it, if that is still there.
   */
  async failover(deadKey: string, signal?: AbortSignal, back?: string): Promise<StreamCandidate | null> {
    if (this.disposed || signal?.aborted) return null;
    const token = ++this.failoverToken;
    const usable = () => {
      const c = back ? this.cands.get(back) : undefined;
      return c && isUsable(c) && !isEmbed(c) && !this.deadStreams.has(streamOf(c)) ? c : this.nextAfter(deadKey);
    };
    const accept = (winner: StreamCandidate) => {
      this.cancelPendingCommit();
      const winKey = candKey(winner);
      if (this.pickKey !== winKey) {
        this.pickKey = undefined;
        this.setPick(winKey);
      }
      return winner;
    };
    const now = usable();
    if (now && (this.tier(now) !== TIER_SD || this.nothingLeft())) return accept(now);
    if (this.deferredRemote.length) this.launchDeferredRemote(false);
    this.backgroundStopped = false;
    this.backupsHeld = false;
    clearTimeout(this.backupTimer);
    this.backupTimer = undefined;
    this.captureOpen = true;
    this.hedged = false;
    this.autoDirect = Math.min(this.autoDirect, AUTO_DIRECT_CHECKS - DIRECT_POOL);
    this.target = Math.max(this.target, this.readyCount() + 1);
    this.pump();
    this.changed();
    return this.until((s) => {
      if (token !== this.failoverToken) return null;
      const w = usable();
      if (w && (this.tier(w) !== TIER_SD || !s.busy)) return accept(w);
      return s.busy ? undefined : null;
    }, signal).then((v) => v ?? null);
  }

  /** A stream link the viewer pasted. */
  addManual(url: string) {
    this.cancelPendingCommit();
    const c = this.put({ ...manualCandidate(url), probe: { ok: true, latencyMs: 0 } });
    this.started = true;
    this.pickKey = candKey(c);
    this.changed();
    return c;
  }

  /**
   * Last resort: play the servers' own pages in a shielded frame. Every server with a page
   * becomes a "web" stream.
   */
  useWebPlayers() {
    this.cancelPendingCommit();
    let first: StreamCandidate | undefined;
    for (const c of [...this.cands.values()]) {
      // Only real player pages: a direct extractor's site address is not something to play in a frame.
      if (!c.pageUrl || c.probe?.ok || !(isEmbed(c) || c.via === "sniffed")) continue;
      const web = this.put({ ...c, url: c.pageUrl, kind: "embed", via: "embed", probe: { ok: true, latencyMs: 0 } });
      this.confirmed.add(candKey(web));
      first ??= web;
    }
    this.captureQueue = [];
    for (const f of this.inflight.values()) f.ctl.abort();
    if (first) this.pickKey ??= candKey(first);
    this.changed();
    return first;
  }
}

/* -------------------------------------------------------------- registry */

const sessions = new Map<string, SourceSession>();
let epoch = 0;

/** Same title, episode, audio and source settings share a session. */
export const sessionKey = (req: PlaybackRequest, s: Settings = getSettings()) =>
  // The resolved request (cour episode, absolute number, mapped ids) is part of the identity: a
  // session started from the provisional request must not be reused once the real one is known.
  `${reqKey(req)}|${JSON.stringify([req.courEpisode ?? null, req.absolute ?? null, req.media.malId ?? null, req.media.anilistId ?? null, req.media.tmdbId ?? null])}|${JSON.stringify([s.downloadsPath ?? "", s.libraryPaths, s.jellyfin.enabled && s.jellyfin.url, s.disabledSources, s.preferredQuality])}|${epoch}`;

/** The live session for a request, or a new one when there is none or it has gone stale. */
export function acquireSession(req: PlaybackRequest): SourceSession {
  const key = sessionKey(req);
  const hit = sessions.get(key);
  if (hit?.isShareable()) return hit;
  hit?.invalidate();
  for (const [k, s] of sessions) {
    if (!s.inUse && !s.isFresh()) {
      s.dispose();
      sessions.delete(k);
    }
  }
  const session = new SourceSession(req);
  session.askResting = lookingAgain;
  lookingAgain = false;
  sessions.set(key, session);
  return session;
}

let lookingAgain = false;

/** Start every session over: sources changed, or (`again`) the viewer asked to look again. */
export function invalidateSessions(again = false) {
  lookingAgain = again;
  epoch++;
  clearLocalScanCache();
  for (const [k, s] of sessions) {
    s.invalidate();
    sessions.delete(k);
  }
}

if (typeof window !== "undefined") {
  onDownloadsChanged(() => {
    clearLocalScanCache();
    for (const [k, s] of sessions) {
      if (s.inUse) s.refreshLocal();
      else {
        s.dispose();
        sessions.delete(k);
      }
    }
  });
}
