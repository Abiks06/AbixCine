import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const answers: (() => Response)[] = [];
const json = (v: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers });
const studio = (nodes: unknown[]) => json({ data: { Studio: { media: { nodes } } } });
const node = (id: number, more = {}) => ({ id, title: { romaji: `A${id}` }, status: "FINISHED", ...more });
let asked = 0;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  localStorage.clear();
  answers.length = 0;
  asked = 0;
  vi.stubGlobal("fetch", async () => {
    asked++;
    return (answers.shift() ?? (() => studio([node(9)])))();
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("several lists of anime", () => {
  const lists = (...media: unknown[][]) => json({ data: Object.fromEntries(media.map((m, i) => [`l${i}`, { media: m }])) });
  it("take one request together, and are kept one by one", async () => {
    answers.push(() => lists([node(1, { genres: ["Drama", "Action"] }), node(8, { genres: ["Action"] })], [node(2)]), () => lists([node(3)]));
    const { animeLists, hasAnimeList } = await import("./anilist");
    const [drama, magic, old] = [{ genres: ["Drama", "Action"], sort: "POPULARITY_DESC" }, { tag: "Magic", sort: "POPULARITY_DESC" }, { from: 2000, to: 2009, sort: "SCORE_DESC" }] as const;
    expect((await animeLists([{ ...drama, genres: [...drama.genres] }, magic])).map((l) => l.map((m) => m.key))).toEqual([["anilist:1"], ["anilist:2"]]);
    expect([hasAnimeList(magic), hasAnimeList(old)]).toEqual([true, false]);
    expect((await animeLists([magic, old])).map((l) => l.map((m) => m.key))).toEqual([["anilist:2"], ["anilist:3"]]);
    expect(asked).toBe(2);
  });
});

describe("AniList's request limit", () => {
  it("asks nothing more until the time it was told to wait is over, and says so", async () => {
    answers.push(() => json({}, 429, { "retry-after": "40" }));
    const { anilistStudio } = await import("./anilist");
    await expect(anilistStudio(1)).rejects.toThrow(/Try again in 40 seconds/);
    await expect(anilistStudio(2)).rejects.toThrow(/busy/);
    expect(asked).toBe(1);
    await vi.advanceTimersByTimeAsync(41_000);
    expect(await anilistStudio(2)).toHaveLength(1);
  });

  it("sits a short wait out", async () => {
    answers.push(() => json({}, 429, { "retry-after": "2" }));
    const { anilistStudio } = await import("./anilist");
    const got = anilistStudio(1);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await got).toHaveLength(1);
    expect(asked).toBe(2);
  });

  it("leaves adult titles out of a studio's list", async () => {
    answers.push(() => studio([node(1), node(2, { isAdult: true })]));
    const { anilistStudio } = await import("./anilist");
    expect((await anilistStudio(1)).map((m) => m.key)).toEqual(["anilist:1"]);
  });
});
