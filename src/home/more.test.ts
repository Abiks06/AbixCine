import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Ask, Reason, ReasonSort } from "../lib/moreRows";
import { tasteFrom } from "../lib/taste";
import type { Media, MediaDetail } from "../lib/types";
import { AHEAD, type Answer, type MoreInput, MoreRows, shownAs, type Source, stillGood } from "./more";

const film = (id: number, x: Partial<Media> = {}): Media => ({ key: `tmdb:movie:${id}`, kind: "movie", title: `Film ${id}`, overview: "", genres: ["Drama"], poster: "/p.jpg", year: 2020, releaseDate: "2020-01-01", rating: 7.5, ...x });
const many = (from: number, n = 20) => Array.from({ length: n }, (_, i) => film(from + i));
const SORTS: ReasonSort[] = ["because", "people", "genre", "era"];
/** Reason `i` asks for list `i`, whose titles are its own. */
const reason = (i: number, x: Partial<Reason> = {}): Reason => ({ id: `r${i}`, sort: SORTS[i % 4], title: `Row ${i}`, strength: 1 - i / 200, floor: 6, min: 6, asks: [{ from: "like", key: `${i}` }], ...x });
const reasons = (n: number) => Array.from({ length: n }, (_, i) => reason(i));
const nr = (ask: Ask) => Number(ask.from === "like" ? ask.key : ask.from === "list" ? ask.params.nr : -1);

let asked: string[];
let source: { [K in keyof Source]: ReturnType<typeof vi.fn<Source[K]>> };
let store: MoreRows;
const input = (x: Partial<MoreInput> & { of?: Reason[] } = {}): MoreInput => {
  const { of = reasons(40), ...over } = x;
  return { plan: () => ({ reasons: of, fit: () => 0 }), above: [], used: new Set(), taken: () => false, taste: tasteFrom([], []), held: {}, online: true, ...over };
};
const ids = () => store.get().rows.map((r) => r.id);
const keys = () => store.get().rows.flatMap((r) => r.items.map((it) => it.media.key));
/** Every answer that is on its way arrives. */
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  source = {
    load: vi.fn<Source["load"]>(async (ask, page): Promise<Answer> => {
      asked.push(`${nr(ask)}${page > 1 ? `p${page}` : ""}`);
      return { items: many(nr(ask) * 1000) };
    }),
    wait: vi.fn<Source["wait"]>(() => 0),
    kept: vi.fn<Source["kept"]>(() => false),
  };
  store = new MoreRows(source);
  store.visit("me", "a", false);
});
afterEach(() => vi.useRealTimers());

describe("Home's rows further down", () => {
  it("come a few at a time, before they are reached", async () => {
    store.update(input());
    await settle();
    expect(asked).toEqual([]);
    store.reach(3);
    await settle();
    expect(ids()).toHaveLength(AHEAD - 3);
    const before = [...ids()];
    store.reach(AHEAD - 2);
    await settle();
    expect(ids()).toHaveLength(before.length + 2);
    // What was there stays where it was.
    expect(ids().slice(0, before.length)).toEqual(before);
    store.reach(AHEAD);
    await settle();
    expect(asked.length).toBeLessThanOrEqual(ids().length + 1);
  });

  it("ask for three at once", async () => {
    source.load.mockImplementation(() => new Promise(() => {}));
    store.update(input());
    store.reach(0);
    await settle();
    expect(source.load).toHaveBeenCalledTimes(3);
  });

  it("keep the order of the plan, whichever answers first, and pass over one that takes too long", async () => {
    let slow!: (a: Answer) => void;
    source.load.mockImplementation((ask) => (nr(ask) === 0 ? new Promise((ok) => (slow = ok)) : Promise.resolve({ items: many(nr(ask) * 1000) })));
    store.update(input());
    store.reach(AHEAD - 2);
    await settle(1000);
    expect(ids()).toEqual([]);
    await settle(3200);
    expect(ids()).toHaveLength(2);
    expect(ids()).not.toContain("r0");
    // It is not lost.
    slow({ items: many(0) });
    await settle();
    store.reach(AHEAD - 2);
    await settle();
    expect(ids()[2]).toBe("r0");
  });

  it("show no title twice, and none that is taken", async () => {
    const all = many(0, 60);
    source.load.mockImplementation(async (ask) => ({ items: all.slice(nr(ask) * 4) }));
    store.update(input({ of: reasons(12), taken: (m) => m.key === "tmdb:movie:5" }));
    for (let i = 0; i < 12; i++) {
      store.reach(0);
      await settle();
    }
    expect(new Set(keys()).size).toBe(keys().length);
    expect(keys()).not.toContain("tmdb:movie:5");
    expect(store.get().rows.every((r) => r.items.length >= 6)).toBe(true);
    // The titles ran out before the reasons did, and that is the end.
    expect(ids().length).toBeLessThan(8);
    expect(store.get().more).toBe(false);
  });

  it("leave out a reason Home already uses, and one with too little that is good", async () => {
    source.load.mockImplementation(async (ask) => ({ items: nr(ask) === 1 ? many(1000, 4) : many(nr(ask) * 1000) }));
    store.update(input({ of: reasons(8), used: new Set(["r0"]) }));
    for (let i = 0; i < 5; i++) {
      store.reach(0);
      await settle();
    }
    expect(ids()).not.toContain("r0");
    expect(ids()).not.toContain("r1");
    expect(ids().length).toBeGreaterThan(3);
  });

  it("look further down a list when its first page holds too little, up to three pages", async () => {
    const list = (i: number) => reason(i, { asks: [{ from: "list", kind: "movie", params: { nr: i } }] });
    source.load.mockImplementation(async (ask, page) => {
      asked.push(`${nr(ask)}p${page}`);
      return { items: many(nr(ask) * 1000 + page * 100, nr(ask) === 0 ? 3 : 1) };
    });
    store.update(input({ of: [list(0), list(1)] }));
    store.reach(0);
    await settle();
    expect(store.get().rows.map((r) => r.items.length)).toEqual([6]);
    expect(asked.filter((a) => a.startsWith("0"))).toEqual(["0p1", "0p2"]);
    expect(asked.filter((a) => a.startsWith("1"))).toEqual(["1p1", "1p2", "1p3"]);
    expect(store.get().more).toBe(false);
  });

  it("don't ask again and again for a further page that fails", async () => {
    source.load.mockImplementation(async (ask, page) => {
      if (page > 1) {
        if (source.load.mock.calls.length > 100) return { items: [] };
        throw new Error("down");
      }
      return { items: many(nr(ask) * 1000, 3) };
    });
    store.update(input({ of: [reason(0, { asks: [{ from: "list", kind: "movie", params: { nr: 0 } }] })] }));
    store.reach(0);
    await settle(1000);
    expect(source.load).toHaveBeenCalledTimes(2);
    expect(store.get()).toMatchObject({ rows: [], more: false });
  });

  it("say when there is no more", async () => {
    store.update(input({ of: reasons(4) }));
    expect(store.get().more).toBe(true);
    store.reach(0);
    await settle();
    expect(ids()).toHaveLength(4);
    expect(store.get().more).toBe(false);
  });

  it("wait for a catalogue that has had enough requests, and use what is at hand meanwhile", async () => {
    let wait = 20_000;
    source.wait.mockImplementation((ask) => (nr(ask) === 3 ? 0 : wait));
    store.update(input({ of: reasons(8) }));
    store.reach(0);
    await settle(100);
    expect(ids()).toEqual(["r3"]);
    expect(store.get().more).toBe(true);
    wait = 0;
    await settle(20_000);
    expect(ids().length).toBeGreaterThan(4);
  });

  it("stop asking when nothing answers, end there, and go on by themselves later", async () => {
    source.load.mockRejectedValue(new Error("down"));
    store.update(input());
    store.reach(0);
    await settle(1000);
    expect(source.load.mock.calls.length).toBeLessThanOrEqual(7);
    expect(store.get().more).toBe(false);
    source.load.mockImplementation(async (ask) => ({ items: many(nr(ask) * 1000) }));
    await settle(46_000);
    expect(ids()).toHaveLength(AHEAD);
    expect(store.get().more).toBe(true);
  });

  it("plan again with what they learn on the way", async () => {
    const detail = { ...film(1), cast: [], crew: [], related: [] } as unknown as MediaDetail;
    source.load.mockImplementation(async (ask) => ({ items: many(nr(ask) * 1000), ...(nr(ask) === 0 ? { detail } : {}) }));
    store.update(input({ plan: (details) => ({ reasons: details.length ? reasons(3) : reasons(1), fit: () => 0 }) }));
    store.reach(0);
    await settle();
    expect(ids()).toEqual(["r0", "r1", "r2"]);
  });
});

describe("opened again", () => {
  const down = async (n: number) => {
    for (let i = 0; i < n; i++) {
      store.reach(0);
      await settle();
    }
  };
  it("are as they were after Back, whatever has changed", async () => {
    store.update(input());
    await down(2);
    const { rows } = store.get();
    store.visit("me", "b", true);
    expect(store.get().rows).toBe(rows);
  });

  it("are made again when Home is opened anew and something has changed, or after some hours", async () => {
    store.update(input());
    await down(1);
    store.visit("me", "a", false);
    expect(ids().length).toBeGreaterThan(0);
    store.visit("me", "b", false);
    expect(store.get()).toEqual({ rows: [], more: true });
    await down(1);
    expect(ids()).toHaveLength(AHEAD);
    await settle(4 * 3_600_000);
    store.visit("me", "b", false);
    expect(ids()).toEqual([]);
  });

  it("never stay for somebody else", async () => {
    store.update(input());
    await down(1);
    store.visit("somebody else", "a", true);
    expect(ids()).toEqual([]);
  });
});

describe("without internet", () => {
  it("show what is kept on this PC and end there without asking for more, and go on once there is internet", async () => {
    source.kept.mockImplementation((ask) => nr(ask) < 3);
    store.update(input({ of: reasons(9), online: false }));
    store.reach(0);
    await settle();
    expect(ids()).toEqual(["r0", "r1", "r2"]);
    expect(store.get().more).toBe(false);
    expect(source.load).toHaveBeenCalledTimes(3);
    store.update(input({ of: reasons(9) }));
    store.reach(0);
    await settle();
    expect(ids().length).toBeGreaterThan(5);
  });
});

describe("the rows that are shown", () => {
  const row = { id: "x", title: "x", items: many(0, 8).map((media) => ({ media })) };
  it("lose what has been seen or saved since, and go when little is left", () => {
    expect(stillGood([row], () => false)[0]).toBe(row);
    expect(stillGood([row], (m) => m.key === "tmdb:movie:2")[0].items).toHaveLength(7);
    expect(stillGood([row], (m) => m.key < "tmdb:movie:6")).toEqual([]);
  });
  it("count Home's own rows as the sorts they are", () => {
    expect(shownAs([{ ...row, id: "list" }, { ...row, id: "hot" }, { ...row, id: "maker" }]).map((s) => s.sort)).toEqual(["chart", "people"]);
  });
});
