import { ENHANCE_MODES, type EnhanceMode, type EnhancerStats } from "../../lib/enhance";
import type { EnhanceState } from "./useEnhance";

/** What the upscaler is doing, in the words both picture menus show. */
export interface EnhanceStatus {
  /** on: as chosen · eased: lighter or late, but running · paused: will come back by itself · no: can't be done here. */
  tone: "on" | "eased" | "paused" | "no";
  title: string;
  detail: string;
  /** Label of a button that tries again now. */
  retry?: string;
}

export const modeName = (m: EnhanceMode) => ENHANCE_MODES.find((x) => x.id === m)?.name ?? m;

export function enhanceStatus(v: {
  enhance: EnhanceMode;
  enhancing: EnhanceState;
  enhError: string | null;
  enhStats: EnhancerStats | null;
  strain: boolean;
}): EnhanceStatus | null {
  const { enhance, enhancing, enhStats } = v;
  if (enhance === "off" || enhancing === "idle") return null;
  if (enhancing === "starting") return { tone: "on", title: "Getting ready", detail: "The original picture plays until it is." };
  if (enhancing === "resting") {
    return { tone: "paused", title: "Taking a break", detail: v.enhError ?? "It starts again by itself.", retry: "Try now" };
  }
  if (enhancing === "error") return { tone: "no", title: "Not possible here", detail: `${capital(v.enhError ?? "this video can't be read")}.`, retry: "Try again" };
  if (enhStats && enhStats.mode !== enhance) {
    return { tone: "eased", title: `Eased to ${modeName(enhStats.mode)}`, detail: "The graphics chip is behind. It steps back up when there is room." };
  }
  if (v.strain) {
    return { tone: "eased", title: "On, but the graphics chip is behind", detail: "The film may stutter. Pick a lighter mode, or let it ease off when the PC is busy." };
  }
  return { tone: "on", title: "On", detail: doing(enhance, enhStats) };
}

function doing(mode: EnhanceMode, st: EnhancerStats | null): string {
  if (st?.backend === "webgl2") return "Sharpening lines. This PC's graphics driver allows only that.";
  if (mode === "clarity") return "Sharpening lines.";
  if (st?.enlarges) return mode === "c" ? "Enlarging the picture to fit your screen." : "Cleaning up the picture and enlarging it to fit your screen.";
  if (st && !st.hasRoom) return "Cleaning up the picture. The video already fills this window, so there is nothing to enlarge.";
  return "Cleaning up the picture. It also enlarges it when the graphics chip has room.";
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
