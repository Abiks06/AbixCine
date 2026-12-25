import { HOME_ROWS, type HomeItem, type HomeRow, type HomeRowId } from "../lib/homeRows";

/** Where they are: a row, and in every row the title they were last on. */
export interface Place {
  row?: HomeRowId;
  at: Partial<Record<HomeRowId, { key: string; i: number }>>;
}

const order = (id: HomeRowId) => HOME_ROWS.indexOf(id);
const same = (a: readonly HomeItem[], b: readonly HomeItem[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The rows change while someone reads them: suggestions arrive, and a title they just saved belongs
 * under My list now. The row they are on doesn't move for that. What was there stays where it was,
 * anything new joins at the end, and only a title they turned away themselves (`gone`) leaves.
 * `kept` is that row as it was, with what left, so Undo puts a title back in its old place.
 */
export function holdRow(kept: HomeRow, fresh: readonly HomeRow[], gone: ReadonlySet<string>): { rows: HomeRow[]; kept: HomeRow } {
  const now = fresh.find((r) => r.id === kept.id);
  const byKey = new Map(now?.items.map((it) => [it.media.key, it]));
  const all = kept.items.map((it) => byKey.get(it.media.key) ?? it);
  const had = new Set(all.map((it) => it.media.key));
  for (const it of now?.items ?? []) if (!had.has(it.media.key)) all.push(it);

  const row: HomeRow = { ...kept, title: now?.title ?? kept.title, items: same(all, kept.items) ? kept.items : all };
  const shown = all.filter((it) => !gone.has(it.media.key));
  const rows = fresh.filter((r) => r.id !== kept.id);
  if (shown.length) {
    const before = rows.findIndex((r) => order(r.id) > order(kept.id));
    rows.splice(before < 0 ? rows.length : before, 0, { ...row, items: shown.length === row.items.length ? row.items : shown });
  }
  return { rows, kept: row };
}

/** The row and title a place points at. A title that has left gives way to the one that took its spot. */
export function find(rows: readonly HomeRow[], place: Place): { r: number; at: number[] } {
  const at = rows.map((row) => {
    const was = place.at[row.id];
    if (!was) return 0;
    const i = row.items.findIndex((it) => it.media.key === was.key);
    return i < 0 ? Math.min(was.i, row.items.length - 1) : i;
  });
  let r = rows.findIndex((row) => row.id === place.row);
  // The row they were on is empty now: the one after it, which took its place on screen.
  if (r < 0 && place.row) r = rows.findIndex((row) => order(row.id) > order(place.row!));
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
