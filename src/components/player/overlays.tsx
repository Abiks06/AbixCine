import type { Dispatch, PointerEvent, SetStateAction } from "react";
import { Icon } from "../Icon";

interface LoadingCardProps {
  /** Mid-film: only the ring and a word, shown after a beat so short stalls don't flash. */
  rebuffer: boolean;
  /** What is loading, and from where. */
  stage: string;
  /** Progress of a local conversion, if one is running. */
  percent: number | null | undefined;
  /** Title line, before the first frame. */
  sub: string | null;
  /** Given once this server has been slow and there is another one to try. */
  onNextServer?: () => void;
}

export function LoadingCard({ rebuffer, stage, percent, sub, onNextServer }: LoadingCardProps) {
  return (
    <div className={`pload ${rebuffer ? "rebuffer" : ""}`} role="status" aria-live="polite">
      <div className="pload-card">
        <span className="pload-ring" aria-hidden />
        <span className="pload-tx">
          <strong>{stage}</strong>
          {percent != null && percent > 0 && (
            <div
              className="pload-bar"
              role="progressbar"
              aria-label="Audio optimization progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(percent)}
            >
              <span style={{ transform: `scaleX(${Math.min(100, Math.max(0, percent)) / 100})` }} />
            </div>
          )}
          {sub != null && <span className="pload-sub">{sub}</span>}
        </span>
        {onNextServer && (
          <button
            type="button"
            className="pload-next"
            onClick={(e) => {
              e.stopPropagation();
              onNextServer();
            }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <Icon name="refresh" size={14} />
            Try next server
          </button>
        )}
      </div>
    </div>
  );
}

interface CompareDividerProps {
  /** Where the split is, in percent from the left. */
  at: number;
  onDrag: (e: PointerEvent<HTMLDivElement>) => void;
  setAt: Dispatch<SetStateAction<number | null>>;
}

/** Before and after of the upscaling. The split itself is the canvas's clip-path in Player. */
export function CompareDivider({ at, onDrag, setAt }: CompareDividerProps) {
  return (
    <div className="compare" style={{ ["--at" as string]: `${at}%` }} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <span className="compare-tag left">Original</span>
      <span className="compare-tag right">Upscaled</span>
      <div
        className="compare-handle"
        role="slider"
        aria-label="Before and after divider"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(at)}
        tabIndex={0}
        onPointerDown={onDrag}
        onPointerMove={onDrag}
        // Double-click puts the divider back in the middle. It snaps rather than glides: the clip-path
        // is set from the same number, and must match.
        onDoubleClick={() => setAt(50)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            e.stopPropagation();
            setAt((x) => Math.max(2, Math.min(98, (x ?? 50) + (e.key === "ArrowLeft" ? -2 : 2))));
          }
        }}
      >
        <span />
      </div>
    </div>
  );
}
