import { describe, expect, it } from "vitest";
import { genreHref } from "./genre";
import { personFrom, personParam } from "./person";
import { isPersonQuery, rankPeople } from "./search";
import type { PersonHit } from "./tmdb";

describe("a person in the address", () => {
  it("round-trips, carrying the name and photo when they came along", () => {
    const nolan = { id: 525, source: "tmdb" as const, name: "Christopher Nolan", photo: "/n.jpg" };
    const search = `?person=${encodeURIComponent(personParam(nolan))}&s=2`;
    expect(personFrom(search, { person: nolan })).toBe(nolan);
    expect(personFrom(search, null)).toEqual({ id: 525, source: "tmdb", name: "" });
    // State left over from somebody else doesn't put the wrong face on them.
    expect(personFrom(search, { person: { id: 1, name: "Someone" } })?.name).toBe("");
  });

  it("handles people without an id, and nonsense", () => {
    expect(personFrom(`?person=${encodeURIComponent(personParam({ name: "Ana: B" }))}`, null)).toEqual({ name: "Ana: B" });
    for (const bad of ["", "?person=", "?person=tmdb:x", "?person=imdb:3", "?person=tmdb:-1"]) expect(personFrom(bad, null)).toBeNull();
  });
});

describe("people in search", () => {
  const p = (name: string, popularity: number, extra: Partial<PersonHit> = {}): PersonHit => ({ id: name.length, name, popularity, photo: "/x.jpg", knownFor: ["A film"], ...extra });

  it("puts the famous exact match first and drops namesakes nobody could place", () => {
    const hits = [p("Tom Hanksworth", 1), p("Tom Hanks", 60), p("Tom Hanks", 0.1, { photo: undefined }), p("Tom Hanks", 0.2, { knownFor: [] }), p("Zoe Kravitz", 90)];
    expect(rankPeople(hits, "tom hanks").map((x) => x.name)).toEqual(["Tom Hanks", "Tom Hanksworth"]);
  });

  it("only leads with a person when their name was typed", () => {
    expect(isPersonQuery(p("Christopher Nolan", 30), "christopher nol")).toBe(true);
    expect(isPersonQuery(p("Dune Smith", 30), "dune")).toBe(false);
    expect(isPersonQuery(undefined, "tom hanks")).toBe(false);
  });
});

describe("genreHref", () => {
  it("lands on the right page under the name that page uses", () => {
    expect(genreHref("tmdb:movie:1", "Science Fiction")).toBe("/movies?genre=Sci-Fi");
    expect(genreHref("tmdb:tv:1", "Action")).toBe("/series?genre=Action%20%26%20Adventure");
    expect(genreHref("anilist:1", "Slice of Life")).toBe("/anime?genre=Slice%20of%20Life");
    expect(genreHref("tmdb:movie:1", "TV Movie")).toBeUndefined();
    expect(genreHref("drive:x", "Drama")).toBeUndefined();
  });
});
