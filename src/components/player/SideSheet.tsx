import { useCallback, useEffect, type ReactNode } from "react";
import type { Audio } from "../../lib/settings";
import { useSlidingIndicators } from "../../lib/useSlidingIndicator";
import type { PlayerController } from "../../player/controller";
import { usePlayerStore } from "../../player/usePlayerStore";
import { Icon } from "../Icon";
import { SubtitleSheet } from "../SubtitleSheet";
import { TranscriptSheet } from "../TranscriptSheet";
import { AudioPanel, CastPanel, PicturePanel } from "./panels";
import { revealIn, type EpisodeNav, type PlayerMedia, type Sheet, type VideoFit } from "./shared";
import type { useSleepTimer } from "./sleep";
import type { useEnhance } from "./useEnhance";
import type { useSubtitles } from "./useSubtitles";

/** The panel at the side. Servers and episodes come ready made (`lists`): they are about more than this player. */
export function SideSheet({
  pc,
  sheet,
  setSheet,
  lists,
  subs,
  enh,
  sleep,
  media,
  episodes,
  audio,
  onAudio,
  onInfo,
  cinemaGlow,
  videoFit,
  setVideoFit,
}: {
  pc: PlayerController;
  sheet: Sheet | null;
  setSheet: (s: Sheet | null) => void;
  lists: { servers: () => ReactNode; episodes?: () => ReactNode };
  subs: ReturnType<typeof useSubtitles>;
  enh: ReturnType<typeof useEnhance>;
  sleep: ReturnType<typeof useSleepTimer>;
  media?: PlayerMedia;
  episodes?: EpisodeNav;
  audio?: Audio;
  onAudio?: (a: Audio) => void;
  onInfo?: () => void;
  cinemaGlow: boolean;
  videoFit: VideoFit;
  setVideoFit: (f: VideoFit) => void;
}) {
  const s = usePlayerStore(pc.store);
  const isEmbed = s.source?.kind === "embed";
  // The tabs and every segmented picker inside (subtitle sheet included) glide.
  const indicators = useSlidingIndicators<HTMLElement>(".ps-tabs, .seg3");
  const onSeek = useCallback((t: number) => pc.seek(t), [pc]);

  // Shortcuts open a sheet straight onto a tab that may sit past the edge of the tab strip.
  useEffect(() => {
    if (!sheet) return;
    const id = requestAnimationFrame(() => {
      const tab = document.querySelector<HTMLElement>(".psheet .ps-tabs .on");
      revealIn(tab?.closest<HTMLElement>(".ps-tabs") ?? null, tab);
    });
    return () => cancelAnimationFrame(id);
  }, [sheet]);

  const tabs: [Sheet, string, boolean][] = [
    ["servers", "Servers", true],
    ["episodes", "Episodes", !!lists.episodes],
    ["subtitles", "Subtitles", true],
    ["transcript", "Transcript", !isEmbed],
    ["audio", "Audio", true],
    ["picture", "Picture", true],
    ["cast", "Cast", !!media?.key],
  ];
  const { primTrack, secTrack } = subs;
  return (
    // inert while closed: off-screen controls must not take focus or be read out.
    <aside ref={indicators} className={`psheet ${sheet ? "open" : ""}`} aria-hidden={!sheet} {...(sheet ? {} : { inert: "" })}>
      <div className="ps-head">
        <div className="ps-tabs" role="tablist">
          {tabs.map(([id, label, shown]) =>
            shown && (
              <button key={id} role="tab" aria-selected={sheet === id} className={sheet === id ? "on" : ""} onClick={() => setSheet(id)}>{label}</button>
            ),
          )}
        </div>
        <button className="pbtn icon" onClick={() => setSheet(null)} aria-label="Close"><Icon name="x" size={16} /></button>
      </div>

      <div className="ps-body" key={sheet ?? "none"}>
        {sheet === "servers" && lists.servers()}
        {sheet === "episodes" && lists.episodes?.()}
        {sheet === "subtitles" && (
          <SubtitleSheet
            isEmbed={isEmbed}
            tracks={subs.subTracks}
            selectedId={subs.selectedSub}
            secondaryId={subs.secondarySub}
            onSelectPrimary={subs.chooseSub}
            onSelectSecondary={subs.chooseSecondary}
            offset={subs.offset}
            secondaryOffset={subs.secOffset}
            timingUnsupported={subs.timingShiftUnsupported}
            onNudge={subs.nudge}
            onResetOffset={subs.resetOffset}
            onNudgeSecondary={subs.nudgeSecondary}
            onResetSecondaryOffset={subs.resetSecondaryOffset}
            onUploadFiles={(files) => void subs.addSubtitleFiles(files)}
            subPref={subs.pref}
            onPatchPref={subs.patchPref}
            media={media}
            season={subs.epSeason}
            episode={subs.epNumber}
            canSaveSidecar={subs.canSaveSidecar}
            onSaveSidecar={(track) => void subs.saveSidecar(track)}
            savingTrackId={subs.savingTrackId}
            savedTrackIds={subs.savedTrackIds}
            onlineResults={subs.onlineResults}
            onlineLoading={subs.onlineLoading}
            onlineSearched={subs.onlineSearched}
            onlineError={subs.onlineError}
            onSearchOnline={(title, lang, ep) => void subs.searchOnline(title, lang, ep)}
            onLoadOnline={(res, asDual) => void subs.loadOnlineResult(res, asDual)}
            loadingOnlineId={subs.loadingOnlineId}
            loadedOnlineMap={subs.loadedOnlineMap}
            isAssTrack={subs.isPrimAss}
          />
        )}
        {sheet === "audio" && (
          <AudioPanel
            audio={audio}
            onAudio={onAudio}
            audioTracks={s.audioTracks}
            selectedAudioTrack={s.audioTrack}
            chooseAudioTrack={(id) => pc.setAudioTrack(id)}
            isEmbed={isEmbed}
            muted={s.muted}
            vol={s.vol}
            setVolumeLevel={(n) => pc.setVolume(n)}
            flash={pc.notify}
            audioFx={s.audioFx}
            toggleAudioFx={(k) => pc.toggleAudioFx(k)}
            cur={s.source}
          />
        )}
        {sheet === "transcript" && !isEmbed && (
          <TranscriptSheet
            ph={pc.playhead}
            primary={primTrack?.cues}
            secondary={secTrack?.cues}
            primaryOffset={subs.offset}
            secondaryOffset={subs.secOffset}
            primaryLabel={primTrack?.label}
            secondaryLabel={secTrack?.label}
            onSeek={onSeek}
            onSyncTo={subs.syncOffset}
          />
        )}
        {sheet === "picture" && (
          <PicturePanel
            {...enh}
            isEmbed={isEmbed}
            cinemaGlow={cinemaGlow}
            videoFit={videoFit}
            setVideoFit={setVideoFit}
            flash={pc.notify}
            sleepTimer={sleep.timer}
            pickSleepTimer={sleep.pick}
            episodes={episodes}
            speed={s.speed}
            setSpeed={pc.setSpeed}
            levels={s.levels}
            level={s.level}
            chooseLevel={(i) => pc.setLevel(i)}
          />
        )}
        {sheet === "cast" && <CastPanel media={media} onInfo={onInfo} />}
      </div>
    </aside>
  );
}
