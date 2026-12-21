import type { Settings } from "../../lib/settings";
import type { PlaybackRequest } from "../../lib/types";
import { DEFAULT_UA, proxyUrl } from "../native";
import type { SourceProvider, StreamCandidate } from "../types";
import { animeEntryFor, entryQueries, findEntryCard } from "../animeEntry";
import {
  buildStreamHeaders,
  buildSubtitleTracks,
  decodeHtmlEntities,
  fetchJsonWithAbort,
  fetchWithAbort,
  isAbortError,
  isAnimeRequest,
  isDirectExtractorEnabled,
  type RawSubtitleInput,
} from "./common";

// Moved from kaa.lt. Its redirect turns a search into a GET, which finds nothing.
const BASE_URL = "https://kaa.al";
const SUB_LOCALES = ["ja-JP", "zh-CN", "ko-KR"] as const;
const DUB_LOCALE = "en-US";

interface KaaCard {
  sid: string;
  titles: string[];
  type: string;
  year: number;
  eps: number;
  locales: string[];
}

interface KaaSearchResponse {
  result?: {
    slug?: string;
    title?: string;
    title_en?: string;
    type?: string;
    year?: number | string;
    episode_count?: number | string;
    locales?: unknown[];
  }[];
}

interface KaaEpisodesResponse {
  result?: {
    episode_number?: number | string;
    slug?: string;
    title?: string;
  }[];
}

interface KaaEpisodeDetailResponse {
  servers?: {
    name?: string;
    src?: string;
  }[];
}

/** Decode Astro's serialized `astro-island[props]` tuple representation (`[0, obj]` / `[1, arr]`). */
export function decodeAstroProps(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const tag = value[0];
  const payload = value[1];
  if (tag === 1) {
    return Array.isArray(payload) ? payload.map((item) => decodeAstroProps(item)) : [];
  }
  if (tag === 0 && payload && typeof payload === "object" && !Array.isArray(payload)) {
    const obj: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
      obj[k] = decodeAstroProps(v);
    }
    return obj;
  }
  return payload;
}

function fixUrl(raw: unknown): string {
  return (typeof raw === "string" ? raw.trim() : "")
    .replace(/^\/\/(?=[^/])/, "https://")
    .replace(/^(https?:)\/{3,}/i, "$1//");
}

/** Parse `<astro-island props="...">` player HTML for `.m3u8` manifest and softsubs. */
export function parseKaaPlayerHtml(html: string): { m3u8: string; subs: RawSubtitleInput[] } {
  const empty = { m3u8: "", subs: [] as RawSubtitleInput[] };
  const match = html.match(/<astro-island[^>]*\bprops="([^"]+)"/i) ?? html.match(/<astro-island[^>]*\bprops='([^']+)'/i);
  if (!match) return empty;

  let rawProps: unknown;
  try {
    rawProps = JSON.parse(decodeHtmlEntities(match[1]));
  } catch {
    return empty;
  }

  const decoded = decodeAstroProps([0, rawProps]) as Record<string, unknown> | null;
  if (!decoded || typeof decoded !== "object") return empty;

  const m3u8 = fixUrl(decoded.manifest);
  if (!/^https?:\/\/[^/]+\/.*\.m3u8(?:[?#]|$)/i.test(m3u8)) return empty;

  const subs: RawSubtitleInput[] = [];
  if (Array.isArray(decoded.subtitles)) {
    for (const t of decoded.subtitles) {
      if (!t || typeof t !== "object") continue;
      const tr = t as Record<string, unknown>;
      const src = fixUrl(tr.src);
      if (!/^https?:\/\/[^/]/i.test(src)) continue;
      subs.push({
        url: src,
        lang: typeof tr.language === "string" ? tr.language : undefined,
        label: typeof tr.name === "string" ? tr.name : undefined,
      });
    }
  }

  return { m3u8, subs };
}

function parseKaaCards(data: KaaSearchResponse): KaaCard[] {
  const cards: KaaCard[] = [];
  for (const it of data.result ?? []) {
    const titles = Array.from(new Set([it?.title, it?.title_en].filter((t): t is string => Boolean(t?.trim()))));
    if (!it?.slug || titles.length === 0) continue;
    cards.push({
      sid: it.slug,
      titles,
      type: String(it.type ?? ""),
      year: Math.max(0, parseInt(String(it.year ?? "0"), 10) || 0),
      eps: Math.max(0, parseInt(String(it.episode_count ?? "0"), 10) || 0),
      locales: Array.isArray(it.locales) ? it.locales.filter((l): l is string => typeof l === "string") : [],
    });
  }
  return cards;
}

function pickLocale(locales: string[], audio: "sub" | "dub"): string | null {
  if (audio === "dub") return locales.includes(DUB_LOCALE) ? DUB_LOCALE : null;
  for (const loc of SUB_LOCALES) {
    if (locales.includes(loc)) return loc;
  }
  const fallback = locales.find((l) => l !== DUB_LOCALE);
  return fallback ?? null;
}

/**
 * Direct KickAssAnime extractor (`kaa.al` JSON API -> `.m3u8` + softsubs, sub & dub).
 * Ported from `aquaryuo/seanime` (MIT).
 */
export const kickassanimeProvider: SourceProvider = {
  id: "kickassanime",
  name: "KickAssAnime",
  category: "external",
  priority: 24.5,
  timeoutMs: 14_000,
  isEnabled: (s: Settings) => isDirectExtractorEnabled("kickassanime", s),
  async find(req: PlaybackRequest, _s: Settings, signal: AbortSignal): Promise<StreamCandidate[]> {
    if (!isAnimeRequest(req) || signal.aborted) return [];

    try {
      const entry = await animeEntryFor(req, signal);
      if (signal.aborted) return [];
      const audio = req.audio ?? "sub";
      const apiHeaders = {
        "Content-Type": "application/json",
        Accept: "application/json",
        Referer: `${BASE_URL}/`,
        Origin: BASE_URL,
        "User-Agent": DEFAULT_UA,
      };

      const picked = await findEntryCard(entry, entryQueries(entry, req), async (query) => {
        const res = await fetchJsonWithAbort<KaaSearchResponse>(
          `${BASE_URL}/api/fsearch`,
          apiHeaders,
          { method: "POST", body: JSON.stringify({ page: 1, query }) },
          signal,
          8_000,
        );
        if (!res.data) throw new Error(`KickAssAnime search answered ${res.status}`);
        return parseKaaCards(res.data).filter((c) => pickLocale(c.locales, audio));
      });
      if (!picked || signal.aborted) return [];
      const { card, episode: ep } = picked;
      const locale = pickLocale(card.locales, audio)!;

      const epsRes = await fetchJsonWithAbort<KaaEpisodesResponse>(
        `${BASE_URL}/api/show/${card.sid}/episodes?ep=${ep}&lang=${encodeURIComponent(locale)}`,
        { Accept: "application/json", Referer: `${BASE_URL}/`, "User-Agent": DEFAULT_UA },
        undefined,
        signal,
        8_000,
      );
      if (signal.aborted) return [];

      const epEntry = (epsRes.data?.result ?? []).find((e) => Number(e?.episode_number) === ep && typeof e?.slug === "string");
      if (!epEntry?.slug) return [];

      const detailRes = await fetchJsonWithAbort<KaaEpisodeDetailResponse>(
        `${BASE_URL}/api/show/${card.sid}/episode/ep-${ep}-${epEntry.slug}`,
        { Accept: "application/json", Referer: `${BASE_URL}/`, "User-Agent": DEFAULT_UA },
        undefined,
        signal,
        8_000,
      );
      if (signal.aborted) return [];

      const servers = (detailRes.data?.servers ?? [])
        .filter((s): s is { name?: string; src: string } => typeof s?.src === "string" && /^https:\/\//i.test(s.src) && !/[?&]type=dash\b/i.test(s.src))
        .sort((a, b) => (/vidstream/i.test(b.name ?? "") ? 1 : 0) - (/vidstream/i.test(a.name ?? "") ? 1 : 0));

      for (const srv of servers.slice(0, 2)) {
        if (signal.aborted) return [];
        const playerUrl = srv.src.replace("/cat-player/vast?", "/cat-player/player?");
        const playerOrigin = new URL(playerUrl).origin;
        const playerRes = await fetchWithAbort(
          playerUrl,
          { Referer: `${BASE_URL}/`, "User-Agent": DEFAULT_UA },
          undefined,
          signal,
          8_000,
        );
        if (playerRes.status < 200 || playerRes.status >= 300) continue;

        const parsed = parseKaaPlayerHtml(playerRes.body);
        if (!parsed.m3u8) continue;

        const streamHeaders = buildStreamHeaders(`${playerOrigin}/`, playerOrigin);
        const subtitles = buildSubtitleTracks(parsed.subs, streamHeaders, playerOrigin);
        return [
          {
            providerId: "kickassanime",
            providerName: "KickAssAnime",
            label: `Episode ${ep}${srv.name ? ` · ${srv.name}` : ""} · ${audio === "dub" ? "English dub" : "Japanese · subtitled"}`,
            url: proxyUrl(parsed.m3u8, streamHeaders, playerOrigin),
            kind: "hls",
            via: "direct",
            pageUrl: `${BASE_URL}/${card.sid}/ep-${ep}-${epEntry.slug}`,
            headers: streamHeaders,
            audio,
            subtitles,
          },
        ];
      }

      return [];
    } catch (err) {
      if (isAbortError(err) || signal.aborted) return [];
      // Unreachable or changed is an error, not "no results": the server's health has to see it.
      throw err;
    }
  },
};
