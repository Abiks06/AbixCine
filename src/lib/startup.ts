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
  resetQueued: boolean;
}

let reported = false;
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

/** Uncaught renderer errors go to startup.log too, where a remote user can find them. */
export function installErrorLog() {
  if (!isTauri()) return;
  const send = (message: string) => void invoke("log_frontend_error", { message }).catch(() => {});
  window.addEventListener("error", (e) => send(`${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`));
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    send(`unhandled rejection: ${r instanceof Error ? `${r.message}\n${r.stack ?? ""}` : String(r)}`);
  });
}
