/**
 * The curtain of AbixCine's mark: one side of it, on a field 100 by 100, the other side being its mirror
 * image. Each fold is everything left of its edge, and the edges are laid over each other, the one at the
 * opening first. An edge runs from the rail down past the floor, so that it bends without a corner while
 * the curtain opens.
 */
type Edge = readonly [x: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number];
const OPEN: readonly Edge[] = [
  [50.3, 50, 40, 42, 74, 9, 101],
  [38, 37.4, 44.1, 23.5, 74.5, -15.5, 101],
  [26, 25.2, 49.9, 2.8, 76.5, -47.7, 101],
  [13.5, 12.5, 37, -6.5, 59, -39.5, 73],
];
export const FOLDS = OPEN.length;

/** Where the edge of a fold is: hanging straight at 0, drawn aside as in the mark at 1. */
export function edgeAt(fold: number, open: number): Edge {
  const drawn = OPEN[fold];
  const x = drawn[0];
  const closed: Edge = [x, x, 34, x, 68, x, 101];
  // The side is pulled by the edge at the opening, and the others follow.
  const t = Math.max(0, Math.min(1, open * 1.2 - fold * 0.06));
  if (t === 1) return drawn;
  return drawn.map((v, i) => closed[i] + (v - closed[i]) * t) as unknown as Edge;
}

/** A fold of the mark, for an SVG path. */
export function foldPath(fold: number): string {
  const [x, x1, y1, x2, y2, x3, y3] = edgeAt(fold, 1);
  return `M-99 -1H${x}C${x1} ${y1} ${x2} ${y2} ${x3} ${y3}V102H-99Z`;
}
