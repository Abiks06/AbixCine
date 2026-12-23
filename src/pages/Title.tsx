import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { AudioToggle } from "../components/AudioToggle";
import { Ambient } from "../components/Ambient";
import { Art, sized } from "../components/Art";
import { Card, CardSkeleton, kindLabel, seedState } from "../components/Card";
import { CollectionPicker } from "../components/CollectionPicker";
import { DownloadPrefsPill, EpisodeDownloadControl } from "../components/DownloadControl";
import { SmartOfflinePill } from "../components/SmartOfflinePill";
import { DownloadMenu } from "../components/DownloadMenu";
import { openQualityReviewModal } from "../components/DownloadQualityModal";
import { Icon } from "../components/Icon";
import { RateButtons } from "../components/RateButtons";
import { SmartSource } from "../components/SmartSource";
import { TitleArt } from "../components/TitleArt";
import { TrailerModal } from "../components/TrailerModal";
import {
  batchEpisodeKey,
  getBatchForSeason,
  queueSeasonDownloads,
  selectMissingEpisodes,
  useBatchDownloads,
} from "../lib/batchDownload";
import { findCrew as findCrewIn, leadJob } from "../lib/credits";
import { useHotRank } from "../lib/useHotRank";
import { cancelAllDownloads, computeSeasonDownloadProgress, findDownloadedEpisode, findOfflineDetail, fmtSpeed, pauseAllDownloads, refreshDownloads, resumeAllDownloads, useDownloadsForMedia } from "../lib/downloads";
import { fmtAirBadge, fmtAgo, fmtDate, fmtLocal, fmtMoney, fmtRuntime, languageName } from "../lib/format";
import { epKey, getEpisodesMap, isDone, markEpisodeWatched, markSeasonWatched, restoreProgress, RESUME_MIN_SEC, useMatchedProgress, useProgressStore } from "../lib/progress";
import { genreHref } from "../lib/genre";
import { useOpenPerson } from "../lib/person";
import { getTrackingState, useAiringRadar } from "../lib/airing";
import { openExternal } from "../lib/external";
import { useSourceSession } from "../sources/useSourceSession";
import { isYouTubeId } from "../lib/trailer";
import {
  checkEpisodeAvailability,
  clampEpisode,
  clampSeason,
  decodeKey,
  effectiveAiredCount,
  encodeKey,
  getDetail,
  getSeasonEpisodes,
  isFutureIsoDate,
  isNextAiringInFuture,
  isTheatricalOnly,
  isUnairedEpisode,
  isUnreleasedMedia,
  parseSeasonEpisodeParams,
  resolvePlaybackRequest,
} from "../lib/catalog";
import { useDownloadPrefs } from "../lib/downloadOverrides";
import { audioFor, setAudioFor, useSettings } from "../lib/settings";
import { toast } from "../lib/toast";
import { isFilm, type CanonicalSeason, type Episode, type Media, type MediaDetail } from "../lib/types";
import { useAsync } from "../lib/useAsync";
import { hasTmdb, tmdbCollection } from "../lib/tmdb";
import { CatalogActions, catalogHeading, catalogReason } from "../components/CatalogNeeded";
import { ApiError, errorMessage } from "../lib/account";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";
import { burst } from "../lib/burst";
import { toggleList, useSaved } from "../lib/watchlist";

type Tab = "showcase" | "cast" | "details" | "more";
type EpView = "list" | "grid";

const VIEW_KEY = "abx.epview";
const PAGE = 50;
const loadView = (): EpView | null => {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === "list" || v === "grid" ? v : null;
  } catch {
    return null;
  }
};
const nice = (status: string) => status.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

function fmtClock(d: Date) {
  return fmtLocal(d, { hour: "2-digit", minute: "2-digit", hour12: false });
}

/** Every key this title goes by: its own, the franchise's, and one per season or part. */
function titleKeys(d: MediaDetail): string[] {
  const out = new Set<string>([d.key, ...(d.canonicalKey ? [d.canonicalKey] : [])]);
  for (const s of [...(d.seasons ?? []), ...(d.specials ?? [])]) {
    if (s.key) out.add(s.key);
    for (const c of s.cours ?? []) out.add(c.key);
  }
  return [...out];
}

export function Title() {
  const tabInd = useSlidingIndicator();
  const seasonInd = useSlidingIndicator();
  const viewInd = useSlidingIndicator();
  const rawKeyParam = useParams().key ?? "";
  const key = decodeKey(rawKeyParam);
  const [searchParams] = useSearchParams();
  const routeParams = useMemo(() => parseSeasonEpisodeParams(searchParams), [searchParams]);
  const nav = useNavigate();
  const loc = useLocation();

  useSettings();
  const batch = useBatchDownloads();
  const desktop = isTauri();

  const { data: detail, error, reload } = useAsync(() => getDetail(key), [key]);
  // A sequel's own page lists every season, and downloads are filed under the first one's key.
  const dl = useDownloadsForMedia(key, undefined, useMemo(() => (detail ? titleKeys(detail) : undefined), [detail]));
  const seed = (loc.state as { seed?: Media } | null)?.seed;
  const morphTitle = (loc.state as { morph?: string } | null)?.morph === "title";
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

  const progressKeys = useMemo(() => {
    if (!d) return [key];
    return [...new Set([key, ...titleKeys(d)])];
  }, [d, key]);
  const latest = useMatchedProgress(progressKeys);
  const progressStore = useProgressStore();
  const canonicalKey = d?.canonicalKey ?? d?.key ?? key;
  const radarList = useMemo(() => (d ? [d] : []), [d]);
  const { airingMap, nowMs } = useAiringRadar(radarList);
  const tracking = useMemo(
    () => (d ? getTrackingState(d, latest, airingMap[canonicalKey] ?? airingMap[d.key], nowMs) : undefined),
    [d, latest, airingMap, canonicalKey, nowMs, progressStore], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const matchedProgress = useMemo(() => {
    if (!d || !latest) return undefined;
    const allSeasons = [...(d.seasons ?? []), ...(d.specials ?? [])];
    if (latest.season == null && allSeasons.length > 0) {
      for (const s of allSeasons) {
        const cour = s.cours?.find((c) => c.key === latest.media.key);
        if (cour) {
          const epOffset = (latest.episode ?? 1) + cour.startEpisode - 1;
          return { ...latest, season: s.number, episode: clampEpisode(s, epOffset) ?? 1 };
        }
      }
    }
    return latest;
  }, [d, latest]);

  const validProgress = useMemo(() => {
    if (!matchedProgress) return undefined;
    if (!detail) return matchedProgress;
    const avail = checkEpisodeAvailability(detail, matchedProgress.season, matchedProgress.episode);
    return avail.playable ? matchedProgress : undefined;
  }, [detail, matchedProgress]);

  const [pickedSeason, setPickedSeason] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab | null>(null);
  const [jump, setJump] = useState("");
  const [page, setPage] = useState(0);
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = stripRef.current;
    const on = strip?.querySelector<HTMLElement>("button.on");
    if (!strip || !on) return;
    const sr = strip.getBoundingClientRect();
    const br = on.getBoundingClientRect();
    if (br.left < sr.left || br.right > sr.right) strip.scrollBy({ left: br.left - sr.left - (sr.width - br.width) / 2, behavior: "smooth" });
  }, [page, key]);
  useEffect(() => {
    setPickedSeason(null);
    setTab(null);
    setJump("");
  }, [key]);

  const activeSeasonObj: CanonicalSeason | undefined = useMemo(() => {
    if (!d || isFilm(d)) return undefined;
    const preferred = pickedSeason ?? routeParams.season ?? validProgress?.season ?? d.initialSeason;
    return clampSeason(d, preferred);
  }, [d, pickedSeason, routeParams.season, validProgress?.season]);

  const season = activeSeasonObj?.number ?? 1;

  const eps = useAsync(
    () => {
      const src = detail ?? offlineDetail;
      return src && !isFilm(src) ? getSeasonEpisodes(src, activeSeasonObj?.number) : Promise.resolve([] as Episode[]);
    },
    [detail?.key, offlineDetail?.key, activeSeasonObj?.number],
  );

  useEffect(() => {
    if (desktop && dl.root) void refreshDownloads({ minIntervalMs: 1500 });
  }, [desktop, dl.root, key]);
  const saved = useSaved(key, d?.canonicalKey, d?.key);
  const [swap, setSwap] = useState(false);
  // Episodes already watched before the one you're on fold into a single row, so the list opens
  // where you are instead of making you scroll past everything you've seen.
  const [showWatchedRun, setShowWatchedRun] = useState(false);
  useEffect(() => setShowWatchedRun(false), [key, season]);
  const [trailerOpen, setTrailerOpen] = useState(false);
  const swapTimer = useRef<number>();
  useEffect(() => () => clearTimeout(swapTimer.current), []);
  const [view, setView] = useState<EpView | null>(loadView);
  const [synopsisFull, setSynopsisFull] = useState(false);
  const openPerson = useOpenPerson();

  useEffect(() => {
    setSynopsisFull(false);
  }, [key]);

  const collectionRes = useAsync(
    () => (d?.collectionId ? tmdbCollection(d.collectionId) : Promise.resolve(null)),
    [d?.collectionId],
  );
  const saga = collectionRes.data;

  const resumeEpisode = validProgress && (validProgress.season == null || validProgress.season === season) ? validProgress.episode ?? 1 : 1;
  useEffect(() => {
    setPage(Math.max(0, Math.floor((resumeEpisode - 1) / PAGE)));
  }, [key, season, resumeEpisode]);

  const dlPrefs = useDownloadPrefs(canonicalKey);
  const dlTargetQuality = dlPrefs.quality;
  const dlTargetFormat = dlPrefs.format;
  const dlQualityLabel = dlTargetQuality >= 2160 ? "4K" : `${dlTargetQuality}p`;
  const dlFormatLabel = dlTargetFormat.toUpperCase();
  const anime = key.startsWith("anilist:") || d?.kind === "anime";
  const audio = anime ? audioFor(canonicalKey, [key, d?.key]) : undefined;

  const film = d ? isFilm(d) : key.includes(":movie:");
  const isSeries = !film;
  const unreleasedFilm = film && ready && isUnreleasedMedia(d);
  const theatricalOnly = film && ready && !unreleasedFilm && isTheatricalOnly(d);
  const [checkAnyway, setCheckAnyway] = useState(false);
  const [confirmSeasonStop, setConfirmSeasonStop] = useState(false);
  useEffect(() => {
    setCheckAnyway(false);
    setConfirmSeasonStop(false);
  }, [key, season]);
  const hasPlayableEps = !!(
    isSeries &&
    ((d?.seasons && d.seasons.length > 0) ||
      (d?.specials && d.specials.length > 0) ||
      (d?.episodeCount && d.episodeCount > 0))
  );
  const showEpisodesTab = isSeries && (!ready || hasPlayableEps || (d?.upcomingSeasons?.length ?? 0) > 0);

  const startS = useMemo(() => {
    if (!d || isFilm(d)) return undefined;
    if (validProgress?.season != null) {
      return clampSeason(d, validProgress.season)?.number ?? activeSeasonObj?.number;
    }
    return activeSeasonObj?.number;
  }, [d, validProgress?.season, activeSeasonObj?.number]);

  const startE = useMemo(() => {
    if (!d || isFilm(d)) return undefined;
    const targetS = startS != null ? clampSeason(d, startS) : activeSeasonObj;
    return clampEpisode(targetS, validProgress?.episode ?? routeParams.episode ?? 1, d.episodeCount);
  }, [d, startS, activeSeasonObj, validProgress?.episode, routeParams.episode]);

  const canPlay = ready && ((film && !unreleasedFilm) || hasPlayableEps);

  const req = useMemo(() => {
    const src = detail ?? (offlineNow || error ? offlineDetail : undefined);
    return src && canPlay && (!theatricalOnly || checkAnyway)
      ? resolvePlaybackRequest(src, startS, startE, audio)
      : null;
  }, [detail, offlineNow, error, offlineDetail, canPlay, theatricalOnly, checkAnyway, startS, startE, audio]);

  if (error && !d) {
    // Films and series need a catalog: without a key or a signed-in server there is nothing to
    // retry, so say what to do instead of showing a raw "unauthorized".
    const needsCatalog = !hasTmdb() && /^(tmdb|tvdb|imdb)[:]/i.test(key ?? "");
    const why = needsCatalog
      ? catalogReason()
      : error instanceof ApiError
        ? errorMessage(error)
        : error.message || "The catalog didn't answer.";
    return (
      <div className="page empty">
        <span className="empty-ic"><Icon name="info" size={28} /></span>
        <h3>{needsCatalog ? catalogHeading() : "Couldn't load this title"}</h3>
        <p>{why}</p>
        <div className="acts">
          {needsCatalog ? (
            <CatalogActions />
          ) : (
            <button className="btn play sm" onClick={reload}><Icon name="refresh" size={15} /> Try again</button>
          )}
          <button className="btn glass sm" onClick={() => nav("/")}>Back to Home</button>
        </div>
      </div>
    );
  }
  if (!d) {
    return (
      <div className="tp" aria-busy>
        <div className="tp-stage sk" />
      </div>
    );
  }

  const watch = (s?: number, e?: number, srv?: string) => {
    const resolved = resolvePlaybackRequest(d, s, e, audio);
    const targetKey = resolved?.media.key ?? d.key;
    const clampedS = resolved?.season ?? s;
    const clampedE = resolved?.episode ?? e;
    const qs = new URLSearchParams({
      ...(clampedS != null ? { s: String(clampedS) } : {}),
      ...(clampedE != null ? { e: String(clampedE) } : {}),
      ...(audio ? { a: audio } : {}),
      ...(srv ? { srv } : {}),
    });
    const state =
      srv === "downloads"
        ? { from: "app", offline: true, quick: true }
        : { from: "app" };
    nav(`/watch/${encodeKey(targetKey)}${qs.size ? `?${qs}` : ""}`, { viewTransition: true, state });
  };

  const watchDirect = (s?: number, e?: number) => {
    const qs = new URLSearchParams({
      ...(s != null ? { s: String(s) } : {}),
      ...(e != null ? { e: String(e) } : {}),
      ...(audio ? { a: audio } : {}),
    });
    nav(`/watch/${encodeKey(canonicalKey)}${qs.size ? `?${qs}` : ""}`, { viewTransition: true, state: { from: "app" } });
  };

  const epTag =
    validProgress && startE != null
      ? `${startS != null && (d.seasons?.length ?? 0) > 1 ? `S${startS} · ` : startS === 0 ? "Specials · " : ""}E${startE}`
      : "";
  const playLabel =
    tracking?.kind === "new-episode" && tracking.nextPlay
      ? `Play new E${tracking.nextPlay.episode}`
      : tracking?.kind === "caught-up"
        ? "Caught up · Rewatch latest"
        : validProgress && hasPlayableEps
          ? validProgress.upNext ? `Play ${epTag}` : epTag ? `Resume ${epTag}` : "Resume"
          : validProgress && film && validProgress.position > RESUME_MIN_SEC ? "Resume"
          : hasPlayableEps ? "Play E1" : "Play";

  const firstSeason = d.seasons?.[0];
  const mainlineCount = d.seasons?.length ?? 0;
  const length =
    film
      ? fmtRuntime(d.runtime)
      : mainlineCount > 1
        ? `${mainlineCount} seasons`
        : mainlineCount === 1 && firstSeason
          ? `${firstSeason.episodeCount} episode${firstSeason.episodeCount === 1 ? "" : "s"}`
          : d.episodeCount
            ? `${d.episodeCount} episode${d.episodeCount === 1 ? "" : "s"}`
            : "";

  const what = film ? "this film" : startE != null ? `${startS != null ? (startS === 0 ? "Specials " : `S${startS} `) : ""}E${startE}` : "this film";
  const tabs: [Tab, string][] = showEpisodesTab
    ? [
        ["cast", anime ? "Characters & crew" : "Cast & crew"],
        ["details", "Technical sheet"],
        ["more", "More like this"],
      ]
    : [
        ["showcase", "Cast & related"],
        ["cast", anime ? "Full characters & crew" : "Full cast & crew"],
        ["details", "Technical sheet"],
        ["more", "More like this"],
      ];
  const defaultTab: Tab = showEpisodesTab ? "cast" : "showcase";
  const curTab: Tab = tab && tabs.some(([id]) => id === tab) ? tab : defaultTab;

  const changeAudio = (a: "sub" | "dub") => {
    setSwap(true);
    clearTimeout(swapTimer.current);
    swapTimer.current = window.setTimeout(() => {
      setAudioFor(canonicalKey, a, [key, d?.key]);
      setSwap(false);
    }, 200);
  };
  const pickSeason = (n: number) => {
    setPickedSeason(n);
    setPage(0);
  };
  const chooseView = (v: EpView) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* ignore */
    }
  };

  const epList: Episode[] = eps.data ?? [];
  const liveAiredCount = isSeries ? effectiveAiredCount(d, activeSeasonObj, new Date(nowMs)) : 0;
  const radarSnap = airingMap[canonicalKey] ?? airingMap[d.key];
  const radarAiredBoost =
    d.key.startsWith("anilist:") && (d.seasons?.length ?? 0) <= 1 && radarSnap?.airedCount
      ? radarSnap.airedCount
      : 0;
  const airedCount = isSeries
    ? Math.max(liveAiredCount, radarAiredBoost) || activeSeasonObj?.episodeCount || d.episodeCount
    : undefined;
  const airedCountAuthoritative = Boolean(activeSeasonObj?.airedCountVerified || d.key.startsWith("anilist:"));
  const hasMultipleSelectors =
    mainlineCount > 1 ||
    (mainlineCount >= 1 && (d.specials?.length ?? 0) > 0) ||
    (d.upcomingSeasons?.length ?? 0) > 0;
  const resumePct = validProgress && !validProgress.upNext && validProgress.duration > 0 ? Math.min(1, validProgress.position / validProgress.duration) : null;

  const endsAt = d.runtime && !unreleasedFilm ? fmtClock(new Date(Date.now() + d.runtime * 60_000)) : null;

  // Creative credits for the Monograph spread
  const findCrew = (re: RegExp) => findCrewIn(d.crew, re);
  const directorLead = findCrew(leadJob(d).re)[0];
  const writerLead = findCrew(/Screenplay|Writer|Story|Novel|Series Composition|Script|Original Creator/i)[0];
  const dpLead = findCrew(/Director of Photography|Cinematography/i)[0];
  const musicLead = findCrew(/Music|Composer/i)[0];
  const creativeSlate = [
    directorLead && { role: leadJob(d).label, person: directorLead },
    writerLead && { role: "Written by", person: writerLead },
    dpLead && { role: "Cinematography", person: dpLead },
    musicLead && { role: "Score", person: musicLead },
  ].filter(Boolean) as { role: string; person: { name: string; job: string; photo?: string } }[];

  const hasRoi = film && !!d.budget && !!d.revenue;
  const roiRatio = hasRoi ? d.revenue! / d.budget! : 0;
  const maxMoney = hasRoi ? Math.max(d.budget!, d.revenue!) : 1;

  return (
    <div className="tp">
      <Ambient media={d} />
      <div className="tp-stage" style={{ viewTransitionName: "hero" }}>
        <Art media={d} variant="backdrop" hd priority />
        <div className="tp-scrim" />
      </div>

      <div className="pad tp-body">
        <button className="back" onClick={() => (((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0 ? nav(-1) : nav("/"))}>
          <Icon name="back" size={16} /> Back
        </button>

        {/* Netflix-Desktop-inspired 2-column cinematic dossier */}
        <div className="tp-top">
          <div className="tp-poster-col">
            <div className="tp-poster gate-frame">
              <Art media={d} variant="poster" size="lg" priority />
              <span className="gate-brackets" aria-hidden><i /></span>
            </div>
          </div>

          <div className="tp-info">
            <div className="kicker">
              <b>{kindLabel(d.kind, d.format)}</b>
              {d.genres.length > 0 && <><i /><span>{d.genres.slice(0, 3).map((g, i) => {
                const href = genreHref(d.key, g);
                return (
                  <Fragment key={g}>
                    {i > 0 && " · "}
                    {href ? <Link className="genre-link" to={href} viewTransition title={`Browse ${g}`}>{g}</Link> : g}
                  </Fragment>
                );
              })}</span></>}
              {d.seasonLabel && <><i /><span>{d.seasonLabel}</span></>}
            </div>

            <TitleArt media={d} vtName={morphTitle ? "hero-title" : undefined} />
            {d.originalTitle && d.originalTitle !== d.title && <div className="tp-orig">{d.originalTitle}</div>}
            {d.tagline && <div className="tagline">“{d.tagline}”</div>}

            <div className="tp-meta-bar">
              {hotRank && (
                <span className="hot-rank" title="Ranked by what people are watching this week">
                  <Icon name="flame" size={13} />
                  {hotRank.label}
                </span>
              )}
              {d.rating ? (
                <span className="tp-rating-chip" title={`Rated ${d.rating.toFixed(1)}/10 on ${key.startsWith("anilist:") ? "AniList" : "TMDB"}`}>
                  <Icon name="star" size={13} />
                  <b>{d.rating.toFixed(1)}</b>
                  {d.voteCount ? <small>{d.voteCount >= 1000 ? `${(d.voteCount / 1000).toFixed(1)}k` : d.voteCount}</small> : null}
                </span>
              ) : null}
              <div className="specs">
                {d.year ? <span>{d.year}</span> : null}
                {d.certification && <span className="cert">{d.certification}</span>}
                {length && <span>{length}</span>}
                {!film && d.runtime ? <span>{d.runtime}m/ep</span> : null}
                {d.status && <span>{nice(d.status)}</span>}
                {film && endsAt && <span>Ends {endsAt}</span>}
              </div>
            </div>

            {d.overview && (
              <div className="tp-hero-plot">
                <p className={`tp-synopsis-hero ${synopsisFull ? "expanded" : ""}`}>{d.overview}</p>
                {d.overview.length > 220 && (
                  <button
                    type="button"
                    className="link-btn tp-plot-more"
                    onClick={() => setSynopsisFull((x) => !x)}
                    aria-expanded={synopsisFull}
                  >
                    {synopsisFull ? "Show less" : "Read more"}
                  </button>
                )}
              </div>
            )}

            {unreleasedFilm && (
              <div className="airing"><Icon name="clock" size={14} /> {d.releaseDate ? `Releases ${fmtDate(d.releaseDate)}` : "Not released yet"}</div>
            )}
            {theatricalOnly && (
              <div className="airing">
                <Icon name="clock" size={14} />{" "}
                {d.digitalReleaseDate ? `In cinemas now · streaming from ${fmtDate(d.digitalReleaseDate)}` : "In cinemas now · no digital release announced yet"}
              </div>
            )}
            {(d.nextAiring || tracking?.kind === "caught-up" || tracking?.kind === "new-episode") && (
              <div className={`airing ${tracking?.kind === "caught-up" ? "caught-up" : tracking?.kind === "new-episode" ? "new-ep" : ""}`}>
                <Icon name={tracking?.kind === "caught-up" ? "check" : "clock"} size={14} />{" "}
                {tracking?.kind === "new-episode"
                  ? tracking.detail || tracking.badge
                  : tracking?.kind === "caught-up"
                    ? d.nextAiring
                      ? `Caught up · Next ${fmtAirBadge(d.nextAiring, nowMs)}`
                      : "You're caught up on all aired episodes"
                    : d.nextAiring
                      ? `Next ${fmtAirBadge(d.nextAiring, nowMs)}`
                      : null}
              </div>
            )}

            <div className="acts">
              {canPlay ? (() => {
                const playTargetS = tracking?.kind === "new-episode" && tracking.nextPlay ? (tracking.nextPlay.season ?? startS) : startS;
                const playTargetE = tracking?.kind === "new-episode" && tracking.nextPlay ? tracking.nextPlay.episode : startE;
                return (
                  <button className="btn play" onClick={() => watch(playTargetS, playTargetE)}><Icon name="play" size={16} /> {playLabel}</button>
                );
              })() : !ready && error ? (
                <span className="tp-load-fail" role="alert">
                  {!hasTmdb() && /^(tmdb|tvdb|imdb)[:]/i.test(key) ? catalogReason() : error instanceof ApiError ? errorMessage(error) : error.message || "The catalog didn't answer."}
                  <button type="button" className="btn play sm" onClick={reload}><Icon name="refresh" size={15} /> Try again</button>
                </span>
              ) : !ready ? (
                <button className="btn play" disabled><span className="mini-spin" /> Loading</button>
              ) : null}
              {req && <DownloadMenu req={req} detail={d} what={what} />}
              {audio && <AudioToggle value={audio} onChange={changeAudio} />}
              <button type="button" className={`btn glass ${saved ? "on" : ""}`} onClick={(e) => { if (!saved) burst(e.currentTarget); toggleList(d); }} aria-pressed={saved}>
                <Icon name={saved ? "check" : "bookmark"} size={17} /> {saved ? "In My List" : "My List"}
              </button>
              <CollectionPicker media={d} iconOnly />
              {!unreleasedFilm && <RateButtons media={d} aliases={[key, d.canonicalKey]} />}
              {isYouTubeId(d.trailerYouTubeId) && (
                <button type="button" className="btn glass icon" onClick={() => setTrailerOpen(true)} aria-haspopup="dialog" aria-label="Watch trailer" title="Watch trailer"><Icon name="film" size={17} /></button>
              )}
              <ServersPopover
                req={req}
                detail={d}
                what={what}
                ready={ready}
                unreleasedFilm={unreleasedFilm}
                theatricalOnly={theatricalOnly}
                isSeries={isSeries}
                hasPlayableEps={hasPlayableEps}
                releaseDate={d.releaseDate}
                digitalReleaseDate={d.digitalReleaseDate}
                onCheckAnyway={() => setCheckAnyway(true)}
                onPlay={(srv) => watch(startS, startE, srv)}
              />
            </div>

            {resumePct != null && validProgress && (
              <div className="resume">
                <div className="resume-bar"><i style={{ transform: `scaleX(${resumePct})` }} /></div>
                <span>{Math.max(1, Math.round((validProgress.duration - validProgress.position) / 60))}m left{startE != null ? ` in E${startE}` : ""}</span>
              </div>
            )}
          </div>
        </div>

        {/* Promoted Netflix-style Episodes section for Series & Anime */}
        {showEpisodesTab && ready && (() => {
          const paged = epList.length > PAGE;
          const pages = Math.max(1, Math.ceil(epList.length / PAGE));
          const safePage = Math.max(0, Math.min(page, pages - 1));
          const shown = paged ? epList.slice(safePage * PAGE, safePage * PAGE + PAGE) : epList;
          const upNext = validProgress?.episode != null ? validProgress.episode : undefined;
          const waiting = eps.loading && !eps.data;
          const hasStills = shown.some((e) => e.still) || !!d.backdrop;
          const layout = !hasStills ? "compact" : (view ?? "list") === "list" ? "list" : "";
          const missingEps = epList.length > 0
            ? selectMissingEpisodes(epList, {
                canonicalKey,
                season,
                audio,
                items: dl.items,
                jobs: dl.jobs,
                airedCount,
                airedCountAuthoritative,
                seriesStatus: d.status,
              })
            : [];
          const batchForSeason = desktop ? getBatchForSeason(batch, canonicalKey, season) : undefined;
          const seasonProg = desktop
            ? computeSeasonDownloadProgress(epList, {
                canonicalKey,
                season,
                audio,
                items: dl.items,
                jobs: dl.jobs,
                airedCount,
                airedCountAuthoritative,
                seriesStatus: d.status,
              })
            : null;
          const hasLiveSeasonJobs = Boolean(
            seasonProg &&
              (seasonProg.active > 0 ||
                seasonProg.paused > 0 ||
                seasonProg.awaitingQuality > 0 ||
                seasonProg.failed > 0),
          );
          const showSeasonBar =
            Boolean(desktop && seasonProg && seasonProg.total > 0) &&
            ((seasonProg?.completed ?? 0) > 0 || hasLiveSeasonJobs || Boolean(batchForSeason));

          return (
            <section className="tp-episodes" aria-label="Episodes">
              <div className="tp-eps-head">
                <div className="tp-eps-left">
                  <h2 className="tp-eps-title">Episodes</h2>
                  {hasMultipleSelectors && (
                    <div className="season-pick" role="group" aria-label="Seasons" ref={seasonInd}>
                      {(d.seasons ?? []).map((s) => {
                        const courNote = s.cours && s.cours.length > 1 ? ` · ${s.cours.length} parts merged` : "";
                        return (
                          <button key={s.number} className={s.number === season ? "on" : ""} aria-pressed={s.number === season} title={`${s.name}${s.year ? ` (${s.year})` : ""} · ${s.episodeCount} episodes${courNote}`} onClick={() => pickSeason(s.number)}>
                            S{s.number}
                          </button>
                        );
                      })}
                      {(d.specials ?? []).map((sp) => (
                        <button key={`special-${sp.number}`} className={season === sp.number ? "on" : ""} aria-pressed={season === sp.number} title={`${sp.name} · ${sp.episodeCount} special${sp.episodeCount === 1 ? "" : "s"}`} onClick={() => pickSeason(sp.number)}>
                          {(d.specials?.length ?? 0) > 1 ? sp.name : "Specials"}
                        </button>
                      ))}
                      {(d.upcomingSeasons ?? []).map((u) => (
                        <span key={`upcoming-${u.number}-${u.name}`} className="chip muted" title={`${u.name}${u.year ? ` (${u.year})` : ""} · Unaired / TBA`} aria-disabled="true">
                          S{u.number} TBA
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="tabbar-end">
                  <div className="view-pick" role="group" aria-label="Episode layout" ref={viewInd}>
                    <button className={view !== "grid" ? "on" : ""} aria-pressed={view !== "grid"} title="Editorial list" aria-label="Editorial list" onClick={() => chooseView("list")}><Icon name="rows" size={15} /></button>
                    <button className={view === "grid" ? "on" : ""} aria-pressed={view === "grid"} title="Compact grid" aria-label="Compact grid" onClick={() => chooseView("grid")}><Icon name="grid" size={15} /></button>
                  </div>
                  {epList.length > 0 && (() => {
                    const airedList = epList.filter((ep) => !isUnairedEpisode(ep, { airedCount, airedCountAuthoritative, seriesStatus: d.status }));
                    const watchedMap = getEpisodesMap(canonicalKey, [d.key, ...progressKeys]);
                    const allWatched =
                      airedList.length > 0 &&
                      airedList.every((ep) => {
                        const rec =
                          watchedMap[epKey(season, ep.number)] ??
                          (season === 1 ? watchedMap[`s0:e${ep.number}`] : undefined);
                        return Boolean(rec && (rec.completed || isDone(rec.position, rec.duration)));
                      });
                    return (
                      <button
                        type="button"
                        className={`chip ${allWatched ? "on" : ""}`}
                        onClick={() => {
                          const prevSnap = markSeasonWatched(
                            { ...d, canonicalKey },
                            season,
                            airedList,
                            !allWatched,
                            progressKeys,
                          );
                          toast(`Season ${season} marked ${!allWatched ? "watched" : "unwatched"}`, {
                            icon: "check",
                            action: prevSnap
                              ? { label: "Undo", run: () => restoreProgress(prevSnap) }
                              : undefined,
                          });
                        }}
                        title={allWatched ? `Mark Season ${season} unwatched` : `Mark all Season ${season} episodes watched`}
                      >
                        <Icon name="check" size={12} /> {allWatched ? `S${season} watched` : `Mark S${season} watched`}
                      </button>
                    );
                  })()}
                  {desktop && epList.length > 0 && (
                    <>
                      <DownloadPrefsPill />
                      <SmartOfflinePill canonicalKey={canonicalKey} mediaKey={key} title={d.title} />
                      {batchForSeason || (seasonProg?.active ?? 0) > 0 ? (() => {
                        const seasonJobTotal = (seasonProg?.active ?? 0) + (seasonProg?.paused ?? 0) + (seasonProg?.awaitingQuality ?? 0) + (seasonProg?.failed ?? 0);
                        const needsConfirm = Boolean(batchForSeason) || seasonJobTotal > 1;
                        return confirmSeasonStop && needsConfirm ? (
                          <div className="ep-season-confirm">
                            <button
                              type="button"
                              className="btn glass sm danger"
                              onClick={() => {
                                setConfirmSeasonStop(false);
                                void cancelAllDownloads({ canonicalKey, season });
                              }}
                            >
                              Confirm stop S{season}
                            </button>
                            <button type="button" className="btn glass sm" onClick={() => setConfirmSeasonStop(false)}>
                              Keep
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="btn glass sm ep-season-dl active"
                            onClick={() => {
                              if (needsConfirm) setConfirmSeasonStop(true);
                              else void cancelAllDownloads({ canonicalKey, season });
                            }}
                            title={`Click to stop & clear all Season ${season} downloads`}
                          >
                            <span className="mini-spin" />
                            <span>
                              {batchForSeason
                                ? `Stop S${season} (${batchForSeason.queued}/${batchForSeason.total})`
                                : `Stop S${season} (${seasonProg?.completed ?? 0}/${seasonProg?.total ?? 0})`}
                            </span>
                          </button>
                        );
                      })() : missingEps.length === 0 && !hasLiveSeasonJobs ? (
                        <span className="ep-season-done" title={`All aired episodes in Season ${season} are saved offline`}>
                          <Icon name="check" size={13} /> S{season} offline
                        </span>
                      ) : missingEps.length === 0 && hasLiveSeasonJobs ? (() => {
                        const heldCount = (seasonProg?.paused ?? 0) + (seasonProg?.awaitingQuality ?? 0) + (seasonProg?.failed ?? 0);
                        return confirmSeasonStop && heldCount > 1 ? (
                          <div className="ep-season-confirm">
                            <button
                              type="button"
                              className="btn glass sm danger"
                              onClick={() => {
                                setConfirmSeasonStop(false);
                                void cancelAllDownloads({ canonicalKey, season });
                              }}
                            >
                              Confirm clear S{season}
                            </button>
                            <button type="button" className="btn glass sm" onClick={() => setConfirmSeasonStop(false)}>
                              Keep
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="btn glass sm ep-season-dl active"
                            onClick={() => {
                              if (heldCount > 1) setConfirmSeasonStop(true);
                              else void cancelAllDownloads({ canonicalKey, season });
                            }}
                            title={`Stop & clear Season ${season} held/paused/failed queue`}
                          >
                            <Icon name="x" size={14} />
                            <span>Stop S{season} ({heldCount})</span>
                          </button>
                        );
                      })() : (
                        <button
                          type="button"
                          className="btn glass sm ep-season-dl"
                          onClick={() =>
                            void queueSeasonDownloads(
                              d,
                              season,
                              epList,
                              audio,
                              airedCount,
                              dl.items,
                              dl.jobs,
                              dlTargetQuality,
                              dlTargetFormat,
                              dlPrefs.policy,
                              airedCountAuthoritative,
                            )
                          }
                          title={`Queue ${missingEps.length} episode${missingEps.length === 1 ? "" : "s"} in ${dlQualityLabel} ${dlFormatLabel} for offline download`}
                        >
                          <Icon name="download" size={14} />
                          <span>
                            {missingEps.length < epList.length
                              ? `Download S${season} (${missingEps.length})`
                              : `Download S${season}`}
                          </span>
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>

              {showSeasonBar && seasonProg && (
                <div className="ep-season-prog" role="region" aria-label={`Season ${season} download progress`}>
                  <div className="ep-sp-head">
                    <span className="ep-sp-stat">
                      <strong>Season {season} offline</strong>
                      <small>
                        {seasonProg.completed} of {seasonProg.total} episodes offline
                        {batchForSeason ? ` · queueing E${batchForSeason.currentEp ?? "…"} (${batchForSeason.queued}/${batchForSeason.total})` : ""}
                        {seasonProg.active > 0 ? ` · ${seasonProg.active} downloading` : ""}
                        {seasonProg.awaitingQuality > 0 ? ` · ${seasonProg.awaitingQuality} awaiting choice` : ""}
                        {seasonProg.paused > 0 ? ` · ${seasonProg.paused} paused` : ""}
                        {seasonProg.failed > 0 ? ` · ${seasonProg.failed} failed` : ""}
                        {fmtSpeed(seasonProg.speedBps) ? ` · ${fmtSpeed(seasonProg.speedBps)}` : ""}
                      </small>
                    </span>
                    <span className="ep-sp-right">
                      {seasonProg.awaitingQuality > 0 && (
                        <button
                          type="button"
                          className="chip dlq-badge-warn ep-sp-stop"
                          onClick={() => openQualityReviewModal()}
                        >
                          <Icon name="info" size={11} /> Review quality ({seasonProg.awaitingQuality})
                        </button>
                      )}
                      {seasonProg.downloadingQualities.map((ql) => (
                        <span key={`dl-${ql}`} className="dlq-badge-q" title={`Currently downloading in ${ql}`}>
                          {ql} ↓
                        </span>
                      ))}
                      {seasonProg.downloadedQualities.map((ql) => (
                        <span key={`sv-${ql}`} className="dlq-badge-q verified" title={`Saved offline in ${ql}`}>
                          {ql}
                        </span>
                      ))}
                      <b>{Math.round(seasonProg.percent)}%</b>
                      {seasonProg.active > 0 && (
                        <button
                          type="button"
                          className="chip ep-sp-stop"
                          title={`Pause active Season ${season} downloads`}
                          onClick={() => void pauseAllDownloads({ canonicalKey, season })}
                        >
                          <Icon name="pause" size={11} /> Pause S{season}
                        </button>
                      )}
                      {(seasonProg.paused > 0 || seasonProg.failed > 0) && (
                        <button
                          type="button"
                          className="chip ep-sp-stop"
                          title={`Resume or retry Season ${season} downloads`}
                          onClick={() => void resumeAllDownloads({ canonicalKey, season })}
                        >
                          <Icon name="play" size={11} /> Resume S{season}
                        </button>
                      )}
                      {(batchForSeason || hasLiveSeasonJobs) && (() => {
                        const seasonJobTotal = (seasonProg?.active ?? 0) + (seasonProg?.paused ?? 0) + (seasonProg?.awaitingQuality ?? 0) + (seasonProg?.failed ?? 0);
                        const needsConfirm = Boolean(batchForSeason) || seasonJobTotal > 1;
                        return confirmSeasonStop && needsConfirm ? (
                          <>
                            <button
                              type="button"
                              className="chip danger ep-sp-stop"
                              onClick={() => {
                                setConfirmSeasonStop(false);
                                void cancelAllDownloads({ canonicalKey, season });
                              }}
                            >
                              Confirm stop
                            </button>
                            <button type="button" className="chip ep-sp-stop" onClick={() => setConfirmSeasonStop(false)}>
                              Keep
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="chip danger ep-sp-stop"
                            title={`Stop & clear all Season ${season} transfers`}
                            onClick={() => {
                              if (needsConfirm) setConfirmSeasonStop(true);
                              else void cancelAllDownloads({ canonicalKey, season });
                            }}
                          >
                            <Icon name="x" size={11} /> Stop S{season}
                          </button>
                        );
                      })()}
                    </span>
                  </div>
                  <div className="ep-sp-track" aria-hidden>
                    <div className="ep-sp-active" style={{ transform: `scaleX(${Math.max(0.01, seasonProg.percent / 100)})` }} />
                    <div className="ep-sp-done" style={{ transform: `scaleX(${Math.max(0, seasonProg.completedPercent / 100)})` }} />
                  </div>
                </div>
              )}

              {!waiting && epList.length === 0 ? (
                <div className="empty" style={{ padding: "40px 0" }}>
                  <p>No aired episodes available for this season yet.</p>
                  {firstSeason && season !== firstSeason.number && (
                    <button className="btn glass sm" onClick={() => pickSeason(firstSeason.number)}>Go to Season {firstSeason.number}</button>
                  )}
                </div>
              ) : (
                <>
                  {(paged || (airedCount ?? epList.length) > 12) && (
                    <div className="ep-tools">
                      {paged && (
                        <div className="season-strip" ref={stripRef}>
                          {Array.from({ length: pages }, (_, p) => (
                            <button key={p} className={p === safePage ? "on" : ""} onClick={() => setPage(p)}>{p * PAGE + 1}–{Math.min(epList.length, (p + 1) * PAGE)}</button>
                          ))}
                        </div>
                      )}
                      <form
                        className="ep-jump"
                        onSubmit={(ev) => {
                          ev.preventDefault();
                          const raw = Number(jump);
                          const maxEp = airedCount ?? epList.length;
                          if (!raw || raw < 1 || maxEp < 1) return;
                          if (raw > maxEp) {
                            toast(`Only ${maxEp} aired episode${maxEp === 1 ? "" : "s"} available so far`, { icon: "info" });
                            return;
                          }
                          const clamped = clampEpisode(activeSeasonObj, raw, epList.length);
                          if (clamped != null) watch(season, clamped);
                        }}
                      >
                        <Icon name="search" size={14} />
                        <input value={jump} onChange={(ev) => setJump(ev.target.value.replace(/\D/g, ""))} placeholder="Jump to episode" inputMode="numeric" aria-label="Jump to episode number" />
                        {jump && <button className="chip" type="submit">Play E{jump}</button>}
                      </form>
                    </div>
                  )}

                  <div className={`ep-grid swap ${swap ? "out" : ""} ${layout}`} key={`${season}-${audio}-${safePage}`}>
                    {waiting && Array.from({ length: 6 }, (_, i) => <div key={i} className="ep-card skeleton" />)}
                    {!waiting && (() => {
                      // Compute the merged episode progress map ONCE for the whole season chunk
                      // instead of cloning it up to 6 times per episode card (~300 clones/render).
                      const extraSourceKeys = new Set<string>();
                      for (const ep of shown) if (ep.sourceKey) extraSourceKeys.add(ep.sourceKey);
                      const seasonEpMap = getEpisodesMap(canonicalKey, [d.key, ...extraSourceKeys, ...progressKeys]);
                      const lookupEp = (sNum: number | undefined, eNum: number) =>
                        seasonEpMap[epKey(sNum, eNum)] ??
                        (sNum == null ? seasonEpMap[`s1:e${eNum}`] : sNum === 1 ? seasonEpMap[`s0:e${eNum}`] : undefined);
                      const curHere = upNext != null && (validProgress?.season ?? season) === season;
                      let watchedRun = 0;
                      if (curHere) {
                        for (const ep of shown) {
                          if (ep.number >= upNext) break;
                          const pr = lookupEp(season, ep.number) ?? lookupEp(undefined, ep.courEpisode ?? ep.number);
                          if (!pr || !(pr.completed || isDone(pr.position, pr.duration))) break;
                          watchedRun += 1;
                        }
                        if (watchedRun < 3) watchedRun = 0;
                      }
                      const foldCount = showWatchedRun ? 0 : watchedRun;
                      const foldRow =
                        watchedRun > 0 && showWatchedRun ? (
                          <button
                            key="fold"
                            type="button"
                            className="ep-fold open"
                            onClick={() => setShowWatchedRun(false)}
                            aria-label={`Hide ${watchedRun} watched episodes`}
                          >
                            <Icon name="check" size={14} />
                            <span>
                              <strong>
                                Episodes {shown[0].number}–{shown[watchedRun - 1].number}
                              </strong>{" "}
                              watched
                            </span>
                            <em>Hide</em>
                          </button>
                        ) : foldCount > 0 ? (
                          <button
                            key="fold"
                            type="button"
                            className="ep-fold"
                            onClick={() => setShowWatchedRun(true)}
                            aria-label={`Show ${foldCount} watched episodes`}
                          >
                            <Icon name="check" size={14} />
                            <span>
                              <strong>
                                Episodes {shown[0].number}–{shown[foldCount - 1].number}
                              </strong>{" "}
                              watched
                            </span>
                            <em>Show</em>
                          </button>
                        ) : null;
                      const rows = shown.slice(foldCount).map((e, i) => {
                      const unaired = isUnairedEpisode(e, { airedCount, airedCountAuthoritative, seriesStatus: d.status });
                      const still = e.still ?? sized(d.backdrop, "w780");
                      const fallback = e.airDate
                        ? fmtLocal(new Date(`${e.airDate}T12:00:00`), { month: "short", day: "numeric", year: "numeric" })
                        : audio ? (audio === "dub" ? "English dub" : "Japanese audio · English subtitles") : "";
                      if (unaired) {
                        const airLabel = e.airDate
                          ? `Airs ${fmtLocal(new Date(`${e.airDate}T12:00:00`), { month: "short", day: "numeric" })}`
                          : "TBA";
                        return (
                          <div
                            key={e.number}
                            className="ep-slot unaired"
                            style={{ ["--i" as string]: Math.min(i, 8) }}
                            title={
                              e.airDate
                                ? `Episode ${e.number} airs ${fmtDate(e.airDate)} · Click to check servers anyway`
                                : `Episode ${e.number} hasn't aired yet · Click to check servers anyway`
                            }
                          >
                            <div className="ep-thumb-wrap">
                              <button
                                type="button"
                                className="ep-thumb-hit"
                                onClick={() => watchDirect(season, e.number)}
                                aria-label={`Check Episode ${e.number}: ${e.title}`}
                              >
                                <div className="ec-th">
                                  {still && <img src={still} alt="" loading="lazy" decoding="async" className="dim" />}
                                  <span className="ec-num">{e.number}</span>
                                  <span className="ec-ribbon muted">{airLabel}</span>
                                  {e.runtime ? <span className="ec-rt">{e.runtime}m</span> : null}
                                </div>
                              </button>
                            </div>
                            <div className="ep-card-body">
                              <div className="ep-card-head">
                                <button type="button" className="ec-t" onClick={() => watchDirect(season, e.number)}>
                                  {e.title}
                                </button>
                              </div>
                              <div className="ec-d">{e.overview || fallback}</div>
                            </div>
                          </div>
                        );
                      }
                      const pEp = e.courEpisode ?? e.number;
                      const epProg = lookupEp(season, e.number) ?? lookupEp(undefined, pEp);
                      const isCur = upNext === e.number && (validProgress?.season ?? season) === season;
                      const watched = Boolean(epProg && (epProg.completed || isDone(epProg.position, epProg.duration)));
                      const resumeSec =
                        epProg && !watched && epProg.position > RESUME_MIN_SEC ? epProg.position : undefined;
                      const left = resumeSec != null && epProg && epProg.duration > 0 ? Math.max(1, Math.round((epProg.duration - resumeSec) / 60)) : null;

                      const epEntry = desktop ? findDownloadedEpisode(canonicalKey, season, e.number, audio, dl.items) : undefined;
                      const epJob = desktop
                        ? dl.jobs.find(
                            (j) =>
                              !j.isFilm &&
                              j.status !== "cancelled" &&
                              j.status !== "completed" &&
                              (j.canonicalKey === canonicalKey || j.mediaKey === canonicalKey) &&
                              (j.season == null || j.season === season) &&
                              j.episode === e.number &&
                              (!audio || !j.audio || j.audio === "dual" || j.audio === audio),
                          )
                        : undefined;
                      const epBusy =
                        epJob && (epJob.status === "queued" || epJob.status === "downloading" || epJob.status === "remuxing");
                      const epPaused = epJob?.status === "paused";
                      const epResolving = desktop && batch.pendingKeys.has(batchEpisodeKey(canonicalKey, season, e.number, audio));

                      return (
                        <div
                          key={e.number}
                          className={`ep-slot ${isCur ? "cur" : ""} ${watched ? "seen" : ""}`}
                          style={{ ["--i" as string]: Math.min(i, 8) }}
                        >
                          <div className="ep-thumb-wrap">
                            <button
                              type="button"
                              className="ep-thumb-hit"
                              onClick={() => watch(season, e.number)}
                              aria-label={`Play Episode ${e.number}: ${e.title}`}
                            >
                              <div className="ec-th">
                                {still && <img src={still} alt="" loading="lazy" decoding="async" className={e.still ? "" : "dim"} />}
                                <span className="ec-num">{e.number}</span>
                                {/* Matches the Play button: a rewatch paused part-way is "Resume", not "Up next". */}
                                {isCur && <span className="ec-ribbon">{validProgress?.caughtUp ? "Caught up" : resumeSec != null || (!validProgress?.upNext && (validProgress?.position ?? 0) > RESUME_MIN_SEC) ? "Resume" : "Up next"}</span>}
                                {!isCur && resumeSec != null && <span className="ec-ribbon">Resume</span>}
                                {e.runtime ? <span className="ec-rt">{e.runtime}m</span> : null}
                                <span className="ec-play"><Icon name="play" size={18} /></span>
                                {epProg && epProg.duration > 0 && !watched && resumeSec != null && <div className="ec-bar"><i style={{ transform: `scaleX(${Math.min(1, epProg.position / epProg.duration)})` }} /></div>}
                                {(epBusy || epPaused) && epJob && (
                                  <div className="ec-dl-bar" aria-hidden>
                                    <i style={{ transform: `scaleX(${Math.max(0.03, (epJob.percent || 0) / 100)})` }} />
                                  </div>
                                )}
                              </div>
                            </button>
                            <button
                              type="button"
                              className={`ep-mark-btn ${watched ? "on" : ""}`}
                              title={watched ? `Mark E${e.number} unwatched` : `Mark E${e.number} watched`}
                              aria-label={watched ? `Mark E${e.number} unwatched` : `Mark E${e.number} watched`}
                              onClick={(ev) => {
                                ev.stopPropagation();
                                const prevSnap = markEpisodeWatched(
                                  { ...d, canonicalKey },
                                  season,
                                  e.number,
                                  !watched,
                                  epProg?.duration || ((e.runtime ?? d.runtime ?? 24) * 60),
                                  [d.key, ...(e.sourceKey ? [e.sourceKey] : []), ...progressKeys],
                                  epList.some((x) => x.number === e.number + 1 && !isUnairedEpisode(x, { airedCount, airedCountAuthoritative, seriesStatus: d.status }))
                                    ? { season, episode: e.number + 1 }
                                    : undefined,
                                );
                                toast(`S${season}·E${e.number} marked ${!watched ? "watched" : "unwatched"}`, {
                                  icon: "check",
                                  action: prevSnap ? { label: "Undo", run: () => restoreProgress(prevSnap) } : undefined,
                                });
                              }}
                            >
                              <Icon name="check" size={12} />
                            </button>
                          </div>
                          <div className="ep-card-body">
                            <div className="ep-card-head">
                              <button type="button" className="ec-t" onClick={() => watch(season, e.number)}>
                                {e.title}
                              </button>
                              {desktop && (
                                <EpisodeDownloadControl
                                  detail={d}
                                  season={season}
                                  ep={e}
                                  audio={audio}
                                  entry={epEntry}
                                  job={epJob}
                                  resolving={epResolving}
                                  onPlayOffline={() => watch(season, e.number, "downloads")}
                                />
                              )}
                            </div>
                            {(watched || left != null) && (
                              <div className={`ec-status ${watched ? "seen" : ""}`}>
                                {left != null ? `${left}m left` : "Watched"}
                              </div>
                            )}
                            <div className="ec-d">{e.overview || fallback}</div>
                          </div>
                        </div>
                      );
                    });
                      return foldRow ? [foldRow, ...rows] : rows;
                    })()}
                    {d.nextAiring &&
                      isNextAiringInFuture(d.nextAiring, new Date(nowMs)) &&
                      (d.nextAiring.season == null || d.nextAiring.season === season) &&
                      !shown.some((e) => e.number === d.nextAiring!.episode) && (
                      <div className="ep-slot unaired">
                        <div className="ep-thumb-wrap">
                          <button
                            type="button"
                            className="ep-thumb-hit"
                            onClick={() => watchDirect(d.nextAiring!.season ?? season, d.nextAiring!.episode)}
                            aria-label={`Check Episode ${d.nextAiring.episode}`}
                          >
                            <div className="ec-th">
                              {d.backdrop && <img src={sized(d.backdrop, "w780")} alt="" loading="lazy" decoding="async" className="dim" />}
                              <span className="ec-num">{d.nextAiring.episode}</span>
                              <span className="ec-ribbon muted">{fmtAirBadge(d.nextAiring, nowMs)}</span>
                            </div>
                          </button>
                        </div>
                        <div className="ep-card-body">
                          <div className="ep-card-head">
                            <button
                              type="button"
                              className="ec-t"
                              onClick={() => watchDirect(d.nextAiring!.season ?? season, d.nextAiring!.episode)}
                            >
                              {d.nextAiring.title || `Episode ${d.nextAiring.episode}`} · Coming next
                            </button>
                          </div>
                          <div className="ec-d">Airs {fmtAirBadge(d.nextAiring, nowMs)}</div>
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}
            </section>
          );
        })()}

        {/* Collection / Saga Order Strip */}
        {saga && saga.parts.length >= 2 && (() => {
          const watchedParts = saga.parts.filter((p) => Boolean(progressStore[p.key]?.finished)).length;
          return (
            <section className="tp-collection" aria-label={saga.name}>
              <div className="tp-col-head">
                <div>
                  <span className="overline">Part of the saga</span>
                  <h2>{saga.name}</h2>
                </div>
                <span className="shelf-note">
                  {watchedParts > 0 ? `${watchedParts}/${saga.parts.length} watched` : `${saga.parts.length} films`}
                </span>
              </div>
              <div className="tp-col-grid">
                {saga.parts.map((part, idx) => {
                  const isCurrent = part.key === d.key;
                  const seenPart = Boolean(progressStore[part.key]?.finished);
                  return (
                    <button
                      key={part.key}
                      type="button"
                      className={`tp-col-card ${isCurrent ? "current" : ""} ${seenPart ? "seen" : ""}`}
                      onClick={() => !isCurrent && nav(`/title/${encodeKey(part.key)}`, { viewTransition: true, state: seedState(part) })}
                      aria-current={isCurrent ? "page" : undefined}
                    >
                      <div className="tp-col-art">
                        <Art media={part} variant="poster" size="sm" />
                        <span className="tp-col-num">#{idx + 1}</span>
                        {seenPart && (
                          <span className="tp-col-seen" title="Watched">
                            <Icon name="check" size={11} />
                          </span>
                        )}
                      </div>
                      <div className="tp-col-meta">
                        <strong>{part.title}</strong>
                        <small>
                          {part.year ?? "TBA"}
                          {isCurrent ? " · Viewing" : ""}
                        </small>
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          );
        })()}

        {/* Interactive Lower Explorer */}
        <div className="tabbar" role="tablist" ref={tabInd}>
          {tabs.map(([id, label]) => (
            <button key={id} role="tab" aria-selected={curTab === id} className={curTab === id ? "on" : ""} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>

        <div className="tp-section" key={curTab}>
          {curTab === "showcase" && (
            <div className="tp-showcase">
              {(!ready || d.cast.length > 0) && (
                <div className="tp-showcase-block">
                  <div className="tp-subhead">
                    <h3>Principal <em>{anime ? "characters" : "cast"}</em></h3>
                    {d.cast.length > 10 && (
                      <button type="button" className="more" onClick={() => setTab("cast")}>
                        View all {d.cast.length} <Icon name="arrowUR" size={13} />
                      </button>
                    )}
                  </div>
                  <div className="people">
                    {!ready && Array.from({ length: 6 }, (_, i) => <div key={i} className="person"><div className="person-img sk" /></div>)}
                    {d.cast.slice(0, 10).map((c, i) => (
                      <button
                        key={c.name + i}
                        type="button"
                        className="person person-btn"
                        style={{ ["--i" as string]: Math.min(i, 10) }}
                        onClick={() =>
                          openPerson({
                            id: c.id,
                            source: c.source ?? (anime ? "anilist" : "tmdb"),
                            name: c.actor || c.name,
                            // AniList cast photos are the character's; the voice actor's own comes from their profile.
                            photo: (c.source ?? (anime ? "anilist" : "tmdb")) === "anilist" ? undefined : c.photo,
                            role: c.character ? `as ${c.character}` : undefined,
                          })
                        }
                      >
                        <div className="person-img" style={c.photo ? { backgroundImage: `url(${c.photo})` } : undefined}>{!c.photo && c.name[0]}</div>
                        <div className="person-name">{c.name}</div>
                        {c.character && <div className="person-role">{c.character}</div>}
                        {c.actor && <div className="person-role">CV {c.actor}</div>}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {(!ready || d.related.length > 0) && (
                <div className="tp-showcase-block">
                  <div className="tp-subhead">
                    <h3>More <em>like this</em></h3>
                    {d.related.length > 8 && (
                      <button type="button" className="more" onClick={() => setTab("more")}>
                        View all {d.related.length} <Icon name="arrowUR" size={13} />
                      </button>
                    )}
                  </div>
                  <div className="grid">
                    {!ready && Array.from({ length: 4 }, (_, i) => <CardSkeleton key={i} />)}
                    {d.related.slice(0, 8).map((m, i) => <Card key={m.key} media={m} index={i} />)}
                  </div>
                </div>
              )}

              {ready && d.cast.length === 0 && d.related.length === 0 && (
                <Details d={d} anime={anime} />
              )}
            </div>
          )}

          {curTab === "cast" && (
            <div className="people">
              {!ready && Array.from({ length: 8 }, (_, i) => <div key={i} className="person"><div className="person-img sk" /></div>)}
              {ready && d.cast.length === 0 && d.crew.length === 0 && <p className="muted">No cast listed.</p>}
              {d.cast.map((c, i) => (
                <button
                  key={c.name + i}
                  type="button"
                  className="person person-btn"
                  style={{ ["--i" as string]: Math.min(i, 10) }}
                  onClick={() =>
                    openPerson({
                      id: c.id,
                      source: c.source ?? (anime ? "anilist" : "tmdb"),
                      name: c.actor || c.name,
                      photo: (c.source ?? (anime ? "anilist" : "tmdb")) === "anilist" ? undefined : c.photo,
                      role: c.character ? `as ${c.character}` : undefined,
                    })
                  }
                >
                  <div className="person-img" style={c.photo ? { backgroundImage: `url(${c.photo})` } : undefined}>{!c.photo && c.name[0]}</div>
                  <div className="person-name">{c.name}</div>
                  {c.character && <div className="person-role">{c.character}</div>}
                  {c.actor && <div className="person-role">CV {c.actor}</div>}
                </button>
              ))}
              {d.crew.length > 0 && (
                <>
                  <p className="overline people-hd">Behind the camera</p>
                  {d.crew.map((c, i) => (
                    <button
                      key={`${c.name}-${c.job}-${i}`}
                      type="button"
                      className="person crew person-btn"
                      style={{ ["--i" as string]: Math.min(i, 10) }}
                      onClick={() =>
                        openPerson({
                          id: c.id,
                          source: c.source ?? (anime ? "anilist" : "tmdb"),
                          name: c.name,
                          photo: c.photo,
                          role: c.job,
                        })
                      }
                    >
                      <div className="person-img" style={c.photo ? { backgroundImage: `url(${c.photo})` } : undefined}>{!c.photo && c.name[0]}</div>
                      <div className="person-name">{c.name}</div>
                      <div className="person-role">{c.job}</div>
                    </button>
                  ))}
                </>
              )}
            </div>
          )}

          {curTab === "details" && (
            <div className="tp-details-wrap">
              {(creativeSlate.length > 0 || hasRoi) && (
                <div className="tp-monograph compact">
                  {creativeSlate.length > 0 && (
                    <div className="tp-slate">
                      {creativeSlate.map(({ role, person }) => (
                        <button
                          key={`${role}-${person.name}`}
                          type="button"
                          className="tp-credit tp-credit-btn"
                          onClick={() =>
                            openPerson({
                              id: (person as { id?: number }).id,
                              source: (person as { source?: "tmdb" | "anilist" }).source ?? (anime ? "anilist" : "tmdb"),
                              name: person.name,
                              photo: person.photo,
                              role,
                            })
                          }
                        >
                          <span className="tp-credit-av" style={person.photo ? { backgroundImage: `url(${person.photo})` } : undefined}>
                            {!person.photo && person.name[0]}
                          </span>
                          <div>
                            <small>{role}</small>
                            <strong>{person.name}</strong>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                  {hasRoi && (
                    <aside className="tp-telemetry-card">
                      <div className="tp-roi">
                        <div className="tp-roi-head">
                          <span>Box Office Performance</span>
                          <b>{roiRatio.toFixed(1)}× budget</b>
                        </div>
                        <div className="tp-roi-bars">
                          <div className="tp-roi-row">
                            <span>Budget</span>
                            <div className="tp-roi-track"><i style={{ transform: `scaleX(${Math.max(0.08, (d.budget! / maxMoney))})` }} /></div>
                            <b>{fmtMoney(d.budget)}</b>
                          </div>
                          <div className="tp-roi-row rev">
                            <span>Revenue</span>
                            <div className="tp-roi-track"><i style={{ transform: `scaleX(${Math.max(0.08, (d.revenue! / maxMoney))})` }} /></div>
                            <b>{fmtMoney(d.revenue)}</b>
                          </div>
                        </div>
                      </div>
                    </aside>
                  )}
                </div>
              )}
              <Details d={d} anime={anime} />
            </div>
          )}

          {curTab === "more" && (
            <div className="grid">
              {!ready && Array.from({ length: 4 }, (_, i) => <CardSkeleton key={i} />)}
              {ready && d.related.length === 0 && <p className="muted">Nothing related yet.</p>}
              {d.related.map((m, i) => <Card key={m.key} media={m} index={i} />)}
            </div>
          )}
        </div>
        <div style={{ height: 96 }} />
      </div>
      {trailerOpen && isYouTubeId(d.trailerYouTubeId) && (
        <TrailerModal id={d.trailerYouTubeId} title={d.title} onClose={() => setTrailerOpen(false)} />
      )}
    </div>
  );
}

/** On-demand Servers button + anchored drawer keeping hero actions focused and uncluttered. */
function ServersPopover({
  req,
  detail,
  what,
  ready,
  unreleasedFilm,
  theatricalOnly,
  isSeries,
  hasPlayableEps,
  releaseDate,
  digitalReleaseDate,
  onCheckAnyway,
  onPlay,
}: {
  req: ReturnType<typeof resolvePlaybackRequest>;
  detail: MediaDetail;
  what: string;
  ready: boolean;
  unreleasedFilm: boolean;
  theatricalOnly: boolean;
  isSeries: boolean;
  hasPlayableEps: boolean;
  releaseDate?: string;
  digitalReleaseDate?: string;
  onCheckAnyway: () => void;
  onPlay: (server?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  // Lazily activate the source session ONLY when the user opens the Servers popover so browsing
  // Title pages never auto-spawns hidden WebView2 sniffer windows in the background.
  const { snap } = useSourceSession(open ? req : null, 1);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const readyCount = snap?.ready ?? 0;
  const busy = Boolean(snap?.busy);
  // How the search is going is the open panel's to say: a label that changes here would change the
  // button's width and push it onto another line.
  const statusText = req ? null : !ready ? "Loading" : "Unavailable";

  return (
    <div className={`tp-servers-wrap ${open ? "open" : ""}`} ref={wrapRef}>
      <button
        type="button"
        className={`btn glass tp-servers-btn ${open ? "on" : ""}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((o) => !o)}
        title="Inspect streaming servers & quality sources"
      >
        <i className={`tp-srv-dot ${readyCount > 0 ? "ok" : busy ? "busy" : ""}`} aria-hidden />
        <span>Servers</span>
        {statusText && <small>{statusText}</small>}
      </button>

      {open && (
        <div className="tp-servers-pop" role="dialog" aria-label={`Streaming servers for ${detail.title}`}>
          {req ? (
            <SmartSource
              req={req}
              detail={detail}
              what={what}
              onPlay={(srv) => {
                setOpen(false);
                onPlay(srv);
              }}
            />
          ) : (
            <aside className="smart">
              <div className="h"><span><Icon name="layers" size={16} /> Servers</span></div>
              <div className="smart-note">
                {!ready
                  ? "Finding where this plays…"
                  : unreleasedFilm
                    ? releaseDate
                      ? `Not out yet — releases ${fmtDate(releaseDate)}. Servers will appear once it's available.`
                      : "Not released yet — servers will appear once it's available."
                    : theatricalOnly
                      ? (
                          <>
                            {digitalReleaseDate
                              ? `Still in cinemas — digital release ${fmtDate(digitalReleaseDate)}. Servers rarely carry it before then.`
                              : "Still in cinemas — servers rarely carry a film before its digital release."}{" "}
                            <button type="button" className="btn glass sm" onClick={onCheckAnyway}>Check servers anyway</button>
                          </>
                        )
                    : isSeries && !hasPlayableEps
                      ? "No aired episodes available yet."
                      : "Loading season…"}
              </div>
            </aside>
          )}
        </div>
      )}
    </div>
  );
}

/** Technical colophon fact sheet. Rows with no data are left out. */
function Details({ d, anime }: { d: MediaDetail; anime: boolean }) {
  const people = (jobs: RegExp) => [...new Set(findCrewIn(d.crew, jobs).map((c) => c.name))].join(", ");
  const lead = leadJob(d);
  const ep = (e?: MediaDetail["lastEpisode"]) => (e ? `S${e.season} · E${e.episode}${e.name ? ` · ${e.name}` : ""}${e.airDate ? ` (${fmtDate(e.airDate)})` : ""}` : "");
  const multiple = d.budget && d.revenue ? d.revenue / d.budget : 0;
  const ended = !!d.status && !/return|airing|production|releasing|planned/i.test(d.status);
  const rows: [string, string | undefined | null][] = [
    [isFilm(d) ? (isUnreleasedMedia(d) ? "Releases" : "Released") : "First aired", fmtDate(d.releaseDate)],
    ["In cinemas", isFilm(d) && d.theatricalReleaseDate && d.theatricalReleaseDate !== d.releaseDate?.slice(0, 10) ? fmtDate(d.theatricalReleaseDate) : ""],
    [isFilm(d) && isFutureIsoDate(d.digitalReleaseDate) ? "Digital release" : "On digital", isFilm(d) ? fmtDate(d.digitalReleaseDate) : ""],
    ["Last aired", !isFilm(d) && ended ? fmtDate(d.endDate) : ""],
    ["Season", d.seasonLabel],
    ["Format", d.format],
    ["Runtime", d.runtime ? (isFilm(d) ? fmtRuntime(d.runtime) : `${d.runtime} min per episode`) : ""],
    ["Episodes", d.totalEpisodes ? String(d.totalEpisodes) : d.episodeCount ? String(d.episodeCount) : ""],
    ["Last episode", ep(d.lastEpisode)],
    [
      "Next episode",
      ep(d.nextEpisode) ||
        (d.nextAiring ? fmtAirBadge(d.nextAiring) : ""),
    ],
    ["Status", d.status ? nice(d.status) : ""],
    ["Budget", fmtMoney(d.budget)],
    ["Box office", d.revenue ? `${fmtMoney(d.revenue)}${multiple ? ` · ${multiple.toFixed(1)}× budget` : ""}` : ""],
    [lead.label, people(lead.re)],
    ["Written by", people(/Screenplay|Writer|Story|Novel|Series Composition|Script|Original Creator/)],
    ["Music", people(/Music|Composer/)],
    ["Source material", d.source],
    [anime ? "Studio" : "Production", d.companies?.slice(0, 4).join(", ")],
    ["Network", d.networks?.join(", ")],
    ["Country", d.countries?.join(", ")],
    ["Original language", languageName(d.originalLanguage)],
    ["Age rating", d.certification],
    ["Collection", d.collection],
    ["Original title", d.originalTitle && d.originalTitle !== d.title ? d.originalTitle : ""],
    ["Votes", d.voteCount ? d.voteCount.toLocaleString() : ""],
  ];
  const shown = rows.filter(([, v]) => v);
  return (
    <div className="facts">
      {shown.length === 0 ? (
        <p className="muted">Fetching the details…</p>
      ) : (
        <dl>
          {shown.map(([k, v], i) => (
            <div key={k} className="fact" style={{ ["--i" as string]: Math.min(i, 12) }}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="facts-foot">
        {d.imdbId && (
          <button
            type="button"
            className="btn glass sm"
            onClick={() => openExternal(`https://www.imdb.com/title/${d.imdbId}/`)}
          >
            IMDb <Icon name="arrowUR" size={13} />
          </button>
        )}
        {d.homepage && (
          <button
            type="button"
            className="btn glass sm"
            onClick={() => openExternal(d.homepage!)}
          >
            Official site <Icon name="arrowUR" size={13} />
          </button>
        )}
        <span className="muted">
          Data from {d.key.startsWith("anilist:") ? "AniList" : "TMDB"}
          {d.fetchedAt ? ` · updated ${fmtAgo(d.fetchedAt)}` : ""}
        </span>
      </div>
    </div>
  );
}
