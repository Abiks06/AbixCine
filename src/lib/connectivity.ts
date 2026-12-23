/**
 * Is the internet actually reachable from this machine?
 *
 * A stream that stops loading looks the same to the player whether the server died or the
 * viewer's Wi-Fi did. Blaming the server for the second case is expensive: the failure is
 * written into its health record, the URL that was playing is marked bad for a day, the show's
 * remembered server is forgotten, and every backup gets tried (and blamed) in turn, so the
 * viewer comes back online to a list of servers "cooling down". This module is the check that
 * runs before any of that.
 *
 * `navigator.onLine` alone is not enough: it only goes false when no network adapter is up and
 * stays true behind a router that has lost its uplink. So a failure is followed by a real probe:
 * opaque `no-cors` HEAD requests to two hosts the app already talks to (no new third parties).
 * An opaque response resolves whenever the host answered at all, whatever the status; the
 * request rejects only when nothing came back.
 */

/** Hosts AbixCine already depends on for metadata; any answer from either proves the uplink works. */
export const PROBE_URLS = ["https://api.themoviedb.org/3/configuration", "https://graphql.anilist.co/"] as const;
/** How long one probe waits before counting as "no answer". */
export const PROBE_TIMEOUT_MS = 4000;
/** A result this fresh is reused instead of probing again (several failures often land together). */
const CACHE_MS = 2500;
/** After a failed probe the device counts as offline for this long, unless something succeeds first. */
const KNOWN_OFFLINE_MS = 15_000;
/** Delays between re-checks while waiting for the connection to come back. */
export const RECONNECT_BACKOFF_MS = [2000, 3000, 5000, 8000, 10_000] as const;

type Fetcher = (url: string, init: RequestInit) => Promise<unknown>;

let fetcher: Fetcher = (url, init) => fetch(url, init);
let last: { ok: boolean; at: number } | null = null;
let inflight: Promise<boolean> | null = null;
const listeners = new Set<(reachable: boolean) => void>();

/** Swap the network call (tests only). Pass nothing to restore the real `fetch`. */
export function __setConnectivityFetcher(f?: Fetcher) {
  fetcher = f ?? ((url, init) => fetch(url, init));
  last = null;
  inflight = null;
}

/** The OS says no network adapter is connected. Cheap and certain when true; meaningless when false. */
export const browserSaysOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;

function note(ok: boolean) {
  const changed = !last || last.ok !== ok;
  last = { ok, at: Date.now() };
  if (changed) for (const fn of listeners) fn(ok);
}

/** Something just worked over the network: the connection is up, whatever the last probe said. */
export function noteReachable() {
  if (last && !last.ok) note(true);
}

/**
 * True while failures should not be held against a server: the OS reports no network, or a
 * reachability probe failed recently and nothing has succeeded since.
 */
export function isKnownOffline(now = Date.now()): boolean {
  if (browserSaysOffline()) return true;
  return !!last && !last.ok && now - last.at < KNOWN_OFFLINE_MS;
}

/** Subscribe to reachability changes (true = back online). Returns the unsubscribe function. */
export function onReachabilityChange(fn: (reachable: boolean) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function probeOne(url: string): Promise<boolean> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS);
  return fetcher(url, {
    method: "HEAD",
    mode: "no-cors",
    cache: "no-store",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    signal: ctl.signal,
  })
    .then(() => true, () => false)
    .finally(() => clearTimeout(timer));
}

/** Resolves true as soon as one probe answers; false only once every probe has failed. */
function firstSuccess(probes: Promise<boolean>[]): Promise<boolean> {
  return new Promise((resolve) => {
    let pending = probes.length;
    if (!pending) return resolve(false);
    for (const p of probes) {
      void p.then((ok) => {
        if (ok) resolve(true);
        else if (--pending === 0) resolve(false);
      });
    }
  });
}

/**
 * Probe reachability. Concurrent callers share one probe, and a result younger than a few
 * seconds is reused unless `fresh` is set; `okForMs` accepts an older "yes". Never rejects.
 */
export function checkReachable(opts: { fresh?: boolean; okForMs?: number } = {}): Promise<boolean> {
  if (browserSaysOffline()) {
    note(false);
    return Promise.resolve(false);
  }
  if (inflight) return inflight;
  if (!opts.fresh && last && Date.now() - last.at < (last.ok ? Math.max(CACHE_MS, opts.okForMs ?? 0) : CACHE_MS)) return Promise.resolve(last.ok);
  inflight = firstSuccess(PROBE_URLS.map(probeOne)).then((ok) => {
    note(ok);
    return ok;
  });
  void inflight.finally(() => {
    inflight = null;
  });
  return inflight;
}

/**
 * Wait until the internet is reachable again. Re-checks on the OS `online` event and on a
 * backoff timer (the event alone never fires when the router, not the adapter, lost the uplink).
 * Resolves true when back online, false if `signal` aborts first.
 */
export function waitForReachable(signal: AbortSignal, backoff: readonly number[] = RECONNECT_BACKOFF_MS): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const hasWindow = typeof window !== "undefined";
    const finish = (v: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (hasWindow) window.removeEventListener("online", tryNow);
      signal.removeEventListener("abort", onAbort);
      resolve(v);
    };
    const schedule = () => {
      if (done) return;
      clearTimeout(timer);
      timer = setTimeout(tryNow, backoff[Math.min(attempt++, backoff.length - 1)]);
    };
    function tryNow() {
      if (done) return;
      clearTimeout(timer);
      void checkReachable({ fresh: true }).then((ok) => (ok ? finish(true) : schedule()));
    }
    const onAbort = () => finish(false);
    signal.addEventListener("abort", onAbort);
    if (hasWindow) window.addEventListener("online", tryNow);
    schedule();
  });
}
