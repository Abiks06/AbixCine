import { ENHANCE_MODES, type EnhanceMode, type EnhancerStats } from "../../lib/enhance";
import type { EnhanceState } from "./useEnhance";

/** What the upscaler is doing, in the words both picture menus show. */
export interface EnhanceStatus {
  /** on: as chosen · eased: late, but running · paused: will come back by itself · no: can't be done here. */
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
  if (v.strain) {
    return { tone: "eased", title: "On, but the graphics chip is behind", detail: "The film may stutter. Let it ease off when the PC is busy to keep the film smooth." };
  }
  if (enhStats?.level === "fit") return { tone: "on", title: "Not needed right now", detail: "The video already fills this window, so it shows as it is." };
  return { tone: "on", title: "On", detail: doing(enhStats) };
}

function doing(st: EnhancerStats | null): string {
  if (st?.backend === "webgl2") return "Sharpening the picture. This PC's graphics driver allows only that.";
  if (st?.level === "full") return "Enlarging the picture to fit your screen, at full quality.";
  return "Enlarging the picture to fit your screen, the light way that keeps the film smooth.";
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
