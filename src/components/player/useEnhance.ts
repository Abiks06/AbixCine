/**
 * Anime4K upscaling (lib/enhance) for the player: the chosen mode, the running
 * enhancer's lifecycle and stats, the before/after compare line, and the CSS "vivid" lift
 * used for embeds (whose pixels are cross-origin). Split out of Player.tsx (PERF-06).
 */
import { useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { NotPossibleHere, startEnhancer, type EnhanceMode, type EnhanceProfile, type Enhancer, type EnhancerStats } from "../../lib/enhance";
import { modeName } from "./enhanceWords";
import { ENHANCE_KEY, loadEnhance } from "./shared";

/** resting: stopped for now, starts again by itself. error: this video or this PC can't do it. */
export type EnhanceState = "idle" | "starting" | "on" | "resting" | "error";

/** A graphics chip that couldn't keep up even with the lightest mode is left alone this long, then twice as long. */
export const REST_MS = 60_000;
const REST_MAX_MS = 600_000;
/** A fault that passes (the driver restarted, the PC woke up): try again soon, a few times. */
export const PASSING_MS = 3_000;
export const PASSING_TRIES = 3;

const PROFILE_KEY = "abx.enhance.profile";

function loadProfile(): EnhanceProfile {
  try {
    return localStorage.getItem(PROFILE_KEY) === "locked" ? "locked" : "adaptive";
  } catch {
    return "adaptive";
  }
}

export function useEnhance(opts: {
  video: RefObject<HTMLVideoElement>;
  canvas: RefObject<HTMLCanvasElement>;
  /** The stream on screen: a new one restarts the enhancer. */
  sourceUrl: string | undefined;
  /** Changes when the <video> element itself is replaced. */
  videoGen: number;
  isEmbed: boolean;
  /** A local file is being converted: nothing to enhance yet. */
  preparingLocal: boolean;
  /** A picture menu is open and shows what the upscaler is doing. */
  statsActive?: boolean;
  flash: (msg: string) => void;
}) {
  const { video, canvas, sourceUrl, videoGen, isEmbed, preparingLocal, statsActive = false } = opts;
  const engRef = useRef<Enhancer | null>(null);
  const flashRef = useRef(opts.flash);
  flashRef.current = opts.flash;

  const [enhance, setEnhance] = useState<EnhanceMode>(loadEnhance);
  const [profile, setProfileState] = useState<EnhanceProfile>(loadProfile);
  /** Locked profile: the GPU is behind right now. */
  const [strain, setStrain] = useState(false);
  /** Bumped by every new try of the same mode on the same stream. */
  const [attempt, setAttempt] = useState(0);
  /** What was tried for this mode and stream so far; `light`: begin at the lightest mode and climb. */
  const run = useRef({ of: "", rests: 0, passing: 0, light: false });
  const [enhancing, setEnhancing] = useState<EnhanceState>("idle");
  /**
   * Before/after: the upscaled canvas sits exactly over the video, so clipping it shows the original
   * on the left of the line and Anime4K on the right, live, at no GPU cost. null = off.
   */
  const [compareAt, setCompareAt] = useState<number | null>(null);
  const comparing = compareAt != null && enhancing === "on";
  const onCompareDrag = (e: PointerEvent<HTMLDivElement>) => {
    const box = canvas.current?.parentElement?.getBoundingClientRect();
    if (!box || !box.width) return;
    if (e.type === "pointerdown") e.currentTarget.setPointerCapture(e.pointerId);
    else if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    setCompareAt(Math.max(2, Math.min(98, ((e.clientX - box.left) / box.width) * 100)));
  };
  const [enhError, setEnhError] = useState<string | null>(null);
  const [enhStats, setEnhStats] = useState<EnhancerStats | null>(null);
  /** Embeds get a CSS colour/contrast lift instead: their pixels are cross-origin. */
  const [vivid, setVivid] = useState(() => {
    try {
      return localStorage.getItem("abx.vivid") === "1";
    } catch {
      return false;
    }
  });
  const pickEnhance = (m: EnhanceMode) => {
    setEnhError(null);
    setEnhance(m);
    // Picking the mode that stopped is a request to try it again.
    if (m === enhance && (enhancing === "error" || enhancing === "resting")) retryEnhance();
    try { localStorage.setItem(ENHANCE_KEY, m); } catch { /* ignore */ }
  };
  const setProfile = (p: EnhanceProfile) => {
    setProfileState(p);
    try { localStorage.setItem(PROFILE_KEY, p); } catch { /* ignore */ }
  };
  const retryEnhance = () => {
    run.current.of = "";
    setAttempt((n) => n + 1);
  };
  useEffect(() => {
    try { localStorage.setItem("abx.vivid", vivid ? "1" : "0"); } catch { /* ignore */ }
  }, [vivid]);

  useEffect(() => {
    const v = video.current, c = canvas.current;
    setStrain(false);
    if (enhance === "off" || isEmbed || preparingLocal || !v || !c) {
      setEnhancing("idle");
      setEnhError(null);
      setEnhStats(null);
      return;
    }
    const of = `${enhance}|${profile}|${sourceUrl}|${videoGen}`;
    if (run.current.of !== of) run.current = { of, rests: 0, passing: 0, light: false };
    const flash = (msg: string) => flashRef.current(msg);
    const ac = new AbortController();
    let stopped = false;
    let eng: Enhancer | null = null;
    let timer: number | undefined;
    setEnhancing("starting");
    setEnhError(null);

    const end = (state: EnhanceState, why: string) => {
      eng?.stop();
      eng = null;
      setEnhancing(state);
      setEnhError(why);
      setEnhStats(null);
    };
    const again = () => {
      if (stopped) return;
      window.clearTimeout(timer);
      setAttempt((n) => n + 1);
    };
    /**
     * Even the lightest mode was too much. The viewer still wants upscaling, and what the chip can do
     * changes with the video's size and speed and with what else the PC is doing: so this is a pause,
     * not the end. Trying again begins at the lightest mode, or every try would stutter.
     */
    const rest = () => {
      const r = run.current;
      if (!r.rests) flash("Upscaling is taking a break: the graphics chip can't keep up");
      r.light = true;
      end("resting", "The graphics chip can't keep up with this video. It starts again by itself.");
      timer = window.setTimeout(again, Math.min(REST_MAX_MS, REST_MS * 2 ** r.rests++));
      v.addEventListener("resize", again, { once: true });
      v.addEventListener("ratechange", again, { once: true });
    };
    const refresh = () => setEnhStats(eng?.stats() ?? null);

    startEnhancer(v, c, enhance, {
      signal: ac.signal,
      profile,
      startAt: run.current.light ? "clarity" : undefined,
      // Locked: the mode stays; say once why playback may stutter.
      onStrain: (behind) => {
        if (stopped) return;
        setStrain(behind);
        if (behind) flash("The graphics chip is behind, so the film may stutter. Upscaling stays as you chose");
      },
      // The governor stepped down because the GPU couldn't keep up. Losing only the extra 2× isn't news.
      onDowngrade: (to) => {
        if (stopped) return;
        if (to === "off") return rest();
        refresh();
        if (to !== enhance) flash(`Upscaling eased to ${modeName(to)} to keep the film smooth`);
      },
      // Back toward the chosen mode, or 2× added on top of it: the picture menu says so, no message needed.
      onUpgrade: () => {
        if (!stopped) refresh();
      },
      onFallback: (why, passing) => {
        if (stopped) return;
        if (passing && run.current.passing++ < PASSING_TRIES) {
          end("resting", `${why.charAt(0).toUpperCase()}${why.slice(1)}. It starts again in a moment.`);
          timer = window.setTimeout(again, PASSING_MS);
          return;
        }
        end("error", why);
        flash(`Upscaling isn't possible here: ${why}`);
      },
    })
      .then((e) => {
        if (stopped || ac.signal.aborted) return e.stop();
        eng = e;
        engRef.current = e;
        setEnhancing("on");
        setEnhStats(e.stats());
      })
      .catch((err) => {
        if (stopped || ac.signal.aborted) return;
        console.warn("[enhance] could not start", err);
        const why = err instanceof NotPossibleHere ? err.message : "the graphics chip couldn't start it";
        end("error", why);
        flash(`Upscaling isn't possible here: ${why}`);
      });
    return () => {
      stopped = true;
      ac.abort();
      window.clearTimeout(timer);
      v.removeEventListener("resize", again);
      v.removeEventListener("ratechange", again);
      if (engRef.current === eng) engRef.current = null;
      eng?.stop();
      setEnhStats(null);
    };
  }, [enhance, profile, attempt, sourceUrl, videoGen, isEmbed, preparingLocal]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live state only while a picture menu shows it: it re-renders the whole player once a second.
  useEffect(() => {
    if (!statsActive || enhancing !== "on") return;
    const sync = () => {
      if (engRef.current) setEnhStats(engRef.current.stats());
    };
    sync();
    const t = window.setInterval(sync, 1000);
    return () => window.clearInterval(t);
  }, [statsActive, enhancing]);

  return {
    enhance,
    pickEnhance,
    profile,
    setProfile,
    strain,
    retryEnhance,
    /** Part of the canvas's key: a canvas that had WebGPU can never be given WebGL2, so each try gets a new one. */
    attempt,
    enhancing,
    enhError,
    enhStats,
    compareAt,
    setCompareAt,
    comparing,
    onCompareDrag,
    vivid,
    setVivid,
  };
}
