import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAnilistCrew, buildTmdbCast, buildTmdbCrew } from "../lib/credits";
import { atFirst, knownFor, peopleOf } from "./people";
import { dimOf, largePhoto, photoDim, realPhoto } from "./photo";

const TMDB = "https://image.tmdb.org/t/p";
const ANILIST = "https://s4.anilist.co/file/anilistcdn";
const img = (p: string | null | undefined, size: string) => (p ? `${TMDB}/${size}${p}` : undefined);

describe("everyone known for a title", () => {
  it("lists a film's cast, then its makers, with a small face and a large photo each", () => {
    const cast = buildTmdbCast("movie", [{ id: 1, name: "Zendaya", character: "Chani", profile_path: "/z.jpg" }], img);
    const crew = buildTmdbCrew("movie", undefined, [
      { id: 3, name: "Greig Fraser", job: "Director of Photography", profile_path: "/g.jpg" },
      { id: 2, name: "Denis Villeneuve", job: "Screenplay" },
      { id: 2, name: "Denis Villeneuve", job: "Director" },
      { id: 4, name: "Hans Zimmer", job: "Original Music Composer" },
    ], img);
    const groups = peopleOf({ cast, crew }, false);
    expect(groups.map((g) => [g.title, g.people.map((p) => `${p.name}: ${p.role}`)])).toEqual([
      ["Cast", ["Zendaya: Chani"]],
      ["Behind the camera", ["Denis Villeneuve: Director, Screenplay", "Hans Zimmer: Composer", "Greig Fraser: Cinematographer"]],
    ]);
    expect(groups[0].people[0]).toMatchObject({
      face: `${TMDB}/w185/z.jpg`,
      photo: `${TMDB}/w500/z.jpg`,
      who: { id: 1, source: "tmdb", name: "Zendaya", photo: `${TMDB}/w185/z.jpg`, role: "as Chani" },
    });
    expect(groups[0].people[0].voice).toBeUndefined();
  });

  it("lists a series by how much of it they are in, and its creator first", () => {
    const cast = buildTmdbCast("tv", [
      { id: 1, name: "Guest", roles: [{ character: "Man", episode_count: 1 }], total_episode_count: 1 },
      { id: 2, name: "Gary Oldman", roles: [{ character: "Lamb", episode_count: 30 }], total_episode_count: 30 },
    ], img);
    const crew = buildTmdbCrew("tv", [{ id: 5, name: "Will Smith" }], [{ id: 6, name: "Mick Herron", jobs: [{ job: "Novel", episode_count: 30 }] }], img);
    expect(peopleOf({ cast, crew }, false).map((g) => g.people.map((p) => `${p.name}: ${p.role}`))).toEqual([
      ["Gary Oldman: Lamb", "Guest: Man"],
      ["Will Smith: Creator", "Mick Herron: Wrote the novel"],
    ]);
  });

  it("puts an anime's characters first, each with their voice, whose card opens", () => {
    const cast = [
      { id: 9, source: "anilist" as const, name: "Frieren", character: "Main", photo: `${ANILIST}/character/medium/f.png`, actor: "Atsumi Tanezaki", actorPhoto: `${ANILIST}/staff/medium/a.jpg` },
      { source: "anilist" as const, name: "Mimic", character: "Supporting", photo: `${ANILIST}/character/medium/m.png` },
    ];
    const crew = buildAnilistCrew([{ role: "Director", node: { id: 7, name: { full: "Keiichirou Saitou" } } }, { role: "Music", node: { id: 8, name: { full: "Evan Call" } } }]);
    const [voices, makers] = peopleOf({ cast, crew }, true);
    expect(voices.title).toBe("Characters and voices");
    expect(voices.people[0]).toEqual({
      name: "Frieren",
      role: "Voiced by Atsumi Tanezaki",
      face: `${ANILIST}/character/medium/f.png`,
      photo: `${ANILIST}/character/large/f.png`,
      voice: { name: "Atsumi Tanezaki", face: `${ANILIST}/staff/medium/a.jpg` },
      who: { id: 9, source: "anilist", name: "Atsumi Tanezaki", photo: `${ANILIST}/staff/medium/a.jpg`, role: "Voice of Frieren" },
    });
    // Nobody is known for this one, so there is no card to open: looking up the character would find a stranger.
    expect(voices.people[1]).toMatchObject({ name: "Mimic", role: "Supporting character" });
    expect(voices.people[1].who).toBeUndefined();
    expect(makers.people.map((p) => `${p.name}: ${p.role}`)).toEqual(["Keiichirou Saitou: Director", "Evan Call: Composer"]);
  });

  it("puts the actor first for an anime whose credits come from TMDB, where the photo is theirs", () => {
    const cast = buildTmdbCast("tv", [{ id: 1, name: "Atsumi Tanezaki", character: "Frieren (voice)", profile_path: "/a.jpg" }], img);
    expect(peopleOf({ cast, crew: [] }, true)).toMatchObject([{ title: "Cast", people: [{ name: "Atsumi Tanezaki", role: "Frieren (voice)" }] }]);
  });

  it("says so when there is no photo, also when AniList sends its grey stand-in", () => {
    const cast = [
      { id: 1, source: "tmdb" as const, name: "No Photo" },
      { id: 2, source: "anilist" as const, name: "Extra", photo: `${ANILIST}/character/medium/default.jpg`, actor: "Someone", actorPhoto: `${ANILIST}/staff/medium/default.jpg` },
    ];
    const crew = [{ id: 3, source: "anilist" as const, name: "Maker", job: "Director", photo: `${ANILIST}/staff/medium/default.jpg` }];
    const all = peopleOf({ cast, crew }, false).flatMap((g) => g.people);
    expect(all.map((p) => [p.name, p.role, p.face, p.photo, p.voice?.face, p.who?.photo])).toEqual([
      ["No Photo", "", undefined, undefined, undefined, undefined],
      ["Extra", "Voiced by Someone", undefined, undefined, undefined, undefined],
      ["Maker", "Director", undefined, undefined, undefined, undefined],
    ]);
  });

  it("keeps all 24 of a large cast in order, shows 12 at first, and never hides just a few", () => {
    const cast = buildTmdbCast("movie", Array.from({ length: 30 }, (_, i) => ({ id: i, name: `Actor ${i}`, order: i })), img);
    const [group] = peopleOf({ cast, crew: [] }, false);
    expect(group.people.map((p) => p.name)).toEqual(Array.from({ length: 24 }, (_, i) => `Actor ${i}`));
    expect([0, 12, 15, 16, 24].map(atFirst)).toEqual([0, 12, 15, 12, 12]);
  });

  it("leaves out a group with nobody in it", () => {
    expect(peopleOf({ cast: [], crew: [] }, false)).toEqual([]);
    expect(peopleOf({ cast: [], crew: [{ name: "Ada", job: "Director" }] }, false).map((g) => g.title)).toEqual(["Behind the camera"]);
  });
});

describe("a person's photo", () => {
  it("has a larger version at both services, and is left alone anywhere else", () => {
    expect(largePhoto(`${TMDB}/w185/z.jpg`)).toBe(`${TMDB}/w500/z.jpg`);
    expect(largePhoto(`${ANILIST}/staff/medium/a.jpg`)).toBe(`${ANILIST}/staff/large/a.jpg`);
    expect(largePhoto("https://other.test/medium/a.jpg")).toBe("https://other.test/medium/a.jpg");
    expect([largePhoto(undefined), realPhoto(""), largePhoto(`${ANILIST}/staff/medium/default.jpg`)]).toEqual([undefined, undefined, undefined]);
  });

  const flat = (v: number) => Uint8ClampedArray.from(Array.from({ length: 800 }, () => [v, v, v, 255]).flat());
  it("is dimmed the brighter it is, but never so far that a face looks switched off", () => {
    expect([dimOf(flat(0)), dimOf(flat(60)), dimOf(flat(92))]).toEqual([1, 1, 1]);
    expect(dimOf(flat(115))).toBeCloseTo(0.8, 2);
    expect(dimOf(flat(255))).toBe(0.68);
  });
});

describe("reading a photo's brightness", () => {
  let light = 255;
  beforeEach(() => {
    light = 255;
    vi.stubGlobal("createImageBitmap", async () => ({ close() {} }));
    vi.stubGlobal("OffscreenCanvas", class {
      getContext = () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(3200).fill(light) }) });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("reads each photo once", async () => {
    const get = vi.fn(async () => new Response("x"));
    vi.stubGlobal("fetch", get);
    expect(await Promise.all([photoDim("https://p.test/1"), photoDim("https://p.test/1")])).toEqual([0.68, 0.68]);
    light = 0;
    expect(await photoDim("https://p.test/1")).toBe(0.68);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("asks again past the browser's copy that can't be read", async () => {
    const asked: unknown[] = [];
    vi.stubGlobal("fetch", async (_: string, o: RequestInit) => {
      asked.push(o.cache);
      if (o.cache === "default") throw new TypeError("Failed to fetch");
      return new Response("x");
    });
    expect(await photoDim("https://p.test/2")).toBe(0.68);
    expect(asked).toEqual(["default", "reload"]);
  });

  it("leaves a photo as it is when it can't be read, and tries again the next time", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 404 }));
    expect(await photoDim("https://p.test/3")).toBe(1);
    vi.stubGlobal("fetch", async () => new Response("x"));
    expect(await photoDim("https://p.test/3")).toBe(0.68);
  });
});

describe("the names on the title page", () => {
  const film = { key: "tmdb:movie:1", kind: "movie" as const, cast: [], crew: [] };
  const say = (d: Parameters<typeof knownFor>[0], anime = false) => {
    const { made, leads } = knownFor(d, anime);
    return [made && `${made.words} ${made.person.name}`, ...leads.map((p) => p.name)];
  };
  const cast = (...names: string[]) => names.map((name, id) => ({ id, name }));

  it("are the director and the first two in it", () => {
    const crew = [{ id: 8, name: "Hans Zimmer", job: "Composer" }, { id: 9, name: "Denis Villeneuve", job: "Director, Screenplay" }];
    expect(say({ ...film, cast: cast("Zendaya", "Austin Butler", "Florence Pugh"), crew })).toEqual(["Directed by Denis Villeneuve", "Zendaya", "Austin Butler"]);
    expect(say({ ...film, crew })).toEqual(["Directed by Denis Villeneuve"]);
    expect(say(film)).toEqual([undefined]);
  });
  it("are the same people as in Details, so that it can open at them", () => {
    const d = { ...film, cast: [{ id: 1, name: "Zendaya", character: "Chani" }], crew: [{ id: 9, name: "Denis Villeneuve", job: "Director", jobs: ["Director", "Screenplay"] }] };
    const { made, leads } = knownFor(d, false);
    expect([...leads, made!.person]).toEqual(peopleOf(d, false).flatMap((g) => g.people));
  });
  it("are a series' creator, and an anime's director and characters", () => {
    expect(say({ ...film, kind: "tv", key: "tmdb:tv:1", crew: [{ id: 1, name: "Will Smith", job: "Creator" }, { id: 2, name: "James Hawes", job: "Director" }] })).toEqual(["Created by Will Smith"]);
    expect(say({ ...film, kind: "anime", key: "anilist:1", cast: [{ id: 1, name: "Frieren", actor: "Atsumi Tanezaki" }], crew: [{ id: 2, name: "Keiichirou Saitou", job: "Director" }] }, true)).toEqual(["Directed by Keiichirou Saitou", "Frieren"]);
  });
  it("name someone who directs themselves once", () => {
    expect(say({ ...film, cast: cast("Greta Gerwig", "Laurie Metcalf"), crew: [{ id: 5, name: "Greta Gerwig", job: "Director" }] })).toEqual(["Directed by Greta Gerwig", "Laurie Metcalf"]);
  });
  it("are fewer when they are long, never none", () => {
    const long = "Bartholomew Maximilian Featherstonehaugh-Cholmondeley the Younger III";
    expect(say({ ...film, cast: cast("Christopher Mintz-Plasse", "Chloe Grace Moretz"), crew: [{ id: 5, name: "Bartholomew Featherstone", job: "Director" }] })).toEqual(["Directed by Bartholomew Featherstone"]);
    expect(say({ ...film, cast: cast(long, "Al") })).toEqual([undefined, long]);
  });
});
