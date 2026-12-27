import { afterEach, beforeEach, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({ tmdbKey: "test", region: "US" }));
vi.mock("./settings", async (original) => ({ ...(await original<typeof import("./settings")>()), getSettings: () => settings }));

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});
afterEach(() => vi.unstubAllGlobals());

it("leaves out streaming services that come without a name, which Home would otherwise crash on", async () => {
  const results = [{ provider_id: 1, display_priority: 0 }, { provider_id: 2, provider_name: "Lantern", display_priority: 2 }, { provider_id: 3, provider_name: "Harbour", display_priority: 1 }];
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ results }), { headers: { "content-type": "application/json" } })));
  const { loadWatchProviders } = await import("./tmdb");
  expect((await loadWatchProviders("movie")).map((p) => p.name)).toEqual(["Harbour", "Lantern"]);
});
