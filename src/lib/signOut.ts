import { useSyncExternalStore } from "react";
import { signOut } from "./account";
import { toast } from "./toast";

/**
 * Every "Sign out" button comes through here. Signing out clears this PC, so it first makes sure
 * the account has the latest changes; when they can't be sent, SignOutDialog asks what to do.
 */
type Step = "idle" | "sending" | "unsent";
let step: Step = "idle";
const listeners = new Set<() => void>();
const set = (s: Step) => {
  step = s;
  listeners.forEach((l) => l());
};

/** Longer than this and the click needs an answer, or it looks ignored. */
const SAY_SO_MS = 700;

export async function requestSignOut() {
  if (step === "sending") return;
  const asking = step === "unsent";
  set("sending");
  const t = asking ? undefined : setTimeout(() => toast("Saving your last changes before signing out…"), SAY_SO_MS);
  const done = await signOut().catch(() => false);
  clearTimeout(t);
  set(done ? "idle" : "unsent");
}

export const cancelSignOut = () => set("idle");

export async function signOutAnyway() {
  set("idle");
  await signOut({ discard: true });
}

export function useSignOutStep(): Step {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => step,
  );
}
