import { createStore, type Store } from "./store";

/** A continuous setting (volume, speed) shows its level as a bar; `mark` notches a reference point. */
export interface Meter {
  v: number;
  mark?: number;
}
export type Notify = (msg: string, meter?: Meter) => void;

export interface Toast {
  msg: string;
  id: number;
  /** Playing its exit, before it goes. */
  out: boolean;
  meter?: Meter;
}

const TOAST_MS = 2400;
const TOAST_EXIT_MS = 220;

/**
 * One toast at a time. A new message while one is up swaps the text in place (keeping its id, so it
 * doesn't re-enter on every wheel notch). Outside React, so a toast never re-renders the player.
 */
export function createToaster(): { store: Store<{ toast: Toast | null }>; show: Notify; dispose: () => void } {
  const store = createStore<{ toast: Toast | null }>({ toast: null });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastId = 0;
  return {
    store,
    show(msg, meter) {
      const prev = store.get().toast;
      if (!prev || prev.out) lastId += 1;
      store.set({ toast: { msg, meter, id: lastId, out: false } });
      clearTimeout(timer);
      timer = setTimeout(() => {
        const now = store.get().toast;
        if (now) store.set({ toast: { ...now, out: true } });
        timer = setTimeout(() => store.set({ toast: null }), TOAST_EXIT_MS);
      }, TOAST_MS);
    },
    dispose: () => clearTimeout(timer),
  };
}

export interface SkipBadge {
  total: number;
  n: number;
  /** This press added to a running seek (+10s, then +20s): the disc pops again instead of entering again. */
  again: boolean;
}

/** The ±seconds badge on the side you skipped towards; repeated presses add up. */
export function createSkipBadge(): { store: Store<{ badge: SkipBadge | null }>; add: (d: number) => void; dispose: () => void } {
  const store = createStore<{ badge: SkipBadge | null }>({ badge: null });
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    store,
    add(d) {
      const b = store.get().badge;
      const again = !!b && Math.sign(b.total) === Math.sign(d);
      store.set({ badge: { total: again ? b!.total + d : d, n: (b?.n ?? 0) + 1, again } });
      clearTimeout(timer);
      timer = setTimeout(() => store.set({ badge: null }), 750);
    },
    dispose: () => clearTimeout(timer),
  };
}
