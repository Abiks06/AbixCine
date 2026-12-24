/** A value outside React that components read as a snapshot (useSyncExternalStore) and plain code changes. */
export interface Store<T extends object> {
  get: () => T;
  /** Changes the given fields. Nobody is told when nothing really changed. */
  set: (patch: Partial<T>) => void;
  subscribe: (cb: () => void) => () => void;
}

export function createStore<T extends object>(initial: T): Store<T> {
  let state = initial;
  const subs = new Set<() => void>();
  return {
    get: () => state,
    set(patch) {
      const keys = Object.keys(patch) as (keyof T)[];
      if (keys.every((k) => Object.is(state[k], patch[k]))) return;
      state = { ...state, ...patch };
      for (const f of [...subs]) f();
    },
    subscribe(cb) {
      subs.add(cb);
      return () => {
        subs.delete(cb);
      };
    },
  };
}
