import { describe, expect, it, vi } from "vitest";
import { buildHomeRows, HOME_ROWS, justOut, type HomeRow, type HomeRowsInput, rowsWithoutInternet } from "./homeRows";
import type { ProgressEntry } from "./progress";
import type { RecommendationRow, RecommendedPick } from "./recommend";
import type { Media } from "./types";

const NOW = Date.UTC(2026, 11, 25);
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString().slice(0, 10);

const film = (name: string, extra: Partial<Media> = {}): Media => ({
  key: `tmdb:movie:${name}`, kind: "movie", title: name, overview: "", genres: ["Drama"], poster: "/p.jpg", backdrop: "/b.jpg", year: 2020, releaseDate: "2020-01-01", ...extra,
});
const show = (name: string, extra: Partial<Media> = {}) => film(name, { key: `tmdb:tv:${name}`, kind: "tv", ...extra });
const many = (stem: string, n: number, make = film) => Array.from({ length: n }, (_, i) => make(`${stem} ${i + 1}x`));
const going = (media: Media, extra: Partial<ProgressEntry> = {}): ProgressEntry => ({ media, position: 600, duration: 3000, updatedAt: NOW, ...extra });
const pick = (media: Media, reason = "Because you watched Arrival"): RecommendedPick => ({ media, reason, score: 1, matchPct: 90, showMatchPct: true, badge: "because" });
const made = (kind: RecommendationRow["kind"], items: Media[]): RecommendationRow =>
  ({
    because: { id: "b", kind, eyebrow: "Because you watched", title: "More like", accentWord: "Arrival", items },
    director: { id: "d", kind, title: "More from", accentWord: "Denis Villeneuve", items },
    studio: { id: "s", kind, title: "From", accentWord: "Bones", items },
    gems: { id: "g", kind, title: "Hidden", accentWord: "gems", items },
  })[kind as "because"];

const input = (over: Partial<HomeRowsInput> = {}): HomeRowsInput => ({
  offline: false,
  newcomer: false,
  taste: { share: { film: 0.5, series: 0.3, anime: 0.2 }, order: ["film", "series", "anime"] },
  going: [],
  picks: [],
  fresh: {},
  episodes: [],
  hot: [],
  personal: () => [],
  saved: [],
  seen: () => false,
  onDisk: [],
  now: NOW,
  ...over,
});

const everything = () =>
  input({
    going: many("Going", 3).map((m) => going(m)),
    picks: many("Pick", 8).map((m) => pick(m)),
    fresh: { film: many("New film", 20), series: many("New show", 20, show) },
    episodes: many("Followed", 2, show).map((media) => ({ media, note: "S2 E5 is out now", play: { season: 2, episode: 5 } })),
    hot: many("Hot", 30).map((media) => ({ media, heat: 1, tag: "New" })),
    personal: () => [made("because", many("Alike", 14)), made("director", many("Theirs", 6)), made("gems", many("Gem", 9))],
    saved: many("Saved", 4).map((media) => ({ media })),
  });

const ids = (rows: HomeRow[]) => rows.map((r) => r.id);
const names = (rows: HomeRow[], id: string) => rows.find((r) => r.id === id)?.items.map((i) => i.media.title) ?? [];

describe("the new Home's rows", () => {
  it("come in one fixed order, eight at most", () => {
    const rows = buildHomeRows(everything());
    expect(ids(rows)).toEqual([...HOME_ROWS]);
    expect(rows).toHaveLength(8);
    expect(rows.map((r) => r.title)).toEqual([
      "Next up", "New for you", "Because you watched Arrival", "New episodes", "Hot right now", "More from Denis Villeneuve", "Hidden gems", "My List",
    ]);
  });

  it("leave out a row with nothing in it and keep the rest in order", () => {
    const rows = buildHomeRows({ ...everything(), episodes: [], personal: () => [made("studio", many("Theirs", 6))] });
    expect(ids(rows)).toEqual(["next", "new", "hot", "maker", "list"]);
    expect(rows.find((r) => r.id === "maker")?.title).toBe("From Bones");
    expect(rows.every((r) => r.items.length > 0)).toBe(true);
  });

  it("never show a title twice, though every source offers the same ones", () => {
    const same = [...many("Same", 6), ...many("Same", 6, show)];
    const rows = buildHomeRows(
      input({
        going: [going(same[0])],
        picks: same.map((m) => pick(m)),
        fresh: { film: same.slice(0, 6), series: same.slice(6) },
        episodes: [{ media: same[7] }],
        hot: same.map((media) => ({ media, heat: 1 })),
        personal: () => [made("because", same), made("director", same), made("gems", same)],
        saved: [{ media: same[0] }, { media: same[3] }],
      }),
    );
    const shown = rows.flatMap((r) => r.items.map((i) => i.media.key));
    expect(new Set(shown).size).toBe(shown.length);
    expect(shown).toHaveLength(12);
  });

  it("know one anime under two catalogues' keys, and its seasons, as the same title", () => {
    const rows = buildHomeRows(
      input({
        going: [going({ ...show("Frieren", { kind: "anime", year: 2023 }), key: "anilist:1" })],
        fresh: { anime: [show("Frieren Season 2", { kind: "anime", year: 2026 }), show("Dandadan", { kind: "anime" })] },
        hot: [{ media: show("Frieren", { kind: "anime", year: 2023 }), heat: 1 }],
      }),
    );
    expect(rows.flatMap((r) => r.items.map((i) => i.media.title))).toEqual(["Frieren", "Dandadan"]);
  });

  it("keep two films that only share a name", () => {
    const rows = buildHomeRows(input({ hot: [film("Dune", { key: "tmdb:movie:1", year: 1984 }), film("Dune", { key: "tmdb:movie:2", year: 2021 })].map((media) => ({ media, heat: 1 })) }));
    expect(names(rows, "hot")).toEqual(["Dune", "Dune"]);
  });

  it("give someone new what is new and hot, with no question and no claim to know them", () => {
    const rows = buildHomeRows({ ...everything(), newcomer: true, going: [], episodes: [], saved: [], personal: () => [] });
    expect(ids(rows)).toEqual(["new", "hot"]);
    expect(rows[0].title).toBe("New");
  });

  it("are empty, not broken, with nothing to go on", () => {
    expect(buildHomeRows(input({ newcomer: true }))).toEqual([]);
  });
});

describe("Next up", () => {
  it("opens with what was watched last and deals suggestions in between", () => {
    const rows = buildHomeRows({ ...everything(), going: [going(film("First")), going(film("Second"))] });
    expect(names(rows, "next").slice(0, 5)).toEqual(["First", "Pick 1x", "Second", "Pick 2x", "Pick 3x"]);
    expect(rows[0].items[0].entry?.position).toBe(600);
    expect(rows[0].items[1].note).toBe("Because you watched Arrival");
  });

  it("drops nothing they have started, however much that is, and holds suggestions to a handful", () => {
    const rows = buildHomeRows({ ...everything(), going: many("Going", 20).map((m) => going(m)) });
    expect(rows[0].items.filter((i) => i.entry)).toHaveLength(20);
    expect(rows[0].items.filter((i) => !i.entry)).toHaveLength(6);
  });

  it("leaves a show with a new episode to its own row", () => {
    const s = show("Slow Horses");
    const rows = buildHomeRows(input({ going: [going(s)], episodes: [{ media: s, play: { season: 6, episode: 1 } }] }));
    expect(ids(rows)).toEqual(["episodes"]);
    expect(rows[0].items[0].play).toEqual({ season: 6, episode: 1 });
  });
});

describe("what is suggested", () => {
  it("has not been seen, turned away, saved, or still to come out", () => {
    const xs = [film("Seen"), film("Saved"), film("Not out", { releaseDate: daysAgo(-9) }), film("No picture", { poster: undefined, backdrop: undefined }), film("Good")];
    const rows = buildHomeRows(
      input({ picks: [pick(xs[0]), pick(xs[1])], fresh: { film: xs }, hot: xs.map((media) => ({ media, heat: 1 })), saved: [{ media: xs[1] }], seen: (m) => m.title === "Seen" }),
    );
    expect(ids(rows)).toEqual(["new", "list"]);
    expect(names(rows, "new")).toEqual(["Good"]);
    expect(names(rows, "list")).toEqual(["Saved"]);
  });

  it("tells the rows made from their history what is already taken", () => {
    const personal = vi.fn<HomeRowsInput["personal"]>(() => []);
    const all = { ...everything(), personal };
    buildHomeRows(all);
    const taken = personal.mock.calls[0][0];
    expect([all.going[0].media, all.picks[0].media, all.fresh.film![0], all.episodes[0].media, all.saved[0].media].map(taken)).toEqual([true, true, true, true, true]);
    expect(taken(film("Untouched"))).toBe(false);
  });
});

describe("My List", () => {
  it("holds everything saved that hasn't been started: just out first, still to come last", () => {
    const saved = [film("To come", { releaseDate: daysAgo(-30) }), film("Older"), film("Just out", { releaseDate: daysAgo(3) }), film("Started"), ...many("More", 30)];
    const rows = buildHomeRows(input({ going: [going(saved[3])], saved: saved.map((media) => ({ media })) }));
    const list = names(rows, "list");
    expect(list).toHaveLength(33);
    expect(list.slice(0, 2)).toEqual(["Just out", "Older"]);
    expect(list.at(-1)).toBe("To come");
    expect(rows.find((r) => r.id === "list")?.items[0].note).toBe("Just out");
  });

  it("counts a release as just out for 45 days, and never before its date or without one", () => {
    expect([0, 45, 46, -1].map((n) => justOut(film("x", { releaseDate: daysAgo(n) }), NOW))).toEqual([true, true, false, false]);
    expect(justOut(film("x", { releaseDate: undefined }), NOW)).toBe(false);
  });
});

describe("offline", () => {
  const disk = (media: Media, entries: HomeRowsInput["onDisk"][number]["entries"] = [{ mediaKey: media.key }]) => ({ media, canonicalKey: media.key, entries });

  it("offers only what is on this PC, what they were watching first", () => {
    const [a, b, c] = many("Disk", 3);
    const rows = buildHomeRows({ ...everything(), offline: true, onDisk: [disk(a), disk(b), disk(c)], going: [going(film("Streamed")), going(c)] });
    expect(ids(rows)).toEqual(["next"]);
    expect(names(rows, "next")).toEqual(["Disk 3x", "Disk 1x", "Disk 2x"]);
    expect(rows[0].items.map((i) => Boolean(i.entry))).toEqual([true, false, false]);
  });

  it("does not offer to resume an episode that was never downloaded", () => {
    const s = show("Silo");
    const at = (episode: number) =>
      buildHomeRows(input({ offline: true, onDisk: [disk(s, [{ mediaKey: s.key, season: 1, episode: 4 }])], going: [going(s, { season: 1, episode })] }))[0].items[0].entry?.episode;
    expect(at(4)).toBe(4);
    expect(at(5)).toBeUndefined();
  });

  it("shows what is known below that, without what they can't go on with, and no title twice", () => {
    const [a] = many("Fresh", 1);
    const known = buildHomeRows(everything());
    const here = buildHomeRows({ ...everything(), offline: true, onDisk: [disk(a)] });
    const rows = rowsWithoutInternet(here, known);
    expect(ids(rows)).toEqual(["next", ...ids(known).filter((id) => id !== "next" && id !== "episodes")]);
    const titles = rows.flatMap((r) => r.items.map((i) => i.media.title));
    expect(new Set(titles).size).toBe(titles.length);
  });

  it("has no rows when nothing was downloaded", () => {
    expect(buildHomeRows({ ...everything(), offline: true })).toEqual([]);
  });
});
