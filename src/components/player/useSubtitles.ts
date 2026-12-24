/**
 * Subtitles for the player: every track source (stream, native, embedded, files you drop,
 * online search), the primary + dual selection with per-show memory, timing offsets, and the
 * cue engine that drives the overlay. The stream's own tracks come from the controller
 * (src/player/textTracks.ts), which also reads the chosen ones.
 */
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createHlsSideLoader } from "../../lib/hlsSideSubs";
import { SUB_PREF_EVENT, activeCuesAt, nextCueBoundaryAfter, cuesToVtt, decodeSubtitle, langBase, loadSubPref, loadSubTrackMemory, normalizeSubPref, parseSubtitles, pickBestSubtitleIndex, saveSubPref, saveSubTrackMemory, shouldAutoEnableSubtitles, type SubPref, type SubtitleCue } from "../../lib/subtitles";
import {
  fetchAndParseSubtitle,
  searchOnlineSubtitles,
  type OnlineSubtitleResult,
} from "../../lib/subtitleProviders";
import { usePlayerStore } from "../../player/usePlayerStore";
import { normalizeMatchTitle } from "../../sources/titleMatch";
import { getSettings, updateSettings, type Audio } from "../../lib/settings";
import { refreshDownloads } from "../../lib/downloads";
import { codecToSubtitleFormat, inferSubtitleMeta, type EmbeddedSubtitle, type SubtitleFormat } from "../../sources/types";
import { type UnifiedSubTrack } from "../SubtitleSheet";
import { SUB_FILE_EXT_RX, cueSignature, inferUserSubLang, textTrackToCues, type ExtractedSubtitleResult, type TrackCueCache, type EpisodeNav } from "./shared";
import { couldNot, plainReason } from "../../lib/errorText";
import type { PlayerController } from "../../player/controller";
import type { PlayerMedia } from "./shared";

/** What the ids of subtitles found online start with. */
const ONLINE_ID = "online-";
// One empty value for good: a new one on every render would run every effect that lists it again.
const NO_TRACKS: UnifiedSubTrack[] = [];
const NO_TRACK_DATA: Record<string, TrackCueCache> = {};

export interface SubtitlesContext {
  pc: PlayerController;
  media: PlayerMedia | undefined;
  title: string;
  originalLanguage: string | undefined;
  audio: Audio | undefined;
  season: number | undefined;
  episode: number | undefined;
  episodes: EpisodeNav | undefined;
  playing: boolean;
}

export function useSubtitles({ pc, media, title, originalLanguage, audio, season, episode, episodes, playing }: SubtitlesContext) {
  const { source: cur, sourceKey, videoGen, manifestReady, streamSubs: hlsSubs, nativeSubs } = usePlayerStore(pc.store);
  const isEmbed = cur?.kind === "embed";
  const flash = pc.notify;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /* -------------------------------------------------------------- subtitles */

  const [pref, setPref] = useState<SubPref>(() => loadSubPref());
  const prefRef = useRef(pref);
  prefRef.current = pref;

  const patchPref = useCallback((patch: Partial<SubPref>) => {
    const syncedPatch: Partial<SubPref> =
      patch.on !== undefined && patch.mode === undefined
        ? { ...patch, mode: patch.on ? (prefRef.current.mode === "off" ? "on" : prefRef.current.mode) : "off" }
        : patch;
    const next = normalizeSubPref({ ...prefRef.current, ...syncedPatch });
    prefRef.current = next;
    setPref(next);
    saveSubPref(next);
    updateSettings({ subtitlePref: next });
  }, []);

  useEffect(() => {
    const syncFromStorage = () => setPref(loadSubPref());
    const onStorage = (e: StorageEvent) => {
      if (!e.key || e.key === "abx.subs.v1") syncFromStorage();
    };
    window.addEventListener(SUB_PREF_EVENT, syncFromStorage);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(SUB_PREF_EVENT, syncFromStorage);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const epSeason = season ?? episodes?.season;
  const epNumber = episode ?? episodes?.episode;
  const epRef = useRef<{ season?: number; episode?: number }>({});
  epRef.current = { season: epSeason ?? undefined, episode: epNumber ?? undefined };
  const showMemoryKey = useMemo(
    () =>
      media?.canonicalKey ||
      media?.key ||
      (media?.tmdbId ? `tmdb:${media.kind ?? "media"}:${media.tmdbId}` : "") ||
      (media?.imdbId ? `imdb:${media.imdbId}` : "") ||
      cur?.localPath ||
      title ||
      "",
    [media?.canonicalKey, media?.key, media?.tmdbId, media?.imdbId, media?.kind, cur?.localPath, title],
  );
  const subMemoryKey = useMemo(() => {
    if (!showMemoryKey) return "";
    return epNumber != null ? `${showMemoryKey}:s${epSeason ?? 0}e${epNumber}` : showMemoryKey;
  }, [showMemoryKey, epSeason, epNumber]);
  const showMemoryKeyRef = useRef(showMemoryKey);
  showMemoryKeyRef.current = showMemoryKey;
  const subMemoryKeyRef = useRef(subMemoryKey);
  subMemoryKeyRef.current = subMemoryKey;

  const persistTrackMemory = useCallback((entry: {
    selectedLang?: string;
    selectedLabel?: string;
    secondaryLang?: string;
    offsetSec?: number;
    secondaryOffsetSec?: number;
    enabled?: boolean;
  }) => {
    const key = subMemoryKeyRef.current;
    if (!key) return;
    saveSubTrackMemory(key, entry);
    // Persist language / track selection / enabled toggle show-wide so moving S1E3 -> S1E4 keeps your subtitle choice.
    const showKey = showMemoryKeyRef.current;
    if (showKey && showKey !== key) {
      const { offsetSec: _o, secondaryOffsetSec: _so, ...showEntry } = entry;
      if (Object.keys(showEntry).length > 0) saveSubTrackMemory(showKey, showEntry);
    }
  }, []);

  const activeCurUrl = cur?.url ?? "";
  const activeCurUrlRef = useRef(activeCurUrl);
  activeCurUrlRef.current = activeCurUrl;
  // Which stream this is, independent of its URL: a refreshed CDN token on the same server keeps
  // its identity, so the viewer's subtitle, audio and pause choices must survive it.
  const streamIdentity = cur ? `${sourceKey}::${cur.localPath ?? ""}` : "";
  const streamIdentityRef = useRef(streamIdentity);
  streamIdentityRef.current = streamIdentity;
  const subsIdentityRef = useRef("");
  /** The film or episode the loaded subtitles are for. */
  const subsTitleRef = useRef("");

  const [embeddedSubsState, setEmbeddedSubsState] = useState<{ url: string; tracks: UnifiedSubTrack[] }>({ url: "", tracks: [] });
  const [onlineSubsState, setOnlineSubsState] = useState<{ url: string; tracks: UnifiedSubTrack[] }>({ url: "", tracks: [] });
  const [addedSubs, setAddedSubs] = useState<UnifiedSubTrack[]>([]);
  const [trackDataState, setTrackDataState] = useState<{ url: string; data: Record<string, TrackCueCache> }>({ url: "", data: {} });

  const embeddedSubs = embeddedSubsState.url === activeCurUrl ? embeddedSubsState.tracks : NO_TRACKS;
  const onlineSubs = onlineSubsState.url === activeCurUrl ? onlineSubsState.tracks : NO_TRACKS;
  const trackData = trackDataState.url === activeCurUrl ? trackDataState.data : NO_TRACK_DATA;

  const appendOnlineSub = useCallback((url: string, track: UnifiedSubTrack) => {
    setOnlineSubsState((prev) => {
      const list = prev.url === url ? prev.tracks : [];
      return list.some((t) => t.id === track.id) ? { url, tracks: list } : { url, tracks: [...list, track] };
    });
  }, []);
  const patchTrackData = useCallback((url: string, id: string, entry: TrackCueCache) => {
    setTrackDataState((prev) => ({
      url,
      data: prev.url === url ? { ...prev.data, [id]: entry } : { [id]: entry },
    }));
  }, []);

  const trackDataRef = useRef(trackData);
  trackDataRef.current = trackData;
  const trackCtlsRef = useRef(new Map<string, AbortController>());
  const sourceGenRef = useRef(0);

  const candidateSubs = useMemo<UnifiedSubTrack[]>(() => {
    const list = cur?.subtitles;
    if (!list?.length || isEmbed) return [];
    const counts = new Map<string, number>();
    return list.map((s, i) => {
      const baseLabel = s.label || s.lang || `Track ${i + 1}`;
      const n = (counts.get(baseLabel) ?? 0) + 1;
      counts.set(baseLabel, n);
      const label = n > 1 ? `${baseLabel} ${n}` : baseLabel;
      const origin: UnifiedSubTrack["origin"] =
        s.source ?? (s.streamIndex != null || s.url.startsWith("embedded://") ? "embedded" : cur?.providerId === "local" ? "sidecar" : "stream");
      return {
        id: `cand-${i}`,
        label,
        lang: s.lang || "und",
        origin,
        format: s.format,
        isDefault: s.isDefault,
        isForced: s.isForced,
        isHearingImpaired: s.isHearingImpaired,
        url: s.url,
        streamIndex: s.streamIndex,
      };
    });
  }, [cur?.subtitles, cur?.providerId, isEmbed]);

  // Lazily discover embedded MKV/MP4 text subtitles AFTER playback attaches so downloadsProvider
  // never blocks first video frame on ffprobe.exe.
  useEffect(() => {
    const localPath = cur?.localPath;
    if (!localPath || isEmbed || !isTauri()) return;
    const alreadyHasEmbedded = candidateSubs.some((t) => t.origin === "embedded");
    if (alreadyHasEmbedded) return;
    // Sidecar-bundled MP4s downloaded by AbixCine carry external .vtt/.srt files, not embedded tracks.
    if (/\.mp4$/i.test(localPath) && candidateSubs.some((t) => t.origin === "sidecar")) return;
    let cancelled = false;
    const url = activeCurUrl;
    void invoke<EmbeddedSubtitle[]>("probe_local_subtitles", { path: localPath })
      .then((raw) => {
        if (cancelled || !mountedRef.current || !Array.isArray(raw)) return;
        const tracks: UnifiedSubTrack[] = raw
          .filter((s) => s && s.isText !== false && typeof s.index === "number")
          .map((s) => {
            const rawTitle = s.title?.trim() || undefined;
            const meta = inferSubtitleMeta("", s.lang ?? undefined, rawTitle);
            const format = codecToSubtitleFormat(s.codec) ?? meta.format;
            const isDefault = Boolean(s.isDefault || meta.isDefault);
            const isForced = Boolean(s.isForced || meta.isForced);
            const isHearingImpaired = Boolean(s.isHearingImpaired || meta.isHearingImpaired);
            const langOnlyLabel = meta.lang !== "und" ? inferSubtitleMeta("", meta.lang).label : "Subtitles";
            let label = meta.label;
            if (rawTitle && meta.lang !== "und" && !rawTitle.toLowerCase().includes(langOnlyLabel.toLowerCase())) {
              label = `${langOnlyLabel} · ${rawTitle}`;
            }
            if (isForced && !/forced|signs/i.test(label)) label = `${label} · Forced`;
            if (isHearingImpaired && !/\b(?:sdh|hi|cc)\b|hearing/i.test(label)) label = `${label} · SDH`;
            return {
              id: `emb-${s.index}`,
              label,
              lang: meta.lang,
              origin: "embedded" as const,
              ...(format ? { format } : {}),
              isDefault,
              isForced,
              isHearingImpaired,
              url: `embedded://${s.index}`,
              streamIndex: s.index,
            };
          });
        if (tracks.length > 0) {
          setEmbeddedSubsState({ url, tracks });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [cur?.localPath, activeCurUrl, candidateSubs, isEmbed, mountedRef]);

  const subTracks = useMemo<UnifiedSubTrack[]>(() => {
    const raw = [...hlsSubs, ...nativeSubs, ...candidateSubs, ...embeddedSubs, ...onlineSubs, ...addedSubs];
    return raw.map((t) => {
      const d = trackData[t.id];
      return d ? { ...t, ...d } : t;
    });
  }, [hlsSubs, nativeSubs, candidateSubs, embeddedSubs, onlineSubs, addedSubs, trackData]);
  const subTracksRef = useRef(subTracks);
  subTracksRef.current = subTracks;

  const trackStructureKey = useMemo(
    () => [...hlsSubs, ...nativeSubs, ...candidateSubs, ...embeddedSubs, ...onlineSubs, ...addedSubs].map((t) => t.id).join("|"),
    [hlsSubs, nativeSubs, candidateSubs, embeddedSubs, onlineSubs, addedSubs],
  );

  const [selectedSub, setSelectedSub] = useState<string | null>(null);
  const selectedSubRef = useRef<string | null>(null);
  selectedSubRef.current = selectedSub;
  const [secondarySub, setSecondarySub] = useState<string | null>(null);
  const secondarySubRef = useRef<string | null>(null);
  secondarySubRef.current = secondarySub;

  const pendingSub = useRef<string | null>(null);
  const pendingSecondary = useRef<string | null>(null);
  /** Once the viewer picks a track on this source, stop auto-choosing for them. */
  const manualSub = useRef(false);
  const manualSecondary = useRef(false);
  const lastActiveSubRef = useRef<{ prim: string; sec: string | null } | null>(null);

  const [offset, setOffset] = useState(() => (subMemoryKey ? loadSubTrackMemory(subMemoryKey)?.offsetSec ?? 0 : 0));
  const offsetRef = useRef(offset);
  offsetRef.current = offset;
  // The second (dual) subtitle often comes from another release with its own timing.
  const [secOffset, setSecOffset] = useState(() => (subMemoryKey ? loadSubTrackMemory(subMemoryKey)?.secondaryOffsetSec ?? 0 : 0));
  const secOffsetRef = useRef(secOffset);
  secOffsetRef.current = secOffset;
  const [timingShiftUnsupported, setTimingShiftUnsupported] = useState(false);
  const timingShiftUnsupportedRef = useRef(false);

  const [activePrimaryCues, setActivePrimaryCues] = useState<SubtitleCue[]>([]);
  const [activeSecondaryCues, setActiveSecondaryCues] = useState<SubtitleCue[]>([]);
  const lastSigRef = useRef({ prim: "", sec: "" });

  const [onlineResults, setOnlineResults] = useState<OnlineSubtitleResult[]>([]);
  const [onlineLoading, setOnlineLoading] = useState(false);
  const [onlineSearched, setOnlineSearched] = useState(false);
  const [onlineError, setOnlineError] = useState<string | null>(null);
  const [loadingOnlineId, setLoadingOnlineId] = useState<string | null>(null);
  const [loadedOnlineMap, setLoadedOnlineMap] = useState<Map<string, string>>(() => new Map());
  const searchCtlRef = useRef<AbortController | null>(null);
  const loadOnlineCtlsRef = useRef(new Set<AbortController>());
  const autoFetchedRef = useRef(new Set<string>());
  const [savingTrackId, setSavingTrackId] = useState<string | null>(null);
  const [savedTrackIds, setSavedTrackIds] = useState<Set<string>>(() => new Set());

  const ensureTrackLoaded = useCallback(async (track: UnifiedSubTrack) => {
    if (track.origin === "hls" || track.origin === "native" || track.origin === "user") return;
    if (track.cues) return;
    const existing = trackDataRef.current[track.id];
    if (existing?.cues || existing?.loading) return;
    const activeUrl = activeCurUrlRef.current;

    if (track.origin === "embedded" && track.streamIndex != null) {
      const localPath = pc.snap.source?.localPath;
      if (!localPath) {
        patchTrackData(activeUrl, track.id, { loading: false, error: "Local file path unavailable" });
        return;
      }
      const ctl = new AbortController();
      trackCtlsRef.current.set(track.id, ctl);
      const gen = sourceGenRef.current;
      patchTrackData(activeUrl, track.id, { loading: true, error: undefined });
      try {
        const res = await invoke<ExtractedSubtitleResult>("extract_local_subtitle", {
          path: localPath,
          streamIndex: track.streamIndex,
        });
        if (ctl.signal.aborted || gen !== sourceGenRef.current || !mountedRef.current) return;
        const parsed = parseSubtitles(res.content, res.format);
        patchTrackData(activeUrl, track.id, { cues: parsed.cues, raw: res.content, format: parsed.format, loading: false, error: undefined });
      } catch (e) {
        if (ctl.signal.aborted || gen !== sourceGenRef.current || !mountedRef.current) return;
        const msg = plainReason(e) || "it couldn't be read";
        patchTrackData(activeUrl, track.id, { loading: false, error: msg });
        if (selectedSubRef.current === track.id || secondarySubRef.current === track.id) {
          flash(couldNot("read that subtitle", e));
        }
      } finally {
        if (trackCtlsRef.current.get(track.id) === ctl) trackCtlsRef.current.delete(track.id);
      }
      return;
    }

    const url = track.url;
    if (!url || url.startsWith("embedded://")) return;
    const ctl = new AbortController();
    trackCtlsRef.current.set(track.id, ctl);
    const gen = sourceGenRef.current;
    patchTrackData(activeUrl, track.id, { loading: true, error: undefined });
    try {
      const parsed = await fetchAndParseSubtitle(url, { formatHint: track.format, lang: track.lang, signal: ctl.signal });
      if (ctl.signal.aborted || gen !== sourceGenRef.current || !mountedRef.current) return;
      patchTrackData(activeUrl, track.id, { cues: parsed.cues, raw: parsed.raw, format: parsed.format, loading: false, error: undefined });
    } catch (e) {
      if (ctl.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) return;
      if (gen !== sourceGenRef.current || !mountedRef.current) return;
      const msg = plainReason(e) || "it couldn't be read";
      patchTrackData(activeUrl, track.id, { loading: false, error: msg });
      if (selectedSubRef.current === track.id || secondarySubRef.current === track.id) {
        flash(couldNot("load that subtitle", e));
      }
    } finally {
      if (trackCtlsRef.current.get(track.id) === ctl) trackCtlsRef.current.delete(track.id);
    }
  }, [pc, flash, patchTrackData]);

  const applySubPair = useCallback((primId: string | null, secId: string | null) => {
    const list = subTracksRef.current;
    const prim = primId ? list.find((x) => x.id === primId) : undefined;
    const safeSecId = secId && (!prim || secId !== prim.id) ? secId : null;
    const sec = safeSecId ? list.find((x) => x.id === safeSecId) : undefined;

    const finalPrim = prim ? prim.id : null;
    const finalSec = sec ? sec.id : null;
    selectedSubRef.current = finalPrim;
    secondarySubRef.current = finalSec;
    setSelectedSub(finalPrim);
    setSecondarySub(finalSec);

    pc.text.choose(prim, sec);

    if (prim) void ensureTrackLoaded(prim);
    if (sec) void ensureTrackLoaded(sec);
  }, [pc, ensureTrackLoaded]);

  const chooseSub = useCallback((id: string | null) => {
    manualSub.current = true;
    const list = subTracksRef.current;
    const t = id ? list.find((x) => x.id === id) : undefined;
    const curSec = secondarySubRef.current;
    const nextSec = !t ? null : curSec === t.id ? null : curSec;
    if (curSec && !nextSec) manualSecondary.current = true;
    if (t) lastActiveSubRef.current = { prim: t.id, sec: nextSec };
    applySubPair(t ? t.id : null, nextSec);
    const baseLang = t ? langBase(t.lang) : undefined;
    persistTrackMemory(
      t
        ? { enabled: true, selectedLang: baseLang, selectedLabel: t.label }
        : { enabled: false },
    );
    flash(`Subtitles: ${t ? t.label : "Off"}`);
  }, [flash, applySubPair, persistTrackMemory]);

  const chooseSecondary = useCallback((id: string | null) => {
    manualSecondary.current = true;
    const list = subTracksRef.current;
    const t = id ? list.find((x) => x.id === id) : undefined;
    if (t && t.id === selectedSubRef.current) return;
    if (selectedSubRef.current) {
      lastActiveSubRef.current = { prim: selectedSubRef.current, sec: t ? t.id : null };
    }
    applySubPair(selectedSubRef.current, t ? t.id : null);
    const baseLang = t ? langBase(t.lang) : "";
    persistTrackMemory({ secondaryLang: baseLang && baseLang !== "und" ? baseLang : "" });
    flash(t ? `Dual subtitle: ${t.label}` : "Dual subtitle off");
  }, [flash, applySubPair, persistTrackMemory]);

  const findPreferredSub = useCallback((list: UnifiedSubTrack[], p: SubPref) => {
    if (!list.length) return undefined;
    const idx = pickBestSubtitleIndex(list, p, originalLanguage);
    return idx >= 0 ? list[idx] : list[0];
  }, [originalLanguage]);

  const findSecondaryForLang = useCallback((list: UnifiedSubTrack[], wantLang: string, p: SubPref, primaryId: string | null) => {
    const base = langBase(wantLang);
    if (!base || base === "und") return undefined;
    const matching = list.filter((t) => t.id !== primaryId && langBase(t.lang) === base);
    if (!matching.length) return undefined;
    const idx = pickBestSubtitleIndex(matching, { ...p, lang: base }, originalLanguage);
    return idx >= 0 ? matching[idx] : matching[0];
  }, [originalLanguage]);

  // Reset subtitle selection/caches whenever switching streams so auto-pick runs cleanly for the new source.
  useEffect(() => {
    sourceGenRef.current++;
    searchCtlRef.current?.abort();
    searchCtlRef.current = null;
    loadOnlineCtlsRef.current.forEach((ctl) => ctl.abort());
    loadOnlineCtlsRef.current.clear();
    trackCtlsRef.current.forEach((ctl) => ctl.abort());
    trackCtlsRef.current.clear();

    // Same stream with a fresh URL (token refresh): keep what the viewer chose, the online
    // subtitles they loaded and the cues already parsed. Only a different stream starts over.
    const sameStream = !!streamIdentityRef.current && subsIdentityRef.current === streamIdentityRef.current;
    // Another server for the same film: subtitles found online belong to the film, so they stay
    // (the memory of what was chosen picks them again). The old stream's own tracks don't.
    const sameTitle = sameStream || (!!subMemoryKeyRef.current && subsTitleRef.current === subMemoryKeyRef.current);
    subsTitleRef.current = subMemoryKeyRef.current;
    // Whatever was still loading has just been stopped: without this it would say "loading" for good.
    const kept = (data: Record<string, TrackCueCache>) =>
      Object.fromEntries(Object.entries(data).filter(([id, d]) => !d.loading && (sameStream || (sameTitle && id.startsWith(ONLINE_ID)))));
    subsIdentityRef.current = streamIdentityRef.current;

    setOnlineSubsState((prev) => ({ url: activeCurUrl, tracks: sameTitle ? prev.tracks : [] }));
    setTrackDataState((prev) => ({ url: activeCurUrl, data: kept(prev.data) }));
    setOnlineResults([]);
    setOnlineLoading(false);
    setOnlineSearched(false);
    setOnlineError(null);
    setLoadingOnlineId(null);
    setSavingTrackId(null);
    setSavedTrackIds(new Set());
    if (sameStream) return;
    if (!sameTitle) setLoadedOnlineMap(new Map());
    manualSub.current = false;
    manualSecondary.current = false;
    lastActiveSubRef.current = null;
    selectedSubRef.current = null;
    secondarySubRef.current = null;
    setSelectedSub(null);
    setSecondarySub(null);
    lastSigRef.current = { prim: "", sec: "" };
    setActivePrimaryCues([]);
    setActiveSecondaryCues([]);
    timingShiftUnsupportedRef.current = false;
    setTimingShiftUnsupported(false);
    const restoredMemory = subMemoryKeyRef.current ? loadSubTrackMemory(subMemoryKeyRef.current) : null;
    const restoredOffset = restoredMemory?.offsetSec ?? 0;
    offsetRef.current = restoredOffset;
    setOffset(restoredOffset);
    const restoredSecOffset = restoredMemory?.secondaryOffsetSec ?? 0;
    secOffsetRef.current = restoredSecOffset;
    setSecOffset(restoredSecOffset);
  }, [activeCurUrl]);

  // Apply pending user-loaded tracks or auto-pick best primary + optional dual track when available tracks change.
  useEffect(() => {
    const list = subTracksRef.current;
    if (pendingSub.current && list.some((t) => t.id === pendingSub.current)) {
      const id = pendingSub.current;
      pendingSub.current = null;
      chooseSub(id);
      return;
    }
    if (pendingSecondary.current && list.some((t) => t.id === pendingSecondary.current)) {
      const secId = pendingSecondary.current;
      pendingSecondary.current = null;
      chooseSecondary(secId);
      return;
    }
    if (manualSub.current) return;

    const p = prefRef.current;
    const epMem = subMemoryKey ? loadSubTrackMemory(subMemoryKey) : null;
    const showMem = showMemoryKey && showMemoryKey !== subMemoryKey ? loadSubTrackMemory(showMemoryKey) : null;
    const mem = epMem ?? showMem
      ? {
          enabled: epMem?.enabled ?? showMem?.enabled,
          selectedLabel: epMem?.selectedLabel ?? showMem?.selectedLabel,
          selectedLang: epMem?.selectedLang ?? showMem?.selectedLang,
          secondaryLang: epMem?.secondaryLang ?? showMem?.secondaryLang,
        }
      : null;
    const wantOn =
      mem?.enabled !== undefined
        ? mem.enabled
        : shouldAutoEnableSubtitles(p, audio, originalLanguage);

    if (!wantOn || !list.length) {
      applySubPair(null, null);
      return;
    }

    let prim: UnifiedSubTrack | undefined;
    if (mem?.selectedLabel) {
      prim = list.find((t) => t.label === mem.selectedLabel);
    }
    if (!prim && mem?.selectedLang && mem.selectedLang !== "und") {
      prim = list.find((t) => langBase(t.lang) === langBase(mem.selectedLang) && !t.isForced)
        ?? list.find((t) => langBase(t.lang) === langBase(mem.selectedLang));
    }
    if (!prim) {
      prim = findPreferredSub(list, p);
    }

    let sec: UnifiedSubTrack | undefined;
    if (!manualSecondary.current && prim && list.length > 1) {
      const wantSecLang = mem?.secondaryLang !== undefined ? mem.secondaryLang : p.secondaryLang;
      if (wantSecLang) {
        sec = findSecondaryForLang(list, wantSecLang, p, prim.id);
      }
    }

    applySubPair(prim?.id ?? null, sec?.id ?? null);
  }, [showMemoryKey, activeCurUrl, trackStructureKey, subMemoryKey, audio, originalLanguage, applySubPair, chooseSub, chooseSecondary, findPreferredSub, findSecondaryForLang]);

  // The same stream opened anew (a reconnect, a repaired freeze, a fresh link) lists the same tracks
  // on a new player, which shows none of them until it is told which one again.
  useEffect(() => {
    const again = [...hlsSubs, ...nativeSubs];
    if (again.some((t) => t.id === selectedSubRef.current || t.id === secondarySubRef.current)) {
      applySubPair(selectedSubRef.current, secondarySubRef.current);
    }
  }, [hlsSubs, nativeSubs, applySubPair]);

  // Reset user-dropped files when moving to another title or episode, while keeping them across server switches.
  useEffect(() => {
    setAddedSubs([]);
  }, [subMemoryKey]);

  const toggleSub = useCallback(() => {
    const list = subTracksRef.current;
    if (!list.length) {
      flash("No subtitles loaded — open Subtitles to search or drop a file");
      return;
    }
    if (selectedSubRef.current || secondarySubRef.current) {
      if (selectedSubRef.current) {
        lastActiveSubRef.current = { prim: selectedSubRef.current, sec: secondarySubRef.current };
      }
      chooseSub(null);
      return;
    }
    const last = lastActiveSubRef.current;
    if (last && list.some((t) => t.id === last.prim)) {
      manualSub.current = true;
      const sec = last.sec && list.some((t) => t.id === last.sec && t.id !== last.prim) ? last.sec : null;
      applySubPair(last.prim, sec);
      const t = list.find((x) => x.id === last.prim);
      const baseLang = t ? langBase(t.lang) : undefined;
      persistTrackMemory({ enabled: true, selectedLang: baseLang, selectedLabel: t?.label });
      flash(`Subtitles: ${t?.label ?? "On"}`);
      return;
    }
    chooseSub(findPreferredSub(list, prefRef.current)?.id ?? null);
  }, [flash, applySubPair, chooseSub, findPreferredSub, persistTrackMemory]);

  const cycleSub = useCallback(() => {
    const list = subTracksRef.current;
    if (!list.length) {
      flash("No subtitle tracks loaded");
      return;
    }
    const curId = selectedSubRef.current;
    if (!curId) {
      chooseSub(list[0].id);
      return;
    }
    const i = list.findIndex((t) => t.id === curId);
    const next = i >= 0 && i + 1 < list.length ? list[i + 1].id : null;
    chooseSub(next);
  }, [flash, chooseSub]);

  const addSubtitleFiles = useCallback(async (files: FileList | File[]) => {
    const all = Array.from(files);
    const valid = all.filter((f) => SUB_FILE_EXT_RX.test(f.name));
    if (!valid.length) {
      flash("Drop an .srt, .vtt, .ass, or .ssa subtitle file");
      return;
    }
    let firstId: string | null = null;
    const loadedTracks: UnifiedSubTrack[] = [];
    for (const file of valid) {
      try {
        const buf = await file.arrayBuffer();
        const raw = decodeSubtitle(buf, inferUserSubLang(file.name));
        const extMatch = file.name.match(SUB_FILE_EXT_RX);
        const hint = extMatch ? (extMatch[1].toLowerCase() as SubtitleFormat) : undefined;
        const parsed = parseSubtitles(raw, hint);
        const id = `added-${crypto.randomUUID()}`;
        const lang = inferUserSubLang(file.name);
        if (!firstId) firstId = id;
        loadedTracks.push({
          id,
          label: file.name,
          lang,
          origin: "user",
          format: hint ?? parsed.format,
          raw,
          cues: parsed.cues,
        });
      } catch (e) {
        flash(couldNot(`load ${file.name}`, e));
      }
    }
    if (loadedTracks.length && mountedRef.current) {
      if (firstId) pendingSub.current = firstId;
      setAddedSubs((curList) => [...curList, ...loadedTracks]);
      flash(loadedTracks.length === 1 ? `Loaded subtitle: ${loadedTracks[0].label}` : `Loaded ${loadedTracks.length} subtitle files`);
    }
  }, [flash]);

  const nudge = useCallback((delta: number) => {
    if (timingShiftUnsupportedRef.current) {
      flash("Timing offset isn't supported on active-cue-only tracks");
      return;
    }
    const n = Math.round((offsetRef.current + delta) * 10) / 10;
    offsetRef.current = n;
    setOffset(n);
    persistTrackMemory({ offsetSec: n });
    flash(`Subtitle timing ${n > 0 ? "+" : ""}${n.toFixed(1)}s`);
  }, [flash, persistTrackMemory]);

  const syncOffset = useCallback((to: number) => nudge(to - offsetRef.current), [nudge]);

  const resetOffset = useCallback(() => {
    if (timingShiftUnsupportedRef.current) {
      flash("Timing offset isn't supported on active-cue-only tracks");
      return;
    }
    offsetRef.current = 0;
    setOffset(0);
    persistTrackMemory({ offsetSec: 0 });
    flash("Subtitle timing reset (0.0s)");
  }, [flash, persistTrackMemory]);

  const nudgeSecondary = useCallback((delta: number) => {
    const n = Math.round((secOffsetRef.current + delta) * 10) / 10;
    secOffsetRef.current = n;
    setSecOffset(n);
    persistTrackMemory({ secondaryOffsetSec: n });
    flash(`Second subtitle timing ${n > 0 ? "+" : ""}${n.toFixed(1)}s`);
  }, [flash, persistTrackMemory]);

  const resetSecondaryOffset = useCallback(() => {
    secOffsetRef.current = 0;
    setSecOffset(0);
    persistTrackMemory({ secondaryOffsetSec: 0 });
    flash("Second subtitle timing reset (0.0s)");
  }, [flash, persistTrackMemory]);

  const readOptionalSubdlApiKey = useCallback((): string | undefined => {
    try {
      const raw = getSettings().subdlApiKey;
      return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
    } catch {
      return undefined;
    }
  }, []);

  const searchOnline = useCallback(
    async (rawTitle: string, lang: string, epOverride?: { season?: number; episode?: number }) => {
      searchCtlRef.current?.abort();
      const ctl = new AbortController();
      searchCtlRef.current = ctl;
      const gen = sourceGenRef.current;

      const typedTitle = rawTitle.trim();
      const mediaTitle = (media?.title || title || "").trim();
      const qTitle = (typedTitle || mediaTitle).trim();
      const customQuery =
        Boolean(typedTitle) &&
        normalizeMatchTitle(typedTitle) !== normalizeMatchTitle(mediaTitle) &&
        normalizeMatchTitle(typedTitle) !== normalizeMatchTitle(media?.originalTitle);

      const qLang = lang || prefRef.current.lang || "en";
      const secLang = prefRef.current.secondaryLang?.trim();
      const languages = [...new Set([qLang, ...(secLang ? [secLang] : [])])];
      const kind: "movie" | "tv" | "anime" | undefined =
        media?.kind === "tv" || media?.kind === "anime" || media?.kind === "movie"
          ? media.kind
          : (epOverride?.episode ?? epNumber) != null
            ? "tv"
            : undefined;

      setOnlineLoading(true);
      setOnlineError(null);
      try {
        const results = await searchOnlineSubtitles(
          {
            ...(customQuery
              ? {}
              : {
                  tmdbId: media?.tmdbId,
                  imdbId: media?.imdbId,
                  anilistId: media?.anilistId,
                  malId: media?.malId,
                  mediaKey: media?.key,
                  year: media?.year,
                }),
            title: qTitle || undefined,
            kind: customQuery ? undefined : kind,
            season: epOverride?.season ?? epSeason,
            episode: epOverride?.episode ?? epNumber,
            languages,
            preferHearingImpaired: prefRef.current.preferHearingImpaired,
            localPath: customQuery ? undefined : pc.snap.source?.localPath,
            subdlApiKey: readOptionalSubdlApiKey(),
          },
          ctl.signal,
        );
        if (ctl.signal.aborted || gen !== sourceGenRef.current || !mountedRef.current) return;
        setOnlineResults(results);
        setOnlineSearched(true);
      } catch (e) {
        if (ctl.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) return;
        if (gen !== sourceGenRef.current || !mountedRef.current) return;
        setOnlineError(e instanceof Error ? e.message : "Failed to search online subtitles");
        setOnlineSearched(true);
      } finally {
        if (!ctl.signal.aborted && gen === sourceGenRef.current && mountedRef.current) {
          setOnlineLoading(false);
        }
      }
    },
    [pc, media?.tmdbId, media?.imdbId, media?.anilistId, media?.malId, media?.key, media?.title, media?.originalTitle, media?.year, media?.kind, title, epSeason, epNumber, readOptionalSubdlApiKey],
  );

  const loadOnlineResult = useCallback(async (res: OnlineSubtitleResult, asSecondary: boolean) => {
    const existingTrackId = loadedOnlineMap.get(res.id);
    if (existingTrackId && subTracksRef.current.some((t) => t.id === existingTrackId)) {
      if (asSecondary) chooseSecondary(existingTrackId);
      else chooseSub(existingTrackId);
      return;
    }

    const ctl = new AbortController();
    loadOnlineCtlsRef.current.add(ctl);
    const gen = sourceGenRef.current;
    const activeUrl = activeCurUrlRef.current;
    setLoadingOnlineId(res.id);
    try {
      const parsed = await fetchAndParseSubtitle(res.url, { formatHint: res.format, lang: res.lang, signal: ctl.signal, episode: epRef.current });
      if (ctl.signal.aborted || gen !== sourceGenRef.current || !mountedRef.current) return;
      const trackId = `${ONLINE_ID}${res.id}`;
      const label = res.release ? `${res.langName || res.lang} · ${res.release}` : (res.langName || res.lang);
      const track: UnifiedSubTrack = {
        id: trackId,
        label,
        lang: res.lang,
        origin: "online",
        format: res.format,
        url: res.url,
        provider: res.provider,
        release: res.release,
        isHearingImpaired: res.hearingImpaired,
        isForced: res.forced,
      };

      patchTrackData(activeUrl, trackId, { cues: parsed.cues, raw: parsed.raw, format: res.format ?? parsed.format, loading: false });
      setLoadedOnlineMap((prev) => {
        const next = new Map(prev);
        next.set(res.id, trackId);
        return next;
      });
      if (asSecondary) pendingSecondary.current = trackId;
      else pendingSub.current = trackId;
      appendOnlineSub(activeUrl, track);
    } catch (e) {
      if (ctl.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) return;
      if (mountedRef.current) {
        flash(couldNot("load that subtitle", e));
      }
    } finally {
      loadOnlineCtlsRef.current.delete(ctl);
      if (!ctl.signal.aborted && gen === sourceGenRef.current && mountedRef.current) {
        setLoadingOnlineId((curId) => (curId === res.id ? null : curId));
      }
    }
  }, [flash, loadedOnlineMap, chooseSub, chooseSecondary, patchTrackData, appendOnlineSub]);

  const canSaveSidecar = Boolean(!isEmbed && cur?.localPath && isTauri());

  const saveSidecar = useCallback(async (track: UnifiedSubTrack) => {
    const videoPath = pc.snap.source?.localPath;
    if (!videoPath || savingTrackId) return;
    setSavingTrackId(track.id);
    try {
      const cached = trackDataRef.current[track.id];
      let content = cached?.raw ?? track.raw;
      let ext: SubtitleFormat | undefined = cached?.format ?? track.format;
      if (!content && (cached?.cues?.length || track.cues?.length)) {
        content = cuesToVtt(cached?.cues ?? track.cues ?? []);
        ext = "vtt";
      }
      if (!content && track.url) {
        const parsed = await fetchAndParseSubtitle(track.url, { formatHint: track.format, lang: track.lang });
        content = parsed.raw;
        ext = parsed.format;
      }
      if (!content) {
        flash("No subtitle content available to save");
        return;
      }
      const safeExt = ext === "ass" || ext === "ssa" || ext === "vtt" ? ext : "srt";
      const baseName = videoPath.split(/[\\/]/).pop() ?? "video";
      const stem =
        baseName
          .replace(/\.[^.]+$/, "")
          // eslint-disable-next-line no-control-regex
          .replace(/[/\\:*?"<>|\x00]/g, "_")
          .replace(/\.{2,}/g, ".") || "subtitle";
      const lang = langBase(track.lang);
      const filename = lang && lang !== "und" ? `${stem}.${lang}.${safeExt}` : `${stem}.${safeExt}`;
      await invoke<string>("save_sidecar_subtitle", {
        videoPath,
        filename,
        content,
      });
      void refreshDownloads({ minIntervalMs: 0 });
      if (!mountedRef.current) return;
      setSavedTrackIds((prev) => {
        const next = new Set(prev);
        next.add(track.id);
        return next;
      });
      flash(`Saved ${filename} next to video`);
    } catch (e) {
      if (mountedRef.current) {
        flash(couldNot("save the subtitle", e));
      }
    } finally {
      if (mountedRef.current) setSavingTrackId(null);
    }
  }, [pc, flash, savingTrackId]);

  const curKind = cur?.kind;
  // Optional auto-fetch online subtitles when enabled, subtitles aren't off, and candidate lacks user's language.
  useEffect(() => {
    const mem = subMemoryKey ? loadSubTrackMemory(subMemoryKey) : null;
    if (!activeCurUrl || isEmbed || !pref.autoFetchOnline) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (mem?.enabled === false || (pref.mode === "off" && mem?.enabled !== true)) return;
    if ((curKind === "hls" || curKind === "dash") && !manifestReady) return;
    const wantLang = langBase(pref.lang || "en");
    const fetchKey = `${activeCurUrl}::${wantLang}`;
    if (autoFetchedRef.current.has(fetchKey)) return;
    if (manualSub.current) return;

    const ctl = new AbortController();
    const gen = sourceGenRef.current;
    const activeUrl = activeCurUrlRef.current;
    const timer = window.setTimeout(async () => {
      if (ctl.signal.aborted || gen !== sourceGenRef.current || !mountedRef.current) return;
      if (manualSub.current) return;
      const list = subTracksRef.current;
      const hasMatchingLang = list.some((t) => langBase(t.lang) === wantLang && !t.isForced);
      if (hasMatchingLang) {
        autoFetchedRef.current.add(fetchKey);
        return;
      }
      const qTitle = (media?.title || title || "").trim();
      const localPath = pc.snap.source?.localPath;
      if (!qTitle && !media?.tmdbId && !media?.imdbId && !localPath) return;
      autoFetchedRef.current.add(fetchKey);
      const kind: "movie" | "tv" | "anime" | undefined =
        media?.kind === "tv" || media?.kind === "anime" || media?.kind === "movie"
          ? media.kind
          : epNumber != null
            ? "tv"
            : undefined;
      try {
        const results = await searchOnlineSubtitles(
          {
            tmdbId: media?.tmdbId,
            imdbId: media?.imdbId,
            title: qTitle || undefined,
            year: media?.year,
            kind,
            season: epSeason,
            episode: epNumber,
            languages: [wantLang],
            preferHearingImpaired: prefRef.current.preferHearingImpaired,
            localPath,
            subdlApiKey: readOptionalSubdlApiKey(),
          },
          ctl.signal,
        );
        if (ctl.signal.aborted || gen !== sourceGenRef.current || !mountedRef.current || !results.length) return;
        setOnlineResults(results);
        setOnlineSearched(true);
        // Turned on without being asked: only the viewer's own language, and the whole dialogue.
        const top = results.find((r) => langBase(r.lang) === wantLang && !r.forced);
        if (!top) return;
        const parsed = await fetchAndParseSubtitle(top.url, { formatHint: top.format, lang: top.lang, signal: ctl.signal, episode: epRef.current });
        if (ctl.signal.aborted || gen !== sourceGenRef.current || !mountedRef.current || manualSub.current) return;
        const trackId = `${ONLINE_ID}${top.id}`;
        const label = top.release ? `${top.langName || top.lang} · ${top.release}` : (top.langName || top.lang);
        const track: UnifiedSubTrack = {
          id: trackId,
          label,
          lang: top.lang,
          origin: "online",
          format: top.format,
          url: top.url,
          provider: top.provider,
          release: top.release,
          isHearingImpaired: top.hearingImpaired,
          isForced: top.forced,
        };
        patchTrackData(activeUrl, trackId, { cues: parsed.cues, raw: parsed.raw, format: top.format ?? parsed.format, loading: false });
        setLoadedOnlineMap((prev) => {
          const next = new Map(prev);
          next.set(top.id, trackId);
          return next;
        });
        pendingSub.current = trackId;
        appendOnlineSub(activeUrl, track);
        flash(`Auto-loaded ${top.langName || wantLang} subtitle`);
      } catch {
        /* ignore background auto-fetch errors */
      }
    }, 650);

    return () => {
      window.clearTimeout(timer);
      ctl.abort();
    };
  }, [pc, flash, activeCurUrl, curKind, isEmbed, manifestReady, subMemoryKey, pref.autoFetchOnline, pref.mode, pref.lang, media?.tmdbId, media?.imdbId, media?.title, media?.year, media?.kind, title, epSeason, epNumber, patchTrackData, appendOnlineSub, readOptionalSubdlApiKey]);

  const findHlsTextTrack = useCallback((v: HTMLVideoElement, track: UnifiedSubTrack, activeHlsIndex: number): TextTrack | null => {
    const vTracks = Array.from(v.textTracks).filter((t) => t.kind === "subtitles" || t.kind === "captions");
    if (!vTracks.length) return null;
    const base = langBase(track.lang);
    return (
      vTracks.find((t) => t.label === track.label && (base === "und" || langBase(t.language) === base)) ??
      vTracks.find((t) => track.hlsIndex === activeHlsIndex && (t.mode === "hidden" || t.mode === "showing")) ??
      vTracks.find((t) => t.label === track.label) ??
      (track.hlsIndex != null && vTracks.length === hlsSubs.length ? vTracks[track.hlsIndex] : null) ??
      null
    );
  }, [hlsSubs.length]);

  const evaluateCues = useCallback(() => {
    const v = pc.video.current;
    if (!v || isEmbed) {
      if (lastSigRef.current.prim || lastSigRef.current.sec) {
        lastSigRef.current = { prim: "", sec: "" };
        setActivePrimaryCues([]);
        setActiveSecondaryCues([]);
      }
      if (timingShiftUnsupportedRef.current) {
        timingShiftUnsupportedRef.current = false;
        setTimingShiftUnsupported(false);
      }
      return;
    }

    const list = subTracksRef.current;
    const primTrack = selectedSubRef.current ? list.find((t) => t.id === selectedSubRef.current) : undefined;
    const secTrack = secondarySubRef.current ? list.find((t) => t.id === secondarySubRef.current) : undefined;
    const tSec = pc.snap.mediaOffset + (v.currentTime || 0);
    const hlsTrack = pc.text.hlsTrack;

    const resolve = (track: UnifiedSubTrack | undefined, offSec: number): { cues: SubtitleCue[]; activeFallback: boolean } => {
      if (!track) return { cues: [], activeFallback: false };
      const cached = trackDataRef.current[track.id]?.cues ?? track.cues;
      if (cached) return { cues: activeCuesAt(cached, tSec, offSec), activeFallback: false };
      if (track.origin === "native" && track.nativeTrack) {
        if (track.nativeTrack.mode !== "hidden") track.nativeTrack.mode = "hidden";
        const { cues, usingActiveFallback } = textTrackToCues(track.nativeTrack, track.id);
        return { cues: usingActiveFallback ? cues : activeCuesAt(cues, tSec, offSec), activeFallback: usingActiveFallback };
      }
      if (track.origin === "hls" && hlsTrack !== undefined) {
        const tt = findHlsTextTrack(v, track, hlsTrack);
        if (!tt) return { cues: [], activeFallback: false };
        if (tt.mode === "disabled" && track.hlsIndex === hlsTrack) tt.mode = "hidden";
        if (tt.mode === "showing") tt.mode = "hidden";
        const { cues, usingActiveFallback } = textTrackToCues(tt, track.id);
        return { cues: usingActiveFallback ? cues : activeCuesAt(cues, tSec, offSec), activeFallback: usingActiveFallback };
      }
      return { cues: [], activeFallback: false };
    };

    const primRes = resolve(primTrack, offsetRef.current);
    const secRes = resolve(secTrack, secOffsetRef.current);
    const nextPrim = primRes.cues;
    const nextSec = secRes.cues;
    const nextUnsupported = primTrack ? primRes.activeFallback : secTrack ? secRes.activeFallback : false;
    if (nextUnsupported !== timingShiftUnsupportedRef.current) {
      timingShiftUnsupportedRef.current = nextUnsupported;
      setTimingShiftUnsupported(nextUnsupported);
    }

    const primSig = cueSignature(nextPrim);
    const secSig = cueSignature(nextSec);

    if (primSig !== lastSigRef.current.prim) {
      lastSigRef.current.prim = primSig;
      setActivePrimaryCues(nextPrim);
    }
    if (secSig !== lastSigRef.current.sec) {
      lastSigRef.current.sec = secSig;
      setActiveSecondaryCues(nextSec);
    }
  }, [pc, isEmbed, findHlsTextTrack]);
  const evaluateCuesRef = useRef(evaluateCues);
  evaluateCuesRef.current = evaluateCues;

  // Lines the player library reads from the stream itself: DASH ones come parsed, HLS ones are in the
  // element's text track, where the cue engine finds them.
  useEffect(
    () =>
      pc.text.subscribe({
        cues: (id, cues) => patchTrackData(activeCurUrlRef.current, id, { cues, format: "vtt", loading: false }),
        loaded: () => evaluateCuesRef.current(),
      }),
    [pc, patchTrackData],
  );

  // Unified Cue Engine: syncs <video>.textTracks, cuechange events, seeked, and active playback cadence.
  useEffect(() => {
    const v = pc.video.current;
    if (!v || isEmbed) return;
    let boundPrimary: TextTrack | null = null;
    let boundSecondary: TextTrack | null = null;
    const run = () => evaluateCuesRef.current();

    const syncTextTrackBindings = () => {
      const primTrack = selectedSubRef.current ? subTracksRef.current.find((t) => t.id === selectedSubRef.current) : undefined;
      const secTrack = secondarySubRef.current ? subTracksRef.current.find((t) => t.id === secondarySubRef.current) : undefined;
      const hlsTrack = pc.text.hlsTrack;
      const hls = hlsTrack !== undefined;

      const resolveTt = (t: UnifiedSubTrack | undefined): TextTrack | null => {
        if (!t) return null;
        if (t.origin === "native" && t.nativeTrack) return t.nativeTrack;
        if (t.origin === "hls" && hlsTrack !== undefined) return findHlsTextTrack(v, t, hlsTrack);
        return null;
      };

      const nextP = resolveTt(primTrack);
      const nextS = resolveTt(secTrack);
      for (let i = 0; i < v.textTracks.length; i++) {
        const tt = v.textTracks[i];
        const isActive = tt === nextP || tt === nextS;
        if (tt.mode === "showing") {
          tt.mode = isActive || hls ? "hidden" : "disabled";
        } else if (!hls && !isActive && tt.mode !== "disabled") {
          tt.mode = "disabled";
        } else if (!hls && isActive && tt.mode !== "hidden") {
          tt.mode = "hidden";
        }
      }
      if (nextP !== boundPrimary) {
        boundPrimary?.removeEventListener("cuechange", run);
        boundPrimary = nextP;
        boundPrimary?.addEventListener("cuechange", run);
      }
      if (nextS !== boundSecondary) {
        boundSecondary?.removeEventListener("cuechange", run);
        boundSecondary = nextS;
        boundSecondary?.addEventListener("cuechange", run);
      }
      run();
    };

    v.textTracks.addEventListener("change", syncTextTrackBindings);
    v.textTracks.addEventListener("addtrack", syncTextTrackBindings);
    v.addEventListener("timeupdate", run);
    v.addEventListener("seeked", run);
    v.addEventListener("playing", run);
    v.addEventListener("pause", run);
    syncTextTrackBindings();

    return () => {
      v.textTracks.removeEventListener("change", syncTextTrackBindings);
      v.textTracks.removeEventListener("addtrack", syncTextTrackBindings);
      v.removeEventListener("timeupdate", run);
      v.removeEventListener("seeked", run);
      v.removeEventListener("playing", run);
      v.removeEventListener("pause", run);
      boundPrimary?.removeEventListener("cuechange", run);
      boundSecondary?.removeEventListener("cuechange", run);
    };
  }, [pc, activeCurUrl, videoGen, isEmbed, selectedSub, secondarySub, findHlsTextTrack]);

  // Cue sync while playing. Tracks with parsed cues (files, online and stream subtitles) sleep
  // until the next cue boundary instead of waking every 60 ms; HLS / native text tracks, whose cue
  // lists grow as segments load, keep the 60 ms cadence. Seeks and speed changes resync at once.
  useEffect(() => {
    const v = pc.video.current;
    if (isEmbed || !playing || !v || (!selectedSub && !secondarySub)) return;
    let timer: number | undefined;
    let alive = true;
    const delayMs = (): number => {
      const list = subTracksRef.current;
      const ids = [selectedSubRef.current, secondarySubRef.current].filter((id): id is string => !!id);
      const t = pc.snap.mediaOffset + (v.currentTime || 0);
      let boundary = Infinity;
      for (const id of ids) {
        const track = list.find((x) => x.id === id);
        const cues = track ? trackDataRef.current[track.id]?.cues ?? track.cues : undefined;
        if (!cues) return 120; // live text track: poll cleanly without 60ms churn
        const off = id === selectedSubRef.current ? offsetRef.current : secOffsetRef.current;
        boundary = Math.min(boundary, nextCueBoundaryAfter(cues, t, off));
      }
      if (!Number.isFinite(boundary)) return 600;
      const ms = ((boundary - t) * 1000) / (v.playbackRate || 1);
      return Math.min(600, Math.max(24, ms + 2));
    };
    const tick = () => {
      if (!alive) return;
      evaluateCuesRef.current();
      timer = window.setTimeout(tick, delayMs());
    };
    const resync = () => {
      window.clearTimeout(timer);
      tick();
    };
    tick();
    v.addEventListener("seeked", resync);
    v.addEventListener("ratechange", resync);
    return () => {
      alive = false;
      window.clearTimeout(timer);
      v.removeEventListener("seeked", resync);
      v.removeEventListener("ratechange", resync);
    };
  }, [pc, isEmbed, playing, videoGen, selectedSub, secondarySub, offset, secOffset, trackData]);

  // Dual subtitles from two HLS tracks: hls.js loads only one subtitle track, so the other is
  // fetched beside it (lib/hlsSideSubs) and handed to the cue engine as parsed cues.
  const sideHlsTrack = useMemo(() => {
    const prim = selectedSub ? hlsSubs.find((t) => t.id === selectedSub) : undefined;
    const sec = secondarySub ? hlsSubs.find((t) => t.id === secondarySub) : undefined;
    // hls.js serves the primary's HLS track when it has one (see applySubPair); the other is ours.
    if (prim?.hlsIndex != null && sec?.hlsIndex != null && prim.hlsIndex !== sec.hlsIndex) return sec;
    return undefined;
  }, [selectedSub, secondarySub, hlsSubs]);
  useEffect(() => {
    const v = pc.video.current;
    const track = sideHlsTrack;
    if (!v || !track || track.hlsIndex == null) return;
    const playlistUrl = pc.text.hlsPlaylist(track.hlsIndex);
    if (!playlistUrl) return;
    const activeUrl = activeCurUrlRef.current;
    patchTrackData(activeUrl, track.id, { loading: true });
    const loader = createHlsSideLoader({
      playlistUrl,
      getInitPtsSec: () => pc.text.initPts,
      onCues: (cues) => {
        if (activeCurUrlRef.current !== activeUrl) return;
        patchTrackData(activeUrl, track.id, { cues, format: "vtt", loading: false });
      },
    });
    const onTime = () => loader.ensure(v.currentTime);
    onTime();
    v.addEventListener("timeupdate", onTime);
    v.addEventListener("seeked", onTime);
    return () => {
      loader.dispose();
      // It only has the lines around where it was read; as the main subtitle hls.js brings them all.
      setTrackDataState((prev) => {
        if (prev.url !== activeUrl || !prev.data[track.id]) return prev;
        const { [track.id]: _, ...data } = prev.data;
        return { ...prev, data };
      });
      v.removeEventListener("timeupdate", onTime);
      v.removeEventListener("seeked", onTime);
    };
  }, [pc, sideHlsTrack, activeCurUrl, videoGen, patchTrackData]);

  // Re-evaluate immediately when offset, selection, or cached parsed cues change (even while paused).
  useEffect(() => {
    evaluateCues();
  }, [selectedSub, secondarySub, offset, secOffset, trackData, evaluateCues]);

  // Cleanup any in-flight subtitle requests on unmount.
  useEffect(() => () => {
    sourceGenRef.current++;
    searchCtlRef.current?.abort();
    loadOnlineCtlsRef.current.forEach((c) => c.abort());
    loadOnlineCtlsRef.current.clear();
    trackCtlsRef.current.forEach((c) => c.abort());
    trackCtlsRef.current.clear();
  }, []);

  const primTrack = selectedSub ? subTracks.find((t) => t.id === selectedSub) : undefined;
  const secTrack = secondarySub ? subTracks.find((t) => t.id === secondarySub) : undefined;
  const isAss = (t: UnifiedSubTrack | undefined) => Boolean(t && (t.format === "ass" || t.format === "ssa") && t.raw);
  // Subtitles toggled off with C: keep handing the overlay the ASS track it was rendering (marked
  // disabled), so it hides the renderer instead of destroying and later reloading its WASM worker.
  const parked = primTrack ? undefined : subTracks.find((t) => t.id === lastActiveSubRef.current?.prim);
  const overlayAss = [primTrack, parked].find(isAss);

  return {
    pref,
    patchPref,
    epSeason,
    epNumber,
    subTracks,
    selectedSub,
    secondarySub,
    primTrack,
    secTrack,
    isPrimAss: isAss(primTrack),
    overlayAss,
    hasSubtitle: () => !!(selectedSubRef.current || secondarySubRef.current),
    activePrimaryCues,
    activeSecondaryCues,
    chooseSub,
    chooseSecondary,
    toggleSub,
    cycleSub,
    addSubtitleFiles,
    offset,
    secOffset,
    timingShiftUnsupported,
    nudge,
    resetOffset,
    nudgeSecondary,
    resetSecondaryOffset,
    /** The transcript's "sync here": this is the offset it should be, not a change to it. */
    syncOffset,
    canSaveSidecar,
    saveSidecar,
    savingTrackId,
    savedTrackIds,
    onlineResults,
    onlineLoading,
    onlineSearched,
    onlineError,
    searchOnline,
    loadOnlineResult,
    loadingOnlineId,
    loadedOnlineMap,
  };
}
