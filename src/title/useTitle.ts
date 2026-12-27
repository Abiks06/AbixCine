import { isTauri } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { catalogHeading, catalogReason } from "../components/CatalogNeeded";
import { ApiError, errorMessage } from "../lib/account";
import { getTrackingState, useAiringRadar } from "../lib/airing";
import { queueSeasonDownloads, useBatchDownloads } from "../lib/batchDownload";
import {
  checkEpisodeAvailability,
  clampEpisode,
  clampSeason,
  effectiveAiredCount,
  encodeKey,
  getDetail,
  getSeasonEpisodes,
  isNextAiringInFuture,
  isTheatricalOnly,
  isUnreleasedMedia,
  parseSeasonEpisodeParams,
  resolvePlaybackRequest,
} from "../lib/catalog";
import { useDownloadPrefs } from "../lib/downloadOverrides";
import { cancelAllDownloads, findOfflineDetail, pauseAllDownloads, refreshDownloads, resumeAllDownloads, useDownloadsForMedia } from "../lib/downloads";
import { fmtAirBadge } from "../lib/format";
import { markEpisodeWatched, markSeasonWatched, restoreProgress, useMatchedProgress, useProgressStore, type ProgressEntry } from "../lib/progress";
import { audioFor, setAudioFor, useSettings } from "../lib/settings";
import { hasTmdb, tmdbCollection } from "../lib/tmdb";
import { toast } from "../lib/toast";
import { isFilm, type Episode, type Media, type MediaDetail } from "../lib/types";
import { useAsync } from "../lib/useAsync";
import { useHotRank } from "../lib/useHotRank";
import { toggleList, useSaved } from "../lib/watchlist";
import { airingNote, lengthOf, nameOf, placeInSeasons, playLabel, titleKeys, type Start } from "./rules";
import { episodeRows, hasAired, PAGE, pagesOf, seasonDownloads, seasonStrips, watchedState, type EpisodeRow, type SeasonFacts } from "./season";

/** The old episodes slide out before those with the other sound slide in. */
const SWAP_MS = 200;

/** With nothing there before, undoing takes the mark off again. */
const undo = (before: ProgressEntry | undefined, unmark: () => void) => ({ label: "Undo", run: () => (before ? restoreProgress(before) : unmark()) });

/** Why a title couldn't be loaded, in words for them. */
function whyNot(key: string, error: Error) {
  // Films and series need a catalog: without a key or a signed-in server there is nothing to
  // retry, so say what to do instead of showing a raw "unauthorized".
  const needsCatalog = !hasTmdb() && /^(tmdb|tvdb|imdb)[:]/i.test(key);
  return {
    needsCatalog,
    heading: needsCatalog ? catalogHeading() : "Couldn't load this title",
    why: needsCatalog ? catalogReason() : error instanceof ApiError ? errorMessage(error) : error.message || "The catalog didn't answer.",
  };
}

/**
 * Everything a title page knows and can do, for whichever page draws it: what it is, where they
 * were in it, its seasons and episodes, what is on this PC, and the actions behind the buttons.
 * How it looks, and what is only about looks (open tabs, a folded text), is the page's own.
 */
export function useTitle(key: string) {
  const [searchParams] = useSearchParams();
  const asked = useMemo(() => parseSeasonEpisodeParams(searchParams), [searchParams]);
  const nav = useNavigate();
  const loc = useLocation();
  useSettings();
  const batch = useBatchDownloads();
  const desktop = isTauri();

  /* ------------------------------------------------------------- what it is */

  const { data: detail, error, reload } = useAsync(() => getDetail(key), [key]);
  // A sequel's own page lists every season, and downloads are filed under the first one's key.
  const dl = useDownloadsForMedia(key, undefined, useMemo(() => (detail ? titleKeys(detail) : undefined), [detail]));
  const seed = (loc.state as { seed?: Media } | null)?.seed;
  const offlineDetail = useMemo(() => findOfflineDetail(key, dl.items), [key, dl.items]);
  const offlineNow = typeof navigator !== "undefined" && navigator.onLine === false;
  const d: MediaDetail | undefined = useMemo(
    () =>
      detail ??
      (offlineNow || error ? offlineDetail : undefined) ??
      (seed && seed.key === key ? { ...seed, cast: [], crew: [], related: [] } : offlineDetail),
    [detail, offlineNow, error, offlineDetail, seed, key],
  );
  const ready = Boolean(detail || offlineDetail);
  const hotRank = useHotRank(d);
  const canonicalKey = d?.canonicalKey ?? d?.key ?? key;
  const saved = useSaved(key, d?.canonicalKey, d?.key);
  const { data: collection } = useAsync(() => (d?.collectionId ? tmdbCollection(d.collectionId) : Promise.resolve(null)), [d?.collectionId]);

  useEffect(() => {
    if (desktop && dl.root) void refreshDownloads({ minIntervalMs: 1500 });
  }, [desktop, dl.root, key]);

  /* ------------------------------------------------------------- where they were */

  const progressKeys = useMemo(() => (d ? [...new Set([key, ...titleKeys(d)])] : [key]), [d, key]);
  const latest = useMatchedProgress(progressKeys);
  const progressStore = useProgressStore();
  const radarList = useMemo(() => (d ? [d] : []), [d]);
  const { airingMap, nowMs } = useAiringRadar(radarList);
  const airing = airingMap[canonicalKey] ?? (d && airingMap[d.key]);
  const tracking = useMemo(
    () => (d ? getTrackingState(d, latest, airing, nowMs) : undefined),
    [d, latest, airing, nowMs, progressStore], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const place = useMemo(() => placeInSeasons(d, latest), [d, latest]);
  const progress = useMemo(
    () => (place && detail && !checkEpisodeAvailability(detail, place.season, place.episode).playable ? undefined : place),
    [detail, place],
  );

  /* ------------------------------------------------------------- the season on show */

  const [picked, setPicked] = useState<number | null>(null);
  const [jump, setJump] = useState("");
  const [page, setPage] = useState(0);
  const [showWatched, setShowWatched] = useState(false);
  const [checkAnyway, setCheckAnyway] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  useEffect(() => {
    setPicked(null);
    setJump("");
  }, [key]);

  const current = useMemo(
    () => (!d || isFilm(d) ? undefined : clampSeason(d, picked ?? asked.season ?? progress?.season ?? d.initialSeason)),
    [d, picked, asked.season, progress?.season],
  );
  const season = current?.number ?? 1;
  const eps = useAsync(() => {
    const src = detail ?? offlineDetail;
    return src && !isFilm(src) ? getSeasonEpisodes(src, current?.number) : Promise.resolve([] as Episode[]);
  }, [detail?.key, offlineDetail?.key, current?.number]);
  useEffect(() => {
    setShowWatched(false);
    setCheckAnyway(false);
    setConfirmStop(false);
  }, [key, season]);
  const resumeEpisode = progress && (progress.season == null || progress.season === season) ? progress.episode ?? 1 : 1;
  useEffect(() => setPage(Math.max(0, Math.floor((resumeEpisode - 1) / PAGE))), [key, season, resumeEpisode]);

  /* ------------------------------------------------------------- what can be played */

  const prefs = useDownloadPrefs(canonicalKey);
  const anime = key.startsWith("anilist:") || d?.kind === "anime";
  const audio = anime ? audioFor(canonicalKey, [key, d?.key]) : undefined;
  const [switching, setSwitching] = useState(false);
  const swapTimer = useRef<number>();
  useEffect(() => () => clearTimeout(swapTimer.current), []);

  const film = d ? isFilm(d) : key.includes(":movie:");
  const unreleased = film && ready && isUnreleasedMedia(d);
  const cinemaOnly = film && ready && !unreleased && isTheatricalOnly(d);
  const hasEpisodes = !film && Boolean(d?.seasons?.length || d?.specials?.length || (d?.episodeCount ?? 0) > 0);
  const canPlay = ready && ((film && !unreleased) || hasEpisodes);

  const start: Start = useMemo(() => {
    if (!d || isFilm(d)) return {};
    const number = progress?.season != null ? clampSeason(d, progress.season)?.number ?? current?.number : current?.number;
    const within = number != null ? clampSeason(d, number) : current;
    return { season: number, episode: clampEpisode(within, progress?.episode ?? asked.episode ?? 1, d.episodeCount) };
  }, [d, current, progress?.season, progress?.episode, asked.episode]);

  const req = useMemo(() => {
    const src = detail ?? (offlineNow || error ? offlineDetail : undefined);
    return src && canPlay && (!cinemaOnly || checkAnyway) ? resolvePlaybackRequest(src, start.season, start.episode, audio) : null;
  }, [detail, offlineNow, error, offlineDetail, canPlay, cinemaOnly, checkAnyway, start.season, start.episode, audio]);

  /* ------------------------------------------------------------- all of it together */

  if (!d) return error ? { state: "failed" as const, page, ...whyNot(key, error), retry: reload } : { state: "waiting" as const, page };

  const goWatch = (to: string, at: Start, extra: Record<string, string> = {}, state: object = {}) => {
    const qs = new URLSearchParams({
      ...(at.season != null ? { s: String(at.season) } : {}),
      ...(at.episode != null ? { e: String(at.episode) } : {}),
      ...(audio ? { a: audio } : {}),
      ...extra,
    });
    nav(`/watch/${encodeKey(to)}${qs.size ? `?${qs}` : ""}`, { viewTransition: true, state: { from: "app", ...state } });
  };
  /** Play it, from a server of their choice if they name one. */
  const watch = (at: Start = start, server?: string) => {
    const found = resolvePlaybackRequest(d, at.season, at.episode, audio);
    goWatch(
      found?.media.key ?? d.key,
      { season: found?.season ?? at.season, episode: found?.episode ?? at.episode },
      server ? { srv: server } : {},
      server === "downloads" ? { offline: true, quick: true } : {},
    );
  };
  /** Look for exactly this episode, though it shouldn't be out yet. */
  const lookFor = (at: Start) => goWatch(canonicalKey, at);

  const changeAudio = (to: "sub" | "dub") => {
    setSwitching(true);
    clearTimeout(swapTimer.current);
    swapTimer.current = window.setTimeout(() => {
      setAudioFor(canonicalKey, to, [key, d.key]);
      setSwitching(false);
    }, SWAP_MS);
  };

  const buildSeason = () => {
    const episodes = eps.data ?? [];
    const waiting = eps.loading && !eps.data;
    const boost = d.key.startsWith("anilist:") && (d.seasons?.length ?? 0) <= 1 ? airing?.airedCount ?? 0 : 0;
    const airedCount = Math.max(effectiveAiredCount(d, current, new Date(nowMs)), boost) || current?.episodeCount || d.episodeCount;
    const facts: SeasonFacts = {
      d, canonicalKey, season, episodes, audio, airedCount, progress, progressKeys,
      airedCountAuthoritative: Boolean(current?.airedCountVerified || d.key.startsWith("anilist:")),
    };
    const vault = { items: dl.items, jobs: dl.jobs, batch };
    const pages = pagesOf(episodes, page);
    const { rows, watchedRun } = episodeRows(facts, pages.shown, desktop ? vault : undefined);
    const first = d.seasons?.[0];
    const next = d.nextAiring;
    const coming =
      next && isNextAiringInFuture(next, new Date(nowMs)) && (next.season == null || next.season === season) && !pages.shown.some((e) => e.number === next.episode)
        ? { episode: next.episode, title: next.title || `Episode ${next.episode}`, when: fmtAirBadge(next, nowMs), look: () => lookFor({ season: next.season ?? season, episode: next.episode }) }
        : null;
    const pick = (n: number) => {
      setPicked(n);
      setPage(0);
    };

    const markSeason = () => {
      const { aired, all } = watchedState(facts);
      return {
        all,
        toggle: () => {
          const mark = (watched: boolean) => markSeasonWatched({ ...d, canonicalKey }, season, aired, watched, progressKeys);
          const before = mark(!all);
          toast(`Season ${season} marked ${!all ? "watched" : "unwatched"}`, { icon: "check", action: undo(before, () => void mark(all)) });
        },
      };
    };
    const markEpisode = ({ ep, watched, seconds }: EpisodeRow) => {
      const after = episodes.some((x) => x.number === ep.number + 1 && hasAired(facts, x)) ? { season, episode: ep.number + 1 } : undefined;
      const mark = (to: boolean) => markEpisodeWatched({ ...d, canonicalKey }, season, ep.number, to, seconds, [d.key, ...(ep.sourceKey ? [ep.sourceKey] : []), ...progressKeys], after);
      const before = mark(!watched);
      toast(`S${season}·E${ep.number} marked ${!watched ? "watched" : "unwatched"}`, { icon: "check", action: undo(before, () => void mark(watched)) });
    };

    const downloads = () => {
      const now = seasonDownloads(facts, vault);
      const scope = { canonicalKey, season };
      const end = () => {
        setConfirmStop(false);
        void cancelAllDownloads(scope);
      };
      return {
        ...now,
        quality: `${prefs.quality >= 2160 ? "4K" : `${prefs.quality}p`} ${prefs.format.toUpperCase()}`,
        get: () => void queueSeasonDownloads(d, season, episodes, audio, airedCount, dl.items, dl.jobs, prefs.quality, prefs.format, prefs.policy, facts.airedCountAuthoritative),
        pause: () => void pauseAllDownloads(scope),
        resume: () => void resumeAllDownloads(scope),
        /** Asks first when it ends more than one: then `confirming` is true until `end` or `keep`. */
        stop: () => (now.stopAsks ? setConfirmStop(true) : void cancelAllDownloads(scope)),
        confirming: confirmStop && now.stopAsks,
        end,
        keep: () => setConfirmStop(false),
      };
    };

    return {
      number: season,
      choices: {
        /** There is more than one to choose from. */
        any: (d.seasons?.length ?? 0) > 1 || ((d.seasons?.length ?? 0) >= 1 && (d.specials?.length ?? 0) > 0) || (d.upcomingSeasons?.length ?? 0) > 0,
        seasons: d.seasons ?? [],
        specials: d.specials ?? [],
        upcoming: d.upcomingSeasons ?? [],
      },
      pick,
      waiting,
      count: episodes.length,
      /** Where to go when this one has no episodes. */
      elsewhere: first && season !== first.number ? first.number : null,
      pages,
      setPage,
      rows,
      watchedRun,
      showWatched,
      setShowWatched,
      coming,
      play: (row: EpisodeRow) => watch({ season, episode: row.ep.number }),
      playSaved: (row: EpisodeRow) => watch({ season, episode: row.ep.number }, "downloads"),
      look: (row: EpisodeRow) => lookFor({ season, episode: row.ep.number }),
      markEpisode,
      /** Null until there are episodes. */
      mark: episodes.length ? markSeason() : null,
      jump: {
        useful: pages.labels !== null || (airedCount ?? episodes.length) > 12,
        text: jump,
        type: (text: string) => setJump(text.replace(/\D/g, "")),
        go: () => {
          const wanted = Number(jump);
          const last = airedCount ?? episodes.length;
          if (!wanted || last < 1) return;
          if (wanted > last) return toast(`Only ${last} aired episode${last === 1 ? "" : "s"} available so far`, { icon: "info" });
          const episode = clampEpisode(current, wanted, episodes.length);
          if (episode != null) watch({ season, episode });
        },
      },
      /** Null outside the desktop app and until there are episodes. */
      downloads: desktop && episodes.length ? downloads() : null,
    };
  };

  /** Its place among its seasons is worth showing, though nothing may be out yet. */
  const episodic = !film && (!ready || hasEpisodes || (d.upcomingSeasons?.length ?? 0) > 0);
  const newEpisode = tracking?.kind === "new-episode" ? tracking.nextPlay : undefined;

  return {
    state: "open" as const,
    d,
    canonicalKey,
    ready,
    film,
    anime,
    unreleased,
    cinemaOnly,
    hasEpisodes,
    episodic,
    hotRank,
    length: lengthOf(d),
    endsAt: d.runtime && !unreleased ? new Date(Date.now() + d.runtime * 60_000) : null,
    airing: airingNote(d, tracking, nowMs),
    /** Only what the card knew is here: the rest couldn't be loaded. */
    failure: !ready && error ? whyNot(key, error) : null,
    retry: reload,
    canPlay,
    playLabel: playLabel(d, { start, progress, tracking, hasEpisodes }),
    play: () => watch(newEpisode ? { season: newEpisode.season ?? start.season, episode: newEpisode.episode } : start),
    playFrom: (server?: string) => watch(start, server),
    /** What Play and Download are about, and its name. Null when it can't be played. */
    req,
    what: nameOf(film, start),
    checkAnyway: () => setCheckAnyway(true),
    audio,
    changeAudio,
    /** The other sound's episodes are on their way in. */
    switching,
    saved,
    toggleSaved: () => toggleList(d),
    resume:
      progress && !progress.upNext && progress.duration > 0
        ? { part: Math.min(1, progress.position / progress.duration), minutesLeft: Math.max(1, Math.round((progress.duration - progress.position) / 60)), episode: start.episode }
        : null,
    page,
    season: episodic && ready ? buildSeason() : null,
    /** Every season at once, for whoever asks. */
    strips: () => (film ? [] : seasonStrips({ d, canonicalKey, progress, progressKeys })),
    saga:
      collection && collection.parts.length >= 2
        ? { name: collection.name, parts: collection.parts.map((media) => ({ media, here: media.key === d.key, seen: Boolean(progressStore[media.key]?.finished) })) }
        : null,
  };
}

export type TitleModel = Extract<ReturnType<typeof useTitle>, { state: "open" }>;
export type SeasonModel = NonNullable<TitleModel["season"]>;
