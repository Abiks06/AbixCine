import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Media } from "./types";

const anime = vi.fn<(q: string) => Promise<Media[]>>();
const tmdb = vi.fn<(q: string) => Promise<Media[]>>();
vi.mock("./anilist", () => ({ searchAnime: (q: string) => anime(q) }));
vi.mock("./tmdb", () => ({ searchTmdb: (q: string) => tmdb(q) }));

let id = 0;
const title = (kind: Media["kind"], name: string, year: number, rating?: number, voteCount?: number, over: Partial<Media> = {}): Media => ({
  key: kind === "anime" ? `anilist:${++id}` : `tmdb:${kind}:${++id}`, kind, title: name, year, rating, voteCount, overview: "", poster: "/p.jpg", genres: [], ...over,
});
type Row = [name: string, year: number, rating?: number, voteCount?: number, over?: Partial<Media>];
const film = (...a: Row) => title("movie", ...a);
const series = (...a: Row) => title("tv", ...a);
/** From AniList, where the count is how many people have it on their list. */
const show = (...a: Row) => title("anime", ...a);

/** What the viewer sees for `q`, when the catalogues answer with these, in this order. */
async function order(q: string, fromTmdb: Media[], fromAnilist: Media[] = []): Promise<string[]> {
  tmdb.mockResolvedValue(fromTmdb);
  anime.mockResolvedValue(fromAnilist);
  const { searchAll } = await import("./search");
  return (await searchAll(q)).map((m) => `${m.title} ${m.year}`);
}

beforeEach(() => {
  vi.resetModules(); // answers are remembered per query
  anime.mockReset();
  tmdb.mockReset();
});

describe("how many people voted", () => {
  it("puts a well-known series above a namesake with one perfect vote", async () => {
    expect(await order("dark", [series("Dark", 2024, 10, 1), series("Dark", 2017, 8.4, 7000)])).toEqual(["Dark 2017", "Dark 2024"]);
  });

  it("finds Spider-Man for 'spiderman', not the forgotten film spelled that way", async () => {
    expect((await order("spiderman", [film("Spiderman", 1990, 7, 3), film("Spider-Man", 2002, 7.3, 19_000)]))[0]).toBe("Spider-Man 2002");
  });

  it("puts a series 400 people voted for above one that two did", async () => {
    expect((await order("the office", [series("The Office", 2019, 10, 2), series("The Office", 2001, 8.5, 400)]))[0]).toBe("The Office 2001");
  });

  it("gives a well-known film the lift, not only the better rating", async () => {
    expect((await order("heat", [film("Heat", 1986, 7.9, 60), film("Heat", 1995, 7.9, 7500)]))[0]).toBe("Heat 1995");
  });

  it("measures each catalogue on its own scale", async () => {
    // 9,000 people is little on AniList and 4,000 votes is a lot on TMDB.
    expect((await order("monster", [series("Monster", 2022, 7.4, 4000)], [show("Monster", 2004, 7.5, 9000)]))[0]).toBe("Monster 2022");
    vi.resetModules();
    expect((await order("monster", [series("Monster", 2022, 7.4, 150)], [show("Monster", 2004, 7.4, 400_000)]))[0]).toBe("Monster 2004");
  });

  it("doesn't hold a missing count against a title", async () => {
    expect((await order("heat", [film("Heat", 1995, 7.9), film("Heat", 1986, 7.9, 60)]))[0]).toBe("Heat 1995");
    vi.resetModules();
    expect((await order("heat", [film("Heat", 1986, 7.9, 5), film("Heat", 1995, 7.9)]))[0]).toBe("Heat 1995");
  });
});

describe("the same words, written apart or together", () => {
  // The other title starts with exactly what was typed, and the catalogue puts it first.
  const cases: [typed: string, name: string, other: string][] = [
    ["spiderman", "Spider-Man", "Spidermania"],
    ["spider man", "Spiderman", "Spider Mania"],
    ["wall e", "WALL·E", "Wall Eater"],
    ["wall-e", "WALL·E", "Wall Eater"],
    ["walle", "WALL·E", "Wallets"],
    ["et", "E.T.", "Eternals"],
    ["swat", "S.W.A.T.", "Swatted"],
    ["mash", "M*A*S*H", "Mashed"],
    ["911", "9-1-1", "911 Calls"],
    ["spyxfamily", "SPY x FAMILY", "Spyxfamily Extra"],
    ["law and order", "Law & Order", "Law and Ordering"],
    ["spiderman into the spiderverse", "Spider-Man: Into the Spider-Verse", "Spiderman Into the Spiderverse Extra"],
  ];
  it.each(cases)("'%s' is %s", async (typed, name, other) => {
    expect((await order(typed, [film(other, 2010, 7, 900), film(name, 2010, 7, 900)]))[0]).toBe(`${name} 2010`);
  });

  it("finds the rest of the series too", async () => {
    const found = await order("spiderman", [film("A Man and a Spider", 2011, 7, 900), film("The Amazing Spider-Man", 2012, 6.7, 900), film("Spider-Man: No Way Home", 2021, 7, 900)]);
    expect(found).toEqual(["Spider-Man: No Way Home 2021", "The Amazing Spider-Man 2012", "A Man and a Spider 2011"]);
    vi.resetModules();
    expect((await order("spiderman home", [film("Home", 2015, 7, 900), film("Spider-Man: No Way Home", 2021, 7, 900)]))[0]).toBe("Spider-Man: No Way Home 2021");
  });

  it("doesn't read a short word across two others", async () => {
    expect(await order("her", [film("He Returns", 2010, 8, 9000), film("All About Her", 2012, 6, 30)])).toEqual(["All About Her 2012", "He Returns 2010"]);
  });

  it("keeps such a title when only a looser search finds it", async () => {
    tmdb.mockResolvedValue([]);
    anime.mockImplementation(async (q) => (q === "spyxfami" ? [show("SPY x FAMILY", 2022, 8.4, 500_000), show("Monster", 2004, 8.8, 400_000)] : []));
    const { searchAll } = await import("./search");
    expect((await searchAll("spyxfamily")).map((m) => m.title)).toEqual(["SPY x FAMILY"]);
  });
});

describe("what already worked", () => {
  it("puts the exact title first among titles about as well known", async () => {
    expect((await order("dark", [series("Dark Matter", 2015, 8.5, 5000), film("Dark City", 1998, 7.5, 3000), series("Dark", 2017, 8, 4000)]))[0]).toBe("Dark 2017");
  });

  it("lifts the year that was typed", async () => {
    const dunes = () => [film("Dune", 2021, 7.8, 14_000), film("Dune", 1984, 6.2, 3000)];
    expect((await order("dune", dunes()))[0]).toBe("Dune 2021");
    expect((await order("dune 1984", dunes()))[0]).toBe("Dune 1984");
    vi.resetModules();
    expect((await order("the office 2019", [series("The Office", 2005, 8.6, 4500), series("The Office", 2019, undefined, 0)]))[0]).toBe("The Office 2019");
  });

  it("puts a series or anime before a spin-off film of the same name", async () => {
    expect((await order("jujutsu kaisen", [film("Jujutsu Kaisen", 2015, 8.1, 1500)], [show("Jujutsu Kaisen", 2020, 8.3, 800_000)]))[0]).toBe("Jujutsu Kaisen 2020");
    vi.resetModules();
    expect((await order("fargo", [film("Fargo", 1996, 7.9, 8000), series("Fargo", 2014, 8.3, 2600)]))[0]).toBe("Fargo 2014");
    vi.resetModules();
    const both = [show("Jujutsu Kaisen", 2020, 8.3, 800_000), show("Jujutsu Kaisen 0", 2021, 8.3, 350_000, { format: "MOVIE" })];
    expect((await order("jujutsu kaisen 0", [], both))[0]).toBe("Jujutsu Kaisen 0 2021");
  });

  it("finds a new title nobody has voted for by its exact name", async () => {
    expect((await order("stranger", [series("Stranger Things", 2016, 8.6, 18_000), film("The Stranger", 2027, undefined, 0)]))[0]).toBe("The Stranger 2027");
  });

  it("forgives a typo", async () => {
    tmdb.mockResolvedValue([]);
    anime.mockImplementation(async (q) => (q === "kaisen" ? [show("Nihon Kaisen", 1943, 5, 300), show("JUJUTSU KAISEN", 2020, 8.3, 800_000)] : []));
    const { searchAll } = await import("./search");
    expect((await searchAll("jujutu kaisen")).map((m) => m.title)).toEqual(["JUJUTSU KAISEN"]);
  });
});
