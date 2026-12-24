/**
 * Anime4K picture enhancement (lib/enhance) for the player: the chosen mode, the running
 * enhancer's lifecycle and stats, the before/after compare line, and the CSS "vivid" lift
 * used for embeds (whose pixels are cross-origin). Split out of Player.tsx (PERF-06).
 */
import { useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { ENHANCE_MODES, startEnhancer, type EnhanceMode, type EnhanceProfile, type Enhancer, type EnhancerStats } from "../../lib/enhance";
import { ENHANCE_KEY, loadEnhance } from "./shared";

export type EnhanceState = "idle" | "starting" | "on" | "error";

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
  /** Poll live GPU stats only while the Picture settings panel is visible. */
  statsActive?: boolean;
  flash: (msg: string) => void;
}) {
  const { video, canvas, sourceUrl, videoGen, isEmbed, preparingLocal, statsActive = false } = opts;
  const engRef = useRef<Enhancer | null>(null);
  const flashRef = useRef(opts.flash);
  flashRef.current = opts.flash;

  const [enhance, setEnhance] = useState<EnhanceMode>(loadEnhance);
  const [profile, setProfileState] = useState<EnhanceProfile>(loadProfile);
  /** Locked profile: why the GPU is behind right now (null when it keeps up). */
  const [strain, setStrain] = useState<string | null>(null);
  /** Bumped by "Try again" to restart the chosen mode after a fallback. */
  const [attempt, setAttempt] = useState(0);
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
    // Picking the mode that fell back is a request to try it again.
    if (m === enhance && enhancing === "error") setAttempt((n) => n + 1);
    try { localStorage.setItem(ENHANCE_KEY, m); } catch { /* ignore */ }
  };
  const setProfile = (p: EnhanceProfile) => {
    setProfileState(p);
    try { localStorage.setItem(PROFILE_KEY, p); } catch { /* ignore */ }
  };
  const retryEnhance = () => setAttempt((n) => n + 1);
  useEffect(() => {
    try { localStorage.setItem("abx.vivid", vivid ? "1" : "0"); } catch { /* ignore */ }
  }, [vivid]);

  useEffect(() => {
    const v = video.current, c = canvas.current;
    setStrain(null);
    if (enhance === "off" || isEmbed || preparingLocal || !v || !c) {
      setEnhancing("idle");
      setEnhError(null);
      setEnhStats(null);
      return;
    }
    const flash = (msg: string) => flashRef.current(msg);
    const ac = new AbortController();
    let stopped = false;
    let eng: Enhancer | null = null;
    setEnhancing("starting");
    setEnhError(null);
    startEnhancer(v, c, enhance, {
      signal: ac.signal,
      profile,
      // Locked: the mode stays; tell the viewer why playback may stutter, and when it recovers.
      onStrain: (behind, why) => {
        if (stopped) return;
        setStrain(behind ? why : null);
        if (behind) flash(`GPU is behind (${why}). Keeping ${ENHANCE_MODES.find((m) => m.id === enhance)?.name} as you chose`);
      },
      // The governor stepped down because the GPU couldn't keep up: say so, and stop if it reached "off".
      onDowngrade: (to, why) => {
        if (stopped) return;
        if (to === "off") {
          eng?.stop();
          eng = null;
          setEnhancing("error");
          setEnhError("GPU couldn't keep up at this resolution — switched to native video");
          setEnhStats(null);
          flash("Enhancement turned off: this GPU can't keep up at this size");
          return;
        }
        flash(`Enhancement eased to ${ENHANCE_MODES.find((m) => m.id === to)?.name} (${why})`);
      },
      // Headroom: back toward the chosen mode, or 2× upscaling added on top of it.
      onUpgrade: (to, why) => {
        if (stopped) return;
        const st = eng?.stats();
        flash(
          st?.boosted && to === enhance
            ? `GPU has room (${why}): added 2× upscaling`
            : `Enhancement back up to ${ENHANCE_MODES.find((m) => m.id === to)?.name} (${why})`,
        );
      },
      // Hardware context loss, uncaptured shader error, or CORS taint: fall back to native <video>.
      onFallback: (why) => {
        if (stopped) return;
        eng?.stop();
        eng = null;
        setEnhancing("error");
        setEnhError(why);
        setEnhStats(null);
        flash(why);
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
        const msg = err?.message ?? String(err);
        setEnhancing("error");
        setEnhError(msg);
        setEnhStats(null);
        flash(`Enhancement fallback (native video): ${msg}`);
      });
    return () => {
      stopped = true;
      ac.abort();
      if (engRef.current === eng) engRef.current = null;
      eng?.stop();
      setEnhStats(null);
    };
  }, [enhance, profile, attempt, sourceUrl, videoGen, isEmbed, preparingLocal]); // eslint-disable-line react-hooks/exhaustive-deps

  // Live stats for the Picture panel ONLY while that panel is open — prevents 1 Hz full-Player re-renders.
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
