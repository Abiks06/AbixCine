import type { HomeItem, TitleRow } from "../lib/homeRows";

/** Where they are: a row, and in every row the title they were last on. */
export interface Place {
  row?: string;
  at: Record<string, { key: string; i: number; of?: string } | undefined>;
}

const same = (a: readonly HomeItem[], b: readonly HomeItem[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The rows change while someone reads them: suggestions arrive, and a title they just saved belongs
 * under My List now. The row they are on doesn't move for that. What was there stays where it was,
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

/**
 * The rows without the suggestions another row on screen is holding on to (`held`), so that no title
 * is in two of them. What they put somewhere themselves stays there.
 */
export function onlyOnce<R extends TitleRow>(rows: readonly R[], held: readonly TitleRow[], offered: ReadonlySet<string>): R[] {
  const where = new Map<string, string[]>();
  for (const h of held) for (const it of h.items) where.set(it.media.key, [...(where.get(it.media.key) ?? []), h.id]);
  return rows.flatMap((row) => {
    if (!where.size || !offered.has(row.id)) return row;
    const items = row.items.filter((it) => {
      const on = where.get(it.media.key);
      return !on || on.includes(row.id) || it.entry || it.play;
    });
    return items.length === row.items.length ? row : items.length ? { ...row, items } : [];
  });
}

/**
 * A row that arrives late joins under the ones on screen (`inSight`), never between them: whoever goes
 * down finds it next. The others keep the order they had (`had`), and one that went away its place in it,
 * for when Undo brings it back.
 */
export function joinBelow(rows: readonly TitleRow[], had: readonly string[], inSight: readonly string[]): string[] {
  const ids = [...had];
  rows.forEach((row, i) => {
    if (ids.includes(row.id)) return;
    const above = [rows[i - 1]?.id, ...inSight].map((id) => ids.indexOf(id));
    ids.splice(Math.max(...above) + 1, 0, row.id);
  });
  return ids;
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

/**
 * What can be shown while the rest is on its way: the titles they started, which are kept on this PC.
 * Everything else waits, since a better title could still take its place.
 */
export function earlyRows<R extends TitleRow>(rows: readonly R[]): R[] {
  return rows.flatMap((r) => {
    const items = r.id === "next" ? r.items.filter((it) => it.entry || it.play) : [];
    return items.length ? [{ ...r, items }] : [];
  });
}

/**
 * Whether a mouse that left `from` and is now at `to` is on its way to `box`: carried on in a line,
 * it gets there. Hands curve, so near is enough.
 */
export function headedFor(from: readonly [number, number], to: readonly [number, number], box: Pick<DOMRect, "left" | "top" | "right" | "bottom">, slack = 56): boolean {
  const d = [to[0] - from[0], to[1] - from[1]];
  if (Math.hypot(d[0], d[1]) < 12) return false;
  const min = [box.left - slack, box.top - slack];
  const max = [box.right + slack, box.bottom + slack];
  let near = 0;
  let far = Infinity;
  for (const k of [0, 1]) {
    if (Math.abs(d[k]) < 1e-6) {
      if (from[k] < min[k] || from[k] > max[k]) return false;
      continue;
    }
    const a = (min[k] - from[k]) / d[k];
    const b = (max[k] - from[k]) / d[k];
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
  }
  return near <= far;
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
