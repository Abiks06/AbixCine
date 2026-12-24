import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { keepSleepTimer, keptSleepTimer } from "../../lib/sleepTimer";
import type { PlayerController } from "../../player/controller";
import { SLEEP_PRESETS, type SleepTimer } from "./shared";

const TICK_MS = 5000;

/** Minutes left, at least 1. Renders only its own reader, and only when the number changes. */
function useMinutesLeft(endsAt: number | null): number | null {
  const subscribe = useCallback(
    (cb: () => void) => {
      if (endsAt == null) return () => {};
      const t = setInterval(cb, TICK_MS);
      return () => clearInterval(t);
    },
    [endsAt],
  );
  return useSyncExternalStore(subscribe, () => (endsAt == null ? null : Math.max(1, Math.ceil((endsAt - Date.now()) / 60_000))));
}

export function SleepMinutes({ endsAt }: { endsAt: number }) {
  return <>{useMinutesLeft(endsAt)}m</>;
}

export function SleepPresets({ timer, onPick, episodes }: { timer: SleepTimer; onPick: (next: SleepTimer) => void; episodes: boolean }) {
  const left = useMinutesLeft(timer?.kind === "at" ? timer.endsAt : null);
  return (
    <div className="seg3 wrap">
      <button className={!timer ? "on" : ""} onClick={() => onPick(null)}>Off</button>
      {SLEEP_PRESETS.map((mins) => (
        <button
          key={mins}
          className={left != null && Math.abs(left - mins) <= 2 ? "on" : ""}
          onClick={() => onPick({ kind: "at", endsAt: Date.now() + mins * 60_000 })}
        >
          {mins}m
        </button>
      ))}
      {episodes && (
        <button className={timer?.kind === "episode" ? "on" : ""} onClick={() => onPick({ kind: "episode" })}>
          End of ep
        </button>
      )}
    </div>
  );
}

/** The sleep timer. A timed one outlasts the episode (lib/sleepTimer); "after this episode" ends with it. */
export function useSleepTimer(pc: PlayerController) {
  const [timer, setTimer] = useState<SleepTimer>(() => {
    const at = keptSleepTimer();
    return at == null ? null : { kind: "at", endsAt: at };
  });

  useEffect(() => {
    if (timer?.kind !== "at") return;
    const { endsAt } = timer;
    const check = setInterval(() => {
      if (Date.now() < endsAt) return;
      // Between two episodes there is nothing to pause yet: it fires once this one plays.
      const v = pc.video.current;
      if (v?.paused && v.readyState < 3) return;
      pc.pause();
      setTimer(null);
      keepSleepTimer(null);
      pc.notify("Sleep timer — playback paused");
    }, TICK_MS);
    return () => clearInterval(check);
  }, [pc, timer]);

  const pick = (next: SleepTimer) => {
    setTimer(next);
    keepSleepTimer(next?.kind === "at" ? next.endsAt : null);
    if (!next) pc.notify("Sleep timer off");
    else if (next.kind === "episode") pc.notify("Sleep timer · after this episode");
    else pc.notify(`Sleep timer · ${Math.max(1, Math.round((next.endsAt - Date.now()) / 60_000))}m`);
  };

  /** The episode ended. True when that is what the timer was waiting for. */
  const endedHere = () => {
    if (timer?.kind !== "episode") return false;
    setTimer(null);
    pc.notify("Sleep timer — stopped after episode");
    return true;
  };

  return { timer, pick, endedHere };
}
