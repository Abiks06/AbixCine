import { calm } from "./calm";
import { COLUMN, frameFor, type Frame } from "./framing";
import { Pace } from "./pace";
import { Painter, type Loan } from "./painter";
import { openPicture, PictureShelf, sharperFor, stopOpening, type Picture } from "./pictures";

export interface Shot {
  /** The title this belongs to: the same one twice changes nothing. */
  key: string;
  /** Pictures to try, best first. Asked for when the shot comes up. */
  sources: () => Promise<string[]>;
  /** Drawn when none of them can be had. */
  blank: () => Promise<Picture>;
}

export interface Entrance {
  /** Where the light starts, 0–1 across and down the window: usually the chosen card. */
  from?: [number, number];
  /** The way the row moved. */
  way?: -1 | 0 | 1;
}

export type StageMode = "gl" | "still";

/** The picture as one 16:9 tile: which point of it is mid-window, 0–1, and how many pixels wide it is. */
export interface Pose {
  x: number;
  y: number;
  s: number;
}

export interface Moment {
  /** How much of a guest shows over what was there before it: 1 unless it is still coming in. */
  over: number;
  /** How much of the full-size picture there is to show, and the part of it that makes 16:9. */
  sharp: number;
  crop: [number, number];
  shade: [number, number, number];
  ring: [number, number, number];
}

/**
 * Something else drawn in the picture's place on the same graphics card: the wall of titles
 * (src/wall). It comes in out of the picture and leaves by flying into one.
 */
export interface Guest {
  /** The graphics card is there to draw with, for the first time or again. False when it can't be used. */
  attach(loan: Loan): boolean;
  /** Everything made with it is gone, or with `alive` is to be given back now. */
  detach(alive?: boolean): void;
  /** One frame on; `fit` is where the picture it flies into will sit. True while anything moves. */
  step(dt: number, now: number, view: [number, number], fit: Pose): boolean;
  draw(target: WebGLFramebuffer, m: Moment): void;
  /** 0–1: how far into a picture it is. */
  readonly arrival: number;
}

/** A guest on its way into a title. */
interface Leaving {
  key: string;
  picture: Picture | null;
  hung: boolean;
  /** Its words can come back; it fills the window; the guest has left. */
  near?: () => void;
  landed?: () => void;
  gone?: () => void;
}

const LIGHT_MS = 900;
const SOFT_MS = 260;
/** Resting on a title this long fetches its full-size picture. */
const REST_MS = 450;
/** The slow drift towards the picture stops here, and with it all drawing. */
const DRIFT_MS = 15_000;
const MAX_WIDTH = 2560;
/** A graphics driver that keeps resetting is left alone. */
const MAX_RESETS = 3;
const RESET_WINDOW_MS = 60_000;
/** A guest that can't grow out of the picture fades in over it instead. */
const GUEST_IN_MS = 320;
/** This far into a picture, nothing of the tile it was shows any more. */
const NEARLY = 0.78;
const WIDE = 16 / 9;

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const now = () => performance.now();

/** A value that eases to where it is sent, at its own speed. */
class Glide {
  constructor(public at: number, private readonly speed: number, public to = at) {}
  step(dt: number) {
    this.at += (this.to - this.at) * (1 - Math.exp(-dt * this.speed));
    if (Math.abs(this.to - this.at) < 0.0015) this.at = this.to;
  }
  get resting() {
    return this.at === this.to;
  }
}

/**
 * The picture behind the page: one for the whole window, always the title in focus. It lives outside
 * React like the player does. It is drawn on the graphics card, and as plain still pictures whenever
 * there is none, it resets, or it can't keep up; both look the same standing still.
 */
export class Stage {
  mode: StageMode = "still";
  private canvas: HTMLCanvasElement | null = null;
  private painter: Painter | null = null;
  private readonly stills: [HTMLCanvasElement, HTMLCanvasElement];
  private stillOn = 0;
  private pace = new Pace();
  private pixels = 1;

  private readonly shelf = new PictureShelf((p) => p === this.shown || p === this.leaving?.picture);
  private shown: Picture | null = null;
  private shownKey: string | null = null;
  private frame: Frame = { span: 1, focus: 0.5, w: 16, h: 9 };
  private turn = 0;
  private rest: ReturnType<typeof setTimeout> | undefined;

  private raf = 0;
  private last = 0;
  /** When the picture came up, and when the change on screen now began. */
  private arrived = 0;
  private change = { began: 0, ms: LIGHT_MS, soft: false, from: [0.5, 0.7] as [number, number], way: 0 };
  private resets: number[] = [];
  private closed = false;

  /** It keeps what it has on the graphics card between visits; `visiting` is whether it is what is drawn. */
  private guest: Guest | null = null;
  private visiting = false;
  private entered = { at: 0, soft: false };
  private leaving: Leaving | null = null;
  private ring: [number, number, number] = [1, 1, 1];
  private isUp: () => void = () => {};
  /** The first picture is up. */
  readonly up = new Promise<void>((r) => (this.isUp = r));

  private readonly sharp = new Glide(0, 6);
  private readonly lean = new Glide(0, 4.5);
  private readonly lift = new Glide(0, 5);
  /** What it goes back to once no guest is in the way: 1 while nothing is written over the picture. */
  private clear = 0;
  private readonly veil = new Glide(0.8, 5);
  private readonly shade = [new Glide(0.03, 5), new Glide(0.03, 5), new Glide(0.03, 5)];
  private readonly fade = [new Glide(0.5, 5), new Glide(0.9, 5)];
  private readonly wordsTop = new Glide(0.4, 6);
  private readonly wordsRight = new Glide(0.45, 6);
  private readonly driftX = new Glide(0, 3);
  private readonly driftY = new Glide(0, 3);
  private readonly glides = [this.lean, this.lift, this.veil, ...this.shade, ...this.fade, this.wordsTop, this.wordsRight, this.driftX, this.driftY, this.sharp];

  private readonly undo: (() => void)[] = [];

  constructor(private readonly host: HTMLElement, private readonly opts: { plain?: boolean; onMode?: (m: StageMode) => void; onPicture?: (p: Picture) => void } = {}) {
    const still = () => {
      const c = document.createElement("canvas");
      c.className = "stage-still";
      return host.appendChild(c);
    };
    this.stills = [still(), still()];
    host.appendChild(document.createElement("div")).className = "stage-veil";
    const resize = new ResizeObserver(() => this.fit());
    resize.observe(host);
    this.undo.push(() => resize.disconnect());
    this.listen(document, "visibilitychange", () => this.wake());
    this.listen(window, "pointermove", (e) => {
      if ((e as PointerEvent).pointerType !== "mouse" || calm()) return;
      this.driftX.to = ((e as PointerEvent).clientX / window.innerWidth - 0.5) * 0.008;
      this.driftY.to = ((e as PointerEvent).clientY / window.innerHeight - 0.5) * 0.006;
      this.wake();
    });
    if (!opts.plain) this.addPainter();
    this.setMode(this.painter ? "gl" : "still");
    this.fit();
  }

  private listen(on: EventTarget, type: string, fn: (e: Event) => void) {
    on.addEventListener(type, fn, { passive: true });
    this.undo.push(() => on.removeEventListener(type, fn));
  }

  /* ------------------------------------------------------- the graphics card */

  private addPainter() {
    const canvas = document.createElement("canvas");
    canvas.className = "stage-picture";
    this.painter = Painter.make(canvas);
    if (!this.painter) return;
    this.canvas = canvas;
    this.host.insertBefore(canvas, this.host.querySelector(".stage-veil"));
    canvas.addEventListener("webglcontextlost", (e) => {
      if (this.closed || this.canvas !== canvas) return;
      e.preventDefault(); // without this it is never given back
      this.resets = [...this.resets.filter((t) => now() - t < RESET_WINDOW_MS), now()];
      this.painter = null;
      this.guest?.detach();
      if (this.resets.length >= MAX_RESETS) return this.goStill();
      this.setMode("still");
      this.drawStill();
    });
    canvas.addEventListener("webglcontextrestored", () => {
      if (this.closed || this.canvas !== canvas) return;
      this.painter = Painter.make(canvas);
      if (!this.painter) return this.goStill();
      this.fit();
      if (this.shown) {
        this.painter.hang(this.shown.image);
        this.change = { ...this.change, began: -1e9 }; // it was already up
        this.paint(now());
      }
      if (this.guest && !this.guest.attach(this.painter.lend())) this.dropGuest();
      this.setMode("gl");
      this.wake();
    });
  }

  /** Stills from here on. */
  private goStill() {
    this.dropGuest();
    this.painter?.dispose();
    this.painter = null;
    this.canvas?.remove();
    this.canvas = null;
    this.setMode("still");
    this.drawStill();
  }

  private setMode(mode: StageMode) {
    this.mode = mode;
    this.host.dataset.mode = mode;
    this.opts.onMode?.(mode);
  }

  /* ------------------------------------------------------------- the window */

  private fit() {
    const { clientWidth: w, clientHeight: h } = this.host;
    if (!w || !h) return;
    if (this.canvas && this.painter) {
      const r = Math.min(window.devicePixelRatio || 1, 2, MAX_WIDTH / w) * this.pixels;
      this.canvas.width = Math.round(w * r);
      this.canvas.height = Math.round(h * r);
      this.painter.resize(this.canvas.width, this.canvas.height);
      this.change.began = Math.min(this.change.began, now() - this.change.ms); // the picture under it is gone
    }
    this.reframe();
    for (const g of this.fade) g.at = g.to;
    if (this.mode === "still") this.drawStill();
    // Setting the size cleared the canvas: draw now, or the resize flashes black.
    else if (this.shown) this.paint(now());
    this.wake();
  }

  private reframe() {
    const { clientWidth: w, clientHeight: h } = this.host;
    if (this.shown) this.frame = frameFor({ w: this.shown.w, h: this.shown.h, interest: this.shown.colours.interest }, w, h);
    const column = w / h < COLUMN;
    const { span } = this.frame;
    const [from, to] = column ? [this.wordsTop.to - 0.1, this.wordsTop.to + 0.2] : span < 1 ? [span - 0.34, span - 0.02] : [0.5, 0.9];
    this.fade[0].to = from;
    this.fade[1].to = to;
  }

  /** Where the page's words are, in window pixels: the shade reaches just past them. */
  words(top: number, right: number) {
    this.wordsTop.to = clamp01(top / window.innerHeight);
    this.wordsRight.to = clamp01(right / window.innerWidth);
    this.host.style.setProperty("--words-right", `${(this.wordsRight.to * 100).toFixed(1)}%`);
    this.reframe();
    this.wake();
  }

  /* ------------------------------------------------------------ the picture */

  async show(shot: Shot, { from = [0.5, 0.7], way = 0 }: Entrance = {}) {
    if (this.visiting) {
      // Another page may want another picture before the guest has arrived: it arrives in that one.
      if (this.leaving && this.leaving.key !== shot.key) await this.leave(shot);
      return;
    }
    if (shot.key === this.shownKey) return;
    const mine = ++this.turn;
    clearTimeout(this.rest);
    const picture = await this.firstOf(shot);
    if (mine !== this.turn || this.closed || !picture) return;
    this.shown = picture;
    this.shownKey = shot.key;
    this.reframe();
    this.wear(picture);
    this.arrived = now();
    this.change = { began: this.arrived, ms: calm() ? SOFT_MS : LIGHT_MS, soft: calm(), from, way };
    if (this.painter) this.painter.hang(picture.image);
    else this.drawStill();
    this.settle(picture);
  }

  private settle(picture: Picture) {
    this.opts.onPicture?.(picture);
    this.host.dataset.up = "";
    this.isUp();
    this.wake();
    this.rest = setTimeout(() => void this.sharpen(picture), REST_MS);
  }

  /** The colours of the page around it. */
  private wear({ colours: { shade, light, shadeRgb, veil, full } }: Picture) {
    const root = document.documentElement.style;
    root.setProperty("--stage-shade", shade);
    root.setProperty("--stage-light", light);
    root.setProperty("--stage-veil", veil.toFixed(2));
    root.setProperty("--stage-page", full.page);
    root.setProperty("--stage-ink", full.ink);
    root.setProperty("--stage-accent", full.accent);
    document.documentElement.dataset.stagePage = full.day ? "light" : "dark";
    shadeRgb.forEach((v, i) => (this.shade[i].to = v));
    this.veil.to = veil;
  }

  private async firstOf(shot: Shot): Promise<Picture | null> {
    for (const src of await shot.sources().catch(() => [])) {
      const p = await this.shelf.get(src).catch(() => null);
      if (p) return p;
    }
    return shot.blank().catch(() => null);
  }

  /** Have a picture ready before it is asked for. */
  async prepare(shot: Shot) {
    const [first] = await shot.sources().catch(() => []);
    if (first && !this.closed) await this.shelf.get(first).catch(() => {});
  }

  /** On a large window, the full-size picture takes over from the quick one once you rest on it. */
  private async sharpen(p: Picture) {
    const px = this.canvas?.width ?? 0;
    const src = p.composed || !this.painter || this.pixels < 1 ? undefined : sharperFor(p.src, px);
    if (!src) return;
    const sharp = await openPicture(src, Math.min(MAX_WIDTH, px)).catch(() => null);
    if (!sharp) return;
    const wanted = () => this.shown === p && !this.visiting && !this.closed;
    if (wanted() && this.painter) {
      // Let the light finish: this fade starts from what is on screen.
      await new Promise((r) => setTimeout(r, Math.max(0, this.change.began + this.change.ms - now())));
      if (wanted()) {
        this.painter?.hang(sharp.image);
        this.change = { ...this.change, began: now(), ms: SOFT_MS, soft: true };
        this.wake();
      }
    }
    sharp.image.close();
  }

  /* ------------------------------------------------------------- the guest */

  /** There is a graphics card, and it keeps up. */
  get canDraw() {
    return this.canvas !== null;
  }
  /** A guest may be on its way: its drawing programs can be compiled meanwhile. */
  compile(programs: readonly string[]) {
    if (!this.guest) programs.forEach((p) => this.painter?.prepare(p));
  }
  /** A guest is on screen. */
  get hosting() {
    return this.visiting;
  }
  get view(): [number, number] {
    return [this.host.clientWidth, this.host.clientHeight];
  }
  /** The title whose picture is up. */
  get showing() {
    return this.shownKey;
  }

  /**
   * The picture gives way to a guest that starts as this same picture (see `poseOf`). False when it
   * can't: no graphics card, or nothing up yet.
   */
  enter(guest: Guest): boolean {
    const p = this.shown;
    if (!this.painter || !p || this.closed) return false;
    if (this.guest !== guest) {
      this.dropGuest();
      if (!guest.attach(this.painter.lend())) return false;
      this.guest = guest;
    }
    this.turn++;
    clearTimeout(this.rest);
    this.leaving = null;
    const settled = now() - this.change.began >= this.change.ms;
    this.entered = { at: now(), soft: calm() || !settled || !this.fits(p) };
    this.ring = rgbOf(p.colours.light);
    this.sharp.at = this.sharp.to = calm() ? 0 : 1;
    this.visiting = true;
    this.lift.to = 1;
    this.wake();
    return true;
  }

  /** The guest is flying into this title. Its picture is fetched meanwhile, and takes over on arrival. */
  async leave(shot: Shot, on: Pick<Leaving, "near" | "landed" | "gone"> = {}) {
    if (!this.visiting) return;
    const mine: Leaving = { key: shot.key, picture: null, hung: false, ...on };
    this.leaving = mine;
    this.sharp.at = this.sharp.to = 0;
    this.wake();
    const p = await this.firstOf(shot);
    if (this.leaving !== mine || this.closed || !p) return;
    mine.picture = p;
    this.wake();
  }
  /** It isn't going there after all. */
  stay() {
    this.leaving = null;
    this.lift.to = 1;
    this.wake();
  }

  /**
   * The page the guest came with is gone. Unless the guest is already flying into a picture, the one it
   * grew out of comes back, and other pages can show theirs. True when that cut its visit short.
   */
  dismiss(): boolean {
    const l = this.leaving;
    if (!this.visiting || this.closed || (l && !l.landed)) return false;
    this.visiting = false;
    this.leaving = null;
    this.lift.to = this.clear;
    if (this.shown && this.painter) {
      this.painter.hang(this.shown.image);
      this.change = { began: now(), ms: SOFT_MS, soft: true, from: [0.5, 0.5], way: 0 };
      this.wear(this.shown);
    }
    this.wake();
    return true;
  }

  /** Something the guest shows has changed. */
  poke = () => this.wake();

  private dropGuest() {
    this.guest?.detach(this.painter !== null);
    this.guest = null;
    this.visiting = false;
    this.leaving = null;
    this.lift.to = this.clear;
  }

  /** Whether a tile shows all of this picture, so one can turn into the other without a seam. */
  private fits = (p: Picture) => this.frame.span === 1 && Math.abs(p.w / p.h - WIDE) < 0.04;

  /** The picture that is up, or one that will be, as a tile. */
  poseOf(p: Picture | null | undefined = this.shown, zoom = this.zoomAt(now())): Pose {
    const { clientWidth: w, clientHeight: h } = this.host;
    const f = p && frameFor({ w: p.w, h: p.h, interest: p.colours.interest }, w, h);
    const exact = p && f && f.span === 1 && Math.abs(p.w / p.h - WIDE) < 0.04;
    const s = (exact ? f.w : Math.max(w, h * WIDE)) * zoom;
    const middle = (focus: number, part: number, drift: number) => (0.5 - focus) * part + focus + drift;
    return { x: middle(exact ? f.focus : 0.5, w / s, this.driftX.at), y: middle(FOCUS_Y, h / (s / WIDE), this.driftY.at), s };
  }

  private paintGuest(time: number, dt: number): boolean {
    const { guest, leaving: l, painter } = this;
    if (!guest || !painter) return false;
    const p = l?.picture ?? null;
    if (p && !l!.hung && !calm()) {
      painter.load(p.image);
      l!.hung = true;
      this.sharp.to = 1;
      this.wear(p);
    }
    const view: [number, number] = [this.host.clientWidth, this.host.clientHeight];
    const moving = guest.step(dt, time, view, this.poseOf(p, 1.03));
    if (l && guest.arrival > 0.5) this.lift.to = this.clear;
    if (l && guest.arrival > NEARLY) {
      l.near?.();
      l.near = undefined;
    }
    const shape = p ? p.w / p.h : this.shown ? this.shown.w / this.shown.h : WIDE;
    const come = this.entered.soft ? clamp01((time - this.entered.at) / GUEST_IN_MS) : 1;
    painter.paintGuest(
      (target) => guest.draw(target, {
        // Laid over itself every frame, a little is soon everything.
        over: come < 1 ? 0.06 + come * 0.4 : 1,
        sharp: this.sharp.at,
        crop: [Math.min(1, WIDE / shape), Math.min(1, shape / WIDE)],
        shade: [this.shade[0].at, this.shade[1].at, this.shade[2].at],
        ring: this.ring,
      }),
      this.shadeNow(),
    );
    if (l && guest.arrival >= 1) {
      const { landed } = l;
      l.landed = undefined; // first: the page it opens may take this guest's page away at once
      landed?.();
      if (this.leaving === l && p && (!l.hung || this.sharp.resting)) this.arrive(l, p);
    }
    // While its picture is still to come there is nothing to draw: leave() wakes it.
    return moving || (this.leaving !== null && p !== null) || come < 1;
  }

  /** The guest filled the window with this picture: from here on it is simply the picture. */
  private arrive(l: Leaving, p: Picture) {
    this.visiting = false;
    this.leaving = null;
    this.shown = p;
    this.shownKey = l.key;
    this.reframe();
    for (const g of this.fade) g.at = g.to;
    this.arrived = now();
    const same = l.hung && this.fits(p);
    this.change = { began: same ? -1e9 : this.arrived, ms: SOFT_MS, soft: true, from: [0.5, 0.5], way: 0 };
    if (!l.hung) {
      this.painter!.hang(p.image);
      this.wear(p);
    } else if (!same) this.painter!.keep();
    this.lift.to = this.clear;
    this.settle(p);
    l.gone?.();
  }

  /** The camera comes a little closer (opening a title), and the shade goes (pressing Play). */
  setLean(v: number) {
    this.lean.to = v;
    this.wake();
  }
  setLift(v: number) {
    this.clear = v;
    if (!this.visiting) this.lift.to = v;
    this.host.style.setProperty("--stage-lift", String(v));
    this.wake();
  }

  /* --------------------------------------------------------------- drawing */

  private drawStill() {
    const p = this.shown;
    const { clientWidth: w, clientHeight: h } = this.host;
    if (!p || !w) return;
    this.stillOn = 1 - this.stillOn;
    const c = this.stills[this.stillOn];
    const { span, focus, w: fw, h: fh } = this.frame;
    c.width = w;
    c.height = h;
    c.style.setProperty("--span", span.toFixed(2));
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.imageSmoothingQuality = "high";
    ctx.fillStyle = p.colours.shade;
    ctx.fillRect(0, 0, w, h);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, h * span);
    ctx.clip();
    ctx.drawImage(p.image, (w - fw) * focus, (h * span - fh) * FOCUS_Y, fw, fh);
    ctx.restore();
    if (span < 1) {
      const g = ctx.createLinearGradient(0, h * (span - 0.34), 0, h * (span - 0.02));
      g.addColorStop(0, "transparent");
      g.addColorStop(1, p.colours.shade);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h * span);
    }
    this.stills.forEach((s, i) => s.classList.toggle("on", i === this.stillOn));
  }

  private wake() {
    if (this.raf || !this.painter || this.closed || !this.shown || document.hidden) return;
    this.last = now();
    this.raf = requestAnimationFrame((t) => this.tick(t));
  }

  /** True while anything on screen still moves. */
  get moving() {
    return this.raf !== 0;
  }

  private tick(time: number) {
    this.raf = 0;
    if (!this.painter || this.closed) return;
    const gap = time - this.last;
    const dt = Math.max(0, Math.min(0.05, gap / 1000));
    this.last = time;
    for (const g of this.glides) g.step(dt);
    if (this.visiting) {
      const more = this.paintGuest(time, dt);
      if (more || !this.visiting || this.glides.some((g) => !g.resting)) this.wake();
      if (gap > 0) this.judge(gap);
      return;
    }
    this.paint(time);
    const arriving = time - this.change.began < this.change.ms;
    const drifting = !calm() && time - this.arrived < DRIFT_MS;
    if (arriving || drifting || this.glides.some((g) => !g.resting)) {
      this.raf = requestAnimationFrame((t) => this.tick(t));
    }
    if (gap > 0) this.judge(gap);
  }

  private judge(gap: number) {
    const verdict = this.pace.add(gap);
    if (verdict === "keep") return;
    if (verdict === "stop-drawing") return this.goStill();
    this.pixels = verdict === "fewer-pixels" ? 0.6 : 1;
    this.fit();
  }

  /** Eases out to a stop at DRIFT_MS, so drawing can end without a visible halt. */
  private zoomAt(time: number) {
    const age = Math.max(0, time - this.arrived);
    const near = calm() ? 0 : 1 - (1 - Math.min(1, age / DRIFT_MS)) ** 3;
    return 1.03 + near * 0.04 + this.lean.at * 0.07;
  }

  private shadeNow() {
    return {
      shade: [this.shade[0].at, this.shade[1].at, this.shade[2].at] as [number, number, number],
      veil: this.veil.at,
      lift: this.lift.at,
      beside: this.host.clientWidth / this.host.clientHeight < COLUMN ? 0 : 1,
      wordsTop: this.wordsTop.at,
      wordsRight: this.wordsRight.at,
      fade: [this.fade[0].at, this.fade[1].at] as [number, number],
    };
  }

  private paint(time: number) {
    if (this.visiting) return void this.paintGuest(time, 0);
    // The first frame's time can be a little before the click that asked for it: never below 0.
    const arrival = clamp01((time - this.change.began) / this.change.ms);
    this.painter?.paint({
      window: [this.host.clientWidth, this.host.clientHeight],
      frame: this.frame,
      focusY: FOCUS_Y,
      arrival,
      soft: this.change.soft,
      from: this.change.from,
      way: this.change.way,
      zoom: this.zoomAt(time),
      drift: [this.driftX.at, this.driftY.at],
      ...this.shadeNow(),
    });
  }

  dispose() {
    this.closed = true;
    this.guest?.detach();
    this.guest = null;
    this.turn++;
    clearTimeout(this.rest);
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.undo.forEach((f) => f());
    this.painter?.dispose();
    this.painter = null;
    this.shelf.clear();
    stopOpening();
    this.host.replaceChildren();
  }
}

/** Faces sit above the middle of a picture. */
const FOCUS_Y = 0.32;

/** A CSS colour as the graphics card wants it. */
function rgbOf(css: string): [number, number, number] {
  const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  if (!ctx) return [1, 1, 1];
  ctx.fillStyle = css;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return [r / 255, g / 255, b / 255];
}
