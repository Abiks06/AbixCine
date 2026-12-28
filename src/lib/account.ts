import { useSyncExternalStore } from "react";

/**
 * Accounts + sync against the AbixCine API (server/ in this repo, hosted on Render).
 * Tokens live in localStorage; the access token is short-lived and refreshed transparently.
 */
export interface User {
  id: string;
  email: string;
  name: string;
  avatarHue: number;
  createdAt: string;
}

interface AuthState {
  user: User | null;
  accessToken: string | null;
  refreshToken: string | null;
  /** Server can proxy TMDB, so users don't need their own key. */
  tmdbProxy: boolean;
  online: boolean;
  /** Using the app without an account: everything stays on this PC, nothing syncs. */
  guest?: boolean;
  /**
   * The account whose progress, list and unsent changes are on this PC. Outlives a sign-in that
   * expired, so they wait for that account and never go up to another one.
   */
  owner?: string;
  /** Their address: the same person signing up again (a server that lost its data) gets a new id. */
  ownerEmail?: string;
}

const KEY = "abx.auth.v1";
const API_KEY = "abx.api";
export const DEFAULT_API = import.meta.env.VITE_API_URL ?? "https://abixcine-api.onrender.com";

export const getApiBase = () => {
  try {
    return (localStorage.getItem(API_KEY) || DEFAULT_API).replace(/\/$/, "");
  } catch {
    return DEFAULT_API;
  }
};
/** Passwords and tokens go to this address, so it must be https (plain http only for a server on this PC). */
export function validApiBase(url: string) {
  try {
    const u = new URL(url.trim());
    return u.protocol === "https:" || (u.protocol === "http:" && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname));
  } catch {
    return false;
  }
}
export const setApiBase = (url: string) => {
  if (!validApiBase(url)) return false;
  try {
    localStorage.setItem(API_KEY, url.trim());
  } catch {
    /* ignore */
  }
  return true;
};

const listeners = new Set<() => void>();
let state: AuthState = load();

function load(): AuthState {
  // Dev-only design preview (vite dev server with ?preview): an in-memory guest, never saved
  // and never sent anywhere. Production builds strip this branch.
  if (import.meta.env.DEV && typeof location !== "undefined" && location.search.includes("preview")) {
    return { user: { id: "preview", email: "preview@localhost", name: "Preview", avatarHue: 262, createdAt: "" }, accessToken: null, refreshToken: null, tmdbProxy: false, online: false };
  }
  try {
    const raw = localStorage.getItem(KEY);
    // `online` is a live reading, not a setting: a timeout once saved "offline" for good.
    if (raw) {
      const saved = JSON.parse(raw) as AuthState;
      return { ...saved, tmdbProxy: saved.tmdbProxy ?? false, online: true, owner: saved.owner ?? saved.user?.id, ownerEmail: saved.ownerEmail ?? saved.user?.email };
    }
  } catch {
    /* ignore */
  }
  return { user: null, accessToken: null, refreshToken: null, tmdbProxy: false, online: true };
}

function persisted(): Partial<AuthState> | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Partial<AuthState>) : null;
  } catch {
    return null;
  }
}

function set(patch: Partial<AuthState>) {
  state = { ...state, ...patch };
  try {
    if (state.user?.id !== "preview") {
      const { online: _online, ...keep } = state;
      localStorage.setItem(KEY, JSON.stringify(keep));
    }
  } catch {
    /* ignore */
  }
  listeners.forEach((l) => l());
}

// Another window signed in, signed out or rotated the tokens: adopt its state, so this one
// never presents a refresh token that has already been spent.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY || state.user?.id === "preview") return;
    adopt(persisted());
  });
}

/** Take over what another window saved. Data held here for a different account than that one's goes. */
function adopt(next: Partial<AuthState> | null) {
  const owner = next?.owner ?? next?.user?.id;
  const stale = !!state.owner && state.owner !== owner;
  state = { ...state, user: next?.user ?? null, accessToken: next?.accessToken ?? null, refreshToken: next?.refreshToken ?? null, guest: next?.guest, owner, ownerEmail: next?.ownerEmail ?? next?.user?.email };
  if (stale) {
    syncCache = null;
    // What is stored by now is the other account's queue; ours was only still in memory.
    outboxMem = null;
    syncHooks.forEach((h) => h.clear?.());
  }
  listeners.forEach((l) => l());
}

export const getAuth = () => state;
export function useAuth() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
  );
}

export class ApiError extends Error {
  constructor(public status: number, public code: string) {
    super(code);
  }
}

const MESSAGES: Record<string, string> = {
  invalid_email: "That email doesn't look right.",
  weak_password: "Use at least 8 characters.",
  email_taken: "An account with that email already exists.",
  bad_credentials: "Wrong email or password.",
  password_too_long: "Use 128 characters or fewer.",
  bad_server: "The server address must start with https://",
  waking: "The AbixCine server is waking up. This takes up to a minute on free hosting.",
  network: "Can't reach the AbixCine server. Check the server address or your connection.",
  timeout: "The AbixCine server took too long to answer. Try again in a moment.",
  rate_limited: "Too many attempts. Wait a few minutes and try again.",
  http_429: "Too many attempts. Wait a few minutes and try again.",
  invalid_refresh: "Your session expired. Sign in again.",
  unauthorized: "Your session expired. Sign in again.",
  watchlist_full: "My List is full. Remove a few titles to add more.",
  bad_request: "The server didn't accept that. Update AbixCine and try again.",
  not_found: "That account no longer exists.",
  server_error: "The AbixCine server hit a problem. Try again in a moment.",
};
export const errorMessage = (e: unknown) =>
  e instanceof ApiError ? MESSAGES[e.code] ?? `Something went wrong (${e.code}).` : MESSAGES.network;

/** Render's free tier answers 502/503 (or hangs) while the instance boots after sleeping. */
export const isWaking = (e: unknown) => e instanceof ApiError && (e.code === "waking" || e.code === "timeout");

async function raw(path: string, init: RequestInit = {}, token?: string | null, timeoutMs = 15_000) {
  const callerSignal = init.signal;
  if (callerSignal?.aborted) {
    throw new ApiError(0, "aborted");
  }
  let res: Response;
  let timedOut = false;
  const ctl = new AbortController();
  const onCallerAbort = () => ctl.abort();
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  const t = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  try {
    res = await fetch(getApiBase() + path, {
      ...init,
      signal: ctl.signal,
      headers: {
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...init.headers,
      },
    });
  } catch {
    if (callerSignal?.aborted) {
      throw new ApiError(0, "aborted");
    }
    if (state.online) set({ online: false });
    throw new ApiError(0, timedOut ? "timeout" : "network");
  } finally {
    clearTimeout(t);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
  if (!state.online) set({ online: true });
  if (res.status === 502 || res.status === 503 || res.status === 504) throw new ApiError(res.status, "waking");
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body.error ?? `http_${res.status}`);
  }
  return res.json();
}

/** Take the tokens another window has already rotated to, if they are newer than ours. */
function adoptStored(): boolean {
  const stored = persisted();
  if (!stored?.refreshToken || !stored.user || stored.refreshToken === state.refreshToken) return false;
  adopt(stored);
  return true;
}

/** Runs `fn` while holding a lock shared by every AbixCine window (falls through where locks don't exist). */
function withAuthLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  return locks?.request ? (locks.request("abx.auth.refresh", fn) as Promise<T>) : fn();
}

/** Sent with every attempt to renew one token: it shows the server that a repeat comes from the same device. */
let attempt = { token: "", id: "" };
function retryIdFor(token: string) {
  if (attempt.token !== token) attempt = { token, id: crypto.randomUUID() };
  return attempt.id;
}

let refreshing: Promise<boolean> | null = null;
/**
 * Refresh tokens are single-use. Two windows refreshing at once used to mean the slower one
 * presented a spent token, got a 401, and signed the user out everywhere. Now only one window
 * refreshes at a time, the others pick up its result, and a 401 only signs out if nobody else
 * has rotated the token in the meantime.
 */
async function refresh(failedToken?: string | null): Promise<boolean> {
  if (!state.refreshToken) return false;
  refreshing ??= withAuthLock(async () => {
    // Someone else refreshed while we waited for the lock (or before we noticed the 401).
    if (adoptStored()) return true;
    if (failedToken && state.accessToken && state.accessToken !== failedToken) return true;
    const sent = state.refreshToken;
    if (!sent) return false;
    try {
      const ask = () => raw("/auth/refresh", { method: "POST", body: JSON.stringify({ refreshToken: sent, retryId: retryIdFor(sent) }) });
      // The server may have spent the token and only its answer got lost. It honours the same token
      // again for a short while, so ask once more right away rather than at the next request.
      const r = await ask().catch((e) => {
        if (e instanceof ApiError && e.status === 0) return ask();
        throw e;
      });
      if (state.refreshToken !== sent) {
        // Another window renewed it meanwhile: that token stands, and signing this one out would end both.
        if (state.user?.id === r.user.id) return true;
        // Signed out (or in as someone else) while this was on its way: it must not undo that.
        raw("/auth/logout", { method: "POST", body: JSON.stringify({ refreshToken: r.refreshToken }) }).catch(() => {});
        return false;
      }
      set({ user: r.user, accessToken: r.accessToken, refreshToken: r.refreshToken });
      return true;
    } catch (e) {
      // Only sign out when the server rejects the token, not when we're offline.
      if (e instanceof ApiError && e.status === 401) {
        if (adoptStored()) return true;
        if (state.refreshToken === sent) {
          set({ user: null, accessToken: null, refreshToken: null });
          syncCache = null;
        }
      }
      return false;
    }
  }).finally(() => (refreshing = null));
  return refreshing;
}

/** Authenticated request with one transparent refresh on 401. */
export async function api<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const used = state.accessToken;
  const who = state.user?.id;
  try {
    return await raw(path, init, used);
  } catch (e) {
    // Never repeated as somebody else, should another account have signed in meanwhile.
    if (e instanceof ApiError && e.status === 401 && (await refresh(used)) && state.user?.id === who) return raw(path, init, state.accessToken);
    throw e;
  }
}

async function finishAuth(r: { user: User; accessToken: string; refreshToken: string }) {
  // Another account's sign-in expired here and its data is still around: it isn't this one's to upload.
  if (state.owner && state.owner !== r.user.id) {
    const same = !!state.ownerEmail && state.ownerEmail.trim().toLowerCase() === r.user.email.trim().toLowerCase();
    // Same address, new id: the server started afresh, and this PC may hold the only copy.
    if (same) writeOutbox(Object.fromEntries(Object.entries(readOutbox()).map(([path, p]) => [path, { ...p, by: r.user.id }])));
    else clearLocal();
  }
  set({ user: r.user, accessToken: r.accessToken, refreshToken: r.refreshToken, guest: false, owner: r.user.id, ownerEmail: r.user.email });
  try {
    localStorage.setItem("abx.hadAccount", "1");
  } catch {
    /* ignore */
  }
  syncCache = null;
  await checkServer();
  // Anything saved while signed out (or as a guest) goes up before the server's copy comes down.
  await flushOutbox();
  syncHooks.forEach((h) => h.pull?.());
}

export async function signUp(name: string, email: string, password: string) {
  await finishAuth(await raw("/auth/signup", { method: "POST", body: JSON.stringify({ name, email, password }) }));
}

export async function signIn(email: string, password: string) {
  await finishAuth(await raw("/auth/login", { method: "POST", body: JSON.stringify({ email, password }) }));
}

/** Use AbixCine without an account. Local folders and Jellyfin work; progress stays on this PC. */
export function continueAsGuest() {
  set({ guest: true });
}

/** Guest → sign-in screen, keeping everything saved on this PC (it merges up on sign-in). */
export function leaveGuest() {
  set({ guest: false });
}

export const hadAccount = () => {
  try {
    return localStorage.getItem("abx.hadAccount") === "1";
  } catch {
    return false;
  }
};

/**
 * Poll /health until the server answers (free Render instances take up to ~60s to boot).
 * `onTick` gets elapsed seconds so the UI can show progress. Resolves false after `maxMs`.
 */
export async function wakeServer(onTick?: (secs: number) => void, maxMs = 90_000, signal?: AbortSignal) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs && !signal?.aborted) {
    onTick?.(Math.round((Date.now() - t0) / 1000));
    if (await checkServer(signal)) return !signal?.aborted;
    if (signal?.aborted) return false;
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, 3000);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  return false;
}

/** Drop everything on this PC that belongs to an account. */
function clearLocal() {
  // The next account to sign in on this PC must never be handed this one's /sync answer.
  syncCache = null;
  clearOutbox();
  syncHooks.forEach((h) => h.clear?.());
}

/** How long signing out waits for the last changes to go up before saying they didn't. */
const SIGN_OUT_WAIT_MS = 6000;

/** Changes made here that the server hasn't got yet. */
export const unsentCount = () => Object.keys(readOutbox()).length;

/**
 * Sign out and clear this account's data off the PC, once its last changes have reached the server.
 * Resolves false, with everything still here, when they can't be sent; `discard` signs out regardless.
 */
export async function signOut(opts: { discard?: boolean } = {}): Promise<boolean> {
  const owner = state.owner;
  if (!opts.discard) {
    syncHooks.forEach((h) => h.flush?.());
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([flushOutbox(), new Promise<void>((r) => (timer = setTimeout(r, SIGN_OUT_WAIT_MS)))]);
    clearTimeout(timer);
    // Another account took over in another window meanwhile: this one is signed out already.
    if (state.owner !== owner) return true;
    if (unsentCount()) return false;
  }
  // Read after the wait: sending may have renewed the sign-in.
  const rt = state.refreshToken;
  set({ user: null, accessToken: null, refreshToken: null, guest: false, owner: undefined, ownerEmail: undefined });
  clearLocal();
  if (rt) raw("/auth/logout", { method: "POST", body: JSON.stringify({ refreshToken: rt }) }).catch(() => {});
  return true;
}

export async function updateProfile(patch: { name?: string; avatarHue?: number }) {
  const r = await api("/me", { method: "PATCH", body: JSON.stringify(patch) });
  set({ user: r.user });
}

export async function checkServer(signal?: AbortSignal) {
  if (signal?.aborted) return false;
  try {
    const h = await raw("/health", { signal }, null, 10_000);
    set({ tmdbProxy: !!h.tmdbProxy });
    return true;
  } catch {
    return false;
  }
}

/**
 * The hosted server sleeps when nobody has used it for a while and takes up to a minute to wake.
 * A request that fails that way (timeout, network, or the host's 502–504 while it boots) is worth
 * retrying once the server answers again, not reporting as an empty catalog.
 */
export const isWakingError = (e: unknown) =>
  e instanceof ApiError && e.code !== "aborted" && (e.status === 0 || (e.status >= 502 && e.status <= 504));

let waking: Promise<boolean> | null = null;
/**
 * Resolves true once the server answers /health, false if it hasn't within `maxMs` (or the PC is
 * offline). Every caller waiting at the same moment shares one ping loop, so a page of nine
 * shelves sends one probe at a time instead of nine retries each.
 */
export function whenServerAwake(maxMs = 90_000): Promise<boolean> {
  if (waking) return waking;
  const until = Date.now() + maxMs;
  waking = (async () => {
    let delay = 1500;
    while (Date.now() < until) {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
      if (await checkServer()) return true;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 1.6, 8000);
    }
    return false;
  })().finally(() => {
    waking = null;
  });
  return waking;
}

/** Stores register here to pull server state on sign-in and clear on sign-out. */
interface SyncHook {
  pull?: () => void;
  clear?: () => void;
  /** Hand over anything held back for later, before a sign-out. */
  flush?: () => void;
}
const syncHooks: SyncHook[] = [];
export const registerSync = (h: SyncHook) => syncHooks.push(h);

let syncCache: Promise<any> | null = null;
/** One /sync request shared by all stores that pull at the same moment. */
export function fetchSync() {
  if (!syncCache) {
    const who = state.user?.id;
    const p = api("/sync").then(
      (res) => {
        // Shared only by stores pulling in the same tick; never held past the answer.
        if (syncCache === p) syncCache = null;
        // Signed out, or someone else signed in, while it was on its way: not theirs to have.
        if (state.user?.id !== who) throw new ApiError(0, "aborted");
        return res;
      },
      (err) => {
        if (syncCache === p) syncCache = null;
        throw err;
      },
    );
    syncCache = p;
  }
  return syncCache;
}

// ---------- outbox ----------
// Writes that fail (offline, server asleep) wait here and are replayed before the next pull,
// so a watchlist removal made offline isn't undone by the server's older copy.
const OUTBOX = "abx.outbox.v1";
/** `by`: the account that made the change, the only one it may be sent as. */
type Pending = { method: "PUT" | "DELETE"; body?: unknown; at: number; by?: string };
const ownWrites = (o: Record<string, Pending>) => Object.fromEntries(Object.entries(o).filter(([, p]) => !p?.by || !state.owner || p.by === state.owner));
/** Held in memory too, so a full disk doesn't silently drop writes for the rest of the session. */
let outboxMem: Record<string, Pending> | null = null;
const readOutbox = (): Record<string, Pending> => {
  if (outboxMem) return ownWrites(outboxMem);
  try {
    const parsed = JSON.parse(localStorage.getItem(OUTBOX) || "{}");
    outboxMem = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    outboxMem = {};
  }
  return ownWrites(outboxMem ?? {});
};
const writeOutbox = (o: Record<string, Pending>) => {
  outboxMem = o;
  try {
    localStorage.setItem(OUTBOX, JSON.stringify(o));
  } catch {
    /* storage full or blocked: the in-memory copy still replays this session */
  }
};
function clearOutbox() {
  writeOutbox({});
}
/** Worth sending again later. That includes a sign-in that expired (401) and being told to slow down (429). */
const retryStatus = (status: number) => status === 0 || status >= 500 || status === 401 || status === 429;
const retryable = (e: unknown) => e instanceof ApiError && retryStatus(e.status);

/** Each queued write gets a strictly increasing stamp, so a newer write to a path is never mistaken for an older one. */
let lastStamp = 0;
const SETTINGS_PATH = "/settings";
/** Setting names changed here that the server hasn't got yet: its copy of them is out of date. */
export const unsentSettings = (): string[] => Object.keys((readOutbox()[SETTINGS_PATH]?.body as object | undefined) ?? {});

/** A removal made here that the server hasn't got yet: what it still lists under this path is gone. */
export const removalWaiting = (path: string) => readOutbox()[path]?.method === "DELETE";

let kickQueued = false;
/** Writes are waiting that no send has picked up yet. */
let dirty = false;

/**
 * Write to the server; if it can't be reached, keep the latest write per path and retry later.
 * Writes made in the same tick (a list import, every title's position when the app closes) go up
 * together in one request; a lone write is sent as before.
 */
export function push(path: string, method: "PUT" | "DELETE", body?: unknown) {
  pushAll([{ path, method, body }]);
}

/** Many writes at once: the queue is saved a single time, however long the list. */
export function pushAll(writes: { path: string; method: "PUT" | "DELETE"; body?: unknown }[]) {
  // Also after a sign-in expired: a removal made then would be undone by the next pull otherwise.
  const by = state.user?.id ?? state.owner;
  if (!by || !writes.length) return;
  const o = readOutbox();
  for (const { path, method, body } of writes) {
    lastStamp = Math.max(Date.now(), lastStamp + 1);
    // Settings go up as the few keys that changed, so a newer change adds to a waiting one. Every
    // other path carries its whole value and simply replaces it.
    const merged = path === SETTINGS_PATH && o[path] ? { ...(o[path].body as object), ...(body as object) } : body;
    o[path] = { method, body: merged, at: lastStamp, by };
  }
  writeOutbox(o);
  dirty = true;
  if (kickQueued) return;
  kickQueued = true;
  queueMicrotask(() => {
    kickQueued = false;
    void flushOutbox();
  });
}

const BATCH_MAX = 25;
/** An older server without /sync/batch: send one by one for the rest of the session. */
let batchUnsupported = false;

/** What goes up for a queued write. A removal says how long it waited, so it can't undo something newer. */
const bodyOf = (p: Pending) => (p.method === "DELETE" ? { agoMs: Math.max(0, Date.now() - p.at) } : p.body);

function settle(path: string, at: number) {
  const o = readOutbox();
  if (o[path]?.at === at) {
    delete o[path];
    writeOutbox(o);
  }
}

/** Send one write. False when the server couldn't be reached (the write stays queued). */
async function sendOne(path: string, p: Pending): Promise<boolean> {
  try {
    await api(path, { method: p.method, body: bodyOf(p) ? JSON.stringify(bodyOf(p)) : undefined });
  } catch (e) {
    if (retryable(e)) return false;
    // Refused for good (bad data, list full): retrying would never succeed.
  }
  settle(path, p.at);
  return true;
}

/** Send queued writes oldest first. True when sending stalled (offline): the rest stay queued, in order. */
async function sendQueued(entries: [string, Pending][]): Promise<boolean> {
  const who = state.user?.id;
  /** Signed out, or another account signed in, while this was sending: the rest isn't theirs to send. */
  const moved = () => state.user?.id !== who;
  const oneByOne = async (rest: [string, Pending][]) => {
    for (const [path, p] of rest) {
      if (moved()) return false;
      if (!(await sendOne(path, p))) return true;
    }
    return false;
  };
  if (entries.length === 1 || batchUnsupported) return oneByOne(entries);
  for (let i = 0; i < entries.length; i += BATCH_MAX) {
    if (moved()) return false;
    const chunk = entries.slice(i, i + BATCH_MAX);
    let res: { results?: { status?: number }[] } | undefined;
    try {
      res = await api("/sync/batch", {
        method: "POST",
        body: JSON.stringify({ ops: chunk.map(([path, p]) => ({ path, method: p.method, body: bodyOf(p) })) }),
      });
    } catch (e) {
      if (retryable(e)) return true;
      if (e instanceof ApiError && (e.status === 404 || e.status === 405)) batchUnsupported = true;
      // Not understood as a whole: fall back to one by one for what is left.
      return oneByOne(entries.slice(i));
    }
    const results = Array.isArray(res?.results) ? res.results : [];
    for (let j = 0; j < chunk.length; j++) {
      const st = results[j]?.status;
      // The server stopped here (its own error, or too busy): keep this write and everything after it.
      if (typeof st !== "number" || retryStatus(st)) return true;
      settle(chunk[j][0], chunk[j][1].at);
    }
  }
  return false;
}

let flushing: Promise<void> | null = null;
let stalled = false;
export function flushOutbox(): Promise<void> {
  if (!state.user) return Promise.resolve();
  dirty = true;
  flushing ??= (async () => {
    stalled = false;
    while (dirty && !stalled) {
      dirty = false;
      const entries = Object.entries(readOutbox()).sort((a, b) => a[1].at - b[1].at);
      if (!entries.length) break;
      stalled = await sendQueued(entries);
    }
  })().finally(() => {
    flushing = null;
    // A write queued just as the last send finished: pick it up now rather than at the next resync.
    if (dirty && !stalled) void flushOutbox();
  });
  return flushing;
}

let lastResync = 0;
/** A window left open for days catches up with other devices when it is looked at again. */
const RESYNC_AFTER_MS = 10 * 60_000;

/** Queued writes first, then the server's copy: pulling first would undo what was done offline. */
async function resync() {
  if (!state.user) return;
  lastResync = Date.now();
  await flushOutbox();
  syncHooks.forEach((h) => h.pull?.());
}

export async function bootAccount() {
  // Counted from the attempt: started with the server out of reach, the app asks again when it is
  // next looked at, rather than never.
  lastResync = Date.now();
  if (await checkServer()) return resync();
  // A sleeping free-tier server takes up to a minute to boot: keep knocking in the background and
  // sync once it answers, instead of skipping this session's sync after one 10 s timeout.
  if (state.user && (await wakeServer(undefined, 120_000))) await resync();
}

// Coming back online: replay queued writes, then catch up with other devices.
if (typeof window !== "undefined") window.addEventListener("online", () => void checkServer().then((up) => (up ? resync() : undefined)));
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || !lastResync || Date.now() - lastResync < RESYNC_AFTER_MS) return;
    // Counted from the attempt: a server that is down isn't asked at every glance.
    lastResync = Date.now();
    void checkServer().then((up) => (up ? resync() : undefined));
  });
}
