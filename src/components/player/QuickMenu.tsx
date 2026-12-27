import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import type { AudioFx } from "../../lib/audioFx";
import type { SoundEffect } from "../../player/controller";
import { ENHANCE_MODES, upscalerAvailable } from "../../lib/enhance";
import type { Audio } from "../../lib/settings";
import type { UnifiedSubTrack } from "../SubtitleSheet";
import { Icon } from "../Icon";
import { EnhanceStatusNote } from "./panels";
import { SPEEDS, levelLabel, type Sheet } from "./shared";
import type { useEnhance } from "./useEnhance";

/**
 * Small menus above the control bar for the things viewers change mid-film: which subtitles and
 * their timing, which audio, how the picture looks. Everything else stays in the side panel, one
 * click away ("More"), so a two-second change never covers the film.
 */
export type QuickKind = Extract<Sheet, "subtitles" | "audio" | "picture">;

/** How long a closing menu takes to fade (styles/player.css, pquick-out). */
export const QUICK_OUT_MS = 120;

/**
 * Where a menu goes: over the button it belongs to, inside the bar, growing out of that button.
 * `bar` and `button` are their places on screen.
 */
export function quickPlace(bar: { right: number; width: number }, button: { left: number; width: number }, menuWidth = 340): { right: number; originX: number } {
  const w = Math.min(menuWidth, bar.width);
  const fromRight = bar.right - (button.left + button.width / 2);
  const right = Math.round(Math.max(0, Math.min(bar.width - w, fromRight - w / 2)));
  return { right, originX: Math.round(w - (fromRight - right)) };
}

/** How many tracks a quick menu lists before it hands over to the full panel. */
const MAX_TRACKS = 6;

/** The tracks to list: the chosen one is always among them, whatever its place in the full list. */
export function quickTracks<T extends { id: string | number }>(tracks: readonly T[], selected: string | number | null | undefined, max = MAX_TRACKS): T[] {
  const head = tracks.slice(0, max);
  if (selected == null || head.some((t) => t.id === selected)) return head;
  const chosen = tracks.find((t) => t.id === selected);
  return chosen ? [...head.slice(0, max - 1), chosen] : head;
}

interface FrameProps {
  place?: { right: number; originX: number };
  /** On its way out: only the fade is left, nothing in it can be used. */
  closing?: boolean;
  onClose: (restoreFocus: boolean) => void;
  onMore: () => void;
}

function Frame({ label, place, closing, onClose, onMore, children }: FrameProps & { label: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    (el?.querySelector<HTMLElement>(".opt.on, .seg3 .on") ?? el?.querySelector<HTMLElement>("button"))?.focus({ preventScroll: true });
  }, []);
  return (
    <div
      ref={box}
      className={`pquick ${closing ? "out" : ""}`}
      style={place && ({ "--pq-right": `${place.right}px`, "--pq-from": `${place.originX}px` } as CSSProperties)}
      {...(closing ? { inert: "" } : {})}
      role="dialog"
      aria-label={label}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose(true);
          return;
        }
        const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
        if (!step) return;
        e.preventDefault();
        e.stopPropagation();
        const btns = [...(box.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
        const at = btns.indexOf(document.activeElement as HTMLButtonElement);
        if (btns.length) btns[(at + step + btns.length) % btns.length].focus();
      }}
    >
      {children}
      <button type="button" className="pq-more" onClick={onMore}>
        More options <Icon name="chevR" size={14} />
      </button>
    </div>
  );
}

export function QuickMenu({
  kind,
  place,
  closing,
  onClose,
  onMore,
  subTracks,
  selectedSub,
  onSub,
  offset,
  timingUnsupported,
  onNudge,
  onResetOffset,
  audio,
  onAudio,
  audioTracks,
  selectedAudioTrack,
  onAudioTrack,
  audioFx,
  onAudioFx,
  enh,
  speed,
  onSpeed,
  levels,
  level,
  onLevel,
}: {
  kind: QuickKind;
  subTracks: UnifiedSubTrack[];
  selectedSub: string | null;
  onSub: (id: string | null) => void;
  offset: number;
  timingUnsupported: boolean;
  onNudge: (delta: number) => void;
  onResetOffset: () => void;
  audio?: Audio;
  onAudio?: (a: Audio) => void;
  audioTracks: { id: number; label: string; lang: string }[];
  selectedAudioTrack: number;
  onAudioTrack: (id: number) => void;
  audioFx: AudioFx;
  onAudioFx: (k: SoundEffect) => void;
  enh: Pick<ReturnType<typeof useEnhance>, "enhance" | "pickEnhance" | "enhancing" | "enhError" | "enhStats" | "strain" | "retryEnhance">;
  speed: number;
  onSpeed: (n: number) => void;
  levels: { height: number; width?: number }[];
  level: number;
  onLevel: (i: number) => void;
} & FrameProps) {
  const frame = { place, closing, onClose, onMore };
  if (kind === "subtitles") {
    return (
      <Frame label="Subtitles" {...frame}>
        <div className="ps-label">Subtitles</div>
        <div className="opt-list">
          <button className={`opt ${selectedSub == null ? "on" : ""}`} aria-pressed={selectedSub == null} onClick={() => onSub(null)}><span>Off</span></button>
          {quickTracks(subTracks, selectedSub).map((t) => (
            <button key={t.id} className={`opt ${selectedSub === t.id ? "on" : ""}`} aria-pressed={selectedSub === t.id} onClick={() => onSub(t.id)}>
              <span>{t.label}</span>
              <small>{t.lang && t.lang !== "und" ? t.lang.toUpperCase() : ""}</small>
            </button>
          ))}
        </div>
        {selectedSub != null && !timingUnsupported && (
          <div className="pq-row">
            <span>Timing</span>
            <div className="pq-step">
              <button type="button" onClick={() => onNudge(-0.1)} aria-label="Subtitles 0.1 seconds earlier">−</button>
              <button type="button" className="pq-val" onClick={onResetOffset} title="Reset timing">{`${offset > 0 ? "+" : ""}${offset.toFixed(1)}s`}</button>
              <button type="button" onClick={() => onNudge(0.1)} aria-label="Subtitles 0.1 seconds later">+</button>
            </div>
          </div>
        )}
      </Frame>
    );
  }
  if (kind === "audio") {
    return (
      <Frame label="Audio" {...frame}>
        {audio && onAudio && (
          <>
            <div className="ps-label">Audio</div>
            <div className="opt-list">
              {(["sub", "dub"] as const).map((a) => (
                <button key={a} className={`opt ${audio === a ? "on" : ""}`} aria-pressed={audio === a} onClick={() => audio !== a && onAudio(a)}>
                  <span>{a === "sub" ? "Japanese" : "English dub"}</span>
                </button>
              ))}
            </div>
          </>
        )}
        {audioTracks.length > 1 && (
          <>
            <div className="ps-label">Audio track</div>
            <div className="opt-list">
              {quickTracks(audioTracks, selectedAudioTrack).map((t) => (
                <button key={t.id} className={`opt ${selectedAudioTrack === t.id ? "on" : ""}`} aria-pressed={selectedAudioTrack === t.id} onClick={() => onAudioTrack(t.id)}>
                  <span>{t.label}</span>
                </button>
              ))}
            </div>
          </>
        )}
        <div className="ps-label">Sound</div>
        <div className="opt-list">
          <button className={`opt ${audioFx.night ? "on" : ""}`} aria-pressed={audioFx.night} onClick={() => onAudioFx("night")}>
            <span>Night mode</span><small>{audioFx.night ? "On" : "Off"}</small>
          </button>
          <button className={`opt ${audioFx.dialogue ? "on" : ""}`} aria-pressed={audioFx.dialogue} onClick={() => onAudioFx("dialogue")}>
            <span>Dialogue boost</span><small>{audioFx.dialogue ? "On" : "Off"}</small>
          </button>
        </div>
      </Frame>
    );
  }
  return (
    <Frame label="Picture" {...frame}>
      {levels.length > 1 && (
        <>
          <div className="ps-label">Quality</div>
          <div className="seg3 wrap">
            <button className={level === -1 ? "on" : ""} aria-pressed={level === -1} onClick={() => onLevel(-1)}>Auto</button>
            {levels.map((l, i) => (
              <button key={i} className={level === i ? "on" : ""} aria-pressed={level === i} onClick={() => onLevel(i)}>{levelLabel(l)}</button>
            ))}
          </div>
        </>
      )}
      <div className="ps-label">Speed</div>
      <div className="seg3 wrap">
        {SPEEDS.map((sp) => <button key={sp} className={sp === speed ? "on" : ""} aria-pressed={sp === speed} onClick={() => onSpeed(sp)}>{sp}×</button>)}
      </div>
      {upscalerAvailable() && (
        <>
          <div className="ps-label">Upscaling</div>
          <EnhanceStatusNote enhance={enh.enhance} enhancing={enh.enhancing} enhError={enh.enhError} enhStats={enh.enhStats} strain={enh.strain} onRetry={enh.retryEnhance} />
          <div className="opt-list">
            {ENHANCE_MODES.filter((m) => !m.heavy || m.id === enh.enhance).map((m) => (
              <button key={m.id} className={`opt ${enh.enhance === m.id ? "on" : ""}`} aria-pressed={enh.enhance === m.id} title={m.hint} onClick={() => enh.pickEnhance(m.id)}>
                <span>{m.name}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </Frame>
  );
}
