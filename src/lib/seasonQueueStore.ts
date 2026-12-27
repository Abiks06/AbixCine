import { compactSnapshot } from "./downloads";
import type { Audio, DownloadFormat, DownloadQualityPolicy } from "./settings";
import type { Episode, MediaDetail } from "./types";

/**
 * The season queue on this PC: episodes whose server is still to be found, and the ones no server
 * had. It used to live in memory only, so closing the app halfway through a season silently lost the
 * rest of it. (An episode whose download has started is in the engine's own queue.)
 */

/** What was asked for, fixed when it was asked: a later change in Settings doesn't reach it. */
export interface EpisodeOrder {
  canonicalKey: string;
  season: number;
  episode: Pick<Episode, "number" | "title" | "season">;
  audio?: Audio;
  preferredQuality: number;
  preferredFormat: DownloadFormat;
  qualityPolicy: DownloadQualityPolicy;
}

export interface UnavailableEpisode extends EpisodeOrder {
  title: string;
  at: number;
}

export interface SavedQueue {
  waiting: EpisodeOrder[];
  unavailable: UnavailableEpisode[];
  /** Enough of each show to find its episodes again without asking the catalogue. */
  shows: Record<string, MediaDetail>;
}

const KEY = "abx.seasonQueue.v1";
/** Far more than anyone queues by hand; a list this long is a mistake somewhere. */
const MAX = 500;

const isOrder = (o: unknown): o is EpisodeOrder => {
  const x = o as Partial<EpisodeOrder> | null;
  return !!x && typeof x.canonicalKey === "string" && Number.isFinite(x.season) && Number.isFinite(x.episode?.number) && Number.isFinite(x.preferredQuality);
};

export function loadSeasonQueue(): SavedQueue {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<SavedQueue>;
    const shows = raw.shows && typeof raw.shows === "object" ? raw.shows : {};
    const known = (o: unknown): o is EpisodeOrder => isOrder(o) && !!shows[o.canonicalKey]?.title;
    return {
      waiting: (Array.isArray(raw.waiting) ? raw.waiting : []).filter(known),
      unavailable: (Array.isArray(raw.unavailable) ? raw.unavailable : []).filter((o): o is UnavailableEpisode => known(o)),
      shows,
    };
  } catch {
    return { waiting: [], unavailable: [], shows: {} };
  }
}

let lastSaved = "";

export function saveSeasonQueue(waiting: EpisodeOrder[], unavailable: UnavailableEpisode[], shows: ReadonlyMap<string, MediaDetail>): void {
  const orders = waiting.slice(0, MAX).map(({ canonicalKey, season, episode, audio, preferredQuality, preferredFormat, qualityPolicy }) => ({
    canonicalKey,
    season,
    episode: { number: episode.number, title: episode.title, season: episode.season },
    audio,
    preferredQuality,
    preferredFormat,
    qualityPolicy,
  }));
  const missed = unavailable.slice(-MAX);
  // Called on every step of the queue: writing the shows again each time is the costly part.
  const sig = JSON.stringify([orders, missed]);
  if (sig === lastSaved) return;
  try {
    if (!orders.length && !missed.length) {
      localStorage.removeItem(KEY);
    } else {
      const wanted = new Set([...orders, ...missed].map((o) => o.canonicalKey));
      const kept: Record<string, Partial<MediaDetail>> = {};
      for (const key of wanted) {
        const d = shows.get(key);
        if (d) kept[key] = { ...compactSnapshot(d, d), cast: [], crew: [], related: [] };
      }
      localStorage.setItem(KEY, JSON.stringify({ waiting: orders, unavailable: missed, shows: kept }));
    }
    lastSaved = sig;
  } catch {
    /* storage full: the queue still runs, it just won't outlive the app */
  }
}

/** Vitest only: a new start of the app. */
export function __forgetSavedSignature(): void {
  lastSaved = "";
}
