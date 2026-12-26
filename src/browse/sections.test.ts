import { describe, expect, it } from "vitest";
import type { RecommendationRow } from "../lib/recommend";
import type { Media } from "../lib/types";
import { buildGenreRows, buildSectionRows, type SectionInput } from "./sections";

const media = (n: number, x: Partial<Media> = {}): Media => ({ key: `tmdb:movie:${n}`, kind: "movie", title: `Film number ${n}`, overview: "", genres: [], poster: "/p.jpg", year: 2000 + (n % 20), releaseDate: "2010-01-01", ...x });
const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => media(from + i));
const ids = (xs: readonly { media: Media }[] = []) => xs.map((x) => Number(x.media.key.split(":")[2]));
const made = (kind: RecommendationRow["kind"], title: string, accentWord: string, items: Media[]) => ({ kind, title, accentWord, eyebrow: "Because you watched", items }) as unknown as RecommendationRow;
const build = (x: Partial<SectionInput> = {}) =>
  buildSectionRows({ lane: "film", hot: undefined, airing: undefined, top: undefined, personal: () => [], turnedAway: new Set(), seen: () => false, ...x });
const pick = { label: "Streaming service", choices: [], onPick: () => {} };

describe("the rows of a section", () => {
  it("shows a title once, except on the streaming service it is asked about", () => {
    const rows = build({
      hot: range(1, 3).map((m) => ({ media: m, heat: 1 })),
      airing: range(2, 4),
      service: { id: 8, name: "Netflix", items: range(1, 4), pick },
      top: range(1, 8),
    });
    expect(rows.map((r) => [r.title, ids(r.items)])).toEqual([
      ["Hot right now", [1, 2, 3]],
      ["In cinemas now", [4, 5]],
      ["Popular on Netflix", [1, 2, 3, 4]],
      ["Top rated", [6, 7, 8]],
    ]);
  });

  it("keeps what they watched in the week's chart and nowhere else", () => {
    const rows = build({ hot: range(1, 2).map((m) => ({ media: m, heat: 1 })), top: range(10, 3), seen: (m) => ["tmdb:movie:1", "tmdb:movie:11"].includes(m.key) });
    expect(rows.map((r) => ids(r.items))).toEqual([[1, 2], [10, 12]]);
  });

  it("leaves out what was turned away, what isn't out yet and what has no picture", () => {
    const top = [media(1), media(2), media(3, { releaseDate: "2999-01-01", year: 2999 }), media(4, { poster: undefined })];
    expect(ids(build({ top, turnedAway: new Set(["tmdb:movie:1"]) })[0].items)).toEqual([2]);
  });

  it("tells the recommender what is already on the page", () => {
    let asked: boolean[] = [];
    build({ hot: [{ media: media(1), heat: 1 }], personal: (taken) => ((asked = [taken(media(1)), taken(media(2))]), []) });
    expect(asked).toEqual([true, false]);
  });

  it("names the rows made for them in plain words, in their places", () => {
    const rows = build({
      hot: [{ media: media(1), heat: 1 }],
      top: range(90, 3),
      personal: () => [
        made("because", "", "Arrival", range(10, 3)),
        made("because", "", "Heat", range(20, 3)),
        made("theme", "Drama", "action", range(30, 3)),
        made("director", "More from", "Denis Villeneuve", range(40, 3)),
      ],
    });
    expect(rows.map((r) => r.title)).toEqual(["Hot right now", "Because you watched Arrival", "More from Denis Villeneuve", "Drama with action", "Because you watched Heat", "Top rated"]);
    expect(build({ personal: () => [made("theme", "Time Travel", "drama", range(30, 3))] })[0].title).toBe("Time Travel for you");
    expect(build({ personal: () => [made("theme", "Drama", "for you", range(30, 3))] })[0].title).toBe("Drama for you");
  });

  it("has no row too short to go through", () => {
    expect(build({ genre: { name: "Drama", items: range(1, 3) }, local: { country: "Nigeria", items: range(10, 4) } }).map((r) => r.title)).toEqual(["Popular in Nigeria"]);
  });
});

it("a genre keeps what they watched, and shows no title twice", () => {
  const rows = buildGenreRows({ popular: range(1, 4), new: range(3, 4), top: range(5, 5) }, new Set(["tmdb:movie:2"]));
  expect(rows.map((r) => [r.title, ids(r.items)])).toEqual([["Popular", [1, 3, 4]], ["Top rated", [5, 6, 7, 8, 9]]]);
});
