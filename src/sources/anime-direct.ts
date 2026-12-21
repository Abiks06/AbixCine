import { resolveAnimeIds, resolveCourEpisodeMapping } from "../lib/animeMapping";
import { cached } from "../lib/cache";
import { langBase } from "../lib/subtitles";
import type { PlaybackRequest } from "../lib/types";
import { animeEntryFor, pickEntryCard, type EntryCard } from "./animeEntry";
import { fetchWithAbort } from "./extractors/common";
import { DEFAULT_UA, native, normalizeHeaders, proxyUrl, type StreamHeaders } from "./native";
import { inferSubtitleMeta, isThumbnailSubtitleUrl, type SourceProvider, type StreamCandidate, type SubtitleTrack } from "./types";

/**
 * Direct anime streams from the HiAnime network's player (the same backend ani-cli and
 * Kitsune use). The player page is keyed by MyAnimeList id + episode + sub/dub and carries
 * its config as base64(JSON XOR "otaku-embed-v1"): an HLS master playlist, subtitle tracks
 * and intro/outro times. No page is ever shown; the stream plays in AbixCine's own player.
 * A missing episode answers without a config, so "not found" is real.
 */

const HOST = "https://zokoanime.video";
const KEY = new TextEncoder().encode("otaku-embed-v1");
const STREAM_HEADERS: StreamHeaders = normalizeHeaders({ referer: `${HOST}/`, origin: HOST, ua: DEFAULT_UA }, HOST);

interface DecodedRange {
  start: number;
  end: number;
}

interface DecodedSubtitle {
  src?: string;
  lang?: string;
  label?: string;
  kind?: string;
  default?: boolean;
}

interface DecodedConfig {
  src?: string;
  subtitles?: DecodedSubtitle[];
  skip?: { intro?: DecodedRange; outro?: DecodedRange };
}

function decodeConfig(blob: string): DecodedConfig | null {
  try {
    const raw = Uint8Array.from(atob(blob), (c) => c.charCodeAt(0));
    const out = raw.map((b, i) => b ^ KEY[i % KEY.length]);
    const parsed: unknown = JSON.parse(new TextDecoder().decode(out));
    return parsed && typeof parsed === "object" ? (parsed as DecodedConfig) : null;
  } catch {
    return null;
  }
}

const ANILIST = "https://graphql.anilist.co";
interface AnilistHit {
  idMal: number | null;
  format: string;
  seasonYear?: number;
  episodes?: number | null;
  title?: { romaji?: string | null; english?: string | null; native?: string | null };
  synonyms?: string[];
}

function wantsAnimeMovie(req: PlaybackRequest): boolean {
  return (
    req.media.kind === "movie"
    || (req.media as { format?: string }).format === "MOVIE"
    || Boolean((req as { isAnimeMovie?: boolean }).isAnimeMovie)
    || Boolean((req.media as { isAnimeMovie?: boolean }).isAnimeMovie)
  );
}

function isAnimeTarget(req: PlaybackRequest): boolean {
  return (
    req.media.kind === "anime"
    || req.media.key.startsWith("anilist:")
    || Boolean((req as { isAnimeMovie?: boolean }).isAnimeMovie)
    || Boolean((req.media as { isAnimeMovie?: boolean }).isAnimeMovie)
  );
}

/**
 * MAL id for a request. Uses cached Fribb/Anibridge ID & cour mappings first, falling back
 * to AniList GraphQL title search only when no mapping hit is available.
 */
export async function malIdFor(req: PlaybackRequest, signal?: AbortSignal): Promise<number | null> {
  if (req.media.malId) return req.media.malId;
  if (signal?.aborted) return null;
  if (!isAnimeTarget(req)) return null;

  const mapped = await resolveAnimeIds(req, signal);
  if (mapped.malId) return mapped.malId;
  if (signal?.aborted) return null;

  const season = req.season ?? 1;
  const base = req.media.originalTitle || req.media.title;
  const q = season > 1 ? `${req.media.title} season ${season}` : base;
  try {
    return await cached(`mal:${req.media.key}:s${season}`, 7 * 24 * 3600_000, async () => {
      const res = await fetch(ANILIST, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        signal,
        body: JSON.stringify({
          query: `query($q:String){ Page(perPage:6){ media(type:ANIME,search:$q,sort:SEARCH_MATCH){ idMal format seasonYear episodes title{ romaji english native } synonyms } } }`,
          variables: { q },
        }),
      });
      if (!res.ok) throw new Error(`AniList ${res.status}`);
      const list: AnilistHit[] = (await res.json())?.data?.Page?.media ?? [];
      const wantMovie = wantsAnimeMovie(req);
      const filtered = list.filter((m) =>
        Boolean(m.idMal)
        && m.format !== "MUSIC"
        && (wantMovie ? m.format === "MOVIE" || m.format === "OVA" || m.format === "SPECIAL" : m.format !== "MOVIE"),
      );
      if (season > 1) {
        // A later season's search also brings the first one, and often nothing else: take only the
        // entry that is this season by name, number and year.
        const cards = filtered.map((m): EntryCard & { idMal: number | null } => ({
          idMal: m.idMal,
          titles: [m.title?.romaji, m.title?.english, m.title?.native, ...(m.synonyms ?? [])].filter((t): t is string => !!t),
          type: m.format,
          year: m.seasonYear ?? 0,
          eps: m.episodes ?? 0,
        }));
        const idMal = pickEntryCard(cards, await animeEntryFor(req, signal))?.card.idMal;
        if (!idMal) throw new Error("no MAL match");
        return idMal;
      }
      const pool = filtered.length ? filtered : list.filter((m) => Boolean(m.idMal) && m.format !== "MUSIC");
      const mediaYear = req.media.year;
      const byYear = mediaYear != null ? pool.find((m) => m.seasonYear && Math.abs(m.seasonYear - mediaYear) <= 1) : undefined;
      // The top search hit is only a fallback when nothing says it is another release: one with a
      // known, different year is a remake or another entry of the same name, not this title.
      const top = pool[0];
      const topIsOther = mediaYear != null && !!top?.seasonYear && Math.abs(top.seasonYear - mediaYear) > 1;
      const idMal = (byYear ?? (topIsOther ? undefined : top))?.idMal ?? null;
      if (!idMal) throw new Error("no MAL match");
      return idMal;
    });
  } catch {
    return null;
  }
}

export const animeDirectProvider: SourceProvider = {
  id: "hianime",
  name: "HiAnime",
  category: "external",
  priority: 26,
  timeoutMs: 12_000,
  isEnabled: (s) => native && !s.disabledSources?.includes("hianime"),
  async find(req: PlaybackRequest, _s, signal): Promise<StreamCandidate[]> {
    if (!isAnimeTarget(req) || signal.aborted) return [];

    let mal: number | null = req.media.malId ?? null;
    let ep = req.courEpisode;
    if (!mal || (ep == null && req.media.key.startsWith("tmdb:"))) {
      const mapped = await resolveCourEpisodeMapping(req, signal);
      if (signal.aborted) return [];
      if (!mal && mapped.malId) mal = mapped.malId;
      if (ep == null && (mapped.malId || mapped.anilistId)) {
        ep = mapped.courEpisode;
      }
    }
    if (!mal) {
      mal = await malIdFor(req, signal);
    }
    if (!mal || signal.aborted) return [];
    ep = ep ?? req.episode ?? 1;
    const audio = req.audio ?? "sub";
    const page = `${HOST}/stream/mal/${mal}/${ep}/${audio}`;
    const res = await fetchWithAbort(page, { Referer: `${HOST}/`, Origin: HOST, "User-Agent": DEFAULT_UA }, undefined, signal, 10_000);
    if (signal.aborted || res.status === 404 || res.status === 410) return [];
    // Down or refusing us is a failure, not "no such episode": the server's record has to see it.
    if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
    const blob = res.body.match(/window\.__P="([^"]*)"/)?.[1];
    if (!blob) return [];
    const cfg = decodeConfig(blob);
    const src = typeof cfg?.src === "string" ? cfg.src : undefined;
    if (!src) return [];
    const subtitles: SubtitleTrack[] = (Array.isArray(cfg?.subtitles) ? cfg.subtitles : [])
      .filter(
        (s): s is DecodedSubtitle & { src: string } =>
          typeof s?.src === "string" && s.src.length > 0 && !isThumbnailSubtitleUrl(s.src, s.kind),
      )
      .map((s) => {
        const cleanLabel = String(s.label ?? "Subtitles").replace(/\s*\(-.*\)$/, "").trim() || "Subtitles";
        // The player mislabels every track's lang as "en"; the label (or URL) is the reliable part.
        const meta = inferSubtitleMeta(s.src, undefined, cleanLabel);
        const lang = langBase(meta.lang !== "und" ? meta.lang : (s.label ?? s.lang ?? "und"));
        return {
          lang,
          label: cleanLabel === "Subtitles" && meta.label !== "Subtitles" ? meta.label : cleanLabel,
          url: proxyUrl(s.src, STREAM_HEADERS, HOST),
          ...(meta.format ? { format: meta.format } : {}),
          isDefault: Boolean(s.default || meta.isDefault),
          isForced: meta.isForced,
          isHearingImpaired: meta.isHearingImpaired,
          source: "stream",
        };
      });
    const sk = cfg?.skip ?? {};
    const range = (r?: DecodedRange): [number, number] | undefined =>
      r && typeof r.start === "number" && typeof r.end === "number" && r.end > r.start ? [r.start, r.end] : undefined;
    return [
      {
        providerId: "hianime",
        providerName: "HiAnime",
        label: `Episode ${ep} · ${audio === "dub" ? "English dub" : "Japanese · subtitled"}`,
        url: proxyUrl(src, STREAM_HEADERS, HOST),
        pageUrl: page,
        headers: STREAM_HEADERS,
        kind: "hls",
        via: "direct",
        audio,
        subtitles,
        skip: { intro: range(sk.intro), outro: range(sk.outro) },
      },
    ];
  },
};
