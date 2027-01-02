import { noteUserInput } from "../../lib/stillWatching";
import type { Media } from "../../lib/types";
import type { PlayerMedia } from "./shared";
import { CaughtUpCard, FinaleCard, StillWatchingCard, UpNext } from "./sheets";
import type { useEnding } from "./useEnding";

/** The card in the corner as an episode or film runs out (player/useEnding decides which). */
export function EndCards({
  ending,
  title,
  media,
  season,
  film,
  nextLabel,
  nextAiring,
  onNext,
  onOpenTitle,
  onLeave,
  onBackToShow,
}: {
  ending: ReturnType<typeof useEnding>;
  title: string;
  media?: PlayerMedia;
  season?: number;
  film: boolean;
  nextLabel: string;
  nextAiring?: Media["nextAiring"];
  onNext: () => void;
  onOpenTitle?: (m: Media) => void;
  onLeave: () => void;
  onBackToShow: () => void;
}) {
  const { askStill, remaining, ended, dismiss } = ending;
  const still = media?.saved?.backdrop ?? media?.backdrop;
  return (
    <>
      {askStill > 0 && (
        <StillWatchingCard
          title={title}
          count={askStill}
          still={still}
          onContinue={() => {
            noteUserInput();
            ending.answerStill();
            onNext();
          }}
          onStop={() => {
            ending.answerStill();
            onLeave();
          }}
        />
      )}
      {ending.finale && (
        <FinaleCard title={title} season={season} still={still} film={film} next={ending.nextTitle} onOpenNext={onOpenTitle} onBackToShow={onBackToShow} onDismiss={dismiss} />
      )}
      {ending.upNext && askStill === 0 && (
        <UpNext
          label={nextLabel}
          still={still}
          seconds={ended || !Number.isFinite(remaining) ? 0 : Math.ceil(remaining)}
          auto={ending.counting}
          onPlay={onNext}
          onDismiss={dismiss}
        />
      )}
      {ending.caughtUp && <CaughtUpCard nextAiring={nextAiring} still={still} onBackToShow={onBackToShow} onDismiss={dismiss} />}
    </>
  );
}
