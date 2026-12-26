import { afterEach, expect, it, vi } from "vitest";
import { anilistDetail } from "./anilist";

afterEach(() => vi.unstubAllGlobals());

it("asks AniList for the voice actor's photo and keeps it beside their name", async () => {
  let query = "";
  const image = (medium: string) => ({ medium });
  vi.stubGlobal("fetch", async (_: string, o: RequestInit) => {
    query = JSON.parse(String(o.body)).query;
    const edges = [
      { role: "MAIN", node: { name: { full: "Frieren" }, image: image("f.png") }, voiceActors: [{ id: 9, name: { full: "Atsumi Tanezaki" }, image: image("a.jpg") }] },
      { role: "SUPPORTING", node: { name: { full: "Mimic" }, image: image("m.png") }, voiceActors: [] },
    ];
    return new Response(JSON.stringify({ data: { Media: { id: 5, title: { romaji: "Sousou no Frieren" }, status: "FINISHED", characters: { edges } } } }));
  });
  const { cast } = await anilistDetail("anilist:5");
  expect(query).toMatch(/voiceActors\([^)]*\)\{ id name \{ full \} image \{ medium \} \}/);
  expect(cast).toEqual([
    { id: 9, source: "anilist", name: "Frieren", character: "Main", photo: "f.png", actor: "Atsumi Tanezaki", actorPhoto: "a.jpg" },
    { source: "anilist", name: "Mimic", character: "Supporting", photo: "m.png", actor: undefined, actorPhoto: undefined },
  ]);
});
