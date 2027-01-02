import { isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useDownloadPrefs } from "../lib/downloadOverrides";
import { rankDownloadOptions } from "../lib/downloadRank";
import {
  findDownloadedEntries,
  findOfflineDetail,
  findOfflineSeasonEpisodes,
  hasDownloadedMatchForWatch,
  savedPictures,
  startDownload,
  useDownloadedItems,
} from "../lib/downloads";
import { Player, type EpisodeNav } from "../components/Player";
import { Art, sized } from "../components/Art";
import { seedState } from "../components/Card";
import { Icon } from "../components/Icon";
import { Ambient } from "../components/Ambient";
import { TitleArt } from "../components/TitleArt";
import { getDriveMatches } from "../lib/driveMatch";
import { reasonFor } from "../servers/model";
import { ServerPicker } from "../servers/ServerPicker";
import { failureWords, qualityLabel } from "../servers/words";
import { detailOfOwnFile, isOwnFileLink } from "../sources/ownFile";
import {
  checkEpisodeAvailability,
  clampSeason,
  decodeKey,
  encodeKey,
  getDetail,
  getSeasonEpisodes,
  isUnreleasedMedia,
  parseSeasonEpisodeParams,
  peekDetail,
  resolveNextEpisode,
  resolvePlaybackRequest,
} from "../lib/catalog";
import { fmtDate } from "../lib/format";
import { canDecodeHevc, warmCodecSupport } from "../lib/hevcSupport";
import {
  cancelLocalPrewarm,
  localPrewarmRoute,
  pickLocalPrewarm,
  PREWARM_RETRY_MS,
  prewarmLocal,
  prewarmSettled,
} from "../lib/localPrewarm";
import type { MediaDetail } from "../lib/types";
import { getEntry, getResumePosition, isDone, isOngoingMedia, saveProgress } from "../lib/progress";
import { scrobble, watchedFrom } from "../lib/scrobble";
import { useWatchlist } from "../lib/watchlist";
import { audioFor, setAudioFor, useSettings, type Audio } from "../lib/settings";
import { animeEpisodes } from "../lib/anilist";
import { isFilm, reqKey, type PlaybackRequest } from "../lib/types";
import { useAsync } from "../lib/useAsync";
import { initStreamGateway, isUrlTokenExpired } from "../sources/native";
import { candKey } from "../sources/registry";
import { isBelowWanted } from "../sources/hd";
import { acquireSession, type SourceSession } from "../sources/session";
import { useSourceSession } from "../sources/useSourceSession";
import type { StreamCandidate } from "../sources/types";

/** How long Play may take before AbixCine says anything about finding a stream. */
export const ENTRY_HUSH_MS = 600;

/**
 * Show the full server board instead of the calm pill? Only when the viewer asked for it or
 * something needs them: nothing found, a server they picked is being checked or failed, the
 * show's own server is being waited on, or every server is switched off.
 */
export function needsServerBoard(s: {
  boardOpen: boolean;
  empty: boolean;
  note: boolean;
  busy: boolean;
  awaiting: boolean;
  noServers: boolean;
}): boolean {
  return s.boardOpen || s.empty || s.note || s.busy || s.awaiting || s.noServers;
}

export function Watch() {
  const key = decodeKey(useParams().key ?? "");
  const [params] = useSearchParams();
  const nav = useNavigate();
  const loc = useLocation();
  /** Set when the player flipped sub/dub or moved episode: skip the race showcase. */
  const quick = !!(loc.state as { quick?: boolean } | null)?.quick;
  const settings = useSettings();
  // The player needs both whatever server wins: load them while the servers are being asked.
  useEffect(() => {
    void import("hls.js").catch(() => {});
    void initStreamGateway();
    warmCodecSupport();
  }, []);
  const { season: rawSeason, episode: rawEpisode } = parseSeasonEpisodeParams(params);
  const rawAudio = params.get("a");
  const audioParam: Audio | undefined = rawAudio === "sub" || rawAudio === "dub" ? rawAudio : undefined;
  /** A server the viewer chose on the title page or the race screen (ignore if it's an expired stream URL). */
  const rawPreferred = params.get("srv") ?? undefined;
  const preferred = rawPreferred && !isUrlTokenExpired(rawPreferred) ? rawPreferred : undefined;
  const detail = useAsync(() => getDetail(key), [key], { initialData: peekDetail(key) });
  // Offline / catalog down / downloaded: local files and Jellyfin only need a title, so use
  // cached or offline download metadata immediately instead of waiting on a network detail fetch.
  const list = useWatchlist();
  const canonicalKey = detail.data?.canonicalKey ?? detail.data?.key ?? key;
  const dlPrefs = useDownloadPrefs(canonicalKey);
  const courKeys = useMemo(
    () =>
      detail.data
        ? [...(detail.data.seasons ?? []), ...(detail.data.specials ?? [])].flatMap((s) => [
            s.key,
            ...(s.cours?.map((c) => c.key) ?? []),
          ])
        : [],
    [detail.data],
  );
  const dlItems = useDownloadedItems();
  const savedEntry = getEntry(canonicalKey, [key, detail.data?.key, ...courKeys]);
  /** Opened from Library: this very file, which is here whatever the catalogue or the servers say. */
  const ownFile = isOwnFileLink(preferred);
  const preferOffline =
    Boolean((loc.state as { offline?: boolean } | null)?.offline) ||
    ownFile ||
    (typeof navigator !== "undefined" && navigator.onLine === false);
  const offlineDetail = useMemo(
    () =>
      findOfflineDetail(key, dlItems) ??
      findOfflineDetail(canonicalKey, dlItems) ??
      (preferred === "local" ? detailOfOwnFile(key, (loc.state as { media?: unknown } | null)?.media, getDriveMatches()) : undefined),
    [key, canonicalKey, dlItems, preferred, loc.state],
  );
  const hasOfflineDownload = useMemo(
    () =>
      hasDownloadedMatchForWatch(
        key,
        canonicalKey,
        rawSeason ?? savedEntry?.season,
        rawEpisode ?? savedEntry?.episode,
        audioParam,
        dlItems,
      ),
    [key, canonicalKey, rawSeason, rawEpisode, savedEntry?.season, savedEntry?.episode, audioParam, dlItems],
  );
  const d: MediaDetail | undefined = useMemo(() => {
    if (detail.data) return detail.data;
    if (offlineDetail && (preferOffline || hasOfflineDownload || detail.error)) return offlineDetail;
    if (!detail.error) return undefined;
    const m = savedEntry?.media ?? list.find((w) => w.media.key === key || w.media.key === canonicalKey)?.media;
    return m ? { ...m, cast: [], crew: [], related: [] } : undefined;
  }, [detail.data, detail.error, preferOffline, hasOfflineDownload, offlineDetail, key, canonicalKey, list, savedEntry]);

  const isAnime = key.startsWith("anilist:") || d?.kind === "anime";
  const isSeries = key.startsWith("tmdb:tv:") || d?.kind === "tv";
  const isEpisodicAnime = isAnime && !isFilm(d);
  const hasCanonicalSeasons = !!d?.seasons?.length || !!d?.specials?.length;
  const prelimSeason = rawSeason ?? (isSeries || hasCanonicalSeasons ? (savedEntry?.season ?? d?.initialSeason ?? 1) : undefined);
  const prelimEpisode = rawEpisode ?? (isSeries || isEpisodicAnime ? (savedEntry?.episode ?? 1) : undefined);
  const audio = audioParam ?? (isAnime ? audioFor(canonicalKey, [key, d?.key, ...courKeys]) : undefined);
  const requestedSeason = rawSeason ?? (rawEpisode == null ? savedEntry?.season : undefined);
  const [forceCheck, setForceCheck] = useState(false);
  useEffect(() => {
    setForceCheck(false);
  }, [key, rawSeason, rawEpisode]);
  const availability = useMemo(
    () => (detail.data ? checkEpisodeAvailability(detail.data, rawSeason, rawEpisode) : { playable: true as const }),
    [detail.data, rawSeason, rawEpisode],
  );
  const allowOverride = !availability.playable && forceCheck && availability.reason === "unaired_episode";
  const effectivePlayable = availability.playable || allowOverride || ownFile;
  const resolvedReq = useMemo(
    () =>
      d && effectivePlayable
        ? resolvePlaybackRequest(d, requestedSeason, prelimEpisode, audio, undefined, { allowUnaired: allowOverride })
        : null,
    [d, effectivePlayable, requestedSeason, prelimEpisode, audio, allowOverride],
  );
  const season = resolvedReq ? resolvedReq.season : prelimSeason;
  const episode = resolvedReq ? resolvedReq.episode : prelimEpisode;
  const absolute = resolvedReq?.absolute;
  // Never fall back to a raw server lookup once catalog data loaded and rejected playback (unreleased/unaired);
  // raw fallback is reserved strictly for offline/catalog-error playback of saved/local titles.
  const computedReq: PlaybackRequest | null = useMemo(() => {
    if (resolvedReq) return resolvedReq;
    if (d && ownFile) return { media: d, season, episode, absolute, audio };
    if (!detail.data && d && (detail.error || preferOffline || hasOfflineDownload) && !isUnreleasedMedia(d)) {
      return { media: d, season, episode, absolute, audio };
    }
    return null;
  }, [resolvedReq, detail.data, detail.error, preferOffline, ownFile, hasOfflineDownload, d, season, episode, absolute, audio]);

  // Keep the active request identity stable once an offline/downloaded playback session has started
  // for this route so background catalog hydration never tears down and remounts <Player> mid-play.
  const routeSlot = `${key}|${rawSeason ?? ""}|${rawEpisode ?? ""}|${audioParam ?? ""}`;
  const lockedLocalReqRef = useRef<{ slot: string; req: PlaybackRequest } | null>(null);
  if (lockedLocalReqRef.current && lockedLocalReqRef.current.slot !== routeSlot) {
    lockedLocalReqRef.current = null;
  }
  const req: PlaybackRequest | null = useMemo(() => {
    if (lockedLocalReqRef.current && lockedLocalReqRef.current.slot === routeSlot) {
      return lockedLocalReqRef.current.req;
    }
    if (computedReq && (hasOfflineDownload || ownFile) && !detail.data) {
      lockedLocalReqRef.current = { slot: routeSlot, req: computedReq };
    }
    return computedReq;
  }, [computedReq, hasOfflineDownload, ownFile, detail.data, routeSlot]);

  /* ---------------------------------------------------------------- source */

  const { session, snap, recheck } = useSourceSession(req, 3, ownFile);
  const reloadCatalog = useCallback(() => {
    if (detail.error) detail.reload();
    recheck();
  }, [detail, recheck]);
  const [manual, setManual] = useState("");
  /** The stream to start from: the session's pick, or a server chosen here or on the title page. */
  // Tied to the session it was chosen for. As plain state it was cleared by an effect, i.e. one
  // render late: switching sub/dub or episode onto an already-cached session mounted the player
  // with the previous session's choice for a frame and tore it down again.
  const [startState, setStartState] = useState<{ session: SourceSession; key: string } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const live = useRef(session);
  live.current = session;
  useEffect(() => {
    setBusyKey(null);
    setNote(null);
  }, [session]);

  const prefFor = useRef<unknown>(null);
  const prefPending = !!preferred && prefFor.current !== session;
  const pickIsLocal = snap?.pick?.providerId === "downloads" || snap?.pick?.providerId === "local";
  const pickKey = snap?.pick ? candKey(snap.pick) : undefined;
  const explicitStart = startState && startState.session === session ? startState.key : null;
  const start = explicitStart ?? ((quick || pickIsLocal || settings.reduceMotion) && !busyKey && !prefPending && pickKey ? pickKey : null);
  const setStart = useCallback((key: string | null) => setStartState(key && session ? { session, key } : null), [session]);

  /** Play from a server the viewer picked: straight away if it's ready, after a check if not. */
  const playFrom = useCallback(
    async (c: StreamCandidate) => {
      if (!session) return;
      const k = candKey(c);
      session.choose(k);
      if (c.probe?.ok) return setStart(k);
      setBusyKey(k);
      setNote(null);
      const r = await session.verify(k);
      if (live.current !== session) return;
      setBusyKey(null);
      if (r?.probe?.ok) setStart(k);
      else setNote(`${c.providerName}: ${failureWords(r ?? c)}.`);
    },
    [session, setStart],
  );

  // A server chosen on the title page: go to it as soon as the session knows it.
  useEffect(() => {
    if (!session || !snap || !preferred || prefFor.current === session) return;
    const c = session.find(preferred);
    if (!c) {
      if (session.ask(preferred)) return;
      // A link from an earlier search may never turn up again: then the first good stream will do.
      // Never stall on all 20+ remote providers if the specifically requested lane already settled empty.
      const prefLane = snap.lanes.find((l) => l.providerId === preferred);
      const stillLooking = prefLane ? prefLane.status === "searching" : snap.busy && !snap.pick;
      if (stillLooking) return;
    }
    prefFor.current = session;
    if (c) void playFrom(c);
  }, [session, snap, preferred, playFrom]);

  /*
   * Seamless entry (3.0): no server telemetry unless it's needed. For the first ENTRY_HUSH_MS
   * only the backdrop shows; a fast pick goes straight to the player. Slower lookups get one calm
   * pill; the full server board appears when asked for, or when something needs a decision.
   */
  const [hushOver, setHushOver] = useState(false);
  const [boardOpen, setBoardOpen] = useState(false);
  // Once per watched episode, not per session: the session only appears once the title's details
  // load, and restarting the hush then would leave a cold load silent for twice as long.
  useEffect(() => {
    setHushOver(false);
    setBoardOpen(false);
    const t = setTimeout(() => setHushOver(true), ENTRY_HUSH_MS);
    return () => clearTimeout(t);
  }, [key, season, episode, audio]);

  // Play as soon as there's a winner. Someone who opened the board to compare servers gets a
  // beat to see which one won first.
  useEffect(() => {
    if (!pickKey || start || busyKey || prefPending) return;
    const t = setTimeout(() => setStart(pickKey), boardOpen && !settings.reduceMotion && !quick && !pickIsLocal ? 280 : 0);
    return () => clearTimeout(t);
  }, [pickKey, start, busyKey, prefPending, pickIsLocal, boardOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  const next = useMemo(() => resolveNextEpisode(d, season, episode, audio), [d, season, episode, audio]);

  // Carry the incoming navigation state (e.g. "opened from inside the app") forward, so Back
  // keeps working the same way after an in-player episode change or sub/dub switch.
  const forwardState = (extra: Record<string, unknown> = {}) => ({ ...(loc.state as object | null), ...extra });
  const href = useCallback(
    (s?: number, e?: number, a?: Audio, srv?: string) => {
      const resolved = d ? resolvePlaybackRequest(d, s, e, a ?? audio) : null;
      const targetKey = resolved?.media.key ?? key;
      const clampedS = resolved ? resolved.season : (clampSeason(d, s)?.number ?? s);
      const clampedE = resolved?.episode ?? e;
      return `/watch/${encodeKey(targetKey)}?${new URLSearchParams({
        ...(clampedS != null ? { s: String(clampedS) } : {}),
        ...(clampedE != null ? { e: String(clampedE) } : {}),
        ...(a ? { a } : {}),
        ...(srv ? { srv } : {}),
      })}`;
    },
    [d, key, audio],
  );
  const goEp = useCallback(
    (s: number | undefined, e: number) => nav(href(s, e, audio), { replace: true, state: forwardState({ quick: true }) }),
    [href, nav, audio, loc.state], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const goNext = useCallback(() => {
    if (!next) return;
    nav(href(next.s, next.e, audio), { replace: true, state: forwardState({ quick: true }) });
  }, [next, href, nav, audio, loc.state]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Flip sub/dub mid-episode: remember the choice for this show and resume at the same spot. */
  const switchAudio = (a: Audio) => {
    setAudioFor(canonicalKey, a, [key, d?.key]);
    nav(href(season, episode, a), { replace: true, state: forwardState({ quick: true }) });
  };

  // Trackers (lib/scrobble) hear about each film or episode once, when it is watched to the end.
  const scrobbled = useRef("");
  const prefetchedKeyRef = useRef("");
  const prefetchedSessionRef = useRef<SourceSession | null>(null);
  /** reqKey of the next episode already pre-warmed (or being asked for). */
  const prewarmedLocalRef = useRef("");
  /** The route the pre-warm serves; Next lands on it and playback adopts the pre-warm. */
  const prewarmRouteRef = useRef("");
  /** After a "skipped" or failed pre-warm, when to ask again. */
  const prewarmRetryAtRef = useRef(0);
  // Moving onto the pre-warmed episode keeps it; any other route (another show, another
  // episode) stops it, and so does leaving the player.
  useEffect(() => {
    // A retry wait belongs to the episode that asked: a new one asks straight away.
    prewarmRetryAtRef.current = 0;
    if (prewarmRouteRef.current && prewarmRouteRef.current !== localPrewarmRoute(key, episode, season, audio)) {
      cancelLocalPrewarm();
      prewarmRouteRef.current = "";
      prewarmedLocalRef.current = "";
    }
  }, [key, season, episode, audio]);
  useEffect(
    () => () => {
      if (prewarmRouteRef.current) cancelLocalPrewarm();
      // An answer still on its way then reads as stale, and stops what it started.
      prewarmRouteRef.current = "";
      prewarmedLocalRef.current = "";
    },
    [],
  );
  useEffect(() => {
    return () => {
      prefetchedSessionRef.current?.release();
      prefetchedSessionRef.current = null;
      prefetchedKeyRef.current = "";
    };
  }, [key, season, episode, audio]);

  const onProgress = useCallback(
    (position: number, duration: number) => {
      if (!d) return;
      saveProgress(
        { media: { ...d, key: canonicalKey, canonicalKey }, season, episode, audio, position, duration },
        next && { season: next.s, episode: next.e },
        { aliasKeys: [key, d.key, ...courKeys], ongoing: isOngoingMedia(d) },
      );
      if (next && duration > 0 && (position / duration >= 0.75 || duration - position <= 120)) {
        const nextReq = resolvePlaybackRequest(d, next.s, next.e, audio);
        const downloaded = nextReq ? findDownloadedEntries(nextReq) : [];
        if (nextReq && downloaded.length > 0) {
          // Downloaded next episode: have Rust convert it now, so Next starts from a ready copy.
          const k = reqKey(nextReq);
          if (prewarmedLocalRef.current !== k && Date.now() >= prewarmRetryAtRef.current) {
            prewarmedLocalRef.current = k;
            const pick = pickLocalPrewarm(downloaded, canDecodeHevc);
            if (pick) {
              const route = localPrewarmRoute(nextReq.media.key, nextReq.episode, nextReq.season, audio);
              prewarmRouteRef.current = route;
              void prewarmLocal(pick).then((state) => {
                const stale = prewarmedLocalRef.current !== k || prewarmRouteRef.current !== route;
                // The viewer moved on while it was starting: stop it instead of leaving it to run.
                if (stale) {
                  if (state === "warming") cancelLocalPrewarm();
                  return;
                }
                // Nothing running to stop later (a ready copy, skipped, or failed).
                if (state !== "warming") prewarmRouteRef.current = "";
                if (prewarmSettled(state)) return;
                // Skipped (this episode is still converting) or failed: ask again shortly.
                prewarmedLocalRef.current = "";
                prewarmRetryAtRef.current = Date.now() + PREWARM_RETRY_MS;
              });
            }
          }
        } else if (nextReq && navigator.onLine !== false) {
          const k = reqKey(nextReq);
          if (prefetchedKeyRef.current !== k) {
            prefetchedSessionRef.current?.release();
            prefetchedKeyRef.current = k;
            const nextSession = acquireSession(nextReq);
            nextSession.retain();
            nextSession.start(2);
            prefetchedSessionRef.current = nextSession;
          }
        }
      }
      const id = `${key}|${season ?? ""}|${episode ?? ""}`;
      if (scrobbled.current !== id && isDone(position, duration)) {
        scrobbled.current = id;
        scrobble(watchedFrom(d, key, season, episode));
      }
    },
    [d, key, canonicalKey, season, episode, audio, next, courKeys],
  );

  // Back returns to wherever Play was pressed. Opened from outside the app (or a reload), go to the
  // title page and replace this entry, so Back there doesn't bounce into the player again.
  const back = useCallback(() => {
    if ((loc.state as { from?: string } | null)?.from === "app") nav(-1);
    else nav(`/title/${encodeKey(canonicalKey)}`, { replace: true, viewTransition: true });
  }, [loc.state, nav, canonicalKey]);
  const openInfo = useCallback(() => {
    nav(`/title/${encodeKey(canonicalKey)}`, { viewTransition: true, state: d ? seedState(d) : undefined });
  }, [nav, canonicalKey, d]);
  const latestAired = useMemo(() => {
    if (!detail.data || availability.playable || isFilm(detail.data)) return null;
    const playable = [...(detail.data.seasons ?? []), ...(detail.data.specials ?? [])]
      .filter((s) => s.episodeCount > 0 && s.status !== "upcoming");
    const sameSeason = rawSeason != null ? playable.find((s) => s.number === rawSeason) : undefined;
    const targetS = sameSeason ?? playable.filter((s) => s.number > 0).at(-1) ?? playable[0];
    const candidate = targetS
      ? { s: targetS.number, e: targetS.episodeCount }
      : detail.data.episodeCount && detail.data.episodeCount > 0
        ? { s: undefined, e: detail.data.episodeCount }
        : null;
    if (!candidate) return null;
    return checkEpisodeAvailability(detail.data, candidate.s, candidate.e).playable ? candidate : null;
  }, [detail.data, availability.playable, rawSeason]);
  useEffect(() => {
    if (start) return;
    // A dialog on top (the command palette) owns Escape; only a bare Escape leaves the race.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      back();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [start, back]);
  const saved = useMemo(() => savedPictures(key, dlItems) ?? savedPictures(canonicalKey, dlItems), [key, canonicalKey, dlItems]);
  const shownMedia = useMemo(() => (d && saved ? { ...d, saved } : d), [d, saved]);
  const epLabel = episode != null && !isFilm(d) ? `${season != null ? `Season ${season} · ` : ""}Episode ${episode}` : undefined;
  // Episode list for the in-player drawer.
  const episodes: EpisodeNav | undefined = useMemo(() => {
    if (!d || episode == null) return undefined;
    const playableSeasons = [...(d.seasons ?? []), ...(d.specials ?? [])].filter((s) => s.episodeCount > 0);
    const activeSeasonObj = playableSeasons.find((s) => s.number === season);
    const nextLabel = next ? next.label ?? `${next.s != null ? `S${next.s} · ` : ""}Episode ${next.e}` : undefined;
    return {
      seasons: playableSeasons.length ? playableSeasons : undefined,
      season,
      episode,
      count: activeSeasonObj?.episodeCount ?? d.episodeCount,
      loadSeason: playableSeasons.length ? (s: number) => getSeasonEpisodes(d, s) : undefined,
      loadAll: !playableSeasons.length && key.startsWith("anilist:")
        ? () => animeEpisodes(key).catch(() => findOfflineSeasonEpisodes(canonicalKey, season ?? 1))
        : undefined,
      go: goEp,
      fallbackStill: saved?.backdrop ?? sized(d.backdrop, "w300"),
      nextLabel,
      mediaKey: canonicalKey,
      aliasKeys: [key, d.key, ...courKeys].filter((k): k is string => Boolean(k)),
      nextAiring: d.nextAiring,
      airedCountVerified: Boolean(activeSeasonObj?.airedCountVerified || d.key.startsWith("anilist:")),
    };
  }, [d, key, canonicalKey, courKeys, season, episode, next, goEp, saved]);

  if (start && session?.get(start) && d && req) {
    return (
      <Player
        key={`${reqKey(req)}:${session.createdAt}`}
        session={session}
        initialSource={start}
        title={d.title}
        subtitle={epLabel}
        startAt={
          getResumePosition(canonicalKey, season, episode, [key, d.key, ...courKeys]) ??
          (savedEntry && savedEntry.season == null && savedEntry.episode != null
            ? (() => {
                const cour = [...(d.seasons ?? []), ...(d.specials ?? [])]
                  .find((s) => s.number === season)
                  ?.cours?.find((c) => c.key === savedEntry.media.key);
                return cour && cour.startEpisode + savedEntry.episode - 1 === episode && !savedEntry.finished && savedEntry.position > 15 ? savedEntry.position : undefined;
              })()
            : undefined)
        }
        audio={audio}
        onAudio={isAnime || audio ? switchAudio : undefined}
        originalLanguage={d.originalLanguage}
        episodes={episodes}
        media={shownMedia}
        season={season}
        episode={episode}
        nextAiring={d.nextAiring}
        ongoing={isOngoingMedia(d)}
        onProgress={onProgress}
        onEnded={() => settings.autoplayNext && goNext()}
        autoNext={settings.autoplayNext}
        onNext={next ? goNext : undefined}
        nextLabel={next ? (next.label ?? `${next.s != null ? `Season ${next.s} · ` : ""}Episode ${next.e}`) : undefined}
        onRetry={reloadCatalog}
        onBack={back}
        onInfo={openInfo}
        detail={detail.data}
        onOpenTitle={(m) => nav(`/title/${encodeKey(m.key)}`, { viewTransition: true, state: seedState(m) })}
      />
    );
  }

  // Catalog unreachable (offline, server down): local files and Jellyfin still only need a
  // title, which `d` already fell back to above, so this only shows when there's truly nothing.
  if (!d && detail.error) {
    return (
      <div className="race-page">
        <div className="race-nav">
          <button className="back" onClick={back}><Icon name="back" size={18} /> Back</button>
          <button className="back" onClick={openInfo}><Icon name="info" size={16} /> Details</button>
        </div>
        <div className="race2 pad">
          <section className="race-hero">
            <div className="title-type md">Can't reach the catalog</div>
            <div className="resolve-empty">
              <p>AbixCine couldn't load this title's details{navigator.onLine ? "" : " because you're offline"}. Files on this PC still play once it's in Continue watching or My List.</p>
              <div className="acts">
                <button className="btn play" onClick={reloadCatalog} autoFocus><Icon name="play" size={16} /> Try again</button>
                <button className="btn glass" onClick={openInfo}><Icon name="info" size={16} /> Title details</button>
                <button className="btn glass" onClick={back}><Icon name="back" size={16} /> Back</button>
              </div>
            </div>
          </section>
        </div>
      </div>
    );
  }

  if (detail.data && !effectivePlayable) {
    const airWhen = availability.airDate ? fmtDate(availability.airDate) : "";
    const reasonHeading =
      availability.reason === "unreleased_film"
        ? "This film isn't out yet."
        : availability.reason === "unreleased_series"
          ? "No episodes have aired yet."
          : availability.reason === "unaired_season"
            ? `${availability.label ?? (rawSeason != null ? `Season ${rawSeason}` : "This season")} hasn't aired yet.`
            : availability.reason === "unaired_episode"
              ? `${rawSeason != null ? `Season ${rawSeason} · ` : ""}Episode ${rawEpisode ?? ""} hasn't aired yet.`
              : `${rawSeason != null ? `Season ${rawSeason} · ` : ""}Episode ${rawEpisode ?? ""} doesn't exist.`;
    const reasonBody =
      availability.reason === "missing_episode"
        ? "AbixCine didn't search any servers because this episode isn't in the aired episode list."
        : airWhen
          ? `Expected ${airWhen}. AbixCine skips server lookups until a title or episode has actually released.`
          : "AbixCine skips server lookups until this title or episode has actually released.";
    return (
      <div className="race-page">
        <Ambient media={detail.data} />
        <div className="race-bg" aria-hidden>
          <Art media={detail.data} variant="backdrop" hd />
          <div className="race-shade" />
        </div>
        <div className="race-nav">
          <button className="back" onClick={back}><Icon name="back" size={18} /> Back</button>
          <button className="back" onClick={openInfo}><Icon name="info" size={16} /> Details</button>
        </div>
        <div className="race2 pad">
          <section className="race-hero">
            <div className="kicker">
              <b>{availability.reason === "missing_episode" ? "Unavailable" : "Not released yet"}</b>
              <i />
              <span>{[detail.data.year, airWhen ? `Release ${airWhen}` : null].filter(Boolean).join(" · ") || "AbixCine"}</span>
            </div>
            <button type="button" className="race-title-link" onClick={openInfo} title="Open title details">
              <TitleArt media={detail.data} size="md" />
            </button>
            <div className="resolve-empty">
              <h3>{reasonHeading}</h3>
              <p>{reasonBody}</p>
              <div className="acts">
                <button className="btn play" onClick={openInfo} autoFocus><Icon name="info" size={16} /> Open title details</button>
                {availability.reason === "unaired_episode" && (
                  <button className="btn glass" onClick={() => setForceCheck(true)}>
                    <Icon name="refresh" size={16} /> Check servers anyway
                  </button>
                )}
                {latestAired && (
                  <button
                    className="btn glass"
                    onClick={() => nav(href(latestAired.s, latestAired.e, audio), { replace: true, state: forwardState({ quick: true }) })}
                  >
                    <Icon name="play" size={16} /> Play {latestAired.s != null ? `S${latestAired.s} · E${latestAired.e}` : `Episode ${latestAired.e}`}
                  </button>
                )}
                <button className="btn glass" onClick={back}><Icon name="back" size={16} /> Back</button>
              </div>
            </div>
          </section>
        </div>
      </div>
    );
  }

  const total = snap?.lanes.length ?? 0;
  const answered = snap?.lanes.filter((l) => l.status !== "searching").length ?? 0;
  const pick = snap?.pick;
  // Offer a verified stream first; one whose length says it's probably another title only as a last resort.
  const best =
    snap?.candidates.find((c) => c.probe?.ok && c.identity?.status !== "mismatch") ??
    snap?.candidates.find((c) => c.probe?.ok);
  const bestSuspect = best?.identity?.status === "mismatch";
  const empty = snap?.phase === "empty";
  const awaiting = snap?.awaitingChoice ? snap.lanes.find((l) => l.providerId === snap.awaitingChoice)?.name : undefined;
  const webPlayers = snap?.candidates.filter((c) => c.pageUrl && !c.probe?.ok).length ?? 0;
  const unanswered = snap?.lanes.filter((l) => l.status === "timeout" || l.status === "error").length ?? 0;
  const chip = [season != null ? `S${String(season).padStart(2, "0")}` : null, episode != null ? `E${String(episode).padStart(2, "0")}` : null].filter(Boolean).join(" · ");
  const thing = episode != null ? "episode" : "title";
  const inAudio = audio ? ` in ${audio === "dub" ? "English dub" : "sub"}` : "";
  const pct = pick ? 1 : total ? 0.08 + (answered / total) * 0.8 : 0.2;
  const hasLocal = snap?.lanes.some((l) => l.providerId === "local" || l.providerId === "downloads");

  const showBoard = needsServerBoard({
    boardOpen,
    empty: !!empty,
    note: !!note,
    busy: !!busyKey,
    awaiting: !!awaiting,
    noServers: !!snap && total === 0,
  });
  if (!showBoard) {
    return (
      <div className="race-page race-calm" aria-busy={!pick}>
        <Ambient media={d ?? undefined} />
        <div className="race-bg" aria-hidden>
          {d && <Art media={d} variant="backdrop" hd />}
          <div className="race-shade" />
        </div>
        <div className="race-nav">
          <button className="back" onClick={back}><Icon name="back" size={18} /> Back</button>
          <button className="back" onClick={openInfo}><Icon name="info" size={16} /> Details</button>
        </div>
        {!hushOver && d && (
          <p className="sr-only" role="status" aria-live="polite">
            {`Loading ${[d?.title, chip].filter(Boolean).join(" · ") || thing}`}
          </p>
        )}
        {/* Before the title's details arrive there is no backdrop either: say so at once, not after a blank screen. */}
        {(hushOver || !d) && (
          <div className="race-pill" role="status" aria-live="polite">
            <span className={`race-pill-dot ${pick ? "ok" : ""}`} aria-hidden />
            <span className="race-pill-msg">
              <b>{pick ? `Starting ${pick.providerName}` : d ? "Finding the best stream" : "Loading…"}</b>
              {d && <small>{[d.title, chip].filter(Boolean).join(" · ")}</small>}
            </span>
            {!pick && best && !bestSuspect && (
              <button type="button" className="race-pill-btn" onClick={() => session?.pickNow()}>
                Play {best.providerName}{isBelowWanted(best, settings.preferredQuality) ? ` in ${qualityLabel(best)}` : ""}
              </button>
            )}
            <button type="button" className="race-pill-btn quiet" onClick={() => setBoardOpen(true)}>
              Choose server
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="race-page">
      <Ambient media={d ?? undefined} />
      <div className="race-bg" aria-hidden>
        {d && <Art media={d} variant="backdrop" hd />}
        <div className="race-shade" />
      </div>
      <div className="race-nav">
        <button className="back" onClick={back}><Icon name="back" size={18} /> Back</button>
        <button className="back" onClick={openInfo}><Icon name="info" size={16} /> Details</button>
      </div>

      <div className="race2 pad">
        <section className="race-hero">
          <div className="kicker">
            <b>{chip || "Now showing"}</b>
            <i />
            <span>{[audio ? (audio === "dub" ? "English dub" : "Japanese · subtitled") : null, d?.year].filter(Boolean).join(" · ") || "AbixCine"}</span>
          </div>
          {d ? (
            <button type="button" className="race-title-link" onClick={openInfo} title="Open title details" aria-label={`Open details for ${d.title}`}>
              <TitleArt media={d} size="md" />
            </button>
          ) : (
            <div className="title-wait sk" aria-hidden />
          )}

          {!empty ? (
            <>
              <div className="race-status" aria-live="polite">
                <div className={`orb ${pick ? "ok" : ""}`} aria-hidden>
                  <svg viewBox="0 0 44 44"><circle cx="22" cy="22" r="19" style={{ ["--p" as string]: pct }} /></svg>
                  {pick ? <Icon name="check" size={18} /> : <span className="orb-n">{snap?.ready ?? 0}</span>}
                </div>
                <div>
                  <div className="rmsg">
                    {pick
                      ? `Playing from ${pick.providerName}`
                      : busyKey
                        ? `Checking ${session?.get(busyKey)?.providerName ?? "that server"}`
                        : awaiting
                          ? `Waiting for ${awaiting}`
                          : total
                            ? "Finding the best stream"
                            : snap
                              ? "All servers are switched off"
                              : "Loading"}
                  </div>
                  <div className="rsub">
                    {pick
                      ? reasonFor(pick, { wanted: settings.preferredQuality, subtitles: settings.subtitlePref?.lang, busy: snap?.busy })
                      : awaiting
                        ? `Your server for this show${best ? ` · ${best.providerName} is ready if you'd rather not wait` : ""}`
                        : total
                          ? `${answered} of ${total} servers have answered`
                          : snap
                            ? "Turn servers back on in Settings."
                            : ""}
                  </div>
                </div>
              </div>
              {note && <div className="race-note" role="status">{note}</div>}
              <div className="race-acts">
                {pick && <button className="btn play" onClick={() => setStart(candKey(pick))}><Icon name="play" size={16} /> Play now</button>}
                {!pick && best && (
                  <button className="btn play" onClick={() => session?.pickNow()}><Icon name="play" size={16} /> {bestSuspect ? `Try ${best.providerName} anyway (might be a different title)` : `Play from ${best.providerName} now`}</button>
                )}
              </div>
            </>
          ) : (
            <div className="resolve-empty">
              <h3>
                {!total
                  ? "Every server is switched off."
                  : snap?.offline && !snap.ready
                    ? "You're offline."
                  : snap?.waiting
                    ? `${snap.waiting} server${snap.waiting === 1 ? " hasn't" : "s haven't"} been checked for this ${thing}${inAudio}.`
                    : snap?.suspect && !snap.ready
                      ? `What was found might not be this ${thing}.`
                    : snap?.failed || unanswered
                      ? `No server could play this ${thing}${inAudio} just now.`
                      : `No server has this ${thing}${inAudio} yet.`}
              </h3>
              <p>
                {!total
                  ? "Turn some back on in Settings, add a media folder, or paste a direct link below."
                  : snap?.offline && !snap.ready
                    ? "Servers can't be reached without a connection. AbixCine will look again by itself as soon as you're back online. Downloaded episodes and files on this PC still play."
                  : snap?.waiting
                    ? "Check them all, or pick one from the list to check and play it."
                    : snap?.suspect && !snap.ready
                      ? "Its length or name doesn't match. Look again, or play it anyway from the list."
                    : snap?.failed || unanswered
                      ? "Servers go down and come back. Look again, or try one from the list."
                      : audio === "dub"
                        ? "Dubs arrive later than subs, and only a few servers carry them."
                        : "It may be too new to be online yet."}
              </p>
              {note && <div className="race-note" role="status">{note}</div>}
              {hasLocal && episode != null && (
                <p className="muted hint">Looked for files named like “{d?.title} S{String(season ?? 1).padStart(2, "0")}E{String(episode).padStart(2, "0")}”, “{d?.title} - {String(absolute ?? episode).padStart(2, "0")}”, or “Season {season ?? 1}/{String(episode).padStart(2, "0")}.mkv”.</p>
              )}
              <div className="acts">
                {!total ? (
                  <button className="btn play" onClick={() => nav("/settings#sources", { viewTransition: true })}><Icon name="gear" size={16} /> Choose servers</button>
                ) : (
                  <>
                    {!!snap?.waiting && <button className="btn play" onClick={() => session?.checkAll()}><Icon name="layers" size={16} /> Check all ({snap.waiting})</button>}
                    <button className={`btn ${snap?.waiting ? "glass" : "play"}`} onClick={recheck}><Icon name="refresh" size={16} /> Look again</button>
                  </>
                )}
                {audio && <button className="btn glass" onClick={() => switchAudio(audio === "sub" ? "dub" : "sub")}>Try {audio === "sub" ? "dub" : "sub"} instead</button>}
                {webPlayers > 0 && (
                  <button
                    className="btn glass"
                    title="Opens the servers' own pages, with ads and pop-ups blocked"
                    onClick={() => {
                      const first = session?.useWebPlayers();
                      if (first) setStart(candKey(first));
                    }}
                  >
                    Use a web player
                  </button>
                )}
              </div>
              <form
                className="manual"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!manual.trim() || !session) return;
                  setStart(candKey(session.addManual(manual.trim())));
                }}
              >
                <Icon name="link" />
                <input value={manual} onChange={(e) => setManual(e.target.value)} aria-label="Direct video link" placeholder="Or paste a direct .mp4 / .m3u8 link" />
                <button className="chip" type="submit">Play</button>
              </form>
            </div>
          )}
          <div className="racebar"><i style={{ transform: `scaleX(${pct})` }} /></div>
        </section>

        <aside className="race-grid-wrap">
          <h2 className="sv-title">Servers</h2>
          {snap && (
            <ServerPicker
              snap={snap}
              busyKey={busyKey}
              // AbixCine's own choice is plain Play; picking another makes it the one for this show.
              onPick={(c) => (pick && candKey(pick) === candKey(c) ? setStart(candKey(c)) : void playFrom(c))}
              onCheckAll={() => session?.checkAll()}
              // With nothing found the same button stands beside the list, large.
              onLookAgain={!snap.busy && total > 0 && !empty ? recheck : undefined}
              onDownload={
                req && isTauri()
                  ? (c) =>
                      void startDownload(req, c, d ?? undefined, undefined, {
                        fallbacks: rankDownloadOptions(snap.candidates, dlPrefs.quality)
                          .filter((x) => x !== c)
                          .slice(0, 6),
                        preferredQuality: dlPrefs.quality,
                        preferredFormat: dlPrefs.format,
                        replaceExisting: true,
                        picked: true,
                      })
                  : undefined
              }
            />
          )}
        </aside>
      </div>
    </div>
  );
}
