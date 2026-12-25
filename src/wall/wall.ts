import { hueOf, sized } from "../components/Art";
import { measureLikeness } from "../lib/likeness";
import type { Media } from "../lib/types";
import { calm } from "../stage/calm";
import type { Loan } from "../stage/painter";
import { openTile } from "../stage/pictures";
import type { Guest, Moment, Pose } from "../stage/stage";
import type { TileOrder } from "../stage/tile";
import { Camera, type Cell } from "./camera";
import { arrange, type Grid, gridFor, likenessTable, slotAt } from "./layout";
import { Sheet } from "./sheet";

/** Pictures being opened at once. */
const AT_ONCE = 6;
/** Of every frame, at most this much goes into hanging pictures. */
const PASTE_MS = 3;
/** Frames over which a title's own lettering takes the place of its plain name. */
const LAY = 9;

const NOTHING = 0;
const COMING = 1;
const THERE = 2;

const pictures = (m: Media): string[] => {
  const all = [m.backdrop && sized(m.backdrop, "w300"), m.poster && sized(m.poster, "w342")];
  return [...new Set(all.filter((s): s is string => Boolean(s)))];
};

/**
 * Every title on one endless wall, the most alike closest together. It keeps its titles, their places
 * and where they are looking for as long as the app runs; what it holds on the graphics card comes
 * and goes with the stage it is a guest of.
 */
export class Wall implements Guest {
  readonly grid: Grid;
  readonly cam: Camera;
  /** The title in hand changed. */
  onChoose: (m: Media) => void = () => {};
  /** There is something to draw, though nobody touched anything. */
  onWake: () => void = () => {};

  readonly titles: Media[];
  private likeness: Float32Array;
  private order: Int16Array;
  /** The title most of the others were placed around. */
  private origin = 0;

  private sheet: Sheet | null = null;
  private stage: Uint8Array;
  private readonly shown: Float32Array;
  private readonly letters: (string | undefined)[];
  private readonly wanted = new Set<number>();
  private ready: { title: number; image: ImageBitmap; again: boolean }[] = [];
  private laying: { title: number; left: number } | null = null;
  private flying = 0;
  /** Goes up whenever pictures on their way would arrive somewhere that is gone. */
  private era = 0;
  private dirty = true;
  private awake = false;

  /** Null when there are too few titles to make a wall of. */
  static of(titles: readonly Media[], origin: Media): Wall | null {
    const all = titles.some((m) => m.key === origin.key) ? [...titles] : [origin, ...titles];
    const grid = gridFor(all.length);
    if (!grid) return null;
    const n = grid.cols * grid.rows;
    const kept = all.slice(0, n);
    if (!kept.some((m) => m.key === origin.key)) kept[n - 1] = origin;
    return new Wall(kept, grid, origin);
  }

  private constructor(titles: Media[], grid: Grid, origin: Media) {
    this.titles = titles;
    this.grid = grid;
    this.likeness = likenessTable(titles, measureLikeness(titles));
    this.origin = this.indexOf(origin.key);
    this.order = arrange(grid, this.likeness, this.origin);
    this.cam = new Camera(grid, calm, (cell) => this.onChoose(this.at(cell)));
    this.stage = new Uint8Array(titles.length);
    this.shown = new Float32Array(titles.length);
    this.letters = titles.map((m) => m.logo);
  }

  get size() {
    return this.titles.length;
  }
  indexOf = (key: string) => this.titles.findIndex((m) => m.key === key);
  at = (cell: Cell): Media => this.titles[this.order[slotAt(this.grid, ...cell)]];
  /** The nearest place this title hangs. */
  cellOf = (key: string): Cell => this.cam.closest(this.order.indexOf(this.indexOf(key)));

  /** Puts this title in the middle of the ones most like it. */
  around(m: Media) {
    this.origin = this.bring(m);
    this.order = arrange(this.grid, this.likeness, this.origin);
    this.dirty = true;
  }

  /** Makes sure this title hangs somewhere, in place of the one furthest from where they are. */
  bring(m: Media): number {
    const known = this.indexOf(m.key);
    if (known >= 0) return known;
    const slot = slotAt(this.grid, this.cam.sel[0] + (this.grid.cols >> 1), this.cam.sel[1] + (this.grid.rows >> 1));
    const i = this.order[slot];
    this.titles[i] = m;
    this.likeness = likenessTable(this.titles, measureLikeness(this.titles));
    this.stage[i] = NOTHING;
    this.shown[i] = 0;
    this.letters[i] = m.logo;
    this.wanted.delete(i);
    this.ready = this.ready.filter((r) => r.title !== i || r.image.close());
    if (this.laying?.title === i) this.laying = null;
    this.dirty = true;
    this.fetch();
    return i;
  }

  /** A title's own lettering turned up: it replaces the plain name, once there is time. */
  letter(key: string, logo: string) {
    const i = this.indexOf(key);
    if (i < 0 || this.letters[i] === logo) return;
    this.letters[i] = logo;
    if (this.stage[i] === NOTHING) return; // its picture hasn't been drawn yet: it comes with it
    this.wanted.add(i);
    this.fetch();
  }
  hasLetters = (key: string) => this.letters[this.indexOf(key)] !== undefined;

  /* --------------------------------------------------- on the graphics card */

  attach(loan: Loan): boolean {
    this.detach();
    this.sheet = Sheet.make(loan, this.grid);
    this.awake = this.sheet !== null;
    this.dirty = true;
    this.fetch();
    return this.awake;
  }

  /** The graphics card's side of it is gone, or is to go. What hangs where stays. */
  detach(alive = false) {
    if (alive) this.sheet?.dispose();
    this.sheet = null;
    this.awake = false;
    this.era++;
    this.flying = 0;
    this.stage.fill(NOTHING);
    this.shown.fill(0);
    this.wanted.clear();
    this.laying = null;
    this.ready.forEach((r) => r.image.close());
    this.ready = [];
  }

  private fetch() {
    while (this.awake && this.flying < AT_ONCE) {
      const title = this.next();
      if (title < 0) return;
      const again = this.stage[title] !== NOTHING;
      this.wanted.delete(title);
      this.stage[title] ||= COMING;
      this.flying++;
      const { era } = this;
      const m = this.titles[title];
      const order: TileOrder = { sources: pictures(m), logo: this.letters[title] && sized(this.letters[title], "w300"), name: m.title, hue: hueOf(m) };
      openTile(order).then(
        (image) => {
          if (era !== this.era || this.titles[title] !== m) return image.close();
          this.ready.push({ title, image, again });
          this.onWake();
        },
        () => {},
      ).finally(() => {
        if (era !== this.era) return;
        this.flying--;
        this.fetch();
      });
    }
  }

  /** What to open next: tiles without a picture first, nearest to where they are looking. */
  private next(): number {
    let best = -1;
    let least = Infinity;
    const { cols, rows } = this.grid;
    const [c0, r0] = this.cam.sel;
    this.order.forEach((title, slot) => {
      const waits = this.stage[title] === NOTHING ? 0 : this.wanted.has(title) ? 1e3 : -1;
      if (waits < 0) return;
      const dc = Math.abs((slot % cols) - (((c0 % cols) + cols) % cols));
      const dr = Math.abs(Math.floor(slot / cols) - (((r0 % rows) + rows) % rows));
      const d = waits + Math.hypot(Math.min(dc, cols - dc), Math.min(dr, rows - dr) * 0.6);
      if (d < least) {
        least = d;
        best = title;
      }
    });
    return best;
  }

  /** Hangs what has arrived, within the time a frame can spare. True while there is more to do. */
  private paste(dt: number): boolean {
    const { sheet } = this;
    if (!sheet) return false;
    if (this.laying) {
      const { title, left } = this.laying;
      sheet.lay(title, 1 / left);
      this.laying = left > 1 ? { title, left: left - 1 } : null;
    }
    const began = performance.now();
    while (this.ready.length && performance.now() - began < PASTE_MS) {
      const i = this.ready.findIndex((r) => !r.again);
      const next = this.ready[Math.max(0, i)];
      if (next.again && (this.laying || this.cam.arrival)) break;
      this.ready.splice(Math.max(0, i), 1);
      if (next.again && this.shown[next.title] >= 1) {
        sheet.pick(next.image);
        this.laying = { title: next.title, left: calm() ? 1 : LAY };
      } else {
        sheet.put(next.title, next.image);
        this.stage[next.title] = THERE;
      }
      next.image.close();
    }
    let fading = false;
    this.stage.forEach((s, title) => {
      if (s !== THERE || this.shown[title] >= 1) return;
      this.shown[title] = Math.min(1, this.shown[title] + dt * 3.2);
      fading = this.dirty = true;
    });
    if (this.dirty) sheet.hang(this.order, this.shown);
    this.dirty = false;
    return fading || this.laying !== null || this.ready.length > 0;
  }

  /* ----------------------------------------------------- as the stage's guest */

  get arrival() {
    return this.cam.arrival;
  }

  step(dt: number, now: number, view: [number, number], fit: Pose): boolean {
    this.cam.size(...view);
    const hanging = this.paste(dt);
    return this.cam.step(dt, now, fit) || hanging;
  }

  draw(target: WebGLFramebuffer, m: Moment) {
    // Close to filling the window, the full-size picture takes over from the small one.
    const t = Math.max(0, Math.min(1, (0.8 - this.cam.open) / 0.45));
    this.sheet?.draw(target, this.cam, { ...m, focus: this.cam.sel, hires: m.sharp * t * t * (3 - 2 * t) });
  }
}
