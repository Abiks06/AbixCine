import type { Pose } from "../stage/stage";
import { centre, type Grid, PX, PY, shift } from "./layout";

export type Cell = readonly [col: number, row: number];

const OUT_MS = 1000;
const IN_MS = 780;
/** Tiles a second. */
const FASTEST = 9;
const ZOOM = { least: 0.6, most: 2.4 } as const;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const same = (a: Cell, b: Cell) => a[0] === b[0] && a[1] === b[1];
/** Towards a value at a speed that doesn't depend on how often frames come. */
const near = (dt: number, speed: number) => 1 - Math.exp(-dt * speed);

/** The cell a picture fills the window with, as a camera. */
function filling([col, row]: Cell, p: Pose): Pose {
  const [x, y] = centre(col, row);
  return { x: x - 0.5 + p.x, y: y + (p.y - 0.5) * 0.5625, s: p.s };
}

/** Between two zooms the camera travels so that one point of the wall stays still on screen. */
function travel(a: Pose, b: Pose, t: number): Pose {
  const s = a.s * (b.s / a.s) ** t;
  const zooming = Math.abs(1 / a.s - 1 / b.s) > 1e-6;
  const k = zooming ? (1 / s - 1 / b.s) / (1 / a.s - 1 / b.s) : 1 - t;
  return { s, x: b.x + (a.x - b.x) * k, y: b.y + (a.y - b.y) * k };
}

/**
 * Moving over the wall: dragged, thrown, scrolled, zoomed, or walked from title to title. Everything
 * starts from where the camera is right now, so anything can be taken over half way. Positions are in
 * tile widths; `s` is how many window pixels wide a tile is drawn.
 */
export class Camera {
  x = 0;
  y = 0;
  s = 300;
  /** The title in hand and the one before it, each with how strongly it is marked. */
  sel: Cell = [0, 0];
  old: Cell = [0, 0];
  selA = 0;
  oldA = 0;
  /** 0 where one picture fills the window, 1 at the usual distance. */
  open = 1;
  bend = 0;
  w = 1;
  h = 1;

  private base = 300;
  private want = 300;
  private full = 1000;
  private vx = 0;
  private vy = 0;
  private move: { from: Pose; to: Pose | Cell; began: number; ms: number; t: number; curl: number } | null = null;
  private aim: [number, number] | null = null;
  private held = false;
  private hand: [number, number] | null = null;
  /** Going straight up and down keeps to this column, though every second row sits half a tile over. */
  private lane: number | null = null;

  constructor(readonly grid: Grid, private readonly calm: () => boolean, private readonly onChoose: (cell: Cell) => void = () => {}) {}

  size(w: number, h: number) {
    if (w === this.w && h === this.h) return;
    this.w = w;
    this.h = h;
    this.base = clamp(w * 0.2, 168, 300);
    this.want = this.base;
  }

  /* -------------------------------------------------------------- journeys */

  /** From this title filling the window to the wall around it. */
  out(cell: Cell, from: Pose, now: number) {
    const [x, y] = centre(...cell);
    this.sel = this.old = cell;
    this.selA = 1;
    this.oldA = 0;
    this.bend = 0;
    this.full = from.s;
    this.still();
    this.hand = null;
    this.want = this.base;
    if (this.calm()) Object.assign(this, { x, y, s: this.base, move: null, open: 1 });
    else {
      Object.assign(this, filling(cell, from));
      this.move = { from: this.pose(), to: { x, y, s: this.base }, began: now, ms: OUT_MS, t: 0, curl: 0 };
    }
  }

  /** Into a title until it fills the window. */
  into(cell: Cell, now: number) {
    this.still();
    this.hand = null;
    this.choose(cell);
    this.move = { from: this.pose(), to: cell, began: now, ms: this.calm() ? 1 : IN_MS, t: 0, curl: this.curl() };
  }

  /** Changed their mind on the way in: back out from here. */
  turnBack(now: number) {
    if (!this.entering) return;
    const [x, y] = centre(...this.sel);
    this.move = { from: this.pose(), to: { x, y, s: this.base }, began: now, ms: OUT_MS * 0.7, t: 0, curl: this.curl() };
  }

  get entering() {
    return this.move !== null && Array.isArray(this.move.to);
  }
  /** How far into a title the camera is, 0–1. */
  get arrival() {
    return this.entering ? this.move!.t : 0;
  }
  /** How much further the wall is bent than it is at rest: speed does that. */
  private curl = () => (this.calm() ? 0 : this.bend - 0.13 * this.open);
  private pose = (): Pose => ({ x: this.x, y: this.y, s: this.s });
  private still() {
    this.vx = this.vy = 0;
    this.aim = null;
  }
  /** Their hand is on it: a journey out ends where it is. */
  private take() {
    this.aim = null;
    if (this.move && !this.entering) {
      this.move = null;
      this.want = this.base;
    }
  }

  /* ----------------------------------------------------------------- hands */

  /** Where the mouse is, or null when something else chooses. */
  point(at: [number, number] | null) {
    this.hand = at;
    if (at) this.lane = null;
  }
  hold(on: boolean) {
    this.held = on;
    if (!on || this.entering) return;
    this.vx = this.vy = 0;
    this.take();
  }
  drag(dx: number, dy: number) {
    if (this.entering) return;
    this.x -= dx / this.s;
    this.y -= dy / this.s;
    this.lane = null;
  }
  /** Let go while moving, at this many pixels a second. */
  fling(vx: number, vy: number) {
    if (this.calm() || this.entering) return;
    const v = Math.hypot(vx, vy) / this.s;
    const k = -Math.min(1, FASTEST / (v || 1)) / this.s;
    this.vx = vx * k;
    this.vy = vy * k;
  }
  /** A turn of the wheel: as far as a page would scroll, and eased. */
  nudge(dx: number, dy: number) {
    if (this.entering) return;
    this.take();
    this.lane = null;
    this.vx = clamp(this.vx + (dx * 3) / this.s, -FASTEST, FASTEST);
    this.vy = clamp(this.vy + (dy * 3) / this.s, -FASTEST, FASTEST);
  }
  /** Closer or further, around a point of the window. True when they went as close as it gets. */
  zoom(k: number, mx = this.w / 2, my = this.h / 2): boolean {
    if (this.move) return false;
    const s = clamp(this.want * k, this.base * ZOOM.least, this.base * ZOOM.most);
    this.x += (mx - this.w / 2) * (1 / this.s - 1 / s);
    this.y += (my - this.h / 2) * (1 / this.s - 1 / s);
    this.s = this.want = s;
    this.aim = null;
    return k > 1 && s >= this.base * ZOOM.most;
  }
  /** To the title beside, above or below. */
  go(dc: number, dr: number) {
    if (this.entering) return;
    const [col, row] = this.sel;
    this.hand = null;
    this.vx = this.vy = 0;
    if (dc || this.lane === null) this.lane = centre(col + dc, row)[0];
    const cell: Cell = dr ? [Math.round((this.lane - shift(row + dr)) / PX - 0.5), row + dr] : [col + dc, row];
    this.choose(cell);
    this.take();
    this.aim = centre(...cell);
  }

  choose(cell: Cell) {
    if (same(cell, this.sel)) return;
    this.old = this.sel;
    this.oldA = this.selA;
    this.sel = cell;
    this.selA = 0;
    this.onChoose(cell);
  }

  /** The cell under a point of the window, through the wall's curve. */
  under(mx: number, my: number): Cell {
    const nx = mx / this.w - 0.5;
    const ny = my / this.h - 0.5;
    const shape = this.w / this.h;
    const far = ((nx * nx * shape * shape + ny * ny) * 4) / (shape * shape + 1);
    const k = (1 + this.bend * far) / this.s;
    const row = Math.floor((this.y + ny * this.h * k) / PY);
    return [Math.floor((this.x + nx * this.w * k - shift(row)) / PX), row];
  }
  /** The nearest place this slot's title hangs. */
  closest(slot: number): Cell {
    const { cols, rows } = this.grid;
    const col = slot % cols;
    const row = Math.floor(slot / cols);
    const r = row + rows * Math.round((this.y / PY - 0.5 - row) / rows);
    return [col + cols * Math.round(((this.x - shift(r)) / PX - 0.5 - col) / cols), r];
  }
  /** Every cell on screen, the ones nearest the middle first. */
  inView(): Cell[] {
    const out: { cell: Cell; d: number }[] = [];
    const reachX = (this.w / this.s / 2) * (1 + this.bend) + 0.5;
    const reachY = (this.h / this.s / 2) * (1 + this.bend) + 0.28;
    for (let r = Math.floor((this.y - reachY) / PY); r <= (this.y + reachY) / PY; r++) {
      for (let c = Math.floor((this.x - reachX - shift(r)) / PX); c <= (this.x + reachX - shift(r)) / PX; c++) {
        const [x, y] = centre(c, r);
        if (Math.abs(x - this.x) > reachX || Math.abs(y - this.y) > reachY) continue;
        out.push({ cell: [c, r], d: Math.hypot(x - this.x, y - this.y) });
      }
    }
    return out.sort((a, b) => a.d - b.d).map((x) => x.cell);
  }

  /* ----------------------------------------------------------------- time */

  /** One frame on. `fit` is where the picture being flown into will sit. True while anything moves. */
  step(dt: number, now: number, fit: Pose): boolean {
    let curl = 0;
    if (this.move) {
      const { from, to, began, ms } = this.move;
      const t = clamp((now - began) / ms, 0, 1);
      const u = t ** 0.82;
      const eased = u < 0.5 ? 4 * u ** 3 : 1 - (2 - 2 * u) ** 3 / 2;
      this.move.t = t;
      curl = this.move.curl * (1 - t) ** 2;
      if (this.entering) {
        this.full = fit.s;
        // Without movement the wall stays where it is, and the picture fades in over it.
        if (!this.calm()) Object.assign(this, travel(from, filling(to as Cell, fit), eased));
      } else {
        Object.assign(this, travel(from, to as Pose, eased));
        if (t >= 1) this.move = null;
      }
    } else {
      if (this.aim) {
        const k = near(dt, 9);
        this.x += (this.aim[0] - this.x) * k;
        this.y += (this.aim[1] - this.y) * k;
        if (Math.hypot(this.aim[0] - this.x, this.aim[1] - this.y) < 0.002) this.aim = null;
      } else if (!this.held) {
        this.x += this.vx * dt;
        this.y += this.vy * dt;
        const k = Math.exp(-dt * 3);
        this.vx *= k;
        this.vy *= k;
        if (Math.hypot(this.vx, this.vy) < 0.01) this.vx = this.vy = 0;
      }
      // Moving fast, it steps back a little to show more of what goes by.
      const rush = this.calm() ? 0 : Math.min(0.2, Math.hypot(this.vx, this.vy) * 0.03);
      const to = this.want * (1 - rush);
      this.s = Math.abs(to - this.s) < 0.05 ? to : this.s + (to - this.s) * near(dt, 7);
      if (this.hand && !this.aim) this.choose(this.under(...this.hand));
    }
    this.open = this.calm() ? 1 : clamp(Math.log(this.full / this.s) / Math.log(this.full / this.base), 0, 1);
    const curve = (this.calm() ? 0 : 0.13 + Math.min(0.12, Math.hypot(this.vx, this.vy) * 0.02)) * this.open + curl;
    this.bend = this.move || Math.abs(curve - this.bend) < 0.0005 ? curve : this.bend + (curve - this.bend) * near(dt, 6);
    this.selA = this.selA > 0.995 ? 1 : this.selA + (1 - this.selA) * near(dt, 14);
    this.oldA = this.oldA < 0.005 ? 0 : this.oldA * Math.exp(-dt * 10);

    return Boolean(this.move || this.aim || this.held || this.vx || this.vy || this.selA < 1 || this.oldA || this.s !== this.want || this.bend !== curve);
  }
}
