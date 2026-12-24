import { useEffect, useState } from "react";
import { useNextTitle } from "../../lib/franchise";
import { UP_NEXT_AT, inUpNextWindow, upNextVisible } from "../../lib/playerControls";
import { autoStreak, autoplayHeld, noteAutoAdvance, noteUserInput } from "../../lib/stillWatching";
import type { MediaDetail } from "../../lib/types";
import type { PlayerController } from "../../player/controller";
import { usePlayerStore } from "../../player/usePlayerStore";
import { usePlayhead } from "../Playhead";
import type { useSleepTimer } from "./sleep";

/** What happens as an episode or film runs out: which card is up, and whether the next one starts. */
export function useEnding(
  pc: PlayerController,
  o: {
    hasNext: boolean;
    autoNext: boolean;
    /** More episodes are still to air. */
    moreToCome: boolean;
    isEpisode: boolean;
    detail?: MediaDetail;
    sleep: ReturnType<typeof useSleepTimer>;
    onEnded?: () => void;
  },
) {
  const { hasNext, autoNext, moreToCome, isEpisode, detail, sleep, onEnded } = o;
  const { phase, duration } = usePlayerStore(pc.store);
  const ended = phase === "ended";
  // Seconds left, but only while it matters (the last UP_NEXT_AT seconds): the player re-renders
  // for the countdown, not for every tick of a two-hour film.
  const left = usePlayhead(pc.playhead, (t) => {
    const s = duration ? duration - t : Infinity;
    return s <= UP_NEXT_AT && s > 0.5 ? Math.ceil(s) : null;
  });
  const remaining = left ?? Infinity;

  const [dismissed, setDismissed] = useState(false);
  /** "Still watching?": after a few unattended autoplays the next one waits for a yes (lib/stillWatching). */
  const [askStill, setAskStill] = useState(0);
  /** "After this episode" just stopped here: the next one is offered, not counted down to. */
  const [sleptHere, setSleptHere] = useState(false);

  // "Keep watching" holds for this run to the end. Seek back out of the last stretch and the card
  // (and autoplay at the end) come back, instead of being gone for the rest of the episode.
  const lastStretch = inUpNextWindow(remaining, ended);
  useEffect(() => {
    if (!lastStretch) setDismissed(false);
  }, [lastStretch]);
  useEffect(() => {
    if (ended) return;
    setSleptHere(false);
    setAskStill(0);
  }, [ended]);
  useEffect(() => {
    const here = () => noteUserInput();
    const events = ["keydown", "pointerdown", "wheel"] as const;
    for (const e of events) window.addEventListener(e, here, { capture: true, passive: true });
    return () => {
      for (const e of events) window.removeEventListener(e, here, { capture: true });
    };
  }, []);

  const atEnd = ended || (duration > 120 && lastStretch);
  // Closure at the true end of a finished show: say so instead of leaving a black frame.
  const closing = !hasNext && !dismissed && !moreToCome && atEnd;
  const nextTitle = useNextTitle(detail, closing);

  return {
    ended,
    remaining,
    nextTitle,
    askStill,
    /** The next episode starts by itself when this one ends. */
    counting: autoNext && sleep.timer?.kind !== "episode" && !sleptHere && !autoplayHeld(),
    // With autoplay off the card stays past the end, when it's needed most.
    upNext: upNextVisible({ hasNext, dismissed, remaining, duration, ended }),
    caughtUp: !hasNext && !dismissed && moreToCome && atEnd,
    // A film gets the card only when there is something to offer, and before its end only for the next
    // part of its own series: nobody wants a recommendation over the last shot.
    finale: closing && (isEpisode || (nextTitle != null && (ended || nextTitle.why === "series"))),
    dismiss: () => setDismissed(true),
    answerStill: () => setAskStill(0),
    /** The controller's word that it played to the end. */
    onFinished: () => {
      if (sleep.endedHere()) return setSleptHere(true);
      // "Keep watching" means stay here: don't auto-advance behind the viewer's back.
      if (dismissed) return;
      if (autoNext && hasNext) {
        if (autoplayHeld()) return setAskStill(autoStreak());
        noteAutoAdvance();
      }
      onEnded?.();
    },
  };
}
