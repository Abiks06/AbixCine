import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { toast } from "./toast";

/** Mirrors diagnostics::StartupInfo in src-tauri/src/diagnostics.rs. */
interface StartupInfo {
  safeMode: boolean;
  safeModeNew: boolean;
  logPath?: string | null;
}

interface SafeGpuState {
  active: boolean;
  /** The next launch will differ from this one (the viewer changed it). */
  resetQueued: boolean;
}

let reported = false;
let logPath: string | null = null;

/** Where startup.log lives on this PC (known once the app reported ready), for crash screens. */
export const getLogPath = () => logPath;
let safeGpu: SafeGpuState = { active: false, resetQueued: false };
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

export async function resetSafeGraphicsMode(): Promise<void> {
  if (!isTauri()) return;
  await invoke("reset_safe_mode");
  safeGpu = { ...safeGpu, resetQueued: true };
  emit();
  toast("GPU will be used again from the next launch.");
}

/** Choose safe graphics (no GPU) on or off for the next launch, from Settings. */
export async function setSafeGraphicsNextLaunch(on: boolean): Promise<void> {
  if (!isTauri()) return;
  await invoke(on ? "enable_safe_mode" : "reset_safe_mode");
  safeGpu = { ...safeGpu, resetQueued: on !== safeGpu.active };
  emit();
}

export function useSafeGraphicsMode() {
  const [state, setState] = useState(safeGpu);
  useEffect(() => {
    const onChange = () => setState(safeGpu);
    listeners.add(onChange);
    onChange();
    return () => {
      listeners.delete(onChange);
    };
  }, []);
  return { ...state, reset: resetSafeGraphicsMode };
}

/**
 * Tell the native side the window rendered, so the next launch doesn't fall back to safe
 * graphics mode; and say so when this launch is running in it.
 */
export function reportAppReady() {
  if (reported || !isTauri()) return;
  reported = true;
  invoke<StartupInfo>("app_ready")
    .then((info) => {
      if (info?.logPath) logPath = info.logPath;
      if (!info?.safeMode) return;
      safeGpu = { active: true, resetQueued: false };
      emit();
      if (info.safeModeNew) {
        toast(
          "Two launches didn't finish starting, so AbixCine switched to safe graphics mode (GPU off).",
          {
            action: {
              label: "Use GPU again",
              run: () => void resetSafeGraphicsMode(),
            },
          },
        );
      }
    })
    .catch(() => {});
}

function describe(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}\n${e.stack ?? ""}`;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e) ?? String(e);
  } catch {
    return String(e); // it refers to itself
  }
}

/**
 * Write an error React caught (an error boundary swallows it, so window.onerror never sees it)
 * to startup.log, where a user reporting a problem can find it.
 */
export function logFrontendError(context: string, error: unknown, extra?: string) {
  const message = `${context}: ${describe(error)}${extra ? `
${extra}` : ""}`;
  console.error(message);
  if (!isTauri()) return;
  void invoke("log_frontend_error", { message }).catch(() => {});
}

/** A line about how a stream did (lib/playbackWatch.ts), kept in startup.log to diagnose playback reports. */
export function logPlayback(line: string) {
  if (!isTauri()) return;
  void invoke("log_frontend_error", { message: line }).catch(() => {});
}

/** The player closed. startup.log's next start can then tell whether something played when the app ended. */
export function logPlaybackStopped() {
  if (!isTauri()) return;
  void invoke("playback_stopped").catch(() => {});
}

/** A lazy screen's code is gone (the app updated underneath an open window, or went offline). */
export function isChunkLoadError(error: unknown): boolean {
  const m = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError/i.test(m);
}

const CHUNK_RELOAD_KEY = "abx.chunkReloadAt";

/**
 * Reload once to pick up the current build's code after a chunk failed to load. Returns false
 * when we already tried in the last minute (then the crash screen shows instead of a reload loop).
 */
export function reloadForFreshChunks(): boolean {
  try {
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) || 0);
    if (Date.now() - last < 60_000) return false;
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}

/** Uncaught renderer errors go to startup.log too, where a remote user can find them. */
export function installErrorLog() {
  if (!isTauri()) return;
  const send = (message: string) => void invoke("log_frontend_error", { message }).catch(() => {});
  window.addEventListener("error", (e) => send(`${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`));
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    // A page change that interrupts another one's animation: the page changed all the same.
    if (r instanceof DOMException && /transition was (aborted|skipped)/i.test(r.message)) return;
    send(`unhandled rejection: ${r instanceof Error ? `${r.message}\n${r.stack ?? ""}` : String(r)}`);
  });
}
