import { isKnownOffline, noteReachable } from "../lib/connectivity";
import type { PlaybackRequest } from "../lib/types";
import { isUrlTokenExpired, unwrapProxyUrl } from "./native";
import type { StreamCandidate } from "./types";

/** Query parameters that are credentials, not stream identity: never persisted to localStorage. */
const SECRET_PARAM = /^(?:api_?key|apikey|x-emby-token|x-mediabrowser-token|access_token)$/i;
const HAS_SECRET_PARAM = /[?&](?:api_?key|apikey|x-emby-token|x-mediabrowser-token|access_token)=/i;

/** Strip credential query params (e.g. Jellyfin's `api_key`) so they never land in stored health data. */
export function redactUrlSecrets(url: string): string {
  if (!HAS_SECRET_PARAM.test(url)) return url;
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (SECRET_PARAM.test(k)) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return url;
  }
}

const normalizeMediaUrl = (url: string) => redactUrlSecrets(unwrapProxyUrl(url)?.url ?? url);

/**
 * What AbixCine remembers about sources between sessions, so the picker gets smarter:
 * - per provider: how often it answered and played, how fast (exponentially weighted),
 *   consecutive failure streak, and circuit-breaker cooldown;
 * - per title: which provider last played it without trouble.
 * Kept in localStorage; a few hundred bytes per provider and a line per title.
 */

export interface ProviderHealth {
  /** Successful lookups / plays and failures, decayed so old history fades. */
  ok: number;
  fail: number;
  /** EWMA of probe latency in ms (how fast a stream answers). */
  latency?: number;
  /** Alias for `latency` (EWMA of probe latency in ms). */
  latencyMs?: number;
  /** EWMA of how long find() takes (a search, not a probe; can be much slower). */
  lookupMs?: number;
  lastOk?: number;
  lastFail?: number;
  /** Consecutive failures/timeouts without an intervening success. */
  streak?: number;
  /** Epoch ms until which the circuit breaker deprioritizes this provider. */
  circuitUntil?: number;
}

export interface TitlePick {
  providerId: string;
  url: string;
  at: number;
  /** The viewer picked this server by hand (rather than the picker choosing it). */
  manual?: boolean;
}

const HKEY = "abx.health.v1";
const PKEY = "abx.picks.v1";
const BKEY = "abx.badurls.v1";
const SKEY = "abx.sizes.v1";
const UKEY = "abx.uhd.v1";
/**
 * How long a link that failed to play is passed over: minutes the first time, since most failures
 * are a moment's trouble, and longer only when it fails again after that. Playing clears it.
 */
const BAD_URL_STEPS_MS = [10 * 60_000, 2 * 3600_000, 24 * 3600_000];
/** Failures this close together are one: the player tries a link again before giving it up. */
const SAME_FAILURE_MS = 60_000;
/** After this long without failing, a link starts over. */
const BAD_URL_MEMORY_MS = 3 * 24 * 3600_000;
/** Cached stream URLs expire quickly because CDN tokens rotate; never replay stale URLs blindly. */
export const STREAM_URL_TTL_MS = 2 * 3600_000;
/** Provider-level affinity for a title expires after 7 days. */
const PICK_TTL_MS = 7 * 24 * 3600_000;
const MAX_BAD = 200;
const MAX_SIZES = 300;
const DECAY = 0.92; // each new event shrinks old counts a little
const ALPHA = 0.3; // EWMA weight for a new latency sample
const MAX_PICKS = 400;

/** Consecutive failures required to trip the circuit breaker. */
export const CIRCUIT_STREAK_THRESHOLD = 3;
const CIRCUIT_BASE_MS = 2 * 60_000;
const CIRCUIT_MAX_MS = 30 * 60_000;
const RECENT_FAIL_MS = 10 * 60_000;

function read<T>(k: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(k) ?? "") ?? fallback;
  } catch {
    return fallback;
  }
}
const pendingWrites = new Map<string, unknown>();
let writeFlushTimer: ReturnType<typeof setTimeout> | null = null;
const IS_TEST_ENV =
  typeof import.meta !== "undefined" &&
  (import.meta as { env?: { MODE?: string } }).env?.MODE === "test";

function flushHealthWrites() {
  if (writeFlushTimer) {
    clearTimeout(writeFlushTimer);
    writeFlushTimer = null;
  }
  if (!pendingWrites.size) return;
  for (const [k, v] of pendingWrites.entries()) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {
      /* storage full or blocked: the picker just forgets */
    }
  }
  pendingWrites.clear();
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushHealthWrites);
  window.addEventListener("beforeunload", flushHealthWrites);
}

function write(k: string, v: unknown, immediate = false) {
  pendingWrites.set(k, v);
  if (immediate || IS_TEST_ENV) {
    flushHealthWrites();
    return;
  }
  if (!writeFlushTimer) {
    writeFlushTimer = setTimeout(flushHealthWrites, 450);
  }
}

let health: Record<string, ProviderHealth> = read(HKEY, {});
let picks: Record<string, TitlePick> = read(PKEY, {});
/** When a link last failed to play, and how many times it has. */
interface BadUrl {
  at: number;
  n: number;
}
/** Earlier versions kept only the time, and passed the link over for a day. */
let badUrls: Record<string, BadUrl> = Object.fromEntries(
  Object.entries(read<Record<string, number | BadUrl>>(BKEY, {})).map(([u, b]) => [u, typeof b === "number" ? { at: b, n: 1 } : b]),
);
let sizes: Record<string, { q: number; at: number }> = read(SKEY, {});
/** Of the titles a server was asked for: how many, and how many of those it had in 4K. Old ones count for less. */
let uhd: Record<string, { yes: number; n: number; at: number }> = read(UKEY, {});

// One-time scrub of credentials persisted by builds that stored raw Jellyfin URLs.
(() => {
  let dirty = false;
  const cleanPicks: Record<string, TitlePick> = {};
  for (const [k, p] of Object.entries(picks)) {
    const url = p?.url ? redactUrlSecrets(p.url) : p?.url;
    if (url !== p?.url) dirty = true;
    cleanPicks[k] = url === p?.url ? p : { ...p, url };
  }
  const cleanBad: Record<string, BadUrl> = {};
  for (const [u, bad] of Object.entries(badUrls)) {
    const r = redactUrlSecrets(u);
    if (r !== u) dirty = true;
    if (!cleanBad[r] || cleanBad[r].at < bad.at) cleanBad[r] = bad;
  }
  if (dirty) {
    picks = cleanPicks;
    badUrls = cleanBad;
    write(PKEY, picks);
    write(BKEY, badUrls);
  }
})();

export const getHealth = (providerId: string): ProviderHealth => {
  const raw = health[providerId];
  if (!raw) return { ok: 0, fail: 0 };
  const lat = raw.latencyMs ?? raw.latency;
  return lat != null ? { ...raw, latency: lat, latencyMs: lat } : raw;
};

/**
 * A server that answered and simply doesn't have this title. It counts against how often the server
 * delivers, but it isn't broken: three obscure titles in a row used to put a healthy one to rest.
 */
function noteMiss(providerId: string) {
  const h = { ...getHealth(providerId) };
  h.ok *= DECAY;
  h.fail = h.fail * DECAY + 1;
  health = { ...health, [providerId]: h };
  write(HKEY, health);
}

/**
 * `weight` is how much one event counts toward reliability (a playback result is worth two probe
 * results). It never multiplies the failure streak: one failure is one step toward the circuit
 * breaker, however heavily it is weighted.
 */
function bump(providerId: string, ok: boolean, latencyMs?: number, weight = 1) {
  const h = { ...getHealth(providerId) };
  const now = Date.now();
  h.ok = h.ok * DECAY + (ok ? weight : 0);
  h.fail = h.fail * DECAY + (ok ? 0 : weight);
  const prevLat = h.latencyMs ?? h.latency;
  if (ok) {
    h.lastOk = now;
    h.streak = 0;
    delete h.circuitUntil;
    if (latencyMs != null && Number.isFinite(latencyMs) && latencyMs >= 0) {
      const nextLat = prevLat == null ? latencyMs : prevLat * (1 - ALPHA) + latencyMs * ALPHA;
      h.latency = nextLat;
      h.latencyMs = nextLat;
    }
  } else {
    h.lastFail = now;
    h.streak = (h.streak ?? 0) + 1;
    if (latencyMs != null && Number.isFinite(latencyMs) && latencyMs > 0) {
      const penalty = Math.max(latencyMs, 4000);
      const nextLat = prevLat == null ? penalty : prevLat * (1 - ALPHA * 0.5) + penalty * (ALPHA * 0.5);
      h.latency = nextLat;
      h.latencyMs = nextLat;
    }
    if (providerId !== "local" && providerId !== "downloads" && h.streak >= CIRCUIT_STREAK_THRESHOLD) {
      const exp = Math.min(4, h.streak - CIRCUIT_STREAK_THRESHOLD);
      const cooldown = Math.min(CIRCUIT_MAX_MS, CIRCUIT_BASE_MS * Math.pow(2, exp));
      h.circuitUntil = now + cooldown;
    }
  }
  health = { ...health, [providerId]: h };
  write(HKEY, health);
}

/** Is the circuit breaker currently open (tripped) for this provider? */
export function isCircuitOpen(providerId: string): boolean {
  if (providerId === "local" || providerId === "downloads") return false;
  const h = getHealth(providerId);
  return !!h.circuitUntil && Date.now() < h.circuitUntil;
}

/**
 * True when a provider's circuit cooldown has elapsed without an intervening success,
 * making it eligible for a half-open recovery trial.
 */
export function isCircuitHalfOpen(providerId?: string): boolean {
  if (!providerId) return false;
  const h = getHealth(providerId);
  return !!h.circuitUntil && Date.now() >= h.circuitUntil && (h.streak == null || h.streak > 0);
}

/** Remaining cooldown in ms while a provider's circuit breaker is open (0 when closed). */
export function circuitRemainingMs(providerId: string): number {
  const h = getHealth(providerId);
  return h.circuitUntil ? Math.max(0, h.circuitUntil - Date.now()) : 0;
}

/** "We don't have this title": as opposed to a server that is down or refuses us. */
const MISSING_RX = /^(?:no stream$|not on this server)/i;
/** Links are made to run out. That says nothing about the server that gave it. */
const EXPIRED_RX = /^(?:token |link )?expired/i;

/** A probe answered (or didn't). */
export function recordProbe(c: StreamCandidate) {
  if (c.providerId === "manual") return;
  const ok = !!c.probe?.ok;
  if (ok) noteReachable();
  // With the viewer's own connection down, every server fails: that is not evidence against any of them.
  else if (isKnownOffline()) return;
  if (!ok && EXPIRED_RX.test(c.probe?.error ?? "")) return;
  if (!ok && MISSING_RX.test(c.probe?.error ?? "")) return noteMiss(c.providerId);
  bump(c.providerId, ok, c.probe?.latencyMs);
  if (!ok) {
    let changed = false;
    const next = { ...picks };
    const normUrl = normalizeMediaUrl(c.url);
    for (const [k, pick] of Object.entries(next)) {
      // A server the viewer chose stays chosen: one failed check is no reason to forget it.
      if (!pick.manual && (normalizeMediaUrl(pick.url) === normUrl || (pick.providerId === c.providerId && isCircuitOpen(c.providerId)))) {
        delete next[k];
        changed = true;
      }
    }
    if (changed) {
      picks = next;
      write(PKEY, picks);
    }
  }
}

/** A provider lookup threw or timed out. */
export const recordLookupFailure = (providerId: string, elapsedMs?: number) => {
  if (isKnownOffline()) return;
  bump(providerId, false, elapsedMs);
};

/** How long a successful lookup took, so its timeout is based on searches, not on stream probes. */
export function recordLookup(providerId: string, ms: number) {
  const h = { ...getHealth(providerId) };
  h.lookupMs = h.lookupMs == null ? ms : h.lookupMs * (1 - ALPHA) + ms * ALPHA;
  health = { ...health, [providerId]: h };
  write(HKEY, health);
}

/** This exact URL failed to play recently (a file the player can't decode, a dead link). */
export function badUrl(url: string) {
  const bad = badUrls[normalizeMediaUrl(url)] ?? badUrls[url];
  return !!bad && Date.now() - bad.at < BAD_URL_STEPS_MS[Math.min(bad.n, BAD_URL_STEPS_MS.length) - 1];
}

/**
 * True when a cached stream URL is known bad, has an expired token, or is older than
 * STREAM_URL_TTL_MS and must be re-validated/refreshed before playback.
 */
export function isStaleStreamUrl(url: string, savedAt?: number): boolean {
  if (!url) return true;
  if (badUrl(url) || isUrlTokenExpired(url)) return true;
  if (savedAt != null && Date.now() - savedAt > STREAM_URL_TTL_MS) return true;
  return false;
}

/** Playback outcome: the strongest signal, so it counts double. */
export function recordPlayback(req: PlaybackRequest, c: StreamCandidate, ok: boolean, opts: { manual?: boolean } = {}) {
  if (c.providerId === "manual") return;
  if (ok) noteReachable();
  // A stream that died because the viewer went offline keeps its record, its URL and the show's pick.
  else if (isKnownOffline()) return;
  const existing = getHealth(c.providerId);
  const probeLat =
    c.probe?.latencyMs != null && Number.isFinite(c.probe.latencyMs) && c.probe.latencyMs >= 0
      ? c.probe.latencyMs
      : undefined;
  const existingLat = existing.latencyMs ?? existing.latency;
  const fallbackLat =
    existingLat == null || !Number.isFinite(existingLat) || existingLat < 0
      ? c.lookupMs != null && Number.isFinite(c.lookupMs) && c.lookupMs >= 0
        ? c.lookupMs
        : 500
      : undefined;
  const latencySample = ok ? (probeLat ?? fallbackLat) : probeLat;
  // Counted double for reliability, once for the streak: a single stalled episode used to add
  // two to the streak and, with one earlier probe miss, trip the breaker on its own.
  bump(c.providerId, ok, latencySample, 2);
  const k = titleKey(req);
  if (ok) {
    // A hand-picked server stays the show's choice until the viewer picks another or it breaks;
    // an automatic pick never overwrites it with a different provider's "manual" flag.
    const prior = picks[k];
    const manual = opts.manual ?? (prior?.manual && prior.providerId === c.providerId) ?? false;
    const pick: TitlePick = { providerId: c.providerId, url: normalizeMediaUrl(c.url), at: Date.now(), ...(manual ? { manual: true } : {}) };
    // A stand-in for the server the viewer chose doesn't become the show's: only this episode's.
    const standIn = !manual && !!prior?.manual && prior.providerId !== c.providerId && Date.now() - prior.at < PICK_TTL_MS;
    picks = { ...picks, ...(standIn ? {} : { [k]: pick }), [exactKey(req)]: pick };
    const keys = Object.keys(picks);
    if (keys.length > MAX_PICKS) {
      keys.sort((a, b) => picks[a].at - picks[b].at);
      for (const old of keys.slice(0, keys.length - MAX_PICKS)) delete picks[old];
    }
    const rawUrl = normalizeMediaUrl(c.url);
    const toClear = [rawUrl, c.url, c.pageUrl].filter((u): u is string => !!u && u in badUrls);
    if (toClear.length) {
      const nextBad = { ...badUrls };
      for (const u of toClear) delete nextBad[u];
      badUrls = nextBad;
      write(BKEY, badUrls);
    }
  } else {
    picks = { ...picks };
    // An automatic pick for the same provider goes, for this episode and for the show. A server the
    // viewer chose by hand stays theirs: while its link is passed over (badUrl) so is the choice,
    // and then it counts again. Only choosing another one replaces it.
    const exact = exactKey(req);
    const rawUrl = normalizeMediaUrl(c.url);
    const gone = (p?: TitlePick) => !!p && !p.manual && (normalizeMediaUrl(p.url) === rawUrl || p.providerId === c.providerId);
    if (gone(picks[exact])) delete picks[exact];
    if (k !== exact && gone(picks[k])) delete picks[k];
    if (rawUrl) {
      const now = Date.now();
      const before: BadUrl | undefined = badUrls[rawUrl];
      const n = !before || now - before.at > BAD_URL_MEMORY_MS ? 1 : now - before.at < SAME_FAILURE_MS ? before.n : before.n + 1;
      badUrls = Object.fromEntries(
        Object.entries({ ...badUrls, [rawUrl]: { at: now, n } })
          .filter(([, bad]) => now - bad.at < BAD_URL_MEMORY_MS)
          .sort((a, b) => b[1].at - a[1].at)
          .slice(0, MAX_BAD),
      );
      write(BKEY, badUrls);
    }
  }
  write(PKEY, picks);
}

/** The show (not the episode) plus audio track: the provider that had E3 probably has E4. */
const titleKey = (r: PlaybackRequest) => `${r.media.key}${r.audio ? `:${r.audio}` : ""}`;
const exactKey = (r: PlaybackRequest) => `${titleKey(r)}:${r.season ?? ""}:${r.episode ?? ""}`;

/** One stream of one server for one title. Its URL won't do: most carry a token that changes every time. */
const sizeKey = (r: PlaybackRequest, c: Pick<StreamCandidate, "providerId" | "label">) => `${c.providerId}|${exactKey(r)}|${c.label}`;

/** The picture size this stream really had when it played, whatever its server calls it. */
export function rememberSize(req: PlaybackRequest, c: Pick<StreamCandidate, "providerId" | "label">, q: number) {
  const now = Date.now();
  sizes = Object.fromEntries(
    Object.entries({ ...sizes, [sizeKey(req, c)]: { q, at: now } })
      .filter(([, s]) => now - s.at < PICK_TTL_MS)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, MAX_SIZES),
  );
  write(SKEY, sizes);
}

export function rememberedSize(req: PlaybackRequest, c: Pick<StreamCandidate, "providerId" | "label">): number | undefined {
  const s = sizes[sizeKey(req, c)];
  return s && Date.now() - s.at < PICK_TTL_MS ? s.q : undefined;
}

/**
 * How often a server gives 4K, to begin with: what a month of one viewer's log said (VidFast 6 of 8
 * plays, VidNest 5 of 8, VidRock 22 of 71), and half the time for those made for it. Real plays soon
 * outweigh it. Anyone else is not known for 4K, but may surprise.
 */
const UHD_AT_FIRST: Record<string, number> = { jellyfin: 0.5, stremio: 0.5, flixnest: 0.5, cinejoy: 0.5, vidfast: 0.75, vidnest: 0.6, vidcore: 0.5, vidrock: 0.3 };
const UHD_UNKNOWN = 0.03;
/** Anime is hardly ever made in 4K: only the viewer's own server and addons might have a remux. */
const UHD_ANIME = 0.01;
const UHD_OWN = new Set(["jellyfin", "stremio"]);
/** The first guess counts as this many titles. */
const UHD_GUESS_WEIGHT = 4;
const UHD_HALF_LIFE_MS = 30 * 86400_000;

/** How likely this server is to have a title of this kind in 4K, 0 to 1. */
export function chance4k(providerId: string, kind: string): number {
  const first = kind === "anime" && !UHD_OWN.has(providerId) ? UHD_ANIME : (UHD_AT_FIRST[providerId] ?? UHD_UNKNOWN);
  const seen = uhd[`${providerId}|${kind}`];
  if (!seen) return first;
  const w = Math.pow(0.5, Math.max(0, Date.now() - seen.at) / UHD_HALF_LIFE_MS);
  return (first * UHD_GUESS_WEIGHT + seen.yes * w) / (UHD_GUESS_WEIGHT + seen.n * w);
}

/** A server was asked for a title and had it in 4K, or not. `instead`: this corrects what was noted for the same title before. */
export function record4k(providerId: string, kind: string, gave: boolean, instead = false) {
  const key = `${providerId}|${kind}`;
  const was = uhd[key] ?? { yes: 0, n: 0, at: 0 };
  const next = instead
    ? { yes: Math.max(0, Math.min(was.n, was.yes + (gave ? 1 : -1))), n: was.n }
    : { yes: was.yes * DECAY + (gave ? 1 : 0), n: was.n * DECAY + 1 };
  uhd = { ...uhd, [key]: { ...next, at: Date.now() } };
  write(UKEY, uhd);
}

/** From being asked to a stream that was checked: how long this server usually takes. Undefined when it never answered. */
export function usualAnswerMs(providerId: string): number | undefined {
  const { lookupMs, latencyMs } = getHealth(providerId);
  return lookupMs == null ? undefined : lookupMs + Math.min(latencyMs ?? 600, 2500);
}

/** Is `pick` from this very film or episode, rather than from another episode of the show? */
export const pickedForThis = (req: PlaybackRequest, pick: TitlePick) => picks[exactKey(req)] === pick;

export function lastPick(req: PlaybackRequest): TitlePick | undefined {
  const now = Date.now();
  for (const key of [exactKey(req), titleKey(req)]) {
    const pick = picks[key];
    if (!pick) continue;
    if (now - pick.at > PICK_TTL_MS || badUrl(pick.url) || isCircuitOpen(pick.providerId)) continue;
    return pick;
  }
  return undefined;
}

/** The server the viewer chose by hand for this show, even while it rests: it is always worth asking. */
export function chosenServer(req: PlaybackRequest): string | undefined {
  const pick = picks[titleKey(req)];
  return pick?.manual && Date.now() - pick.at < PICK_TTL_MS ? pick.providerId : undefined;
}

/** Old evidence counts for less: a provider unheard from for this long weighs half as much. */
export const EVIDENCE_HALF_LIFE_MS = 3 * 86400_000;

/**
 * How much a record last updated at `last` still counts (1 → 0 over days). Counts only decayed
 * when the provider was checked again, so one that failed a lot and then stopped being tried
 * (ranked last, never reached) kept its bad score forever and never got a fair second chance.
 */
export function evidenceWeight(last: number | undefined, now = Date.now()) {
  if (!last) return 1;
  const age = now - last;
  return age <= 0 ? 1 : Math.pow(0.5, age / EVIDENCE_HALF_LIFE_MS);
}

/** 0..1, Laplace-smoothed so a new provider starts at 0.5 instead of 0 or 1; drifts back to 0.5 when idle. */
export function reliability(providerId: string) {
  const h = getHealth(providerId);
  const w = evidenceWeight(Math.max(h.lastOk ?? 0, h.lastFail ?? 0) || undefined);
  return (h.ok * w + 1) / ((h.ok + h.fail) * w + 2);
}

/** Decaying failure factor in [0, 1] across the 10-minute recent-failure window. */
export function recentFailureFactor(providerId: string, now = Date.now()): number {
  const h = getHealth(providerId);
  if (!h.lastFail) return 0;
  if (h.lastOk && h.lastOk >= h.lastFail) return 0;
  const age = now - h.lastFail;
  if (age < 0) return 1;
  if (age >= RECENT_FAIL_MS) return 0;
  return 1 - age / RECENT_FAIL_MS;
}

/** Failed in the last 10 minutes? Then it's probably still down. */
export function recentlyFailed(providerId: string) {
  return recentFailureFactor(providerId) > 0;
}

/**
 * Composite server health score combining base priority, Laplace reliability,
 * EWMA latency, decaying recent failure penalty, circuit-breaker state, and
 * a clean half-open trial bonus once cooldown expires.
 */
export function serverHealthScore(providerId: string, basePriority = 0): number {
  const h = getHealth(providerId);
  const rel = (reliability(providerId) - 0.5) * 16;
  const lat = h.latencyMs ?? h.latency;
  const hasTiming = lat != null || h.lookupMs != null;
  const rtt = (lat ?? 1500) + (h.lookupMs ?? 0);
  const speed = hasTiming ? Math.max(-8, 12 - rtt / 400) : 0;
  const recentFail = -12 * recentFailureFactor(providerId);
  const circuitPenalty = isCircuitOpen(providerId) ? -45 : 0;
  const halfOpenBonus = isCircuitHalfOpen(providerId) ? 6 : 0;
  return basePriority + rel + speed + recentFail + circuitPenalty + halfOpenBonus;
}

/**
 * How long to wait for a provider's search: generous for new ones and right after a failure
 * (so a slow-but-healthy provider can recover), tighter for ones we know are quick.
 */
export function lookupTimeout(providerId: string, base: number) {
  const h = getHealth(providerId);
  if (h.lookupMs == null || recentlyFailed(providerId)) return base;
  // Never far below the provider's own budget: multi-step extractors vary a lot run to run, and
  // cutting one off costs a server that was about to answer.
  const floor = Math.min(base, Math.max(base * 0.8, 10_000));
  return Math.round(Math.max(floor, Math.min(base, h.lookupMs * 3 + 2000)));
}

/** Reset persisted health/picks/badUrls for one provider, or clear all when omitted. */
export function resetHealth(providerId?: string): void {
  if (providerId) {
    if (providerId in health) {
      const { [providerId]: _, ...rest } = health;
      health = rest;
      write(HKEY, health);
    }
    let picksChanged = false;
    const nextPicks: Record<string, TitlePick> = {};
    for (const [k, pick] of Object.entries(picks)) {
      if (pick.providerId === providerId) picksChanged = true;
      else nextPicks[k] = pick;
    }
    if (picksChanged) {
      picks = nextPicks;
      write(PKEY, picks);
    }
    const others = <T,>(all: Record<string, T>) => Object.fromEntries(Object.entries(all).filter(([k]) => !k.startsWith(`${providerId}|`)));
    sizes = others(sizes);
    write(SKEY, sizes);
    uhd = others(uhd);
    write(UKEY, uhd);
    return;
  }
  health = {};
  picks = {};
  badUrls = {};
  sizes = {};
  uhd = {};
  write(UKEY, uhd);
  write(SKEY, sizes);
  write(HKEY, health);
  write(PKEY, picks);
  write(BKEY, badUrls);
}

export const healthSnapshot = () => ({ ...health });
