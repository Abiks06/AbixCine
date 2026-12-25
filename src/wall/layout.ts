/**
 * Which title hangs where. The wall repeats in every direction, so it has no edge to run into. Every
 * second row sits half a tile to the right, like bricks, which gives each title six neighbours.
 */
export interface Grid {
  cols: number;
  /** Always even: the bricks have to fit where the wall repeats. */
  rows: number;
}

export const WALL_MAX = 240;
/** A tile is 1 wide and 9/16 high; with its gap it takes this much room. */
export const PX = 1.05;
export const PY = 0.5625 + 0.05;

const LEAST = { cols: 6, rows: 4 };
const MOST = { cols: 20, rows: 12 };
/** Smaller than this and the same few titles would be everywhere one looks. */
export const WALL_MIN = LEAST.cols * LEAST.rows;

/** The largest grid these titles can fill, close to the shape of a window. Null when they are too few. */
export function gridFor(titles: number): Grid | null {
  let best: Grid | null = null;
  let bestScore = -Infinity;
  for (let rows = LEAST.rows; rows <= MOST.rows; rows += 2) {
    const cols = Math.min(MOST.cols, Math.floor(Math.min(titles, WALL_MAX) / rows));
    if (cols < LEAST.cols) continue;
    const score = cols * rows * (1 - 0.12 * Math.abs(Math.log(cols / rows / (MOST.cols / MOST.rows))));
    if (score > bestScore) {
      bestScore = score;
      best = { cols, rows };
    }
  }
  return best;
}

const wrap = (v: number, n: number) => ((v % n) + n) % n;
/** The place in the grid's list of any cell of the endless wall. */
export const slotAt = ({ cols, rows }: Grid, col: number, row: number) => wrap(row, rows) * cols + wrap(col, cols);
/** How far to the right this row's bricks sit. */
export const shift = (row: number) => wrap(row, 2) * 0.5 * PX;
/** The middle of a cell, in tile widths. */
export const centre = (col: number, row: number): [number, number] => [(col + 0.5) * PX + shift(row), (row + 0.5) * PY];

/** From the first cell to this one, the short way round. */
function fromStart({ cols, rows }: Grid, slot: number) {
  const row = Math.floor(slot / cols);
  const x = (slot % cols) + (row % 2) * 0.5;
  return Math.hypot(Math.min(x, cols - x) * PX, Math.min(row, rows - row) * PY);
}

export function besides(grid: Grid, slot: number): number[] {
  const col = slot % grid.cols;
  const row = Math.floor(slot / grid.cols);
  const k = row % 2 ? 1 : -1;
  return [[col - 1, row], [col + 1, row], [col, row - 1], [col, row + 1], [col + k, row - 1], [col + k, row + 1]].map(([c, r]) => slotAt(grid, c, r));
}

/** How alike every two of these titles are, worked out once: arranging asks hundreds of thousands of times. */
export function likenessTable<T>(titles: readonly T[], like: (a: T, b: T) => number): Float32Array {
  const n = titles.length;
  const table = new Float32Array(n * n);
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) table[a * n + b] = table[b * n + a] = like(titles[a], titles[b]);
  return table;
}

const TRIES = 30_000;

/**
 * For every slot, the number of the title in it. `origin` hangs in the first, with the titles most
 * like it around it; then pairs trade places whenever that leaves neighbours more alike. The same
 * titles always give the same wall.
 */
export function arrange(grid: Grid, table: Float32Array, origin: number): Int16Array {
  const n = grid.cols * grid.rows;
  const near = Float32Array.from({ length: n }, (_, slot) => fromStart(grid, slot));
  const slots = Array.from({ length: n }, (_, i) => i).sort((a, b) => near[a] - near[b]);
  const titles = Array.from({ length: n }, (_, i) => i).sort((a, b) => (a === origin ? -1 : b === origin ? 1 : table[origin * n + b] - table[origin * n + a]));
  const order = new Int16Array(n);
  slots.forEach((slot, i) => (order[slot] = titles[i]));

  const pull = near.map((d) => 9 / (1 + d));
  const around = Array.from({ length: n }, (_, slot) => besides(grid, slot));
  const score = (slot: number, title: number) => {
    let sum = table[origin * n + title] * pull[slot];
    for (const b of around[slot]) if (order[b] !== title) sum += table[title * n + order[b]];
    return sum;
  };
  let seed = 7;
  const pick = () => 1 + (((seed = (seed * 48271) % 2147483647) / 2147483647) * (n - 1) | 0);
  for (let i = 0; i < TRIES; i++) {
    const a = pick();
    const b = pick();
    if (a === b) continue;
    const x = order[a];
    const y = order[b];
    const before = score(a, x) + score(b, y);
    order[a] = y;
    order[b] = x;
    if (score(a, y) + score(b, x) < before) {
      order[a] = x;
      order[b] = y;
    }
  }
  return order;
}
