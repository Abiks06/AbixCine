import { beforeEach, describe, expect, it, vi } from "vitest";
import { HOME_ROWS, type HomeItem, type HomeRow, type HomeRowId } from "../lib/homeRows";
import type { Media, MediaDetail } from "../lib/types";

vi.mock("../lib/catalog", async (original) => ({ ...(await original<object>()), getDetail: vi.fn(), peekDetail: vi.fn() }));
import { getDetail } from "../lib/catalog";
import { isWaiting, wantDetails } from "./details";
import { countRequest } from "../lib/requests";
import { earlyRows, find, headedFor, holdRow, joinBelow, onlyOnce, WheelSteps } from "./place";
import { previewSignal, previewUrl } from "./Preview";
import { isDarkInk } from "../stage/ink";
import { lengthOf, noteFor, plainReason, playButton } from "./words";

const media = (n: number, x: Partial<Media> = {}): Media => ({ key: `tmdb:movie:${n}`, kind: "movie", title: `Film ${n}`, genres: [], ...x }) as Media;
const show = (n: number, x: Partial<Media> = {}) => media(n, { key: `tmdb:tv:${n}`, kind: "tv", title: `Show ${n}`, ...x });
const item = (n: number, x: Partial<HomeItem> = {}): HomeItem => ({ media: media(n), ...x });
const row = (id: HomeRowId, ...ns: number[]): HomeRow => ({ id, title: id, items: ns.map((n) => item(n)) });
const keys = (r?: HomeRow) => r?.items.map((x) => Number(x.media.key.split(":")[2]));
const started = (m: Media, x: object = {}) => ({ media: m, position: 1200, duration: 3000, updatedAt: 1, ...x });

describe("the row someone is on", () => {
  const none = new Set<string>();

  it("keeps its order when suggestions arrive, and puts what is new at its end", () => {
    const { rows } = holdRow(row("new", 1, 2, 3), [row("next", 9), row("new", 4, 3, 1)], none, HOME_ROWS);
    expect(rows.map((r) => r.id)).toEqual(["next", "new"]);
    expect(keys(rows[1])).toEqual([1, 2, 3, 4]);
  });

  it("loses only what was turned away, and Undo puts it back in its place", () => {
    const gone = new Set(["tmdb:movie:2"]);
    const held = holdRow(row("new", 1, 2, 3), [row("new", 1, 3)], gone, HOME_ROWS);
    expect(keys(held.rows[0])).toEqual([1, 3]);
    expect(keys(holdRow(held.kept, [row("new", 1, 3, 2)], none, HOME_ROWS).rows[0])).toEqual([1, 2, 3]);
  });

  it("does not bring a removed title straight back as a suggestion", () => {
    const { rows } = holdRow(row("next", 1, 2), [row("next", 2, 1)], new Set(["tmdb:movie:1"]), HOME_ROWS);
    expect(keys(rows[0])).toEqual([2]);
  });

  it("goes away with its last title, and the next row takes its place", () => {
    const { rows } = holdRow(row("new", 1), [row("next", 8), row("hot", 9)], new Set(["tmdb:movie:1"]), HOME_ROWS);
    expect(rows.map((r) => r.id)).toEqual(["next", "hot"]);
    expect(find(rows, { row: "new", at: {} }, HOME_ROWS).r).toBe(1);
  });

  it("follows a title that moved, and gives its spot to the next one when it left", () => {
    const place = { row: "new" as const, at: { new: { key: "tmdb:movie:3", i: 1 } } };
    expect(find([row("new", 5, 6, 3)], place, HOME_ROWS)).toEqual({ r: 0, at: [2] });
    expect(find([row("new", 5, 6, 7)], place, HOME_ROWS)).toEqual({ r: 0, at: [1] });
    expect(find([row("new", 5)], place, HOME_ROWS)).toEqual({ r: 0, at: [0] });
  });
});

describe("a title that a row on screen holds on to", () => {
  const offered = new Set(["new", "hot"]);
  it("is in no other row of suggestions", () => {
    const rows = onlyOnce([row("new", 1, 2), row("hot", 2, 3)], [row("new", 1, 2)], offered);
    expect(rows.map(keys)).toEqual([[1, 2], [3]]);
    expect(onlyOnce([row("hot", 1)], [row("new", 1)], offered)).toEqual([]);
  });
  it("stays in My List, and where they can go on with it", () => {
    const going = { ...row("hot"), items: [item(1, { entry: started(media(1)) as never })] };
    expect(onlyOnce([going, row("list", 1)], [row("new", 1)], offered).map(keys)).toEqual([[1], [1]]);
  });
});

describe("a row that arrives late", () => {
  it("joins under the two on screen, not between them", () => {
    expect(joinBelow([row("next", 1), row("new", 2), row("hot", 3)], ["next", "hot"], ["next", "hot"])).toEqual(["next", "hot", "new"]);
  });
  it("takes its usual place further down, or when nothing is on screen yet", () => {
    expect(joinBelow([row("next", 1), row("new", 2), row("hot", 3), row("list", 4)], ["next", "new", "list"], ["next", "new"])).toEqual(["next", "new", "hot", "list"]);
    expect(joinBelow([row("next", 1), row("new", 2)], [], [])).toEqual(["next", "new"]);
  });
  it("keeps the place of one that went away, so Undo puts it back above", () => {
    expect(joinBelow([row("list", 4)], ["next", "list"], ["list"])).toEqual(["next", "list"]);
  });
});

describe("while the rest is on its way", () => {
  it("shows only what they started, which nothing better can replace", () => {
    const next: HomeRow = { id: "next", title: "Next up", items: [item(1, { entry: started(media(1)) as never }), item(2), { media: show(3), play: { season: 1, episode: 2 } }] };
    expect(earlyRows([next, row("new", 4), row("list", 5)]).map(keys)).toEqual([[1, 3]]);
    expect(earlyRows([row("new", 4)])).toEqual([]);
  });
});

describe("a mouse on its way to the buttons", () => {
  const box = { left: 50, top: 400, right: 350, bottom: 456 };
  it("is told from one looking along the row", () => {
    expect(headedFor([700, 700], [540, 610], box)).toBe(true);
    expect(headedFor([900, 700], [700, 640], box)).toBe(true);
    expect(headedFor([700, 700], [500, 705], box)).toBe(false);
    expect(headedFor([700, 700], [900, 690], box)).toBe(false);
    expect(headedFor([100, 700], [260, 690], box)).toBe(false);
  });
  it("needs a real movement, not a tremble", () => {
    expect(headedFor([700, 700], [696, 697], box)).toBe(false);
  });
});

describe("the wheel", () => {
  it("moves one row for each notch, not one for each event of a trackpad's glide", () => {
    const notch = new WheelSteps();
    expect([notch.add(120, 0), notch.add(120, 500), notch.add(-120, 1000)]).toEqual([1, 1, -1]);
    const glide = new WheelSteps();
    const steps = Array.from({ length: 80 }, (_, i) => glide.add(60 * 0.95 ** i, i * 16));
    expect(steps.filter(Boolean)).toEqual([1]);
  });
});

describe("what it says about a title", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");

  it("says how far they are in plain words", () => {
    expect(noteFor(item(1, { entry: started(media(1)) as never }))).toBe("30 min left");
    expect(noteFor({ media: show(1), entry: started(show(1), { season: 2, episode: 4 }) as never })).toBe("Season 2, episode 4, 30 min left");
    expect(noteFor({ media: show(1), entry: started(show(1), { season: 1, episode: 4, upNext: true }) as never })).toBe("Episode 4 is next");
    expect(noteFor({ media: show(1), play: { season: 1, episode: 7 } })).toBe("Episode 7 is out");
  });

  it("turns the recommender's wording into everyday words", () => {
    expect(plainReason("Matches your Mystery & Drama taste")).toBe("Because you like mystery and drama");
    expect(plainReason("Because you watched Arrival")).toBe("Because you watched Arrival");
    expect(noteFor({ media: media(1, { releaseDate: "2026-12-20" }) }, now)).toBe("Just released");
  });

  it("gives a film's running time and a show's seasons", () => {
    expect([lengthOf(media(1, { runtime: 122 })), lengthOf(media(1), { runtime: 45 }), lengthOf(show(1), { seasons: 3 })]).toEqual(["2h 2m", "45 min", "3 seasons"]);
  });

  it("offers Play only for what can play", () => {
    expect(playButton(item(1))?.label).toBe("Play");
    expect(playButton({ media: show(1), entry: started(show(1), { season: 1, episode: 4 }) as never })?.label).toBe("Resume episode 4");
    expect(playButton({ media: media(1, { releaseDate: "2999-01-01", year: 2999 }) })).toBeNull();
    expect(playButton({ media: show(1) }, true)).toBeNull();
  });
});

describe("trailers and lettering", () => {
  it("asks for a silent trailer from the site without cookies", () => {
    const u = new URL(previewUrl("abcdefghijk", "http://tauri.localhost"));
    expect(u.hostname).toBe("www.youtube-nocookie.com");
    expect(u.searchParams.get("mute")).toBe("1");
    expect(u.searchParams.get("origin")).toBe("http://tauri.localhost");
  });

  it("understands the player, and nothing else", () => {
    expect(previewSignal('{"event":"onStateChange","info":1}')).toBe("playing");
    expect(previewSignal('{"event":"infoDelivery","info":{"playerState":0}}')).toBe("over");
    expect(previewSignal('{"event":"onError","info":150}')).toBe("over");
    expect([previewSignal("not json"), previewSignal(null), previewSignal('{"event":"infoDelivery"}')]).toEqual([null, null, null]);
  });

  it("knows dark lettering, and ignores what is see-through", () => {
    const px = (...p: number[][]) => new Uint8ClampedArray(p.flat());
    expect(isDarkInk(px([10, 10, 10, 255], [255, 255, 255, 0]))).toBe(true);
    expect(isDarkInk(px([240, 240, 240, 255], [0, 0, 0, 0]))).toBe(false);
    expect(isDarkInk(px([0, 0, 0, 0]))).toBe(false);
  });
});

describe("asking for details", () => {
  const answers = new Map<string, (d: MediaDetail) => void>();
  beforeEach(() => {
    answers.clear();
    vi.mocked(getDetail).mockReset().mockImplementation((key) => new Promise((ok) => answers.set(key as string, ok)) as never);
  });

  it("asks for four at once, and drops the titles they have already passed", async () => {
    wantDetails(["a1", "a2", "a3", "a4", "a5", "a6"]);
    expect([...answers.keys()]).toEqual(["a1", "a2", "a3", "a4"]);
    wantDetails(["b1", "a2"]);
    answers.get("a1")!({ logo: "x" } as MediaDetail);
    await vi.waitFor(() => expect(answers.has("b1")).toBe(true));
    expect(answers.has("a5")).toBe(false);
    expect([isWaiting("a1"), isWaiting("a2")]).toEqual([false, true]);
    answers.forEach((ok) => ok({} as MediaDetail));
  });

  it("leaves AniList the requests that a page they open will need, and goes on with the rest", async () => {
    await new Promise((r) => setTimeout(r));
    for (let i = 0; i < 20; i++) countRequest("anilist");
    wantDetails(["anilist:7", "tmdb:movie:7"]);
    expect([...answers.keys()]).toEqual(["tmdb:movie:7"]);
    answers.forEach((ok) => ok({} as MediaDetail));
    wantDetails([]);
  });
});
