import { useSyncExternalStore } from "react";
import { push, registerSync, fetchSync, unsentSettings } from "./account";
import { clearSubTrackMemory } from "./subtitles";
import type { ThemeId } from "./themes";

export type Audio = "sub" | "dub";
export type DownloadFormat = "mp4" | "mkv";
export type DownloadQualityPolicy = "ask" | "strict" | "best";

export function normalizeDownloadFormat(raw: unknown): DownloadFormat {
  return typeof raw === "string" && raw.trim().toLowerCase() === "mkv" ? "mkv" : "mp4";
}

export function normalizeDownloadQualityPolicy(raw: unknown): DownloadQualityPolicy {
  if (typeof raw !== "string") return "ask";
  const v = raw.trim().toLowerCase();
  if (v === "strict") return "strict";
  if (v === "best") return "best";
  return "ask";
}

export function getDownloadQuality(s: Pick<Settings, "preferredQuality" | "downloadQuality">): number {
  return s.downloadQuality ?? s.preferredQuality;
}

export interface SyncedSubtitlePref {
  on?: boolean;
  mode?: "auto" | "on" | "off";
  lang?: string;
  secondaryLang?: string;
  size?: "xs" | "s" | "m" | "l" | "xl";
  font?: "sans" | "serif" | "mono" | "rounded";
  color?: string;
  bg?: "glass" | "box" | "none";
  bgOpacity?: number;
  edge?: "shadow" | "outline" | "raised" | "none";
  bottomPct?: number;
  lineHeight?: number;
  preferHearingImpaired?: "any" | "avoid" | "prefer";
  autoFetchOnline?: boolean;
}

export interface Settings {
  tmdbKey: string;
  libraryPaths: string[];
  /** Device-only dedicated folder for downloaded offline titles (auto-sorted into subfolders). */
  downloadsPath?: string;
  jellyfin: { url: string; apiKey: string; enabled: boolean };
  preferredQuality: number; // 2160 | 1080 | 720
  /** Preferred resolution for offline downloads; falls back to preferredQuality if unset. */
  downloadQuality?: number;
  /** Preferred container format for offline downloads ("mp4" or "mkv"). */
  downloadFormat?: DownloadFormat;
  /** Behavior when no server provides the chosen download quality: "ask" | "strict" | "best". */
  downloadQualityPolicy?: DownloadQualityPolicy;
  /** Slow downloads while something is streaming (on unless set to false). Device only. */
  yieldDownloads?: boolean;
  /** Most space Smart Offline may use, in GB, across all shows; 0 or unset: no limit. Device only. */
  smartOfflineMaxGb?: number;
  /** What Smart Offline starts with when it is turned on for a show. Device only. */
  smartOfflineKeepNext?: number;
  smartOfflineCleanup?: "watched" | "day" | "never";
  autoplayNext: boolean;
  reduceMotion: boolean;
  /** Jump past an episode's opening song when its timing is known (a "Watch intro" button undoes it). */
  autoSkipIntro?: boolean;
  /** Default audio for anime. */
  animeAudio: Audio;
  /** Per-title override, so switching one show to dub doesn't change the rest. */
  audioByTitle: Record<string, Audio>;
  /** IDs of disabled source providers (e.g. from availableSources). */
  disabledSources: string[];
  /** Synced subtitle appearance and language preferences (mirrored with abx.subs.v1). */
  subtitlePref?: SyncedSubtitlePref;
  /** Optional local-only SubDL API key for online subtitle search (never synced). */
  subdlApiKey?: string;
  /** TV mode for a screen across the room: off, on while a controller is connected, or always. Device only. */
  tvMode?: "off" | "auto" | "on";
  /** Cinema glow: the letterbox bars take the colour of the picture's edges. Device only. */
  cinemaGlow?: boolean;
  /** The new Home plays a title's trailer when you rest on it (on unless set to false). Device only. */
  previewTrailers?: boolean;
  /** Visual archive color grade theme. */
  theme?: ThemeId;
  /** Adapt accent highlights dynamically from the focused show's poster/backdrop. */
  dynamicLight?: boolean;
}

/** Settings that follow the account. Library folders and server credentials stay on this device. */
const SYNCED: (keyof Settings)[] = [
  "preferredQuality",
  "downloadQuality",
  "downloadFormat",
  "downloadQualityPolicy",
  "autoplayNext",
  "autoSkipIntro",
  "reduceMotion",
  "animeAudio",
  "audioByTitle",
  "disabledSources",
  "subtitlePref",
  "theme",
  "dynamicLight",
];

/** Servers AbixCine no longer has. Older versions and other devices may still list them as switched off. */
const REMOVED_SOURCES = new Set([
  "animeheaven", "vidsrccc", "vidsrcto", "2embed", "multiembed", "vidsrcrip",
  "nontongo", "spencerdevs", "autoembedpro", "vidrock-embed", "zxcstream-embed", "hexa",
]);

const DEFAULTS: Settings = {
  tmdbKey: import.meta.env.VITE_TMDB_KEY ?? "",
  libraryPaths: [],
  jellyfin: { url: "", apiKey: "", enabled: false },
  preferredQuality: 1080,
  downloadFormat: "mp4",
  downloadQualityPolicy: "ask",
  autoplayNext: true,
  reduceMotion: false,
  animeAudio: "sub",
  audioByTitle: {},
  disabledSources: [],
  theme: "noir",
  dynamicLight: true,
};

const KEY = "abx.settings.v1";
const SUBS_KEY = "abx.subs.v1";
const SUB_PREF_EVENT = "abx:subpref";
const listeners = new Set<() => void>();

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function cleanSubtitleRecord(raw: unknown): SyncedSubtitlePref | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
      out[k] = v;
    }
  }
  return out as SyncedSubtitlePref;
}

function mirrorSubtitlePref(incoming: unknown, preferExisting = false): SyncedSubtitlePref | undefined {
  const clean = cleanSubtitleRecord(incoming);
  if (!clean) return undefined;
  let existingRaw: string | null;
  let existing: Record<string, unknown> = {};
  try {
    existingRaw = localStorage.getItem(SUBS_KEY);
    if (existingRaw) {
      const parsed = JSON.parse(existingRaw);
      if (isPlainRecord(parsed)) existing = parsed;
    }
  } catch {
    return clean;
  }
  const merged = (preferExisting ? { ...clean, ...existing } : { ...existing, ...clean }) as SyncedSubtitlePref;
  try {
    const nextRaw = JSON.stringify(merged);
    if (nextRaw !== existingRaw) {
      localStorage.setItem(SUBS_KEY, nextRaw);
      if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
        window.dispatchEvent(new CustomEvent(SUB_PREF_EVENT, { detail: merged }));
      }
    }
  } catch {
    /* storage unavailable */
  }
  return merged;
}

function normalizeDisabledSources(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids = raw.filter((id): id is string => typeof id === "string");
  // Switching the Hexa page off also switched off the direct Hexa server, which stays.
  if (ids.includes("hexa")) ids.push("hexa-direct");
  return [...new Set(ids)].filter((id) => !REMOVED_SOURCES.has(id));
}

/** 480p was a choice until SD became a fallback only: it means "the smallest there is", now 720p. */
function normalizeQualityChoice(v: number): number {
  return v > 0 && v < 720 ? 720 : v;
}

function normalizeMaxGb(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

function load(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Settings>;
      const subtitlePref = parsed.subtitlePref !== undefined ? mirrorSubtitlePref(parsed.subtitlePref, true) : undefined;
      return {
        ...DEFAULTS,
        ...parsed,
        preferredQuality: normalizeQualityChoice(parsed.preferredQuality ?? DEFAULTS.preferredQuality),
        ...(parsed.downloadQuality != null ? { downloadQuality: normalizeQualityChoice(parsed.downloadQuality) } : {}),
        smartOfflineMaxGb: normalizeMaxGb(parsed.smartOfflineMaxGb),
        downloadFormat: normalizeDownloadFormat(parsed.downloadFormat),
        downloadQualityPolicy: normalizeDownloadQualityPolicy(parsed.downloadQualityPolicy),
        ...(subtitlePref ? { subtitlePref } : { subtitlePref: undefined }),
        disabledSources: normalizeDisabledSources(parsed.disabledSources),
      };
    }
  } catch {
    /* storage unavailable: fall back to defaults */
  }
  return DEFAULTS;
}

let current = load();

export const getSettings = () => current;

function apply(patch: Partial<Settings>) {
  const { subtitlePref: rawSubPref, ...rest } = patch;
  const subtitlePref = rawSubPref !== undefined ? mirrorSubtitlePref(rawSubPref, false) : undefined;
  current = {
    ...current,
    ...rest,
    ...(rest.preferredQuality != null ? { preferredQuality: normalizeQualityChoice(rest.preferredQuality) } : {}),
    ...(rest.downloadQuality != null ? { downloadQuality: normalizeQualityChoice(rest.downloadQuality) } : {}),
    smartOfflineMaxGb: normalizeMaxGb(rest.smartOfflineMaxGb ?? current.smartOfflineMaxGb),
    downloadFormat: normalizeDownloadFormat(rest.downloadFormat ?? current.downloadFormat),
    downloadQualityPolicy: normalizeDownloadQualityPolicy(rest.downloadQualityPolicy ?? current.downloadQualityPolicy),
    ...(subtitlePref !== undefined ? { subtitlePref } : {}),
    disabledSources: normalizeDisabledSources(rest.disabledSources ?? current.disabledSources),
  };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* ignore */
  }
  listeners.forEach((l) => l());
}

export function applyRemoteSettings(remote: Record<string, unknown> | undefined | null) {
  if (!isPlainRecord(remote)) return;
  const clean = Object.fromEntries(Object.entries(remote).filter(([k]) => SYNCED.includes(k as keyof Settings)));
  if (Object.keys(clean).length) apply(clean as Partial<Settings>);
}

export function updateSettings(patch: Partial<Settings>) {
  apply(patch);
  const synced = Object.fromEntries(
    Object.entries(patch)
      .filter(([k]) => SYNCED.includes(k as keyof Settings))
      .map(([k, v]) => [k, k === "subtitlePref" ? current.subtitlePref : v])
      .filter(([, v]) => v !== undefined),
  );
  if (Object.keys(synced).length) push("/settings", "PUT", synced);
}

export function audioFor(mediaKey: string, fallbackKeys?: (string | undefined)[]): Audio {
  if (current.audioByTitle[mediaKey]) return current.audioByTitle[mediaKey];
  if (fallbackKeys) {
    for (const k of fallbackKeys) {
      if (k && current.audioByTitle[k]) return current.audioByTitle[k];
    }
  }
  return current.animeAudio;
}
export function setAudioFor(mediaKey: string, a: Audio, aliasKeys?: (string | undefined)[]) {
  const next: Record<string, Audio> = { ...current.audioByTitle, [mediaKey]: a };
  if (aliasKeys) {
    for (const k of aliasKeys) {
      if (k) next[k] = a;
    }
  }
  updateSettings({ audioByTitle: next });
}

export function toggleSource(id: string, enabled: boolean) {
  const disabled = current.disabledSources ?? [];
  const nextDisabled = enabled ? disabled.filter((x) => x !== id) : [...new Set([...disabled, id])];
  updateSettings({ disabledSources: nextDisabled });
}

export function isSourceEnabled(id: string): boolean {
  return !(current.disabledSources ?? []).includes(id);
}

registerSync({
  pull: () =>
    fetchSync()
      .then((s) => {
        if (!isPlainRecord(s.settings)) return;
        // A choice made here that is still on its way up is newer than the server's.
        const mine = new Set(unsentSettings());
        applyRemoteSettings(Object.fromEntries(Object.entries(s.settings).filter(([k]) => !mine.has(k))));
      })
      .catch(() => {}),
  // Per-show sub/dub choices belong to the account that made them. Device settings (quality,
  // motion, folders, servers) stay, so signing out doesn't reconfigure the PC.
  clear: () => {
    apply({ audioByTitle: {} });
    // Per-title subtitle picks (up to 120 titles) are the same kind of account data.
    clearSubTrackMemory();
  },
});

/** Notified on every settings change (for engines outside React, such as Smart Offline). */
export function subscribeSettings(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useSettings(): Settings {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
  );
}
