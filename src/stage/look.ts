import { useSyncExternalStore } from "react";

/**
 * The switch for the new look while it is being built beside the old one. It is kept on this PC only:
 * settings follow the account to other devices, and an unfinished look shouldn't.
 */
const KEY = "abx.newLook.v1";
const listeners = new Set<() => void>();

function read() {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}
let on = read();

export const newLook = () => on;

export function setNewLook(next: boolean) {
  on = next;
  try {
    if (next) localStorage.setItem(KEY, "1");
    else localStorage.removeItem(KEY);
  } catch {
    /* it holds until the app closes */
  }
  listeners.forEach((fn) => fn());
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
export const useNewLook = () => useSyncExternalStore(subscribe, newLook);
