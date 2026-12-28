import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StreamCandidate } from "../sources/types";
import { SEARCH_LIMIT_MS, searchDownloadServers } from "./serverSearch";

const at = (id: string, quality: number): StreamCandidate => ({
  providerId: id, providerName: id, label: id, url: `https://${id}.example/v.m3u8`, kind: "hls", via: "direct", probe: { ok: true, latencyMs: 100, quality },
});

/** A search whose servers answer after so many ms; the ones marked `last` only once all are asked. */
function fake(plan: { at: number; c?: StreamCandidate; last?: boolean }[]) {
  const heard = new Set<() => void>();
  const candidates: StreamCandidate[] = [];
  let due = 0;
  const plant = (list: typeof plan) => {
    due += list.length;
    for (const p of list) setTimeout(() => { due--; if (p.c) candidates.push(p.c); [...heard].forEach((l) => l()); }, p.at);
  };
  let all = false;
  const session = {
    start: () => (plant(plan.filter((p) => !p.last)), session), checkAll: () => (all || plant(plan.filter((p) => p.last)), (all = true), session),
    retain: vi.fn(), release: vi.fn(), subscribe: (l: () => void) => (heard.add(l), () => heard.delete(l)),
    getSnapshot: () => ({ candidates: [...candidates], busy: due > 0, lanes: [] }),
  };
  return { session: session as never, held: session, heard };
}

/** Runs a search and says when it ended and with what. */
async function run(plan: Parameters<typeof fake>[0], quality = 2160) {
  const f = fake(plan);
  const t0 = Date.now();
  let ended: { s: number; found: string[] | undefined } | undefined;
  void searchDownloadServers(f.session, quality).done.then((r) => (ended = { s: (Date.now() - t0) / 1000, found: r?.map((c) => c.providerId) }));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.heard.size).toBe(0);
  expect(f.held.release).toHaveBeenCalledTimes(1);
  return ended!;
}

describe("looking for a server to download from", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  // Measured on a film that is there in 4K on two servers, while the download asked "1080p?".
  it("finds the 4K that answers last", async () => {
    const found = await run([{ at: 1500, c: at("vidrock", 1080) }, { at: 2300, c: at("vixsrc", 720) }, { at: 4900, c: at("vidlink", 720) }, { at: 11_600 }, { at: 24_400 }, { at: 29_600, c: at("vidcore", 2160), last: true }]);
    expect(found.found![0]).toBe("vidcore");
  });

  it("ends as soon as two servers have it, and shortly after one", async () => {
    expect((await run([{ at: 1000, c: at("a", 2160) }, { at: 1500, c: at("b", 2160) }, { at: 20_000 }])).s).toBeLessThan(2);
    expect((await run([{ at: 1000, c: at("a", 2160) }, { at: 20_000 }])).s).toBeLessThan(4);
  });

  it("gives what there is once every server has answered, or time is up", async () => {
    expect(await run([{ at: 1000, c: at("a", 1080) }, { at: 9000, last: true }])).toEqual({ s: 10, found: ["a"] });
    expect(await run([{ at: 1000, c: at("a", 1080) }, { at: 59_000 }])).toEqual({ s: SEARCH_LIMIT_MS / 1000, found: ["a"] });
    expect((await run([{ at: 500 }])).found).toEqual([]);
  });

  it("waits for something that is held out for", async () => {
    const f = fake([{ at: 100, c: at("a", 2160) }, { at: 200, c: at("b", 2160) }, { at: 5000, c: at("mine", 2160) }]);
    const s = searchDownloadServers(f.session, 2160, { hold: (_, snap) => !snap.candidates.some((c) => c.providerId === "mine") });
    let found: StreamCandidate[] | null | undefined;
    void s.done.then((r) => (found = r));
    await vi.advanceTimersByTimeAsync(4000);
    expect(found).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(found).toHaveLength(3);
  });

  it("can be stopped", async () => {
    const f = fake([{ at: 1000, c: at("a", 2160) }]);
    const s = searchDownloadServers(f.session, 2160);
    s.stop();
    expect(await s.done).toBeNull();
    expect(f.held.release).toHaveBeenCalledTimes(1);
  });
});
