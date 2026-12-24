import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSkipBadge, createToaster } from "./feedback";
import { createStore } from "./store";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("store", () => {
  it("tells readers only about real changes, and keeps the same snapshot otherwise", () => {
    const s = createStore({ a: 1, b: 2 });
    const heard = vi.fn();
    const off = s.subscribe(heard);
    const before = s.get();
    s.set({ a: 1 });
    expect(heard).not.toHaveBeenCalled();
    expect(s.get()).toBe(before);
    s.set({ a: 3 });
    expect(heard).toHaveBeenCalledTimes(1);
    expect(s.get()).toEqual({ a: 3, b: 2 });
    off();
    s.set({ a: 4 });
    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe("messages", () => {
  it("swaps the text in place while one is up, then plays its exit and goes", () => {
    const t = createToaster();
    t.show("Volume 50%");
    const { id } = t.store.get().toast!;
    vi.advanceTimersByTime(2000);
    t.show("Volume 55%");
    expect(t.store.get().toast).toMatchObject({ id, msg: "Volume 55%", out: false });
    vi.advanceTimersByTime(2400);
    expect(t.store.get().toast).toMatchObject({ id, out: true });
    // One that arrives during the exit enters as a new message, and isn't cut short by the old one.
    t.show("Muted");
    expect(t.store.get().toast!.id).not.toBe(id);
    vi.advanceTimersByTime(2000);
    expect(t.store.get().toast).toMatchObject({ msg: "Muted", out: false });
    vi.advanceTimersByTime(1000);
    expect(t.store.get().toast).toBeNull();
  });

  it("adds up seeks the same way, and starts over the other way", () => {
    const b = createSkipBadge();
    b.add(10);
    b.add(10);
    expect(b.store.get().badge).toMatchObject({ total: 20, again: true });
    b.add(-10);
    expect(b.store.get().badge).toMatchObject({ total: -10, again: false });
    vi.advanceTimersByTime(800);
    expect(b.store.get().badge).toBeNull();
  });
});
