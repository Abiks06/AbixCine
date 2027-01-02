import { canDecodeHevc } from "../lib/hevcSupport";
import { invoke } from "@tauri-apps/api/core";
import type { PlaybackRequest } from "../lib/types";
import { normalizeVideoResolution } from "../lib/downloadRank";
import { getSettings } from "../lib/settings";
import { normalizeSubLang } from "../lib/subtitles";
import { animeDirectProvider } from "./anime-direct";
import { jellyfinProvider } from "./jellyfin";
import {
  badUrl,
  evidenceWeight,
  getHealth,
  isCircuitOpen,
  lastPick,
  pickedForThis,
  recentFailureFactor,
  recentlyFailed,
  reliability,
  serverHealthScore,
} from "./health";
import { downloadsProvider } from "./downloads";
import { bitrateShortfall, decodesHere, hlsVariants, isBelowWanted, mp4Quality, versionsToPlay } from "./hd";
import { kisskhProvider } from "./kisskh";
import { localProvider } from "./local";
import { DEFAULT_UA, httpFetch, isUrlTokenExpired, localFileUrl, native, normalizeHeaders, proxyUrl, sniff, unwrapProxyUrl } from "./native";
import { availableSources, embedProviders } from "./embeds";
import { DIRECT_EXTRACTORS } from "./extractors";
import { pluginProvidersSource } from "./pluginRunner";
import { stremioProvider } from "./stremio";
import { candKey, inferSniffedSubtitles, type HedgedProbeOptions, type ManifestValidation, type SourceProvider, type StreamCandidate, type VideoSource } from "./types";

/** All known providers. Register new ones here. */
export const PROVIDERS: SourceProvider[] = [
  downloadsProvider,
  localProvider,
  jellyfinProvider,
  animeDirectProvider,
  kisskhProvider,
  ...DIRECT_EXTRACTORS,
  stremioProvider,
  pluginProvidersSource,
  ...embedProviders,
];

/** Providers with their own entry in Settings → Servers (besides the embed list). */
export const DIRECT_SOURCES = [
  { id: "hianime", name: "HiAnime", note: "Anime · direct stream with sub/dub, subtitles and intro skip" },
  { id: "kisskh", name: "KissKH", note: "Asian dramas and films · subtitled" },
  { id: "vidlink-direct", name: "VidLink", note: "Movies, TV & anime · direct stream with subtitles" },
  { id: "vidrock", name: "Vidrock", note: "Movies & TV · direct stream" },
  { id: "zxcstreams", name: "ZXCStreams", note: "Movies & TV · direct stream" },
  { id: "vixsrc", name: "VixSrc", note: "Movies & TV · direct stream with subtitles" },
  { id: "castle", name: "Castle", note: "Movies & TV · direct encrypted HLS streams" },
  { id: "flixnest", name: "FlixNest", note: "Movies & TV · direct HTTP/MKV & HLS streams" },
  { id: "hexa-direct", name: "Hexa", note: "Movies & TV · direct HLS streams (via enc-dec.app)" },
  { id: "cinejoy", name: "Cinejoy", note: "Movies & TV · direct HLS/MKV streams with subtitles (via enc-dec.app)" },
  { id: "meowtv", name: "MeowTV", note: "Movies & TV · direct HLS stream with subtitles (via enc-dec.app)" },
  { id: "megaplay", name: "MegaPlay", note: "Anime · direct stream with sub/dub, subtitles and intro skip" },
  { id: "anizone", name: "AniZone", note: "Anime · direct stream with sub/dub and subtitles" },
  { id: "kickassanime", name: "KickAssAnime", note: "Anime · direct stream with sub/dub and subtitles" },
  { id: "anikoto", name: "Anikoto", note: "Anime · direct stream with sub/dub and subtitles" },
  { id: "onetouchtv", name: "OneTouchTV", note: "Asian dramas · direct stream with subtitles" },
  { id: "stremio", name: "Stremio Addons", note: "External addons · direct HTTP, Debrid & optional torrent streams" },
  { id: "plugins", name: "JS Plugins", note: "Sandboxed JS plugins · custom user-installed stream providers" },
];

export { availableSources, embedProviders };
export type { VideoSource, ManifestValidation, HedgedProbeOptions };

export {
  recordPlayback,
  isCircuitOpen,
  isCircuitHalfOpen,
  circuitRemainingMs,
  resetHealth,
  serverHealthScore,
  isStaleStreamUrl,
} from "./health";

export { candKey };

/** The stream behind the proxy: two servers that give the same address have one stream between them. */
export const streamOf = (c: StreamCandidate) => (c.kind === "embed" ? (c.pageUrl ?? c.url) : unwrapProxyUrl(c.url).url);

export const PROVIDER_TIMEOUT = 8000;
const PROBE_TIMEOUT = 6000;
/** Capturing a stream from an embed page: load, start, catch the playlist. Most succeed in 4–10 s. */
const SNIFF_TIMEOUT = 10_000;
/** If initial concurrent probes haven't yielded a winner after this delay, launch hedged backup probes. */
const HEDGE_DELAY_MS = 2500;

/**
 * Which servers have worked lately, per kind of title (movie / tv / anime). Servers are tried
 * in this learned order, so the ones that keep delivering are checked first and the race ends sooner.
 */
const WINS_KEY = "abx.serverWins.v1";
/** `last`: last success; `at`: last result of any kind (for fading old history). */
type Wins = Record<string, { ok: number; n: number; last?: number; at?: number }>;
let wins: Wins = (() => {
  try {
    return JSON.parse(localStorage.getItem(WINS_KEY) ?? "{}");
  } catch {
    return {};
  }
})();
export function recordWin(providerId: string, kind: string, ok: boolean) {
  const k = `${providerId}:${kind}`;
  const w = wins[k] ?? { ok: 0, n: 0 };
  // Decay old history so a server that recovers (or breaks) moves quickly.
  const now = Date.now();
  wins = { ...wins, [k]: { ok: w.ok * 0.85 + (ok ? 1 : 0), n: w.n * 0.85 + 1, last: ok ? now : w.last, at: now } };
  try {
    localStorage.setItem(WINS_KEY, JSON.stringify(wins));
  } catch {
    /* ignore */
  }
}
/** Base priority plus learned success and health circuit-breaker state for this kind of title. */
export function learnedRank(providerId: string, kind: string, base: number) {
  const healthBase = serverHealthScore(providerId, base);
  const w = wins[`${providerId}:${kind}`];
  if (!w) return healthBase;
  // A record nobody has added to for days fades back toward neutral, so a server that was bad
  // once and then never reached again (it ranked last) gets tried again eventually.
  const fade = evidenceWeight(w.at ?? w.last);
  const rate = (w.ok * fade + 1) / (w.n * fade + 2);
  const recent = w.last && Date.now() - w.last < 3 * 86400_000 && !recentlyFailed(providerId) && !isCircuitOpen(providerId) ? 3 : 0;
  return healthBase + rate * 12 - 6 + recent;
}

export function withTimeout<T>(p: Promise<T>, ms: number, ctl: AbortController): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      ctl.abort();
      reject(new Error("timeout"));
    }, ms);
    p.then((v) => (clearTimeout(t), resolve(v)), (e) => (clearTimeout(t), reject(e)));
  });
}

export function linkSignal(parent?: AbortSignal): { ctl: AbortController; cleanup: () => void } {
  const ctl = new AbortController();
  if (!parent) return { ctl, cleanup: () => {} };
  if (parent.aborted) {
    ctl.abort();
    return { ctl, cleanup: () => {} };
  }
  const onAbort = () => ctl.abort();
  parent.addEventListener("abort", onAbort, { once: true });
  return { ctl, cleanup: () => parent.removeEventListener("abort", onAbort) };
}

/** All distinct normalized variant heights in an HLS master playlist (ascending), handling CinemaScope WxH. */
export function hlsVariantHeights(manifest: string): number[] {
  const set = new Set<number>();
  for (const m of manifest.matchAll(/RESOLUTION=(\d+)[xX](\d+)/g)) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    const norm = normalizeVideoResolution(w, h) ?? (Number.isFinite(h) && h > 0 ? h : undefined);
    if (norm) set.add(norm);
  }
  return [...set].sort((a, b) => a - b);
}

/** Highest normalized RESOLUTION=WxH in a master playlist, or undefined. */
export function hlsMaxHeight(manifest: string) {
  const list = hlsVariantHeights(manifest);
  return list.length ? list[list.length - 1] : undefined;
}

const HTML_OR_CAPTCHA_RX =
  /(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<script[\s>]|cf-browser-verification|challenge-platform|cf-chl-opt|turnstile|g-recaptcha|hcaptcha|attention required!\s*\|\s*cloudflare|access denied|403 forbidden|token expired|stream expired)/i;
const BAD_SEGMENT_RX = /(?:^|[/_.-])(?:404|error|expired|denied|captcha|blank)\.(?:ts|m4s|mp4)(?:\?|$)/i;

/**
 * Validate that an HTTP response body is a genuine, playable HLS (.m3u8) or DASH (.mpd)
 * manifest with valid variant playlists or media segments—never an HTML error page,
 * Cloudflare/captcha challenge, or expired token URL.
 */
export function validateManifest(text: string, url?: string, contentType?: string): ManifestValidation {
  const targetUrl = url ? (unwrapProxyUrl(url)?.url ?? url) : undefined;
  if (targetUrl && isUrlTokenExpired(targetUrl)) {
    return { ok: false, error: "token expired" };
  }
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    return { ok: false, error: "empty playlist" };
  }
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("text/html") || HTML_OR_CAPTCHA_RX.test(trimmed.slice(0, 2048))) {
    return { ok: false, error: "HTML or captcha response" };
  }
  if (/^\s*\{[\s\S]*"(?:error|message|status)"\s*:/i.test(trimmed.slice(0, 512))) {
    return { ok: false, error: "API error response" };
  }

  // DASH (.mpd) manifest validation
  const isDash = ct.includes("dash+xml") || (targetUrl && /\.mpd(\?|$)/i.test(targetUrl)) || /^<\?xml[\s\S]*<MPD[\s>]|^<MPD[\s>]/i.test(trimmed);
  if (isDash) {
    if (!/<MPD[\s>]/i.test(trimmed) || !/<\/MPD>/i.test(trimmed)) {
      return { ok: false, error: "invalid DASH manifest" };
    }
    if (!/<Period[\s>]/i.test(trimmed) || !/<AdaptationSet[\s>]/i.test(trimmed) || !/<Representation[\s>]/i.test(trimmed)) {
      return { ok: false, error: "empty DASH manifest" };
    }
    if (!/<(?:SegmentTemplate|SegmentList|SegmentBase|BaseURL)[\s>]/i.test(trimmed)) {
      return { ok: false, error: "no DASH segments" };
    }
    const dashHeights = new Set<number>();
    for (const rep of trimmed.matchAll(/<Representation\b[^>]*>/gi)) {
      const tag = rep[0];
      const w = Number(tag.match(/\bwidth="(\d+)"/i)?.[1] ?? 0) || undefined;
      const h = Number(tag.match(/\bheight="(\d+)"/i)?.[1] ?? 0) || undefined;
      const norm = normalizeVideoResolution(w, h) ?? h;
      if (norm && norm > 0) dashHeights.add(norm);
    }
    if (dashHeights.size === 0) {
      for (const m of trimmed.matchAll(/\bheight="(\d+)"/gi)) {
        const h = Number(m[1]);
        const norm = normalizeVideoResolution(undefined, h) ?? h;
        if (norm && norm > 0) dashHeights.add(norm);
      }
    }
    const qualities = [...dashHeights].sort((a, b) => a - b);
    const quality = qualities.length ? qualities[qualities.length - 1] : undefined;
    return { ok: true, kind: "dash", quality, ...(qualities.length ? { qualities } : {}), segmentCount: 1 };
  }

  // HLS (.m3u8) manifest validation
  if (!trimmed.startsWith("#EXTM3U")) {
    return { ok: false, error: "not a playlist" };
  }
  if (/^#EXT-X-ERROR:/m.test(trimmed)) {
    return { ok: false, error: "manifest error tag" };
  }

  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let variantCount = 0;
  let segmentCount = 0;
  let expectVariantUri = false;
  let expectSegmentUri = false;

  for (const line of lines) {
    if (line.startsWith("#")) {
      if (line.startsWith("#EXT-X-STREAM-INF")) {
        expectVariantUri = true;
      } else if (line.startsWith("#EXTINF:")) {
        const dur = Number(line.slice(8).split(",")[0].trim());
        if (Number.isFinite(dur) && dur > 0) {
          expectSegmentUri = true;
        }
      }
      continue;
    }
    if (/^(?:javascript:|data:text\/html|<)/i.test(line)) {
      return { ok: false, error: "invalid URI in playlist" };
    }
    let resolvedUri = line;
    if (targetUrl) {
      try {
        resolvedUri = new URL(line, targetUrl).toString();
      } catch {
        /* keep raw line */
      }
    }
    const unwrappedUri = unwrapProxyUrl(resolvedUri)?.url ?? resolvedUri;
    if (/^(?:javascript:|data:text\/html|<)/i.test(unwrappedUri)) {
      return { ok: false, error: "invalid URI in playlist" };
    }
    if (isUrlTokenExpired(unwrappedUri)) {
      return { ok: false, error: "token expired" };
    }
    if (expectVariantUri) {
      variantCount++;
      expectVariantUri = false;
    } else if (expectSegmentUri) {
      if (BAD_SEGMENT_RX.test(unwrappedUri)) {
        return { ok: false, error: "error segment in playlist" };
      }
      segmentCount++;
      expectSegmentUri = false;
    }
  }

  if (variantCount === 0 && segmentCount === 0) {
    return { ok: false, error: "empty playlist" };
  }

  const qualities = hlsVariantHeights(trimmed);
  return {
    ok: true,
    kind: "hls",
    quality: qualities.length ? qualities[qualities.length - 1] : undefined,
    ...(qualities.length ? { qualities } : {}),
    hasVariants: variantCount > 0,
    segmentCount,
  };
}

/**
 * Embed hosts that didn't answer at all lately: from the second time in a row their captures are
 * skipped until `until`. One refused connection is often just the viewer's own line hiccuping.
 */
const deadHosts = new Map<string, { strikes: number; until: number }>();
const DEAD_HOST_STRIKES = 2;
const DEAD_HOST_MS = 2 * 60_000;
function hostDown(host: string) {
  const strikes = (deadHosts.get(host)?.strikes ?? 0) + 1;
  deadHosts.set(host, { strikes, until: strikes >= DEAD_HOST_STRIKES ? Date.now() + DEAD_HOST_MS : 0 });
}
const PREFLIGHT_MS = 5000;
/** The page is gone for this title. */
const PAGE_GONE = new Set([404, 410]);
/** The whole server is down (Cloudflare's 521/522/523/530 mean its origin can't be reached). */
const HOST_DOWN = new Set([500, 502, 504, 521, 522, 523, 530]);
const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return "";
  }
};

/**
 * Is an embed page's server there at all? Only a plain "no" counts: no connection, the page gone,
 * the origin down. A 403 or 503 is often a browser check the real capture passes, and a slow
 * answer is just slow; both leave the capture running.
 */
async function preflightEmbed(page: string): Promise<{ error: string; hostDown: boolean } | null> {
  if (!native) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      httpFetch(page, { "User-Agent": DEFAULT_UA, Accept: "text/html,*/*" }),
      new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), PREFLIGHT_MS))),
    ]);
    if (!res) return null;
    if (PAGE_GONE.has(res.status)) return { error: `not on this server (HTTP ${res.status})`, hostDown: false };
    if (HOST_DOWN.has(res.status)) return { error: `server down (HTTP ${res.status})`, hostDown: true };
    return null;
  } catch (e: unknown) {
    // Our own limits (a huge page, a URL the fetcher won't take) aren't the server being down.
    if (/exceeds|limit|not allowed|invalid|scheme/i.test(String(e))) return null;
    return { error: "server unreachable", hostDown: true };
  } finally {
    clearTimeout(timer);
  }
}

/** The viewer asked for this page again: it gets a real try, whatever its host did a minute ago. */
export function tryHostAgain(page: string) {
  deadHosts.delete(hostOf(page));
}

/** Forget which embed hosts were down. */
export function clearDeadHosts() {
  deadHosts.clear();
}

/**
 * Turn an embed into a direct stream by capturing what its page plays. Success is the proof
 * the title is really there.
 */
export async function verifyEmbed(c: StreamCandidate, signal?: AbortSignal): Promise<StreamCandidate> {
  const t0 = performance.now();
  const page = c.pageUrl ?? c.url;
  if (signal?.aborted) {
    return { ...c, pageUrl: page, probe: { ok: false, latencyMs: 0, error: "AbortError" } };
  }
  const host = hostOf(page);
  if ((deadHosts.get(host)?.until ?? 0) > Date.now()) {
    return { ...c, pageUrl: page, probe: { ok: false, latencyMs: 0, error: "server unreachable" } };
  }
  // A capture holds one of only a few hidden pages for up to SNIFF_TIMEOUT. Ask the page's server
  // in parallel whether it is there at all, and give the slot back the moment it plainly isn't.
  const { ctl: sniffCtl, cleanup } = linkSignal(signal);
  let refused: string | null = null;
  void preflightEmbed(page).then((verdict) => {
    if (!verdict || sniffCtl.signal.aborted) return;
    refused = verdict.error;
    if (verdict.hostDown) hostDown(host);
    sniffCtl.abort();
  });
  const got = await sniff(page, SNIFF_TIMEOUT, sniffCtl.signal).catch(() => null);
  cleanup();
  const latencyMs = Math.round(performance.now() - t0);
  if (!got) {
    return {
      ...c,
      pageUrl: page,
      probe: { ok: false, latencyMs, error: refused ?? (signal?.aborted ? "AbortError" : "no stream") },
    };
  }
  deadHosts.delete(host);
  if (isUrlTokenExpired(got.url)) {
    return {
      ...c,
      pageUrl: page,
      probe: { ok: false, latencyMs, error: "token expired" },
    };
  }
  const headers = normalizeHeaders({ ...c.headers, ...got.headers }, page);
  const direct: StreamCandidate = {
    ...c,
    url: proxyUrl(got.url, headers, page),
    kind: got.kind === "mp4" ? "file" : got.kind === "dash" ? "dash" : "hls",
    via: "sniffed",
    pageUrl: page,
    headers,
    subtitles: inferSniffedSubtitles(got.subtitles, (u) => proxyUrl(u, headers, page)),
  };
  // The playlist was already fetched and checked in Rust (warming the connection and leaving it
  // cached for the player); files get a quick header check. The player's watchdog is the final test.
  const check =
    got.verified != null
      ? { ok: got.verified, quality: got.quality ?? undefined, error: got.verified ? undefined : "refused" }
      : await quickCheck(direct, signal);
  const total = Math.round(performance.now() - t0);
  if (!check.ok) return { ...c, pageUrl: page, probe: { ok: false, latencyMs: total, error: check.error ?? "won't play" } };
  return { ...direct, quality: check.quality ?? direct.quality, probe: { ok: true, latencyMs, quality: check.quality ?? direct.quality } };
}

const QUICK_CHECK_MS = 5000;

/**
 * Reachability and manifest readiness check used during the race: an HLS/DASH stream must
 * answer with a valid, non-expired manifest containing real variants or segments, and a
 * progressive file must answer with real video header bytes.
 */
export async function quickCheck(
  c: StreamCandidate,
  signal?: AbortSignal,
): Promise<{ ok: boolean; quality?: number; qualities?: number[]; thin?: number; error?: string }> {
  if (c.kind === "embed" || /^magnet:/i.test(c.url)) return { ok: true };
  if (isUrlTokenExpired(c.url)) return { ok: false, error: "token expired" };
  if (c.kind === "file") return playCheck(c, signal);
  const { ctl, cleanup } = linkSignal(signal);
  const timer = setTimeout(() => ctl.abort(), QUICK_CHECK_MS);
  try {
    const res = await fetchRetry(c.url, { signal: ctl.signal });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const text = await res.text();
    const validation = validateManifest(text, res.url || c.url, res.headers?.get?.("content-type") ?? undefined);
    if (!validation.ok) return { ok: false, error: validation.error ?? "not a playlist" };
    const variants = hlsVariants(text);
    const thin = bitrateShortfall(versionsToPlay(variants)[0], variants);
    return { ok: true, quality: validation.quality, ...(validation.qualities ? { qualities: validation.qualities } : {}), ...(thin ? { thin } : {}) };
  } catch (e: unknown) {
    if (signal?.aborted) return { ok: false, error: "AbortError" };
    if (e instanceof Error && e.name === "AbortError") return { ok: false, error: "timeout" };
    return { ok: false, error: e instanceof Error ? e.message : "failed" };
  } finally {
    clearTimeout(timer);
    cleanup();
  }
}

/** Real video bytes? WebM/MKV EBML, MPEG-TS sync, an MP4 / fragmented-MP4 box, an ID3-tagged TS, or ADTS audio. */
export function looksLikeMedia(b: Uint8Array) {
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return true; // WebM / MKV EBML
  if (b.length < 8) return false;
  if (b[0] === 0x47 && (b.length < 377 || (b[188] === 0x47 && b[376] === 0x47))) return true;
  const box = String.fromCharCode(b[4], b[5], b[6], b[7]);
  if (["ftyp", "moof", "styp", "sidx", "moov", "mdat", "emsg", "free", "prft"].includes(box)) return true;
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return true; // ID3
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return true; // ADTS AAC
  return false;
}

const PLAY_CHECK_MS = 9000;

/** Fetch with one retry on a host's temporary refusals (busy, rate limited), after a short pause. */
async function fetchRetry(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (![429, 500, 502, 503, 504].includes(res.status)) return res;
  res.body?.cancel().catch(() => {});
  const signal = init.signal;
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, 1200);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  return fetch(url, init);
}

async function readHead(url: string, signal: AbortSignal): Promise<{ status: number; bytes: Uint8Array; ttfbMs?: number }> {
  const t0 = performance.now();
  let ttfbMs: number | undefined;
  let res = await fetchRetry(url, { signal, headers: { Range: "bytes=0-65535" } });
  // Some CDNs reject Range requests (400/403); retry once without Range and cancel after 64 KB.
  if (res.status === 400 || res.status === 403) {
    res.body?.cancel().catch(() => {});
    res = await fetchRetry(url, { signal });
  }
  if (!res.ok && res.status !== 206) {
    res.body?.cancel().catch(() => {});
    return { status: res.status, bytes: new Uint8Array() };
  }
  const reader = res.body?.getReader();
  if (!reader) return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()).slice(0, 65536) };
  // Some hosts ignore Range: stop after 64 KB instead of downloading the whole segment.
  const parts: Uint8Array[] = [];
  let n = 0;
  while (n < 65536) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    ttfbMs ??= Math.round(performance.now() - t0);
    const take = Math.min(value.length, 65536 - n);
    parts.push(take < value.length ? value.subarray(0, take) : value);
    n += take;
  }
  reader.cancel().catch(() => {});
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return { status: res.status, bytes: out, ttfbMs };
}

const firstUri = (playlist: string) => playlist.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));

/**
 * One HLS version: its playlist answers, and its first segment is video (or, for AES-encrypted
 * streams, a real non-empty segment).
 */
async function checkSegments(text: string, base: string, signal: AbortSignal): Promise<{ ok: boolean; error?: string; segTtfbMs?: number }> {
  const seg = firstUri(text);
  if (!seg) return { ok: false, error: "no segments" };
  const encrypted = /#EXT-X-KEY:METHOD=(AES-128|SAMPLE-AES)/.test(text);
  const { status, bytes, ttfbMs } = await readHead(new URL(seg, base).toString(), signal);
  if (status >= 400) return { ok: false, error: `segment HTTP ${status}` };
  if (looksLikeMedia(bytes) || (encrypted && bytes.length > 1024)) return { ok: true, ...(ttfbMs != null ? { segTtfbMs: ttfbMs } : {}) };
  return { ok: false, error: "segments aren't video" };
}

async function checkVariant(url: string, signal: AbortSignal) {
  const res = await fetchRetry(url, { signal });
  if (!res.ok) return { ok: false, error: `variant HTTP ${res.status}` };
  const text = await res.text();
  const validation = validateManifest(text, res.url || url, res.headers?.get?.("content-type") ?? undefined);
  if (!validation.ok) return { ok: false, error: validation.error ?? "invalid variant playlist" };
  return checkSegments(text, res.url || url, signal);
}

/**
 * Prove a stream plays: for HLS, the version the player would start on, down to its first segment
 * (when that one is dead, the next best: `worksUpTo` says how far the stream is good); for DASH,
 * valid MPD structure; for files, the first bytes must be an MP4/WebM/TS header.
 */
export async function playCheck(
  c: StreamCandidate,
  signal?: AbortSignal,
): Promise<{ ok: boolean; quality?: number; error?: string; segTtfbMs?: number; thin?: number; worksUpTo?: number }> {
  if (/^magnet:/i.test(c.url)) return { ok: true };
  if (isUrlTokenExpired(c.url)) return { ok: false, error: "token expired" };
  const { ctl, cleanup } = linkSignal(signal);
  const timer = setTimeout(() => ctl.abort(), PLAY_CHECK_MS);
  try {
    if (c.kind === "file") {
      const { status, bytes } = await readHead(c.url, ctl.signal);
      const quality = mp4Quality(bytes);
      return looksLikeMedia(bytes) ? { ok: true, ...(quality ? { quality } : {}) } : { ok: false, error: status >= 400 ? `HTTP ${status}` : "not a video file" };
    }
    if (c.kind !== "hls" && c.kind !== "dash") return { ok: true };
    const res = await fetchRetry(c.url, { signal: ctl.signal });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const text = await res.text();
    const validation = validateManifest(text, res.url || c.url, res.headers?.get?.("content-type") ?? undefined);
    if (!validation.ok) return { ok: false, error: validation.error ?? "not a playlist" };
    if (validation.kind === "dash") return { ok: true, quality: validation.quality };
    const quality = validation.quality;
    const base = res.url || c.url;
    if (!text.includes("#EXT-X-STREAM-INF")) {
      const check = await checkSegments(text, base, ctl.signal);
      return check.ok ? { ...check, quality } : check;
    }
    const variants = hlsVariants(text);
    const [wanted, ...lower] = versionsToPlay(variants);
    if (!wanted) return { ok: false, error: "empty playlist" };
    // Versions this PC can't show don't count: a 1080p picture isn't 4K because the list has an HEVC one.
    const shown = Math.max(0, ...variants.filter((v) => decodesHere(v.videoCodec, v.quality)).map((v) => v.quality));
    const best = quality && shown ? Math.min(quality, shown) : quality;
    let dead: string | undefined;
    for (const v of [wanted, ...lower]) {
      const check = await checkVariant(new URL(v.uri, base).toString(), ctl.signal);
      if (!check.ok) {
        dead ??= check.error;
        continue;
      }
      const thin = bitrateShortfall(v, variants);
      const reduced = v.quality < wanted.quality;
      return { ...check, quality: reduced ? v.quality : best, ...(thin ? { thin } : {}), ...(reduced ? { worksUpTo: v.quality } : {}) };
    }
    return { ok: false, error: dead };
  } catch (e: unknown) {
    if (signal?.aborted) return { ok: false, error: "AbortError" };
    if (e instanceof Error && e.name === "AbortError") return { ok: false, error: "timeout" };
    return { ok: false, error: e instanceof Error ? e.message : "failed" };
  } finally {
    clearTimeout(timer);
    cleanup();
  }
}

interface LocalMediaStatus {
  ok: boolean;
  size: number;
  reason?: string;
}

/** Words for a local file that can't be played, shown on its row in the server list. */
export function localStatusError(reason?: string): string {
  switch (reason) {
    case "missing": return "file was moved or deleted";
    case "empty": return "file is empty (download incomplete)";
    case "permission": return "no permission to read the file";
    case "outside-library": return "file is outside the downloads and library folders";
    default: return "file can't be reached (drive disconnected?)";
  }
}

/**
 * Check a direct candidate really plays and how fast it answers. Local files are trusted
 * after a header read; streams get the manifest readiness check.
 */
export async function probeCandidate(c: StreamCandidate, signal?: AbortSignal): Promise<StreamCandidate> {
  if (c.kind === "embed") return native ? verifyEmbed(c, signal) : { ...c, probe: { ok: true, latencyMs: 0 } };
  const t0 = performance.now();
  if (c.providerId === "local" || c.providerId === "downloads") {
    // A file on this PC is checked on disk by the backend, not over HTTP: the loopback gateway
    // may still be starting, and its failure used to mark a perfectly good download "standby".
    if (native && c.localPath) {
      try {
        const ctl = new AbortController();
        const st = await withTimeout(invoke<LocalMediaStatus>("local_media_status", { path: c.localPath }), PROBE_TIMEOUT, ctl);
        const latencyMs = Math.round(performance.now() - t0);
        return st.ok
          ? { ...c, probe: { ok: true, latencyMs, quality: c.quality } }
          : { ...c, probe: { ok: false, latencyMs, error: localStatusError(st.reason) } };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        // Only a backend without the command falls through to the HTTP check below.
        if (!/not found|unknown command/i.test(msg)) {
          return { ...c, probe: { ok: false, latencyMs: Math.round(performance.now() - t0), error: msg || "failed" } };
        }
      }
    }
    const { ctl, cleanup } = linkSignal(signal);
    try {
      const probeUrl = c.localPath ? localFileUrl(c.localPath) : c.url;
      const res = await withTimeout(fetch(probeUrl, { signal: ctl.signal, headers: { Range: "bytes=0-1" } }), PROBE_TIMEOUT, ctl);
      ctl.abort();
      if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
      return { ...c, probe: { ok: true, latencyMs: Math.round(performance.now() - t0), quality: c.quality } };
    } catch (e: unknown) {
      return { ...c, probe: { ok: false, latencyMs: Math.round(performance.now() - t0), error: e instanceof Error ? e.message : "failed" } };
    } finally {
      cleanup();
    }
  }
  const check = await quickCheck(c, signal);
  const ms = Math.round(performance.now() - t0);
  const latencyMs = c.probe?.ok ? Math.min(c.probe.latencyMs + ms, ms * 2) : ms;
  return check.ok
    ? {
        ...c,
        quality: check.quality ?? c.quality,
        ...(check.qualities?.length ? { qualities: check.qualities } : {}),
        probe: {
          ok: true,
          latencyMs,
          quality: check.quality ?? c.quality,
          ...(check.qualities?.length ? { qualities: check.qualities } : {}),
          ...(check.thin ? { thin: check.thin } : {}),
        },
      }
    : { ...c, probe: { ok: false, latencyMs, error: check.error } };
}

/**
 * Hedged concurrent candidate prober: probes top candidates in bounded parallel batches,
 * staggers backup probes if the initial batch is slow, and immediately aborts losing
 * requests via AbortController once `maxWinners` valid streams resolve.
 */
export async function probeHedged(candidates: StreamCandidate[], opts: HedgedProbeOptions = {}): Promise<StreamCandidate[]> {
  const concurrency = Math.max(1, opts.concurrency ?? 3);
  const hedgeDelayMs = opts.hedgeDelayMs ?? HEDGE_DELAY_MS;
  const maxWinners = Math.max(1, opts.maxWinners ?? 1);
  if (!candidates.length || opts.signal?.aborted) return candidates;

  const queue = [...candidates];
  const resultsById = new Map<string, StreamCandidate>();
  for (const c of candidates) resultsById.set(candKey(c), c);

  const inFlight = new Set<AbortController>();
  let winners = 0;
  let running = 0;
  let limit = concurrency;
  const hedgeCap = candidates.some((c) => c.kind === "embed")
    ? Math.max(concurrency, Math.min(4, concurrency + 1))
    : concurrency + 2;
  let hedgeTimer: ReturnType<typeof setTimeout> | undefined;

  const cancelInFlight = () => {
    clearTimeout(hedgeTimer);
    for (const ctl of inFlight) ctl.abort();
    inFlight.clear();
  };

  return new Promise<StreamCandidate[]>((resolve) => {
    const onAbort = () => {
      queue.length = 0;
      cancelInFlight();
      finishIfDone();
    };

    const finishIfDone = () => {
      if (running === 0 && (queue.length === 0 || winners >= maxWinners || opts.signal?.aborted)) {
        clearTimeout(hedgeTimer);
        opts.signal?.removeEventListener("abort", onAbort);
        resolve(candidates.map((c) => resultsById.get(candKey(c)) ?? c));
      }
    };

    const scheduleHedge = () => {
      clearTimeout(hedgeTimer);
      if (winners === 0 && queue.length > 0 && running >= limit && limit < hedgeCap) {
        hedgeTimer = setTimeout(() => {
          if (winners === 0 && queue.length > 0 && !opts.signal?.aborted) {
            limit = hedgeCap;
            pump();
          }
        }, hedgeDelayMs);
      }
    };

    const pump = () => {
      while (running < limit && queue.length > 0 && winners < maxWinners && !opts.signal?.aborted) {
        const cand = queue.shift()!;
        const id = candKey(cand);
        const { ctl, cleanup } = linkSignal(opts.signal);
        inFlight.add(ctl);
        running++;
        probeCandidate(cand, ctl.signal)
          .then((probed) => {
            // If pre-empted because another candidate already won, keep as standby rather than failed.
            if (ctl.signal.aborted && (winners >= maxWinners || opts.signal?.aborted) && !probed.probe?.ok) {
              return;
            }
            resultsById.set(id, probed);
            opts.onCandidate?.(probed);
            if (probed.probe?.ok) {
              winners++;
              if (winners >= maxWinners) {
                cancelInFlight();
              }
            }
          })
          .finally(() => {
            inFlight.delete(ctl);
            cleanup();
            running--;
            if (winners < maxWinners && !opts.signal?.aborted) {
              pump();
              scheduleHedge();
            }
            finishIfDone();
          });
      }
      scheduleHedge();
      finishIfDone();
    };

    opts.signal?.addEventListener("abort", onAbort, { once: true });

    pump();
  });
}

/**
 * What a stream loses for being smaller than the viewer asked for, on top of its lower quality score.
 * Speed and track record together used to outweigh the step from 1080p to 720p, so the quickest
 * server won with the worse picture. Reasons a stream may be wrong for the viewer altogether (its
 * language, a format this PC may not play) include this step, so they still count for more.
 */
const BELOW_WANTED = 20;
/**
 * What a stream gains for bringing subtitles in the viewer's language when they will want them. It
 * settles things between equals and no more: subtitles can be found elsewhere, a better picture can't.
 */
const OWN_SUBTITLES = 6;

/** Will the viewer want subtitles, and are they here in their language? */
export function hasWantedSubtitles(c: StreamCandidate, req: PlaybackRequest): boolean {
  if (!c.subtitles?.length) return false;
  const { mode = "auto", lang = "en" } = getSettings().subtitlePref ?? {};
  const want = normalizeSubLang(lang);
  const spoken = "originalLanguage" in req.media && typeof req.media.originalLanguage === "string" ? normalizeSubLang(req.media.originalLanguage) : undefined;
  const wanted = mode === "on" || (mode !== "off" && (req.audio === "sub" || (!req.audio && !!spoken && spoken !== want)));
  return wanted && c.subtitles.some((t) => !t.isForced && normalizeSubLang(t.lang) === want);
}

/** What a stream with next to no bitrate for its size loses: a smeared 1080p is hardly better than a clean 720p. */
const THIN_PICTURE = 30;

/**
 * Score a candidate. In order of weight:
 *  - verified at all (an unverified server never beats one that proved it has the title);
 *  - plays in AbixCine's own player (direct/captured) rather than as a web page;
 *  - closeness to the preferred quality;
 *  - track record, circuit-breaker state, last pick for this show, speed, provider priority;
 *  - subtitles in the viewer's language, when they will want them;
 *  - this exact file failed to play lately or has an expired token.
 */
export function score(c: StreamCandidate, preferred: number, priority: number, req: PlaybackRequest): StreamCandidate {
  if (!c.probe) return { ...c, score: -500 + priority, why: [] };
  if (!c.probe.ok) return { ...c, score: -1000 + priority, why: [] };
  const isLocal = c.providerId === "local" || c.providerId === "downloads";
  const q = c.probe.quality ?? c.quality ?? (isLocal ? preferred : 720);
  const qScore = q <= preferred ? q / preferred : 1 - (q - preferred) / (preferred * 4);
  const avg = getHealth(c.providerId).latency;
  const ms = avg == null ? c.probe.latencyMs : c.probe.latencyMs * 0.6 + avg * 0.4;
  const startupMs = ms + (c.lookupMs ?? getHealth(c.providerId).lookupMs ?? 0);
  const latency = Math.min(startupMs, 12000) / 12000;
  // Measured only on a stream about to be picked, so a normal answer costs nothing: otherwise the
  // streams nobody measured would win. A slow one loses up to 35 points at four seconds.
  // A 4K segment is several times the size of a 1080p one, so it is given longer.
  const slowStart = (Math.min(Math.max((c.probe.segTtfbMs ?? 0) - (q >= 2160 ? 1200 : 800), 0), 3200) / 3200) * 35;
  const rel = reliability(c.providerId);
  const circuitOpen = isCircuitOpen(c.providerId);
  const shaky = 12 * recentFailureFactor(c.providerId);
  const tripped = circuitOpen ? 25 : 0;
  const pick = lastPick(req);
  // Chosen by hand for another episode, and smaller than the 4K this viewer asks for: remembered, but
  // no reason to pass 4K over. For this very film or episode their choice stands.
  const settledFor = !!pick?.manual && preferred >= 2160 && q < 2160 && !pickedForThis(req, pick);
  // A server the viewer chose by hand for this show outranks anything the picker merely remembers.
  const memory = pick && pick.providerId === c.providerId && shaky === 0 && !circuitOpen ? (pick.manual && !settledFor ? 32 : 8) : 0;
  const own = c.via === "direct" || c.via === "sniffed" || isLocal || c.providerId === "jellyfin" ? 25 : 0;
  const provider = PROVIDERS.find((p) => p.id === c.providerId);
  const originalLanguage = "originalLanguage" in req.media && typeof req.media.originalLanguage === "string"
    ? req.media.originalLanguage.toLowerCase().split(/[-_]/)[0]
    : undefined;
  const frenchOnly = (provider?.isFrench || /· french/i.test(c.label)) && originalLanguage && !["fr", "fra", "fre"].includes(originalLanguage);
  const languageMiss = frenchOnly ? 28 + BELOW_WANTED : 0;
  // An anime request with a player that can't honour sub/dub only wins when nothing else answers.
  const audioMiss = req.audio && c.audio === "unknown" ? 18 + BELOW_WANTED : 0;
  // A server chosen by hand for this show is what the viewer wants, whatever its quality.
  const chosen = memory > 0 && !!pick?.manual;
  const belowWanted = isBelowWanted(c, preferred) && !chosen ? BELOW_WANTED : 0;
  const thinPicture = chosen ? 0 : (c.probe.thin ?? 0) * THIN_PICTURE;
  // This exact URL failed to play or has an expired token.
  const broken = badUrl(c.url) || isUrlTokenExpired(c.url) ? 40 : 0;
  // An HEVC file on a PC without the decoder plays its sound over a black picture. The desktop app can
  // convert one while it plays, but not 4K: that can't be decoded fast enough, so it is the last resort.
  const noHevc = c.hevc && !isLocal && !canDecodeHevc(c.probe.quality ?? c.quality);
  const converts = noHevc && native && c.kind === "file" && !/^magnet:/i.test(c.url) && (c.probe.quality ?? c.quality ?? 2160) <= 1440;
  const cantDecode = noHevc ? (converts ? 18 + BELOW_WANTED : 90) : 0;
  // Someone who asks for 4K would rather have it than a 1080p stream that starts a second sooner.
  const uhdFit = preferred >= 2160 && q >= 2160 && !cantDecode ? 20 : 0;
  // "Not web ready" is only a maybe (MKV, Dolby audio). FlixNest: behind everyone's web-ready streams,
  // whatever their quality or speed. An addon's link: behind an equal or 720p one, because these are
  // the viewer's own addons and most of their MKVs play. Torrents carry the flag without meaning it.
  const flagged = c.notWebReady && !/^magnet:/i.test(c.url) && !chosen;
  const mayNotDecode = !flagged || (cantDecode && !converts) ? 0 : c.providerId === "flixnest" ? 60 + BELOW_WANTED : c.providerId === "stremio" ? 15 + (q < 2160 ? BELOW_WANTED : 0) : 0;
  // Plays, but nowhere near the catalog runtime: probably another title (or a trailer). Below every
  // stream that isn't, whatever its quality or record.
  const otherTitle = c.identity?.status === "mismatch" ? 120 : 0;
  // User's own local & downloaded files always beat remote streams unless this exact file failed or mismatched.
  const localBonus = isLocal && !broken && !otherTitle ? (c.providerId === "downloads" ? 55 : 50) : 0;
  const subtitled = hasWantedSubtitles(c, req) ? OWN_SUBTITLES : 0;
  const why: string[] = [];
  if (otherTitle) why.push("might be a different title");
  if (c.providerId === "downloads") why.push("saved offline");
  else if (c.providerId === "local") why.push("on this PC");
  else if (c.providerId === "jellyfin") why.push("your server");
  if (own && c.via !== "direct" && !isLocal && c.providerId !== "jellyfin") why.push("ad-free");
  if (c.via === "direct" && !isLocal && c.providerId !== "jellyfin") why.push("direct stream");
  if (req.audio && (c.audio === req.audio || c.audio === "dual")) why.push(req.audio === "dub" ? "English dub" : "subtitled");
  if (subtitled) why.push("your subtitles");
  if (memory) why.push(pick?.manual ? "your choice for this show" : "played this show before");
  if (languageMiss) why.push("French source for non-French title");
  if (rel > 0.8 && getHealth(c.providerId).ok > 3) why.push("reliable");
  if (shaky > 0 || circuitOpen) why.push("failed recently");
  if ((c.probe.thin ?? 0) >= 0.4) why.push("low bitrate");
  if (broken) why.push("wouldn't play last time");
  if (converts) why.push("converted while it plays");
  else if (cantDecode) why.push("needs HEVC, which this PC can't play");
  else if (mayNotDecode) why.push("format may not play");
  return {
    ...c,
    why,
    formatPenalty: cantDecode + mayNotDecode,
    ...(languageMiss || audioMiss ? { otherAudio: true } : {}),
    score: own + localBonus + uhdFit + qScore * 40 - latency * 20 - slowStart + (rel - 0.5) * 20 + memory - shaky - tripped - belowWanted - thinPicture - languageMiss - audioMiss - broken - cantDecode - mayNotDecode - otherTitle + subtitled + priority * 0.5,
  };
}

/** Only ignore probe failures caused by our own AbortController cancellation. */
export function isAbortedProbe(c: StreamCandidate, signal?: AbortSignal) {
  return !!signal?.aborted || /^AbortError$/i.test(c.probe?.error ?? "");
}

export function initialCandidateIndex(candidates: StreamCandidate[], preferred?: string) {
  let selected = -1;
  if (preferred) {
    selected = candidates.findIndex((c) => candKey(c) === preferred || c.url === preferred || c.pageUrl === preferred);
    if (selected < 0) selected = candidates.findIndex((c) => c.providerId === preferred);
  }
  return selected >= 0 ? selected : Math.max(0, candidates.findIndex((c) => c.probe?.ok !== false));
}

/** A stream URL the user pasted (their own server, a public-domain file, etc.). */
export function manualCandidate(url: string): StreamCandidate {
  const kind = /\.m3u8(\?|$)/i.test(url) ? "hls" : /\.mpd(\?|$)/i.test(url) ? "dash" : "file";
  return {
    providerId: "manual",
    providerName: "Direct link",
    label: url.split("/").pop()?.split("?")[0] || url,
    url,
    kind,
    via: "direct",
  };
}

/** 0–100 for display: how good a pick this is. */
export function displayScore(c: StreamCandidate) {
  if (!c.probe?.ok || c.score == null) return 0;
  return Math.max(1, Math.min(99, Math.round((c.score / 90) * 100)));
}

/** Check failures in words a viewer can act on; plain HTTP codes stay as they are. */
const FAILURE_LINES: [RegExp, string | ((m: RegExpMatchArray) => string)][] = [
  [/^(?:no stream|not found)$/i, "no stream found"],
  [/^timeout$/i, "timed out"],
  [/^AbortError$/i, "check was stopped"],
  [/^(?:token expired|expired stream)$/i, "link expired"],
  [/^HTML or captcha response$/i, "blocked by a browser check"],
  [/^refused$/i, "stream refused to load"],
  [/^won't play$/i, "wouldn't play"],
  [/^(?:segments aren't video|not a video file)$/i, "not a real video stream"],
  [/^(?:not a playlist|empty playlist|no segments|manifest error tag|invalid (?:variant playlist|DASH manifest|URI in playlist)|empty DASH manifest|no DASH segments|error segment in playlist)$/i, "broken playlist"],
  [/^(?:variant|segment) HTTP (\d{3})$/i, (m) => `stream parts refused (HTTP ${m[1]})`],
  [/^API error response$/i, "server sent an error"],
  [/^(?:check failed|failed)$/i, "couldn't be checked"],
];

function failureLine(error?: string) {
  if (!error) return "couldn't verify";
  for (const [rx, line] of FAILURE_LINES) {
    const m = error.match(rx);
    if (m) return typeof line === "string" ? line : line(m);
  }
  return error.slice(0, 72);
}

/** "1080p · 2.1 s" style line for a candidate. */
export function candLine(c: StreamCandidate) {
  if (!c.probe) return "not verified";
  if (!c.probe.ok) return failureLine(c.probe.error);
  const q = c.probe.quality ?? c.quality;
  const ms = c.probe.latencyMs;
  return [q ? `${q}p` : null, ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`].filter(Boolean).join(" · ");
}
