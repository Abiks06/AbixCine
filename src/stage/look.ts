import { useSyncExternalStore } from "react";

/**
 * The switch for the new look while it is being built beside the old one. It is kept on this PC only:
 * settings follow the account to other devices, and an unfinished look shouldn't. A copy made for
 * trying it out (built with VITE_NEW_LOOK=1) starts with it on, until someone turns it off there.
 */
const KEY = "abx.newLook.v1";
const TRIAL = import.meta.env.VITE_NEW_LOOK === "1";
const listeners = new Set<() => void>();

function read() {
  try {
    const kept = localStorage.getItem(KEY);
    return kept === null ? TRIAL : kept === "1";
  } catch {
    return TRIAL;
  }
}
let on = read();

export const newLook = () => on;

export function setNewLook(next: boolean) {
  on = next;
  try {
    if (next === TRIAL) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next ? "1" : "0");
  } catch {
    /* it holds until the app closes */
  }
  listeners.forEach((fn) => fn());
}

/** Wording that differs between the looks, on a screen both share. The first goes with the old look. */
export const say = (was: string, is: string) => (on ? is : was);

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
/** The pages whose picture fills the window. What opens over one takes the picture's colours. */
export const isPicturePage = (path: string) => path === "/" || /^\/(movies|series|anime|search)$/.test(path) || path.startsWith("/title/");

/**
 * Says on <html> which look is on, so the styles also reach pop-ups drawn outside the app. Off while
 * something plays: the player keeps its own look.
 */
export function markLook(isNew: boolean, path: string) {
  const styled = isNew && !path.startsWith("/watch/");
  document.documentElement.classList.toggle("new-look", styled);
  document.documentElement.classList.toggle("over-picture", styled && isPicturePage(path));
}

export const useNewLook = () => useSyncExternalStore(subscribe, newLook);
