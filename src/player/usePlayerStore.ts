import { useSyncExternalStore } from "react";
import type { Store } from "./store";

/** The whole snapshot of a store. Renders again on every change of it, so use it for stores that change rarely. */
export function usePlayerStore<T extends object>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get);
}
