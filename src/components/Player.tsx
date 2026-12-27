import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type WheelEvent } from "react";
import { useDownloadPace } from "../lib/downloadPace";
import { normalizeVideoResolution } from "../lib/downloadRank";
import { useOnlineStatus } from "../lib/online";
import { loadingStage, pickNextServer, returnFocus, showsSpinner, usedKeyboardLast, wheelVolumeSteps, type WheelState } from "../lib/playerControls";
import { type Audio, useSettings } from "../lib/settings";
import { showKeyFor } from "../lib/showSpeed";
import type { Media, MediaDetail } from "../lib/types";
import { useModalFocusTrap } from "../lib/useModalFocusTrap";
import { PlayerController, type PlayerSnapshot } from "../player/controller";
import { createSkipBadge, createToaster } from "../player/feedback";
import { hasStarted, isWaiting } from "../player/phase";
import { usePlayerStore } from "../player/usePlayerStore";
import { serverId } from "../servers/model";
import { isSuspect } from "../servers/words";
import { isBelowHd } from "../sources/hd";
import type { SourceSession } from "../sources/session";
import { candKey, type StreamCandidate } from "../sources/types";
import { Art } from "./Art";
import { Icon } from "./Icon";
import { createHoverStore, usePlayhead } from "./Playhead";
import { SubtitleOverlay } from "./SubtitleOverlay";
import { Ambilight } from "./player/Ambilight";
import { ControlBar } from "./player/ControlBar";
import { EndCards } from "./player/EndCards";
import { SkipBadge, Toast } from "./player/Feedback";
import { CompareDivider, LoadingCard } from "./player/overlays";
import { FailureCard, OfflineCard, ShortcutsDialog } from "./player/panels";
import { QUICK_OUT_MS, QuickMenu, quickPlace, type QuickKind } from "./player/QuickMenu";
import { ScrubBar } from "./player/ScrubBar";
import { EMBED_HELP_MS, SLOW_MS, VIDEO_FITS, bufferedAhead, type EpisodeNav, type PlayerMedia, type Sheet, type VideoFit } from "./player/shared";
import { EpisodeSheet, ServerSheet } from "./player/sheets";
import { usePlayerShortcuts } from "./player/shortcuts";
import { SideSheet } from "./player/SideSheet";
import { useSleepTimer } from "./player/sleep";
import { TopBar, type ServerPill } from "./player/TopBar";
import { useAfter } from "./player/useAfter";
import { useFullscreen, useIdleChrome, usePip } from "./player/useChrome";
import { useEnding } from "./player/useEnding";
import { useEnhance } from "./player/useEnhance";
import { useMediaSession } from "./player/useMediaSession";
import { useScrub } from "./player/useScrub";
import { useSkip } from "./player/useSkip";
import { useLinger } from "./player/useLinger";
import { useFileDrop, useStageClicks } from "./player/useStage";
import { useSubtitles } from "./player/useSubtitles";

export type { EpisodeNav };

interface Props {
  /** The shared source session: the one list of servers, and where playback results are reported. */
  session: SourceSession;
  /** candKey of the stream to start from (the session's pick when omitted). */
  initialSource?: string;
  title: string;
  subtitle?: string;
  startAt?: number;
  onProgress?: (pos: number, dur: number) => void;
  onEnded?: () => void;
  onNext?: () => void;
  autoNext?: boolean;
  onBack: () => void;
  /** Open the title info page directly from the player. */
  onInfo?: () => void;
  /** Re-run the source search when every candidate has died. */
  onRetry?: () => void;
  nextLabel?: string;
  audio?: Audio;
  onAudio?: (a: Audio) => void;
  originalLanguage?: string;
  episodes?: EpisodeNav;
  season?: number;
  episode?: number;
  media?: PlayerMedia;
  nextAiring?: Media["nextAiring"];
  ongoing?: boolean;
  /** Full catalog entry: its film series and recommendations feed the closing card. */
  detail?: MediaDetail;
  onOpenTitle?: (m: Media) => void;
}

/** What is on screen, by width too: a widescreen film is cropped top and bottom, and 1920×800 is 1080p. */
function shownQuality(s: PlayerSnapshot): number | undefined {
  const level = s.levels[s.level >= 0 ? s.level : s.activeLevel];
  return (
    (level && (normalizeVideoResolution(level.width, level.height) ?? level.height)) ||
    (s.videoHeight && (normalizeVideoResolution(s.videoWidth, s.videoHeight) ?? s.videoHeight)) ||
    s.source?.probe?.quality ||
    s.source?.quality
  );
}

function serverPill(s: PlayerSnapshot, candidates: readonly StreamCandidate[], quality: number | undefined): ServerPill {
  const cur = s.source;
  const live = !!cur && hasStarted(s.phase);
  const connecting = !!cur && !live && isWaiting(s.phase);
  const working = candidates.filter((c) => c.probe?.ok);
  /** Counted as the Servers panel lists them: a server with three sizes is one server. */
  const servers = (list: StreamCandidate[]) => new Set(list.map(serverId)).size;
  const ms = cur?.probe?.ok ? cur.probe.latencyMs : undefined;
  return {
    name: cur?.providerName ?? "No server",
    dot: live ? "live" : connecting ? "wait" : s.checking ? "busy" : !cur || cur.probe?.ok === false ? "off" : "",
    meta: [
      connecting && "Connecting",
      cur?.kind === "embed" && quality && (quality >= 2160 ? "4K" : `${quality}p`),
      ms && ms > 0 && (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`),
    ].filter(Boolean).join(" · "),
    ready: Math.max(servers(working.filter((c) => !isBelowHd(c) && !isSuspect(c))) || servers(working), live ? 1 : 0),
    several: candidates.length > 1,
  };
}

/**
 * The watch screen. Playing itself happens in PlayerController (src/player), outside React: this
 * shows its snapshot, and turns clicks and keys into calls on it.
 */
export function Player(props: Props) {
  const { session, title, subtitle, onNext, autoNext, nextLabel, onBack, onInfo, onRetry, audio, onAudio, originalLanguage, episodes, media, season, episode, nextAiring, ongoing, detail, onOpenTitle } = props;
  const showKey = showKeyFor(media, episode);
  const [{ pc, toaster, badge, hoverStore }] = useState(() => {
    const toaster = createToaster();
    const pc = new PlayerController(session, {
      source: props.initialSource,
      startAt: props.startAt,
      notify: toaster.show,
      audio,
      originalLanguage,
      showKey,
      onProgress: props.onProgress,
    });
    return { pc, toaster, badge: createSkipBadge(), hoverStore: createHoverStore() };
  });
  const s = usePlayerStore(pc.store);
  const { source: cur, sourceKey, phase, preparing, duration } = s;
  const isEmbed = cur?.kind === "embed";
  const playing = !s.paused;
  const started = hasStarted(phase);
  // One list of servers, owned by the session and shared with the screens before this one.
  const servers = useSyncExternalStore(session.subscribe, session.getSnapshot);
  const { candidates } = servers;
  const settings = useSettings();

  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [videoFit, setVideoFit] = useState<VideoFit>("contain");
  const [keysOpen, setKeysOpen] = useState(false);
  const keysRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(keysOpen, keysRef);

  /* ------------------------------------------------------------------ panels */

  const [sheet, setSheet] = useState<Sheet | null>(null);
  /** Small menu above the control bar (player/QuickMenu.tsx). The side panel replaces it. */
  const [quick, setQuick] = useState<QuickKind | null>(null);
  const quickShown = useLinger(quick, QUICK_OUT_MS);
  const quickBtn = useRef<{ el: HTMLElement; byKey: boolean; place?: { right: number; originX: number } } | null>(null);
  const closeQuick = useCallback((restoreFocus = false) => {
    setQuick(null);
    if (restoreFocus) returnFocus(quickBtn.current?.el, !!quickBtn.current?.byKey);
  }, []);
  useEffect(() => {
    if (sheet || isEmbed) setQuick(null);
  }, [sheet, isEmbed]);
  const openSheet = (to: Sheet) => setSheet((x) => (x === to ? null : to));
  /** Control-bar buttons: the quick menu first; with the side panel open they switch its tab. */
  const openQuick = (k: QuickKind, e: { currentTarget: HTMLElement }) => {
    if (sheet) return openSheet(k);
    const el = e.currentTarget;
    const bar = el.closest(".pbot")?.getBoundingClientRect();
    quickBtn.current = { el, byKey: usedKeyboardLast(), place: bar && quickPlace(bar, el.getBoundingClientRect()) };
    setQuick((x) => (x === k ? null : k));
  };

  /* ---------------------------------------------------------------- playback */

  const sleep = useSleepTimer(pc);
  const ending = useEnding(pc, {
    hasNext: !!onNext,
    autoNext: !!autoNext,
    moreToCome: !!(ongoing || nextAiring || episodes?.nextAiring),
    isEpisode: episode != null,
    detail,
    sleep,
    onEnded: props.onEnded,
  });
  useLayoutEffect(() => {
    pc.options = { audio, originalLanguage, showKey, onProgress: props.onProgress, onFinished: ending.onFinished };
  });
  useEffect(() => pc.mount(), [pc]);
  useEffect(() => () => {
    toaster.dispose();
    badge.dispose();
  }, [toaster, badge]);
  const online = useOnlineStatus();
  useEffect(() => pc.setOnline(online), [pc, online]);

  const subs = useSubtitles({ pc, media, title, originalLanguage, audio, season, episode, episodes, playing });
  const skip = useSkip(pc, { media, season: subs.epSeason, episode: subs.epNumber, auto: !!settings.autoSkipIntro });
  useDownloadPace({ video: pc.video, embed: isEmbed, local: !!cur?.localPath, bufferEnd: bufferedAhead });
  const enh = useEnhance({
    video: pc.video,
    canvas,
    sourceUrl: cur?.url,
    videoGen: s.videoGen,
    isEmbed,
    preparingLocal: preparing === "local",
    statsActive: sheet === "picture" || quick === "picture",
    flash: pc.notify,
  });

  const toggle = () => pc.toggle();
  const skipBy = (d: number) => {
    if (pc.seekBy(d)) badge.add(d);
  };
  const scrub = useScrub({ video: pc.video, dur: duration, hoverStore, mediaOffsetRef: pc.now.mediaOffset, setTime: pc.playhead.set, seekTo: pc.seek });
  const { dragging } = scrub;
  useLayoutEffect(() => pc.setScrubbing(dragging), [pc, dragging]);

  const cycleFit = () => {
    const next = VIDEO_FITS[(VIDEO_FITS.findIndex((f) => f.id === videoFit) + 1) % VIDEO_FITS.length].id;
    setVideoFit(next);
    pc.notify(next === "contain" ? "Picture: Fit" : next === "cover" ? "Picture: Fill (crop)" : "Picture: Stretch");
  };

  /* ------------------------------------------------------------------ window */

  const { idle, poke, onPointerActivity, overChromeRef } = useIdleChrome(wrap, playing);
  const { pipOk, pipOn, togglePip } = usePip(pc.video, isEmbed, pc.notify);
  const { isFull, setFull, toggleFull } = useFullscreen(wrap);
  const clicks = useStageClicks({ isEmbed, sheetOpen: !!sheet, closeSheet: () => setSheet(null), toggle, toggleFull });
  const drop = useFileDrop(!isEmbed, (files) => void subs.addSubtitleFiles(files));
  // Volume from the mouse wheel, over the picture or the volume control.
  const wheel = useRef<WheelState>({ acc: 0, at: 0 });
  const onWheelVolume = (e: WheelEvent) => {
    if (isEmbed || sheet || !e.deltaY) return;
    poke();
    const steps = wheelVolumeSteps(wheel.current, e.deltaY, e.deltaMode, performance.now());
    if (steps) pc.changeVolume(steps * 0.05);
  };
  // The player clips its overflow, so nothing should ever scroll it. If a scrollIntoView or
  // focus() somewhere inside does, the whole stage stays shifted (worst in fullscreen): undo it.
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const undo = () => {
      if (el.scrollLeft || el.scrollTop) el.scrollTo(0, 0);
    };
    el.addEventListener("scroll", undo, { passive: true });
    return () => el.removeEventListener("scroll", undo);
  }, []);

  /* ------------------------------------------------------------ going places */

  /** Every way out saves the playhead first: the 5-second timer may not have fired yet. */
  const leaving = <A extends unknown[]>(go: (...args: A) => void) => (...args: A) => {
    pc.saveNow();
    go(...args);
  };
  const leaveFull = () => {
    if (isFull) void setFull(false);
  };
  const leave = leaving(() => {
    leaveFull();
    onBack();
  });
  const goInfo = onInfo && leaving(() => {
    leaveFull();
    onInfo();
  });
  const goNext = leaving(() => onNext?.());
  const changeAudio = onAudio && leaving(onAudio);

  const pickServer = useCallback((c: StreamCandidate) => void pc.switchServer(candKey(c)), [pc]);
  const checkStandbys = useCallback(() => void session.checkAll(), [session]);
  const stopChecking = useCallback(() => session.stopBackground(), [session]);
  const lookAgain = useCallback(() => {
    pc.saveNow();
    setSheet(null);
    onRetry?.();
  }, [pc, onRetry]);
  const goEpisode = useRef(episodes?.go);
  goEpisode.current = episodes?.go;
  const pickEpisode = useCallback((sn: number | undefined, e: number) => {
    pc.saveNow();
    goEpisode.current?.(sn, e);
  }, [pc]);

  usePlayerShortcuts({
    video: pc.video,
    sheet,
    setSheet,
    quickOpen: quick != null,
    closeQuick: () => closeQuick(true),
    keysOpen,
    setKeysOpen,
    isEmbed,
    isFull,
    hasEpisodes: !!episodes,
    hasSubtitle: subs.hasSubtitle,
    poke,
    toggle,
    seek: skipBy,
    seekTo: pc.seek,
    getTime: () => pc.position().time,
    getDuration: () => pc.position().duration,
    changeVol: (d) => pc.changeVolume(d),
    toggleMute: (announce) => pc.toggleMute(announce),
    changeSpeed: (dir) => pc.changeSpeed(dir),
    toggleSub: subs.toggleSub,
    cycleSub: subs.cycleSub,
    nudge: subs.nudge,
    toggleFull,
    setFull,
    togglePip,
    skipActive: skip.skipActive,
    cycleFit,
    goNext: () => onNext && goNext(),
    goInfo: () => goInfo?.(),
    leave,
  });
  useMediaSession({ video: pc.video, title, subtitle, artwork: media?.backdrop, hasNext: !!onNext, seek: skipBy, pause: () => pc.pause(), goNext });

  /* ---------------------------------------------------------------- on screen */

  const quality = shownQuality(s);
  const connecting = !started && isWaiting(phase);
  const spinner = showsSpinner({ waiting: isWaiting(phase), failed: false, isEmbed, hasStarted: started, playing, preparing: !!preparing });
  const paused = !isEmbed && !playing && !spinner;
  const hasOtherServer = Boolean(pickNextServer(candidates, sourceKey));
  const endCard = ending.upNext || ending.finale || ending.caughtUp;
  const hide = idle && !sheet && !keysOpen && (isEmbed || (playing && !quick && !endCard && !dragging));
  // A connect or rebuffer that drags on offers the next server, rather than leaving you to watch a
  // spinner until the 15-20 s watchdog gives up on its own.
  const slow = useAfter(spinner, SLOW_MS, `${sourceKey}:${started}`);
  // A web player's page loading says nothing about its video: a dead or ad-only page looks the same
  // from here. Unless it reports a position, offer the way out where it can't be missed.
  const embedRun = `${sourceKey}:${s.attempt}`;
  const embedQuiet = useAfter(isEmbed && started, EMBED_HELP_MS, embedRun);
  const embedReports = usePlayhead(pc.playhead, (t) => t > 0);
  const [helpDismissed, setHelpDismissed] = useState("");

  // The 4K server answered after a smaller one had started. Changing by itself would interrupt the film.
  const late4k = useMemo(() => {
    if (!cur || !playing || isEmbed || cur.localPath || cur.providerId === "jellyfin" || settings.preferredQuality < 2160) return undefined;
    if (Math.max(cur.probe?.quality ?? cur.quality ?? 0, quality ?? 0) >= 2160) return undefined;
    return candidates.find((c) => c.probe?.ok && c.kind !== "embed" && (c.probe.quality ?? 0) >= 2160 && c.identity?.status !== "mismatch")?.providerName;
  }, [cur, playing, isEmbed, settings.preferredQuality, quality, candidates]);
  const told4k = useRef(false);
  useEffect(() => {
    if (!late4k || told4k.current) return;
    told4k.current = true;
    pc.notify(`${late4k} has this in 4K · pick it under Servers`);
  }, [pc, late4k]);

  const classes = [
    "player",
    isEmbed && "is-embed",
    hide && "idle",
    isFull && "is-full",
    sheet && "has-sheet",
    quick && "has-quick",
    paused && "is-paused",
    endCard && "has-upnext",
  ].filter(Boolean).join(" ");

  return (
    <div
      ref={wrap}
      className={classes}
      onMouseMove={onPointerActivity}
      onPointerDown={() => poke(true)}
      onMouseLeave={() => {
        overChromeRef.current = false;
      }}
      {...drop.handlers}
    >
      <div className={`screen fit-${videoFit}`} {...clicks} onWheel={onWheelVolume}>
        {isEmbed ? (
          <iframe
            key={`${cur.url}:${s.attempt}`}
            src={s.embedSrc}
            className={`embed-frame ${enh.vivid ? "vivid" : ""}`}
            allow="autoplay; fullscreen; picture-in-picture; encrypted-media; gyroscope; accelerometer"
            allowFullScreen
            referrerPolicy="origin"
            onLoad={pc.embedLoaded}
          />
        ) : (
          <>
            {settings.cinemaGlow && <Ambilight video={pc.video} playing={playing} />}
            <video key={s.videoGen} ref={pc.setVideo} playsInline crossOrigin="anonymous" className={enh.enhancing === "on" ? "under" : ""} />
            <canvas
              key={`${enh.enhance}:${enh.attempt}:${cur?.url ?? ""}`}
              ref={canvas}
              className={`enhance-canvas ${enh.enhancing === "on" ? "on" : ""}`}
              style={enh.comparing ? { clipPath: `inset(0 0 0 ${enh.compareAt}%)` } : undefined}
              aria-hidden
            />
            {enh.comparing && <CompareDivider at={enh.compareAt ?? 50} onDrag={enh.onCompareDrag} setAt={enh.setCompareAt} />}
            <SubtitleOverlay
              key={`subs-${s.videoGen}`}
              cues={subs.activePrimaryCues}
              secondaryCues={subs.activeSecondaryCues}
              subPref={subs.pref}
              controlsVisible={!hide}
              videoRef={pc.video}
              assRaw={subs.overlayAss?.raw}
              assFormat={subs.overlayAss?.format}
              offsetSec={subs.offset - s.mediaOffset}
              subEnabled={Boolean(subs.primTrack)}
            />
          </>
        )}
        {/* The title's own picture, as the screen before this one left it, until the film's first
            frame is there: the way in never cuts to black. */}
        {media && (media.backdrop || media.hue != null) && (
          <div className={`popen ${started ? "gone" : ""}`} aria-hidden>
            <Art media={{ hue: 0, ...media, key: media.key ?? title }} variant="backdrop" hd eager />
          </div>
        )}
        {spinner && (
          // Before the first frame: a card that says what is loading and from where. A rebuffer
          // mid-film: only the ring and a word, shown after a beat so short stalls don't flash.
          <LoadingCard
            rebuffer={started && !preparing}
            stage={loadingStage({
              recovering: phase === "recovering",
              preparingTorrent: preparing === "torrent",
              preparingLocal: preparing === "local",
              localPreparePct: s.preparePct,
              online: !cur?.localPath,
              hasStarted: started,
              server: cur?.providerName,
            })}
            percent={s.preparePct}
            sub={started ? null : [title, subtitle].filter(Boolean).join(" · ")}
            onNextServer={slow && hasOtherServer && phase !== "recovering" && !(preparing === "local" && cur?.localPath) ? () => void pc.nextServer() : undefined}
          />
        )}
      </div>

      {embedQuiet && !embedReports && helpDismissed !== embedRun && !sheet && (
        <div className="embed-help" role="status">
          <span>Not playing?</span>
          <button type="button" className="pload-next" onClick={() => (hasOtherServer ? void pc.nextServer() : openSheet("servers"))}>
            <Icon name={hasOtherServer ? "refresh" : "layers"} size={14} />
            {hasOtherServer ? "Try next server" : "Choose a server"}
          </button>
          <button type="button" className="embed-help-x" onClick={() => setHelpDismissed(embedRun)} aria-label="Dismiss" title="Dismiss">
            <Icon name="x" size={14} />
          </button>
        </div>
      )}

      {/* Sits under the chrome but over the iframe, so moving to the top edge wakes the controls. */}
      <div className="ptop-hover-zone" aria-hidden />

      <div className="chrome">
        {/* Over the picture but under both bars: the click that closes a quick menu doesn't also pause. */}
        {quick && <div className="pq-scrim" onClick={(e) => { e.stopPropagation(); closeQuick(); }} onDoubleClick={(e) => e.stopPropagation()} />}
        <TopBar
          title={title}
          subtitle={subtitle}
          media={media}
          isEmbed={isEmbed}
          isFull={isFull}
          sheet={sheet}
          keysOpen={keysOpen}
          sleepTimer={sleep.timer}
          server={serverPill(s, candidates, quality)}
          hasEpisodes={!!episodes}
          audio={audio}
          onAudio={changeAudio}
          onLeave={leave}
          onInfo={goInfo}
          onSheet={openSheet}
          onNextServer={() => void pc.nextServer()}
          onKeys={() => setKeysOpen((x) => !x)}
          onFullscreen={toggleFull}
        />

        {!isEmbed && (
          <>
            <div className={`center-controls ${paused && phase !== "fatal" && !enh.comparing && !keysOpen && !(ending.upNext && ending.ended) ? "show" : ""}`} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
              <button className="cc-btn" onClick={() => skipBy(-10)} aria-label="Back 10 seconds"><Icon name="replay10" size={24} /></button>
              <button className="cc-btn play" onClick={toggle} aria-label="Play"><Icon name="play" size={28} /></button>
              <button className="cc-btn" onClick={() => skipBy(10)} aria-label="Forward 10 seconds"><Icon name="fwd10" size={24} /></button>
            </div>
            <ControlBar
              pc={pc}
              scrubber={
                <ScrubBar
                  preview={{ video: pc.video, curRef: pc.now.source, sourceUrl: cur?.url, retrySeq: s.attempt, isEmbed, localPath: cur?.localPath }}
                  ph={pc.playhead}
                  dur={duration}
                  dragging={dragging}
                  hoverStore={hoverStore}
                  intro={skip.intro}
                  outro={skip.outro}
                  ticks={skip.ticks}
                  scrubRef={scrub.scrubRef}
                  partAt={skip.partAt}
                  onPointerDown={scrub.onScrubDown}
                  onPointerMove={scrub.onScrubMove}
                  onPointerUp={scrub.onScrubUp}
                  onPointerCancel={scrub.onScrubCancel}
                  onPointerLeave={scrub.onScrubLeave}
                  onSeekTo={pc.seek}
                />
              }
              menu={
                quickShown && (
                  <QuickMenu
                    key={quickShown}
                    kind={quickShown}
                    place={quickBtn.current?.place}
                    closing={!quick}
                    onClose={closeQuick}
                    onMore={() => setSheet(quickShown)}
                    subTracks={subs.subTracks}
                    selectedSub={subs.selectedSub}
                    onSub={subs.chooseSub}
                    offset={subs.offset}
                    timingUnsupported={subs.timingShiftUnsupported}
                    onNudge={subs.nudge}
                    onResetOffset={subs.resetOffset}
                    audio={audio}
                    onAudio={changeAudio}
                    audioTracks={s.audioTracks}
                    selectedAudioTrack={s.audioTrack}
                    onAudioTrack={(id) => pc.setAudioTrack(id)}
                    audioFx={s.audioFx}
                    onAudioFx={(k) => pc.toggleAudioFx(k)}
                    enh={enh}
                    speed={s.speed}
                    onSpeed={pc.setSpeed}
                    levels={s.levels}
                    level={s.level}
                    onLevel={(i) => pc.setLevel(i)}
                  />
                )
              }
              sheet={sheet}
              quick={quick}
              quality={quality}
              main={subs.primTrack}
              second={subs.secTrack}
              enh={enh}
              audio={audio}
              pip={pipOk ? { on: pipOn, toggle: () => void togglePip() } : undefined}
              isFull={isFull}
              onSkip={skipBy}
              onNext={onNext && goNext}
              onWheelVolume={onWheelVolume}
              onAudio={changeAudio}
              onQuick={openQuick}
              onFullscreen={toggleFull}
            />
          </>
        )}
      </div>

      {skip.rewatch && (
        <button className="skip-btn" onClick={(e) => { e.stopPropagation(); skip.rewatch?.(); }}>
          <Icon name="rew" size={16} /> Watch intro
        </button>
      )}
      {(skip.inIntro || skip.inOutro) && (
        <button className="skip-btn" title="Shortcut: X" onClick={(e) => { e.stopPropagation(); skip.skipActive(); }}>
          {skip.inIntro ? "Skip intro" : "Skip credits"} <Icon name="next" size={16} />
        </button>
      )}

      <EndCards
        ending={ending}
        title={title}
        media={media}
        season={season}
        film={episode == null}
        nextLabel={episodes?.nextLabel ?? nextLabel ?? "Next episode"}
        nextAiring={nextAiring ?? episodes?.nextAiring}
        onNext={goNext}
        onOpenTitle={onOpenTitle && leaving(onOpenTitle)}
        onLeave={leave}
        onBackToShow={goInfo ?? leave}
      />

      {phase === "fatal" && s.failure && (
        <FailureCard
          fatal={s.failure}
          hasOtherServer={hasOtherServer}
          onRetry={onRetry}
          onInfo={onInfo}
          nextServer={() => void pc.nextServer()}
          refreshServerList={lookAgain}
          setSheet={setSheet}
          goInfo={() => goInfo?.()}
        />
      )}
      {phase === "offline" && <OfflineCard cur={cur} resumeAt={s.resumeAt} resumeAfterReconnect={pc.retry} flash={pc.notify} setSheet={setSheet} />}

      <SideSheet
        pc={pc}
        sheet={sheet}
        setSheet={setSheet}
        lists={{
          servers: () => (
            <ServerSheet
              snap={servers}
              playingKey={cur && started ? sourceKey : undefined}
              busyKey={s.checking ?? (cur && connecting ? sourceKey : null)}
              busyNote={s.checking ? "Checking…" : "Connecting…"}
              onPick={pickServer}
              onCheckAll={checkStandbys}
              onStop={stopChecking}
              onRefreshList={onRetry && lookAgain}
            />
          ),
          episodes: episodes && (() => <EpisodeSheet nav={episodes} onPick={pickEpisode} />),
        }}
        subs={subs}
        enh={enh}
        sleep={sleep}
        media={media}
        episodes={episodes}
        audio={audio}
        onAudio={changeAudio}
        onInfo={goInfo}
        cinemaGlow={!!settings.cinemaGlow}
        videoFit={videoFit}
        setVideoFit={setVideoFit}
      />

      <SkipBadge store={badge.store} />
      {keysOpen && <ShortcutsDialog pkeysRef={keysRef} setKeysOpen={setKeysOpen} />}
      {drop.over && (
        <div className="drop-sub-overlay" aria-hidden>
          <div className="drop-sub-card">
            <Icon name="subtitles" size={38} />
            <strong>Drop subtitle file to load</strong>
            <span>Supports .srt, .vtt, .ass, .ssa</span>
          </div>
        </div>
      )}
      <Toast store={toaster.store} />
    </div>
  );
}
