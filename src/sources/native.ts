import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";

/**
 * Bridge to the Rust media layer (src-tauri/src/stream.rs, shield.rs):
 * - httpFetch: fetch any page/API without CORS and with any Referer;
 * - proxyUrl: play a stream through the header-adding proxy;
 * - sniff: load an embed off-screen and capture the stream it plays.
 * Outside the desktop app (plain `vite` in a browser) none of this exists, and the source
 * layer falls back to embeds.
 */

export const native = isTauri();

export const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

export interface StreamHeaders {
  referer?: string;
  origin?: string;
  ua?: string;
}

export interface Sniffed {
  url: string;
  kind: "hls" | "dash" | "mp4";
  headers: StreamHeaders;
  subtitles: string[];
  /** HLS: playlist fetched and checked in Rust right after capture (null when not checked). */
  verified: boolean | null;
  quality: number | null;
}

/** Chunked: spreading a long string's bytes into one call overflows the argument stack (RangeError). */
const binary = (bytes: Uint8Array) => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return bin;
};
const b64 = (s: string) => btoa(binary(new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function unb64(s: string): string | null {
  try {
    const pad = s.replace(/-/g, "+").replace(/_/g, "/");
    const padded = pad + "=".repeat((4 - (pad.length % 4)) % 4);
    const bin = atob(padded);
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

/** WebView2 exposes custom schemes as http://<scheme>.localhost; other platforms as <scheme>://localhost. */
const PROXY_BASE = navigator.userAgent.includes("Windows") ? "http://abxs.localhost" : "abxs://localhost";

function safeOrigin(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.origin && u.origin !== "null" ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Ensure Referer, Origin, and User-Agent are consistently populated.
 * Many embed CDNs reject stream/segment requests missing either Referer or Origin.
 */
export function normalizeHeaders(headers: StreamHeaders = {}, fallbackPageUrl?: string): StreamHeaders {
  const fallbackOrigin = safeOrigin(fallbackPageUrl);
  const rawReferer = headers.referer?.trim() || (fallbackOrigin ? `${fallbackOrigin}/` : undefined);
  const refererOrigin = safeOrigin(rawReferer);
  const referer = rawReferer && refererOrigin ? rawReferer : fallbackOrigin ? `${fallbackOrigin}/` : undefined;
  const origin = safeOrigin(headers.origin?.trim()) ?? refererOrigin ?? fallbackOrigin;
  const ua = headers.ua?.trim() || (referer || origin ? DEFAULT_UA : undefined);
  return {
    ...(referer ? { referer } : {}),
    ...(origin ? { origin } : {}),
    ...(ua ? { ua } : {}),
  };
}

/**
 * Any form of the local stream proxy: the `abxs:` custom protocol, or the loopback streaming
 * gateway (`http://127.0.0.1:<port>/<token>/p?…`, see src-tauri/src/gateway.rs).
 */
export const PROXY_URL_RX = /^(?:https?:\/\/abxs\.localhost|abxs:\/\/localhost|http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32})\/p\?/i;

/** Extract the raw target URL and headers if `url` is wrapped in the local stream proxy. */
export function unwrapProxyUrl(url: string): { url: string; headers: StreamHeaders; proxied: boolean } {
  if (PROXY_URL_RX.test(url)) {
    try {
      const qs = new URL(url.replace(/^abxs:\/\//i, "http://")).searchParams;
      const rawU = qs.get("u");
      const rawH = qs.get("h");
      const target = rawU ? unb64(rawU) : null;
      const parsedH = rawH ? unb64(rawH) : null;
      const headers: StreamHeaders = parsedH ? JSON.parse(parsedH) : {};
      if (target) return { url: target, headers, proxied: true };
    } catch {
      /* fall through */
    }
  }
  return { url, headers: {}, proxied: false };
}

export function proxyUrl(url: string, headers: StreamHeaders = {}, fallbackPageUrl?: string) {
  const unwrapped = unwrapProxyUrl(url);
  const merged = normalizeHeaders({ ...unwrapped.headers, ...headers }, fallbackPageUrl);
  const h = Object.fromEntries(Object.entries(merged).filter(([, v]) => v));
  return `${PROXY_BASE}/p?u=${b64(unwrapped.url)}&h=${b64(JSON.stringify(h))}`;
}

const LOOPBACK_HOST_RX = /^(?:localhost|.*\.localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/**
 * The URL for a stream or subtitle file an addon handed over as a plain link. The player loads
 * media with crossOrigin="anonymous", so a host that sends no CORS headers only plays through the
 * local proxy, whether or not the addon asked for special headers. A server on this PC stays as it
 * is: the proxy refuses loopback targets.
 */
export function addonStreamUrl(url: string, headers: StreamHeaders = {}): string {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || LOOPBACK_HOST_RX.test(u.hostname)) return url;
  } catch {
    return url;
  }
  const custom = Object.values(headers).some(Boolean);
  return native || custom ? proxyUrl(url, headers) : url;
}

/* --------------------------------------------------------- streaming gateway */

const ABXS_PREFIX_RX = /^(?:https?:\/\/abxs\.localhost|abxs:\/\/localhost)(?=\/p\?)/i;
let gatewayBase: string | null = null;
let gatewayInit: Promise<void> | null = null;
let gatewayRetry: number | undefined;
let gatewayInitFails = 0;

async function pingGateway(base: string, ms: number): Promise<boolean> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(`${base}/ping`, { signal: ctl.signal, cache: "no-store" });
    return r.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

function scheduleGatewayRetry(ms = 30_000) {
  window.clearTimeout(gatewayRetry);
  gatewayRetry = window.setTimeout(() => {
    gatewayInit = null;
    void initStreamGateway();
  }, ms);
}

/**
 * Find the loopback streaming gateway and check this webview can actually reach it (a policy
 * or firewall could block loopback); without it, playback stays on `abxs:`.
 */
export function initStreamGateway(): Promise<void> {
  if (!native) return Promise.resolve();
  gatewayInit ??= (async () => {
    try {
      const base = await invoke<string | null>("stream_gateway");
      if (typeof base !== "string" || !/^https?:\/\//i.test(base)) return;
      if (await pingGateway(base, 2000)) {
        gatewayBase = base;
        gatewayInitFails = 0;
        return;
      }
    } catch {
      /* fall through */
    }
    gatewayBase = null;
    // Not listening yet at boot, or loopback is blocked: retry a few times, not forever.
    if (++gatewayInitFails <= 5) scheduleGatewayRetry();
  })();
  return gatewayInit;
}

/**
 * Status 0 on a gateway URL: turn the gateway off only if it really stopped answering,
 * then retry in 30 s (never for the whole launch).
 */
export async function reportGatewayFailure(): Promise<boolean> {
  const base = gatewayBase;
  if (!base) return false;
  if (await pingGateway(base, 1000)) return false; // the upstream failed, not the gateway
  if (gatewayBase !== base) return false;
  gatewayBase = null;
  gatewayInitFails = 0;
  scheduleGatewayRetry();
  return true;
}

export const streamGatewayActive = () => gatewayBase != null;

/**
 * The URL to hand the media element / hls.js / shaka. Candidates keep their canonical `abxs:`
 * URL (keys, health memory and caches depend on it); only the player's actual load goes through
 * the gateway, which streams bodies instead of buffering each one whole.
 */
export function playbackUrl(url: string): string {
  if (!gatewayBase) return url;
  return url.replace(ABXS_PREFIX_RX, gatewayBase);
}

/**
 * URL for playing a local file from disk. Prefers the async loopback HTTP gateway (`/local?p=...`)
 * which streams byte ranges directly from `tokio::fs::File` with zero 1 MB Tauri asset protocol cap,
 * zero per-chunk MIME sniff, and zero asset-scope cold-boot 403 race. Falls back to `convertFileSrc`
 * whenever the gateway isn't active.
 */
export function localFileUrl(localPath: string): string {
  if (gatewayBase && localPath) {
    return `${gatewayBase}/local?p=${encodeURIComponent(localPath)}`;
  }
  return convertFileSrc(localPath);
}

if (native) void initStreamGateway();

const EXP_PARAM_NAMES = new Set(["exp", "expires", "e", "token_exp", "validto", "endtime", "etime", "until"]);

function parseEpochMs(raw: string): number | null {
  if (!/^\d{10,13}$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const ms = raw.length === 10 ? n * 1000 : raw.length === 13 ? n : null;
  if (ms == null) return null;
  // Plausible token window: 2020-01-01 to 2100-01-01
  return ms >= 1_577_836_800_000 && ms <= 4_102_444_800_000 ? ms : null;
}

/**
 * Inspect a stream URL (unwrapping the local proxy if present) for embedded expiration
 * timestamps in query parameters or path segments. Returns true when the token is already expired.
 */
export function isUrlTokenExpired(url: string, now = Date.now()): boolean {
  const { url: target } = unwrapProxyUrl(url);
  try {
    const u = new URL(target);
    for (const [k, v] of u.searchParams.entries()) {
      if (EXP_PARAM_NAMES.has(k.toLowerCase())) {
        const expMs = parseEpochMs(v.trim());
        if (expMs != null && expMs <= now + 5_000) return true;
      }
    }
    const pathMatch = u.pathname.match(/(?:\/|[=;])(?:exp|expires|validto)[=/](\d{10,13})(?:\/|[;&]|$)/i);
    if (pathMatch) {
      const expMs = parseEpochMs(pathMatch[1]);
      if (expMs != null && expMs <= now + 5_000) return true;
    }
  } catch {
    return false;
  }
  return false;
}

export interface FetchResult {
  status: number;
  url: string;
  body: string;
}

export interface FetchBytesResult {
  status: number;
  url: string;
  bytes: ArrayBuffer;
}

function decodeBase64Bytes(b64Data: string): ArrayBuffer {
  const bin = atob(b64Data);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out.buffer;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason !== undefined ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
}

export function httpFetch(url: string, headers?: Record<string, string>, init?: { method?: string; body?: string }): Promise<FetchResult> {
  if (!native) return fetch(url, { headers, method: init?.method, body: init?.body }).then(async (r) => ({ status: r.status, url: r.url, body: await r.text() }));
  return invoke<FetchResult>("http_fetch", { url, headers, method: init?.method, body: init?.body });
}

export async function httpFetchBytes(
  url: string,
  headers?: Record<string, string>,
  opts?: { signal?: AbortSignal; method?: string; bodyBytes?: Uint8Array },
): Promise<FetchBytesResult> {
  const signal = opts?.signal;
  if (signal?.aborted) throw abortReason(signal);
  const method = opts?.method;
  const bodyBytes = opts?.bodyBytes;
  if (!isTauri()) {
    const body = bodyBytes ? (() => { const copy = new Uint8Array(bodyBytes.byteLength); copy.set(bodyBytes); return copy.buffer; })() : undefined;
    const r = await fetch(url, { headers, signal, method, body });
    return { status: r.status, url: r.url || url, bytes: await r.arrayBuffer() };
  }
  const call = invoke<{ status: number; url: string; bodyB64: string }>("http_fetch_bytes", {
    url,
    headers,
    ...(method ? { method } : {}),
    ...(bodyBytes ? { bodyB64: btoa(binary(bodyBytes)) } : {}),
  });
  const res = signal
    ? await new Promise<{ status: number; url: string; bodyB64: string }>((resolve, reject) => {
        const onAbort = () => reject(abortReason(signal));
        signal.addEventListener("abort", onAbort, { once: true });
        call.then(
          (v) => {
            signal.removeEventListener("abort", onAbort);
            if (signal.aborted) reject(abortReason(signal));
            else resolve(v);
          },
          (e) => {
            signal.removeEventListener("abort", onAbort);
            reject(signal.aborted ? abortReason(signal) : e);
          },
        );
      })
    : await call;
  if (signal?.aborted) throw abortReason(signal);
  return {
    status: res.status,
    url: res.url,
    bytes: decodeBase64Bytes(res.bodyB64),
  };
}

let nextSniffId = 0;

export function sniff(url: string, timeoutMs = 14_000, signal?: AbortSignal): Promise<Sniffed | null> {
  if (!native || signal?.aborted) return Promise.resolve(null);
  const cancelId = `sniff-req-${++nextSniffId}`;
  const call = invoke<Sniffed | null>("sniff_media", { url, timeoutMs, cancelId });
  if (!signal) return call;
  return new Promise<Sniffed | null>((resolve, reject) => {
    const onAbort = () => {
      invoke("cancel_sniff", { cancelId }).catch(() => {});
      resolve(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    call.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(signal.aborted ? null : v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) resolve(null);
        else reject(e);
      },
    );
  });
}

export const shieldStats = () => (native ? invoke<number>("shield_stats") : Promise.resolve(0));
