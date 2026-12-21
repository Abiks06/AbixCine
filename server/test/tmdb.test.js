// The TMDB allow-list, without a database or a real TMDB call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { tmdbProxy } from "../src/tmdb.js";

/** Send one request through the proxy; returns its status and the parameters TMDB would have got. */
async function ask(path, query = {}) {
  process.env.TMDB_KEY = "test";
  const realFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url) => {
    sent = new URL(url);
    return new Response("{}");
  };
  let status = 200;
  const reply = { code: (c) => ((status = c), reply), header: () => reply, send: () => reply };
  try {
    await tmdbProxy({ params: { "*": path }, query }, reply);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.TMDB_KEY;
  }
  return { status, path: sent?.pathname, params: Object.fromEntries(sent?.searchParams ?? []) };
}

test("streaming service lists and shelves get through whole", async () => {
  for (const kind of ["movie", "tv"]) {
    const r = await ask(`watch/providers/${kind}`, { watch_region: "NG" });
    assert.equal(r.status, 200);
    assert.equal(r.path, `/3/watch/providers/${kind}`);
    assert.equal(r.params.watch_region, "NG");
  }
  const shelf = { with_watch_providers: "8", watch_region: "NG", with_watch_monetization_types: "flatrate|free|ads", "vote_count.lte": "6000" };
  const { params } = await ask("discover/movie", shelf);
  for (const [k, v] of Object.entries(shelf)) assert.equal(params[k], v);
});

test("a shelf of one person's work gets through whole", async () => {
  const shelf = { with_people: "525", with_crew: "525", sort_by: "popularity.desc" };
  const { params } = await ask("discover/movie", shelf);
  for (const [k, v] of Object.entries(shelf)) assert.equal(params[k], v);
});

test("anything else stays out", async () => {
  for (const path of ["watch/providers/regions", "account/1", "movie/1/reviews"]) assert.equal((await ask(path)).status, 400);
  assert.equal("cachebuster" in (await ask("movie/550", { cachebuster: "1" })).params, false);
});
