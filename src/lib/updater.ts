import { invoke, isTauri } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";
import { plainReason } from "./errorText";

/** The first line of the release notes that says something, as plain words: they are written in Markdown. */
export function firstNote(notes = ""): string {
  const line = notes.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !/^(#|---|!\[|<)/.test(l)) ?? "";
  return line
    .replace(/^([-*+>]|\d+\.)\s+/, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`|~~)/g, "")
    .trim();
}

export const RELEASES_URL = "https://github.com/Abiks06/AbixCine/releases/latest";

/**
 * In-app updates. Releases are published to GitHub by the release workflow, signed with the
 * project's updater key; the app reads latest.json from the newest release, verifies the
 * signature, downloads the installer and restarts into the new version.
 */

export type UpdateState =
  | { status: "idle" | "checking" | "current" | "unsupported" }
  | { status: "available"; version: string; notes?: string; date?: string; portable?: boolean }
  | { status: "downloading"; version: string; progress: number }
  /** Downloaded. `waiting`: a film is playing, and installing closes the app, so it waits for the end. */
  | { status: "ready"; version: string; waiting?: boolean }
  | { status: "error"; phase: "check" | "install"; message: string };

/** How often to look whether the film has been left. */
const LOOK_MS = 1000;

let state: UpdateState = { status: isTauri() ? "idle" : "unsupported" };
let dismissed: string | null = null;
let pending: import("@tauri-apps/plugin-updater").Update | null = null;
const listeners = new Set<() => void>();
const set = (s: UpdateState) => {
  state = s;
  listeners.forEach((l) => l());
};

const watching = () => typeof location !== "undefined" && location.hash.startsWith("#/watch/");

/** A copy unzipped from the portable download can't be updated by the installer. */
let portable: Promise<boolean> | undefined;
const isPortable = () => (portable ??= invoke<boolean>("is_portable").catch(() => false));

export async function appVersion(): Promise<string> {
  if (!isTauri()) return import.meta.env.VITE_APP_VERSION ?? "web";
  const { getVersion } = await import("@tauri-apps/api/app");
  return getVersion();
}

/** Ask GitHub whether a newer signed release exists. Quiet checks don't surface errors. */
export async function checkForUpdates(quiet = false) {
  if (!isTauri()) return;
  if (state.status === "checking" || state.status === "downloading" || state.status === "ready") return;
  set({ status: "checking" });
  try {
    const { check } = await import("@tauri-apps/plugin-updater");
    const u = await check();
    if (!u) {
      pending = null;
      return set({ status: "current" });
    }
    pending = u;
    set({ status: "available", version: u.version, notes: u.body ?? undefined, date: u.date ?? undefined, portable: await isPortable() });
  } catch (e: unknown) {
    set(quiet ? { status: "idle" } : { status: "error", phase: "check", message: plainReason(e) || "try again in a moment" });
  }
}

/** Download, then install and restart: at once, or when the film that is playing has been left. */
export async function installUpdate() {
  const u = pending;
  if (!u || state.status === "downloading" || state.status === "ready") return;
  let total = 0;
  let got = 0;
  set({ status: "downloading", version: u.version, progress: 0 });
  try {
    await u.download((ev) => {
      if (ev.event === "Started") total = ev.data.contentLength ?? 0;
      else if (ev.event === "Progress") {
        got += ev.data.chunkLength;
        set({ status: "downloading", version: u.version, progress: total ? got / total : 0 });
      }
    });
  } catch (e: unknown) {
    return set({ status: "error", phase: "install", message: plainReason(e) });
  }
  if (!watching()) return finishUpdate();
  set({ status: "ready", version: u.version, waiting: true });
  // Looked at, not listened for: a link inside the app changes the address without any event.
  const look = setInterval(() => {
    if (watching()) return;
    clearInterval(look);
    void finishUpdate();
  }, LOOK_MS);
}

/** Install what was downloaded. On Windows the installer runs in passive mode and ends the app. */
async function finishUpdate() {
  const u = pending;
  if (!u) return;
  set({ status: "ready", version: u.version });
  try {
    await invoke("prepare_for_update_exit").catch(() => {});
    await u.install();
    if (typeof navigator !== "undefined" && !/windows/i.test(navigator.userAgent)) {
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    }
  } catch (e: unknown) {
    set({ status: "error", phase: "install", message: plainReason(e) });
    // Getting ready to close stopped the downloads. The app stays open after all: carry on.
    void import("./downloads").then((d) => d.resumeInterruptedDownloads()).catch(() => {});
  }
}

export const dismissUpdate = () => {
  if (state.status === "available") dismissed = state.version;
  else if (state.status === "error") state = { status: "idle" };
  listeners.forEach((l) => l());
};
export const isDismissed = (v: string) => dismissed === v;

let started = false;
/** Check shortly after launch, then every six hours while the app stays open. */
export function startUpdateChecks() {
  if (started || !isTauri() || import.meta.env.DEV) return;
  started = true;
  setTimeout(() => checkForUpdates(true), 8000);
  setInterval(() => checkForUpdates(true), 6 * 3600_000);
}

export function useUpdate(): UpdateState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
  );
}
