import { describe, expect, it } from "vitest";
import { actingCredits, authoredCredits, buildAnilistCrew, buildTmdbCast, buildTmdbCrew, curatePersonCredits, directedCredits, findCrew, hasJob, leadJob, type TmdbPersonCreditRaw } from "./credits";
import type { Media } from "./types";

const img = (p: string | null | undefined) => (p ? `img${p}` : undefined);

describe("TMDB crew", () => {
  it("keeps the Director credit for a writer-director and matches it exactly", () => {
    const crew = buildTmdbCrew("movie", undefined, [
      { id: 525, name: "Christopher Nolan", job: "Screenplay" },
      { id: 525, name: "Christopher Nolan", job: "Director" },
      { id: 525, name: "Christopher Nolan", job: "Producer" },
      { id: 556, name: "Emma Thomas", job: "Producer" },
      { id: 1, name: "Someone", job: "Executive Producer" },
    ], img);
    const nolan = crew.find((c) => c.id === 525)!;
    expect(nolan.jobs).toEqual(["Director", "Screenplay", "Producer"]);
    expect(nolan.job).toBe("Director, Screenplay, Producer");
    expect(findCrew(crew, leadJob({ key: "tmdb:movie:27205", kind: "movie" }).re)[0]?.name).toBe("Christopher Nolan");
    expect(crew.some((c) => c.name === "Someone")).toBe(false);
    // Older cached records only have the merged string.
    expect(hasJob({ job: "Director, Screenplay" }, /^Director$/)).toBe(true);
  });

  it("keeps two people who share a name apart", () => {
    const crew = buildTmdbCrew("movie", undefined, [
      { id: 10, name: "John Smith", job: "Director" },
      { id: 11, name: "John Smith", job: "Original Music Composer" },
    ], img);
    expect(crew).toHaveLength(2);
    expect(crew.map((c) => c.id)).toEqual([10, 11]);
  });

  it("lists series creators first and leaves out one-episode directors", () => {
    const crew = buildTmdbCrew(
      "tv",
      [{ id: 1, name: "Vince Gilligan" }],
      [
        { id: 2, name: "One-off Director", jobs: [{ job: "Director", episode_count: 1 }] },
        { id: 3, name: "Regular Director", jobs: [{ job: "Director", episode_count: 9 }] },
        { id: 4, name: "Composer", jobs: [{ job: "Original Music Composer", episode_count: 62 }] },
      ],
      img,
    );
    expect(crew[0].name).toBe("Vince Gilligan");
    expect(crew.map((c) => c.name)).not.toContain("One-off Director");
    expect(crew.map((c) => c.name)).toContain("Regular Director");
  });

  it("uses Creator, not Director, as the lead for TMDB series including anime stored on TMDB", () => {
    expect(leadJob({ key: "tmdb:tv:1429", kind: "anime" }).label).toBe("Created by");
    expect(leadJob({ key: "anilist:16498", kind: "anime" }).re.test("Chief Director")).toBe(true);
    expect(leadJob({ key: "anilist:199", kind: "anime", format: "MOVIE" }).label).toBe("Director");
  });
});

describe("TMDB series cast", () => {
  it("orders aggregate cast by episodes and drops guests once the list is long", () => {
    const raw = [
      ...Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, name: `Guest ${i}`, total_episode_count: 1, order: i, roles: [{ character: "Guest", episode_count: 1 }] })),
      { id: 1, name: "Lead", total_episode_count: 62, order: 20, roles: [{ character: "Walter", episode_count: 62 }] },
      { id: 2, name: "Second", total_episode_count: 40, order: 0, roles: [{ character: "", episode_count: 2 }, { character: "Jesse", episode_count: 38 }] },
    ];
    const cast = buildTmdbCast("tv", raw, img);
    expect(cast.map((c) => c.name)).toEqual(["Lead", "Second"]);
    expect(cast[1].character).toBe("Jesse");
  });

  it("keeps the whole cast of a show with one episode so far", () => {
    const raw = Array.from({ length: 14 }, (_, i) => ({ id: i, name: `Actor ${i}`, total_episode_count: 1, order: i, roles: [{ character: "Someone", episode_count: 1 }] }));
    expect(buildTmdbCast("tv", raw, img)).toHaveLength(14);
  });
});

describe("TMDB person filmography", () => {
  const toMedia = (r: TmdbPersonCreditRaw & { title?: string }): Media => ({
    key: `tmdb:${r.media_type ?? "movie"}:${r.id}`,
    kind: r.media_type === "tv" ? "tv" : "movie",
    title: r.title ?? String(r.id),
    overview: "",
    genres: [],
    poster: "/p.jpg",
    rating: r.vote_average,
  });

  it("drops executive-producer, self and archive credits and ranks directing work first", () => {
    const credits = curatePersonCredits(
      "Directing",
      [
        { id: 3, media_type: "movie", character: "Himself", vote_count: 900, vote_average: 7, genre_ids: [99] },
        { id: 4, media_type: "movie", character: "Self (archive footage)", vote_count: 50000, vote_average: 8 },
        { id: 5, media_type: "tv", character: "Guest", episode_count: 1, vote_count: 5000, vote_average: 8 },
        { id: 6, media_type: "movie", character: "Cameo", order: 40, vote_count: 30000, vote_average: 7.9 },
      ],
      [
        { id: 1, media_type: "movie", job: "Director", department: "Directing", vote_count: 20000, vote_average: 8.4 },
        { id: 1, media_type: "movie", job: "Screenplay", department: "Writing", vote_count: 20000, vote_average: 8.4 },
        { id: 2, media_type: "movie", job: "Executive Producer", department: "Production", vote_count: 40000, vote_average: 7.6 },
        { id: 7, media_type: "movie", job: "Thanks", department: "Crew", vote_count: 40000, vote_average: 7.6 },
      ],
      toMedia,
    );
    const keys = credits.map((c) => c.key);
    expect(keys[0]).toBe("tmdb:movie:1");
    expect(credits[0].role).toBe("Director · Screenplay");
    expect(keys).not.toContain("tmdb:movie:2");
    expect(keys).not.toContain("tmdb:movie:3");
    expect(keys).not.toContain("tmdb:movie:4");
    expect(keys).not.toContain("tmdb:tv:5");
    expect(keys).not.toContain("tmdb:movie:7");
  });
});

describe("who made it", () => {
  const toMedia = (r: TmdbPersonCreditRaw): Media => ({ key: `tmdb:${r.media_type}:${r.id}`, kind: r.media_type as "movie" | "tv", title: String(r.id), overview: "", genres: [], poster: "/p.jpg" });
  const raw = (id: number, over: Partial<TmdbPersonCreditRaw>): TmdbPersonCreditRaw => ({ id, media_type: "movie", vote_count: 9000, vote_average: 8, ...over });
  const keys = (list: { key: string }[]) => list.map((c) => c.key).sort();
  const crew = (id: number, job: string, department = "Directing", over: Partial<TmdbPersonCreditRaw> = {}) => raw(id, { job, department, ...over });

  it("gives a director only the films they directed", () => {
    const credits = curatePersonCredits(
      "Directing",
      [
        raw(20, { character: "Self - Director" }),
        raw(21, { character: "Himself (voice)" }),
        raw(22, { character: "Self / Interviewee" }),
        raw(23, { character: "Barman", order: 30 }),
        raw(24, { character: "Herself the Elf" }),
      ],
      [
        crew(1, "Director"),
        crew(1, "Writer", "Writing"),
        crew(2, "Writer", "Writing"),
        crew(3, "Director of Photography", "Camera"),
        crew(4, "Director", "Directing", { video: true }),
        crew(5, "Director", "Directing", { media_type: "tv", episode_count: 4 }),
        crew(6, "Creator", "Creator", { media_type: "tv" }),
      ],
      toMedia,
    );
    expect(keys(credits)).toEqual(["tmdb:movie:1", "tmdb:movie:2", "tmdb:movie:23", "tmdb:movie:24", "tmdb:movie:3", "tmdb:tv:5", "tmdb:tv:6"]);
    expect(keys(authoredCredits(credits))).toEqual(["tmdb:movie:1", "tmdb:tv:6"]);
    expect(keys(directedCredits(credits))).toEqual(["tmdb:movie:1", "tmdb:tv:5"]);
    expect(credits.find((c) => c.key === "tmdb:movie:1")).toMatchObject({ role: "Director · Writer", jobs: ["Director", "Writer"] });
  });

  it("adds series a creator wrote only when the row would be short", () => {
    const wrote = [1, 2, 3].map((n) => crew(n, "Writer", "Writing", { media_type: "tv", episode_count: 9 }));
    const made = (n: number) => Array.from({ length: n }, (_, i) => crew(10 + i, "Creator", "Creator", { media_type: "tv" }));
    const of = (n: number) => curatePersonCredits("Writing", [], [...wrote, ...made(n)], toMedia);
    expect(authoredCredits(of(1), true)).toHaveLength(4);
    expect(authoredCredits(of(4), true)).toHaveLength(4);
    expect(authoredCredits(of(1))).toHaveLength(1);
  });

  it("keeps an actor's own parts, including in films they also directed", () => {
    const credits = curatePersonCredits("Acting", [raw(1, { character: "Jack" }), raw(2, { character: "Bill" })], [crew(1, "Director"), crew(3, "Director")], toMedia);
    expect(keys(actingCredits(credits))).toEqual(["tmdb:movie:1", "tmdb:movie:2"]);
  });
});

describe("AniList staff", () => {
  it("drops per-episode directors and animation directors and merges a person's roles", () => {
    const crew = buildAnilistCrew([
      { role: "Original Creator", node: { id: 1, name: { full: "Author" } } },
      { role: "Director (ep 5)", node: { id: 2, name: { full: "Episode Person" } } },
      { role: "Animation Director (eps 1-3)", node: { id: 3, name: { full: "Animator" } } },
      { role: "Director", node: { id: 4, name: { full: "Series Director" } } },
      { role: "Series Composition", node: { id: 4, name: { full: "Series Director" } } },
      { role: "Script (ep 2)", node: { id: 5, name: { full: "Writer" } } },
    ]);
    expect(crew.map((c) => c.name)).toEqual(["Series Director", "Author"]);
    expect(crew[0].jobs).toEqual(["Director", "Series Composition"]);
    expect(crew[0].job).toBe("Director, Series Composition");
  });
});
