import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Media } from "../lib/types";
import type { TileOrder } from "../stage/tile";
import { Camera } from "./camera";
import { arrange, besides, centre, gridFor, likenessTable, slotAt, WALL_MAX, WALL_MIN } from "./layout";

const sheet = { put: vi.fn(), pick: vi.fn(), lay: vi.fn(), hang: vi.fn(), draw: vi.fn(), dispose: vi.fn() };
const make = vi.fn<() => typeof sheet | null>(() => sheet);
vi.mock("./sheet", () => ({ Sheet: { make: () => make() } }));
const orders: { order: TileOrder; done: (b: ImageBitmap) => void }[] = [];
vi.mock("../stage/pictures", () => ({ openTile: (order: TileOrder) => new Promise((done) => orders.push({ order, done: done as never })) }));
const { Wall } = await import("./wall");

const GENRES = ["Drama", "Comedy", "Horror", "Crime"];
const film = (n: number, over: Partial<Media> = {}): Media => ({ key: `tmdb:movie:${n}`, kind: "movie", title: `Film ${n}`, overview: "", genres: [GENRES[n % 4]], year: 2000 + (n % 20), backdrop: `https://image.tmdb.org/t/p/w1280/${n}.jpg`, ...over });
const films = (n: number) => Array.from({ length: n }, (_, i) => film(i));
const loan = {} as never;
const bitmap = () => ({ close: vi.fn() }) as unknown as ImageBitmap;
const flush = () => new Promise((r) => setTimeout(r));
const POSE = { x: 0.5, y: 0.5, s: 1500 };

describe("the wall's shape", () => {
  it("shrinks with the number of titles and never has two of one side by side", () => {
    expect(gridFor(WALL_MIN - 1)).toBeNull();
    let last = 0;
    for (let n = WALL_MIN; n <= 300; n++) {
      const g = gridFor(n)!;
      const size = g.cols * g.rows;
      expect(size).toBeLessThanOrEqual(Math.min(n, WALL_MAX));
      expect(size).toBeGreaterThan(Math.min(n, WALL_MAX) * 0.8);
      expect(size).toBeGreaterThanOrEqual(last * 0.95);
      expect(g.rows % 2).toBe(0);
      last = size;
      if (n % 23) continue;
      for (let slot = 0; slot < size; slot++) expect(new Set([slot, ...besides(g, slot)]).size).toBe(7);
    }
    expect(gridFor(500)).toEqual({ cols: 20, rows: 12 });
  });

  it("hangs every title once, the chosen one first and the most alike around it", () => {
    const grid = gridFor(96)!;
    const n = grid.cols * grid.rows;
    const like = (a: number, b: number) => (a % 4 === b % 4 ? 5 : 0);
    const table = likenessTable(Array.from({ length: n }, (_, i) => i), like);
    const order = arrange(grid, table, 6);
    expect([...order].sort((a, b) => a - b)).toEqual(Array.from({ length: n }, (_, i) => i));
    expect(order[0]).toBe(6);
    expect(besides(grid, 0).every((slot) => order[slot] % 4 === 2)).toBe(true);
    expect(arrange(grid, table, 6)).toEqual(order);
    let alike = 0;
    for (let slot = 0; slot < n; slot++) alike += besides(grid, slot).filter((b) => like(order[slot], order[b])).length;
    expect(alike / (n * 6)).toBeGreaterThan(0.5); // left to chance it is a quarter
  });
});

describe("moving over the wall", () => {
  const grid = { cols: 20, rows: 12 };
  let still = false;
  const chosen = vi.fn();
  let cam: Camera;
  let now = 0;
  const run = (ms: number) => {
    let moving = true;
    for (let t = 0; t < ms && moving; t += 16) moving = cam.step(0.016, (now += 16), POSE);
    return moving;
  };
  beforeEach(() => {
    still = false;
    chosen.mockClear();
    cam = new Camera(grid, () => still, chosen);
    cam.size(1440, 900);
  });

  it("starts as the picture, ends beside its neighbours, and then rests", () => {
    cam.out([3, 2], POSE, now);
    const [x, y] = centre(3, 2);
    expect(cam).toMatchObject({ x, y, s: POSE.s });
    cam.step(0.016, now, POSE);
    expect(cam.open).toBe(0);
    expect(run(4000)).toBe(false);
    expect(cam.s).toBeCloseTo(288);
    expect(cam.open).toBe(1);
    expect(cam.under(720, 450)).toEqual([3, 2]);
  });

  it("flies into a title until it is exactly where its picture will be", () => {
    cam.out([0, 0], POSE, now);
    run(4000);
    cam.into([2, 1], now);
    run(1000);
    expect(cam.arrival).toBe(1);
    const [x, y] = centre(2, 1);
    expect(cam.x).toBeCloseTo(x);
    expect(cam.y).toBeCloseTo(y);
    expect(cam.s).toBeCloseTo(POSE.s);
    expect(cam.bend).toBeCloseTo(0);
  });

  it("turns back half way in without a jump", () => {
    cam.out([0, 0], POSE, now);
    run(4000);
    cam.into([1, 0], now);
    run(400);
    const { s } = cam;
    cam.turnBack(now);
    cam.step(0.016, now, POSE);
    expect(cam.s).toBeCloseTo(s);
    expect(run(4000)).toBe(false);
    expect(cam.sel).toEqual([1, 0]);
    expect(cam.s).toBeCloseTo(288);
  });

  it("keeps to its column straight down, and comes back the way it went", () => {
    cam.out([5, 4], POSE, now);
    run(4000);
    for (let i = 0; i < 6; i++) cam.go(0, 1);
    expect(cam.sel).toEqual([5, 10]);
    for (let i = 0; i < 6; i++) cam.go(0, -1);
    expect(cam.sel).toEqual([5, 4]);
    cam.go(1, 0);
    cam.go(1, 0);
    expect(cam.sel).toEqual([7, 4]);
    expect(run(4000)).toBe(false);
    expect(cam.under(720, 450)).toEqual([7, 4]);
  });

  it("scrolls as far as a page would, keeps up with a hand, and glides on when thrown", () => {
    cam.out([0, 0], POSE, now);
    run(4000);
    const { x, y } = cam;
    cam.nudge(0, 300);
    run(6000);
    expect((cam.y - y) * 288).toBeGreaterThan(260);
    expect((cam.y - y) * 288).toBeLessThan(330);
    cam.hold(true);
    cam.drag(-144, 0);
    expect(cam.x - x).toBeCloseTo(0.5, 2);
    cam.hold(false);
    cam.fling(-90_000, 0);
    const from = cam.x;
    run(100);
    expect(cam.x - from).toBeGreaterThan(0.3);
    expect(cam.x - from).toBeLessThan(1.1); // never faster than eyes can follow
    expect(run(8000)).toBe(false);
  });

  it("zooms around the pointer, and says when they want to go in", () => {
    cam.out([0, 0], POSE, now);
    run(4000);
    cam.bend = 0;
    const before = [cam.x + 200 / cam.s, cam.y - 100 / cam.s];
    expect(cam.zoom(1.5, 920, 350)).toBe(false);
    expect(cam.x + 200 / cam.s).toBeCloseTo(before[0]);
    expect(cam.y - 100 / cam.s).toBeCloseTo(before[1]);
    expect(cam.zoom(9)).toBe(true);
  });

  it("finds the nearest of a title's places, however far they wandered", () => {
    for (const [x, y] of [[0, 0], [311.3, -87.2], [-1040.6, 502.9]]) {
      cam.x = x;
      cam.y = y;
      for (const slot of [0, 25, 119, 239]) {
        const [c, r] = cam.closest(slot);
        expect(slotAt(grid, c, r)).toBe(slot);
        const [cx, cy] = centre(c, r);
        expect(Math.abs(cx - x)).toBeLessThanOrEqual(10.6);
        expect(Math.abs(cy - y)).toBeLessThanOrEqual(6.2 * 0.6125);
      }
    }
  });

  it("with reduced motion, changes place at once and never bends or glides", () => {
    still = true;
    cam.out([3, 2], POSE, now);
    cam.step(0.016, now, POSE);
    expect(cam).toMatchObject({ s: 288, open: 1, bend: 0 });
    cam.fling(900, 0);
    expect(run(500)).toBe(false);
    cam.into([4, 2], now);
    run(40);
    expect(cam.arrival).toBe(1);
    expect(cam.s).toBe(288);
  });
});

describe("the wall", () => {
  beforeEach(() => {
    orders.length = 0;
    make.mockReturnValue(sheet);
  });
  afterEach(() => vi.clearAllMocks());
  const hangAll = async (wall: NonNullable<ReturnType<typeof Wall.of>>) => {
    for (let i = 0; i < 200 && orders.length; i++) {
      orders.splice(0).forEach((o) => o.done(bitmap()));
      await flush();
      wall.step(0.05, 0, [1440, 900], POSE);
    }
    // A frame hangs only what it has the time for: on a busy PC some are left for the next ones.
    for (let i = 0; i < wall.size; i++) wall.step(0.05, 0, [1440, 900], POSE);
  };

  it("needs enough titles, and always has the one Home is on", () => {
    expect(Wall.of(films(20), film(3))).toBeNull();
    const wall = Wall.of(films(60), film(999))!;
    expect(wall.indexOf("tmdb:movie:999")).toBeGreaterThanOrEqual(0);
    expect(wall.at(wall.cellOf("tmdb:movie:999")).title).toBe("Film 999");
  });

  it("opens a few small pictures at a time, nearest first, and each of them once", async () => {
    const wall = Wall.of(films(48), film(5))!;
    wall.attach(loan);
    expect(orders).toHaveLength(6);
    expect(orders[0].order).toMatchObject({ name: "Film 5", sources: ["https://image.tmdb.org/t/p/w300/5.jpg"] });
    await hangAll(wall);
    expect(sheet.put).toHaveBeenCalledTimes(wall.size);
    expect(new Set(sheet.put.mock.calls.map(([i]) => i)).size).toBe(wall.size);
  });

  it("comes to rest once everything hangs", async () => {
    const wall = Wall.of(films(48), film(5))!;
    wall.attach(loan);
    await hangAll(wall);
    let moving = true;
    for (let i = 0; i < 400 && moving; i++) moving = wall.step(0.016, i * 16, [1440, 900], POSE);
    expect(moving).toBe(false);
  });

  it("starts over in the same places after the graphics card resets", async () => {
    const wall = Wall.of(films(48), film(5))!;
    wall.attach(loan);
    await hangAll(wall);
    const cells = wall.cam.inView().map((c) => wall.at(c).key);
    wall.detach();
    expect(sheet.dispose).not.toHaveBeenCalled(); // it went with the reset
    sheet.put.mockClear();
    wall.attach(loan);
    await hangAll(wall);
    expect(sheet.put).toHaveBeenCalledTimes(wall.size);
    expect(wall.cam.inView().map((c) => wall.at(c).key)).toEqual(cells);
  });

  it("closes what arrives after it has gone, and gives its memory back", async () => {
    const wall = Wall.of(films(48), film(5))!;
    wall.attach(loan);
    const late = bitmap();
    const [first] = orders.splice(0);
    wall.detach(true);
    expect(sheet.dispose).toHaveBeenCalledTimes(1);
    first.done(late);
    await flush();
    expect(late.close).toHaveBeenCalled();
    expect(orders).toHaveLength(0);
  });

  it("lays lettering over a name that is already up", async () => {
    const wall = Wall.of(films(48), film(5))!;
    wall.attach(loan);
    await hangAll(wall);
    for (let i = 0; i < 30; i++) wall.step(0.05, 0, [1440, 900], POSE);
    wall.letter("tmdb:movie:5", "https://image.tmdb.org/t/p/w500/l.png");
    expect(orders[0].order.logo).toBe("https://image.tmdb.org/t/p/w300/l.png");
    await hangAll(wall);
    for (let i = 0; i < 12; i++) wall.step(0.016, 0, [1440, 900], POSE);
    expect(sheet.lay).toHaveBeenCalledTimes(9);
    expect(sheet.lay.mock.calls.at(-1)).toEqual([wall.indexOf("tmdb:movie:5"), 1]);
  });

  it("makes room for a title it doesn't have, far from where they are", async () => {
    const wall = Wall.of(films(48), film(5))!;
    wall.attach(loan);
    await hangAll(wall);
    const near = wall.cam.inView().slice(0, 7).map((c) => wall.at(c).key);
    wall.bring(film(777));
    expect(wall.indexOf("tmdb:movie:777")).toBeGreaterThanOrEqual(0);
    expect(wall.cam.inView().slice(0, 7).map((c) => wall.at(c).key)).toEqual(near);
    expect(orders.map((o) => o.order.name)).toEqual(["Film 777"]);
  });
});
