import type { HomeItem, TitleRow } from "../lib/homeRows";

/** Where they are: a row, and in every row the title they were last on. */
export interface Place {
  row?: string;
  at: Record<string, { key: string; i: number; of?: string } | undefined>;
}

const same = (a: readonly HomeItem[], b: readonly HomeItem[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The rows change while someone reads them: suggestions arrive, and a title they just saved belongs
 * under My list now. The row they are on doesn't move for that. What was there stays where it was,
 * anything new joins at the end, and only a title they turned away themselves (`gone`) leaves.
 * `kept` is that row as it was, with what left, so Undo puts a title back in its old place. `order`
 * is the page's rows from top to bottom.
 */
export function holdRow<R extends TitleRow>(was: R, fresh: readonly R[], gone: ReadonlySet<string>, order: readonly string[]): { rows: R[]; kept: R } {
  const now = fresh.find((r) => r.id === was.id);
  // They asked this row for something else: nothing of the old one stays.
  const kept = now && now.of !== was.of ? now : was;
  const byKey = new Map(now?.items.map((it) => [it.media.key, it]));
  const all = kept.items.map((it) => byKey.get(it.media.key) ?? it);
  const had = new Set(all.map((it) => it.media.key));
  for (const it of now?.items ?? []) if (!had.has(it.media.key)) all.push(it);

  const row: R = { ...kept, title: now?.title ?? kept.title, pick: now?.pick ?? kept.pick, items: same(all, kept.items) ? kept.items : all };
  const shown = all.filter((it) => !gone.has(it.media.key));
  const rows = fresh.filter((r) => r.id !== kept.id);
  if (shown.length) {
    const before = rows.findIndex((r) => order.indexOf(r.id) > order.indexOf(kept.id));
    rows.splice(before < 0 ? rows.length : before, 0, { ...row, items: shown.length === row.items.length ? row.items : shown });
  }
  return { rows, kept: row };
}

/** The row and title a place points at. A title that has left gives way to the one that took its spot. */
export function find(rows: readonly TitleRow[], place: Place, order: readonly string[]): { r: number; at: number[] } {
  const at = rows.map((row) => {
    const was = place.at[row.id];
    if (!was || was.of !== row.of) return 0;
    const i = row.items.findIndex((it) => it.media.key === was.key);
    return i < 0 ? Math.min(was.i, row.items.length - 1) : i;
  });
  let r = rows.findIndex((row) => row.id === place.row);
  // The row they were on is empty now: the one after it, which took its place on screen.
  if (r < 0 && place.row) r = rows.findIndex((row) => order.indexOf(row.id) > order.indexOf(place.row!));
  return { r: r < 0 ? (place.row && rows.length ? rows.length - 1 : 0) : r, at };
}

/** One row per turn of the wheel, however far a trackpad glides on by itself afterwards. */
export class WheelSteps {
  private last = -Infinity;
  private lastSize = 0;
  private free = -Infinity;

  /** -1, 1, or 0 for a movement that belongs to the last step. */
  add(delta: number, now: number): -1 | 0 | 1 {
    const size = Math.abs(delta);
    const fresh = now - this.last > 160;
    const pushed = size > this.lastSize * 1.3 && size > 12;
    const notch = size >= 100;
    this.last = now;
    this.lastSize = size;
    if (now < this.free || size < 8 || !(fresh || pushed || notch)) return 0;
    this.free = now + 420;
    return delta > 0 ? 1 : -1;
  }
}
