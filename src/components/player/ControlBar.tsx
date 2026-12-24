import { useState, type ReactNode, type WheelEvent } from "react";
import { ENHANCE_MODES } from "../../lib/enhance";
import { langBase } from "../../lib/subtitles";
import type { Audio } from "../../lib/settings";
import type { PlayerController } from "../../player/controller";
import { usePlayerStore } from "../../player/usePlayerStore";
import { AudioToggle } from "../AudioToggle";
import { Icon } from "../Icon";
import { TimeReadout } from "../Playhead";
import type { UnifiedSubTrack } from "../SubtitleSheet";
import type { QuickKind } from "./QuickMenu";
import { MAX_VOL, TIME_LEFT_KEY, type Sheet } from "./shared";
import type { useEnhance } from "./useEnhance";

function Volume({ pc, onWheel }: { pc: PlayerController; onWheel: (e: WheelEvent) => void }) {
  const { vol, muted } = usePlayerStore(pc.store);
  const shown = muted ? 0 : vol;
  const silent = muted || vol === 0;
  return (
    <div className="vol" onWheel={onWheel}>
      <button className="pbtn icon" onClick={() => pc.toggleMute()} aria-label={silent ? "Unmute" : "Mute"} title={silent ? "Unmute (M)" : "Mute (M)"}>
        <Icon name={silent ? "mute" : "vol"} size={20} />
      </button>
      <input
        type="range"
        min={0}
        max={MAX_VOL}
        step={0.05}
        value={shown}
        style={{ ["--v" as string]: `${(shown / MAX_VOL) * 100}%`, ["--mark" as string]: `${(1 / MAX_VOL) * 100}%` }}
        onChange={(e) => pc.setVolume(Number(e.target.value))}
        aria-label="Volume"
      />
      {!muted && vol > 1.001 && <span className="vol-boost">{Math.round(vol * 100)}%</span>}
    </div>
  );
}

function Time({ pc }: { pc: PlayerController }) {
  const { duration } = usePlayerStore(pc.store);
  const [timeLeft, setTimeLeft] = useState(() => localStorage.getItem(TIME_LEFT_KEY) === "1");
  const toggle = () => {
    try {
      localStorage.setItem(TIME_LEFT_KEY, timeLeft ? "0" : "1");
    } catch {
      /* ignore */
    }
    setTimeLeft(!timeLeft);
  };
  return <TimeReadout ph={pc.playhead} dur={duration} timeLeft={timeLeft} onToggle={toggle} />;
}

/** "EN", "EN×2" with a second subtitle under it, or nothing while subtitles are off. */
function subtitleBadge(main: UnifiedSubTrack | undefined, second: UnifiedSubTrack | undefined): string | null {
  if (!main) return second ? "DUAL" : null;
  const lang = langBase(main.lang);
  const code = lang && lang !== "und" ? lang.toUpperCase() : null;
  return second ? `${code ?? "SUB"}×2` : (code ?? "ON");
}

/** The row under the picture. `scrubber` and `menu` go above it. */
export function ControlBar({
  pc,
  scrubber,
  menu,
  sheet,
  quick,
  quality,
  main,
  second,
  enh,
  audio,
  pip,
  isFull,
  onSkip,
  onNext,
  onWheelVolume,
  onAudio,
  onQuick,
  onFullscreen,
}: {
  pc: PlayerController;
  scrubber: ReactNode;
  menu: ReactNode;
  sheet: Sheet | null;
  quick: QuickKind | null;
  /** 1080, 2160: what is on screen. */
  quality: number | undefined;
  main?: UnifiedSubTrack;
  second?: UnifiedSubTrack;
  enh: Pick<ReturnType<typeof useEnhance>, "enhance" | "enhancing" | "enhError">;
  audio?: Audio;
  /** Undefined where picture-in-picture isn't possible. */
  pip?: { on: boolean; toggle: () => void };
  isFull: boolean;
  onSkip: (seconds: number) => void;
  onNext?: () => void;
  onWheelVolume: (e: WheelEvent) => void;
  onAudio?: (a: Audio) => void;
  onQuick: (k: QuickKind, e: { currentTarget: HTMLElement }) => void;
  onFullscreen: () => void;
}) {
  const { paused, speed } = usePlayerStore(pc.store);
  const { enhance, enhancing, enhError } = enh;
  const badge = subtitleBadge(main, second);
  const lit = (k: QuickKind) => (sheet === k || quick === k ? "on" : "");
  return (
    <footer className="pbot" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      {scrubber}
      {menu}
      <div className="prow">
        <div className="pc">
          <button className={`pbtn play-toggle ${paused ? "is-play" : ""}`} onClick={() => pc.toggle()} aria-label={paused ? "Play" : "Pause"}><Icon name={paused ? "play" : "pause"} size={20} /></button>
          <button className="pbtn icon" onClick={() => onSkip(-10)} aria-label="Back 10 seconds"><Icon name="replay10" size={20} /></button>
          <button className="pbtn icon" onClick={() => onSkip(10)} aria-label="Forward 10 seconds"><Icon name="fwd10" size={20} /></button>
          {onNext && <button className="pbtn icon" onClick={onNext} aria-label="Next episode" title="Next episode (N)"><Icon name="next" size={20} /></button>}
          <Volume pc={pc} onWheel={onWheelVolume} />
          <Time pc={pc} />
        </div>
        <div className="pc">
          {audio && onAudio && <AudioToggle compact value={audio} onChange={onAudio} />}
          <button
            className={`pbtn icon sub-pill-btn ${main || second ? "lit" : ""} ${lit("subtitles")}`}
            onClick={(e) => onQuick("subtitles", e)}
            aria-haspopup="dialog"
            aria-expanded={quick === "subtitles"}
            title="Subtitles (C toggles · Shift+C cycles)"
            aria-label="Subtitles"
          >
            <Icon name="subtitles" size={20} />
            {badge && <span className={`sub-pill-badge ${second ? "dual" : ""}`}>{badge}</span>}
          </button>
          <button
            className={`pbtn icon ${lit("audio")}`}
            onClick={(e) => onQuick("audio", e)}
            aria-haspopup="dialog"
            aria-expanded={quick === "audio"}
            aria-label="Audio"
            title="Audio & sound"
          >
            <Icon name="sliders" size={19} />
          </button>
          <button
            className={`pbtn chipbtn ${lit("picture")}`}
            onClick={(e) => onQuick("picture", e)}
            aria-haspopup="dialog"
            aria-expanded={quick === "picture"}
            title={enhancing === "error" && enhError ? `Native fallback: ${enhError}` : "Picture & playback"}
          >
            {quality != null && quality >= 2160 && <span className="q">4K</span>}
            {enhance !== "off" && (
              <span
                className={`enh-dot ${enhancing}`}
                title={enhancing === "error" ? enhError ?? "Native playback fallback" : (ENHANCE_MODES.find((m) => m.id === enhance) ?? ENHANCE_MODES[0]).name}
              />
            )}
            <span>
              {quality ? (quality >= 2160 ? "" : `${quality}p`) : "Auto"}
              {enhance !== "off" && enhancing === "error" ? " · Native" : ""}
              {speed !== 1 ? ` · ${speed}×` : ""}
            </span>
          </button>
          {pip && <button className={`pbtn icon ${pip.on ? "on" : ""}`} onClick={pip.toggle} aria-label="Picture-in-picture" aria-pressed={pip.on} title="Picture-in-picture (P)"><Icon name="pip" size={20} /></button>}
          <button className="pbtn icon" onClick={onFullscreen} aria-label="Fullscreen" title="Fullscreen (F)"><Icon name={isFull ? "unfull" : "full"} size={20} /></button>
        </div>
      </div>
    </footer>
  );
}
