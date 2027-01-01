import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setConnectivityFetcher, checkReachable } from "../lib/connectivity";
import { SEARCH_LIMIT_MS } from "../lib/serverSearch";
import { getSettings, updateSettings } from "../lib/settings";
import type { PlaybackRequest } from "../lib/types";
import { chance4k, CIRCUIT_STREAK_THRESHOLD, getHealth, isCircuitOpen, lastPick, record4k, recordLookup, recordLookupFailure, recordPlayback, resetHealth } from "./health";
import { isBelowHd } from "./hd";
import { candKey, score } from "./registry";
import { acquireSession, invalidateSessions, SourceSession, type SessionDeps } from "./session";
import type { LookupContext, SourceProvider, StreamCandidate, StreamIdentity } from "./types";

vi.mock("./native", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./native")>()),
  native: true,
}));

const request = (key = "tmdb:movie:1"): PlaybackRequest => ({
  media: { key, kind: "movie", title: "Test", overview: "", genres: [] },
});

const direct = (pid: string, n = 1): StreamCandidate => ({
  providerId: pid,
  providerName: pid,
  label: pid,
  url: `https://${pid}.example/${n}.m3u8`,
  kind: "hls",
  via: "direct",
});

const embed = (pid: string): StreamCandidate => ({
  providerId: pid,
  providerName: pid,
  label: pid,
  url: `https://${pid}.example/embed`,
  pageUrl: `https://${pid}.example/embed`,
  kind: "embed",
  via: "embed",
});

const provider = (
  id: string,
  category: SourceProvider["category"],
  found: StreamCandidate[] | (() => Promise<StreamCandidate[]>),
  priority = category === "embed" ? 15 : 24,
): SourceProvider => ({
  id,
  name: id,
  category,
  priority,
  isEnabled: () => true,
  find: () => (typeof found === "function" ? found() : Promise.resolve(found)),
});

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(new DOMException("Aborted", "AbortError"))), { once: true });
  });

type Plan = Record<string, { ms?: number; ok?: boolean; quality?: number; error?: string }>;

/** A fake checker: each provider answers after `ms` with ok / not ok. Records what was checked. */
function checker(plan: Plan) {
  const calls: string[] = [];
  const run = async (c: StreamCandidate, signal: AbortSignal): Promise<StreamCandidate> => {
    calls.push(c.providerId);
    const p = plan[c.providerId] ?? {};
    try {
      await sleep(p.ms ?? 10, signal);
    } catch {
      return { ...c, probe: { ok: false, latencyMs: 0, error: "AbortError" } };
    }
    if (p.ok === false) return { ...c, probe: { ok: false, latencyMs: p.ms ?? 10, error: p.error ?? "no stream" } };
    const captured = c.kind === "embed" ? { url: `https://cdn.example/${c.providerId}.m3u8`, kind: "hls" as const, via: "sniffed" as const } : {};
    return { ...c, ...captured, probe: { ok: true, latencyMs: p.ms ?? 10, quality: p.quality ?? 1080 } };
  };
  return { calls, run };
}

function make(providers: SourceProvider[], plan: Plan = {}, extra: Partial<SessionDeps> = {}) {
  const check = checker(plan);
  const confirm = vi.fn(async () => ({ ok: true }) as { ok: boolean; quality?: number; error?: string });
  const session = new SourceSession(request(), {
    providers,
    settings: getSettings(),
    probe: check.run,
    capture: check.run,
    confirm,
    ...extra,
  });
  return { session, calls: check.calls, confirm };
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  __setConnectivityFetcher(() => Promise.resolve({}));
});

afterEach(() => {
  vi.useRealTimers();
  invalidateSessions();
  resetHealth();
  localStorage.clear();
});

describe("source session: picking", () => {
  it("plays a direct stream without capturing a single embed page", async () => {
    const { session, calls } = make(
      [provider("vidlink-direct", "external", [direct("vidlink-direct")]), provider("vidfast", "embed", [embed("vidfast")]), provider("vidnest", "embed", [embed("vidnest")])],
      { "vidlink-direct": { ms: 200 } },
    );
    session.start(1);
    await tick(600);
    const snap = session.getSnapshot();
    expect(snap.pick?.providerId).toBe("vidlink-direct");
    expect(snap.phase).toBe("picked");
    expect(calls).toEqual(["vidlink-direct"]);
    expect(snap.waiting).toBe(2);
    await tick(10_000);
    expect(calls).toEqual(["vidlink-direct"]);
  });

  it("starts capturing embeds once direct sources have answered with nothing", async () => {
    const { session, calls } = make(
      [provider("vidlink-direct", "external", []), provider("vidfast", "embed", [embed("vidfast")])],
      { vidfast: { ms: 400 } },
    );
    session.start(1);
    await tick(50);
    expect(calls).toEqual(["vidfast"]);
    await tick(500);
    expect(session.getSnapshot().pick?.providerId).toBe("vidfast");
    expect(session.getSnapshot().pick?.via).toBe("sniffed");
  });

  it("stops waiting for a slow direct source after the hold and races the embeds", async () => {
    const { session, calls } = make(
      [provider("slow", "external", () => sleep(6000).then(() => [direct("slow")])), provider("vidfast", "embed", [embed("vidfast")])],
      { vidfast: { ms: 300 } },
    );
    session.start(1);
    await tick(1000);
    expect(calls).toEqual([]);
    await tick(1000);
    expect(calls).toEqual(["vidfast"]);
    await tick(400);
    expect(session.getSnapshot().pick?.providerId).toBe("vidfast");
  });

  it("waits a moment for a better stream that is about to land, but not for a worse one", async () => {
    const better = make(
      [provider("jellyfin", "external", [direct("jellyfin")], 20), provider("vidrock", "external", [direct("vidrock")], 24.5)],
      { jellyfin: { ms: 100, quality: 480 }, vidrock: { ms: 250, quality: 1080 } },
    );
    better.session.start(1);
    await tick(120);
    expect(better.session.getSnapshot().pick).toBeUndefined();
    await tick(300);
    expect(better.session.getSnapshot().pick?.providerId).toBe("vidrock");
  });

  it("gives a 4K stream time to land when the viewer prefers 4K, and only then", async () => {
    const pickWith = async (preferredQuality: number) => {
      const { session } = make(
        [provider("a", "external", [{ ...direct("a"), quality: 1080 }]), provider("b", "external", [{ ...direct("b"), quality: 2160 }])],
        { a: { ms: 100 }, b: { ms: 1500, quality: 2160 } },
        { settings: { ...getSettings(), preferredQuality } },
      );
      session.start(1);
      await tick(1200);
      const early = session.getSnapshot().pick?.providerId;
      await tick(1000);
      return [early, session.getSnapshot().pick?.providerId];
    };
    expect(await pickWith(1080)).toEqual(["a", "a"]);
    expect(await pickWith(2160)).toEqual([undefined, "b"]);
  });

  it("plays a server's early answer while the rest of its lookup goes on", async () => {
    const slow = { ...provider("cinejoy", "external", []), find: async (_r: unknown, _s: unknown, signal: AbortSignal, ctx?: LookupContext) => {
      ctx?.found?.([direct("cinejoy")]);
      await new Promise((r) => setTimeout(r, 5000));
      expect(signal.aborted).toBe(false);
      return [direct("cinejoy"), direct("cinejoy", 2)];
    } } as SourceProvider;
    const { session } = make([slow], { cinejoy: { ms: 100, quality: 1080 } });
    session.start(1);
    await tick(800);
    expect(session.getSnapshot().pick?.providerId).toBe("cinejoy");
    await tick(5000);
    expect(session.getSnapshot().candidates.filter((c) => c.providerId === "cinejoy")).toHaveLength(2);
  });

  it("waits for the slow 4K server when 4K is wanted, but not without end", async () => {
    const pickWith = async (preferredQuality: number, answersAfter: number) => {
      const late = { ...provider("cinejoy", "external", []), find: async () => {
        await new Promise((r) => setTimeout(r, answersAfter));
        return [direct("cinejoy")];
      } } as SourceProvider;
      const { session } = make(
        [provider("a", "external", [{ ...direct("a"), quality: 1080 }]), late],
        { a: { ms: 100 }, cinejoy: { ms: 300, quality: 2160 } },
        { settings: { ...getSettings(), preferredQuality } },
      );
      session.start(1);
      await tick(7000);
      return session.getSnapshot().pick?.providerId;
    };
    expect(await pickWith(2160, 4500)).toBe("cinejoy");
    expect(await pickWith(1080, 4500)).toBe("a");
    expect(await pickWith(2160, 20_000)).toBe("a");
  });

  it("doesn't wait long for a 4K stream that never answers", async () => {
    const { session } = make(
      [provider("a", "external", [{ ...direct("a"), quality: 1080 }]), provider("b", "external", [{ ...direct("b"), quality: 2160 }])],
      { a: { ms: 100 }, b: { ms: 7000, quality: 2160 } },
      { settings: { ...getSettings(), preferredQuality: 2160 } },
    );
    session.start(1);
    await tick(2900);
    expect(session.getSnapshot().pick?.providerId).toBe("a");
  });

  it("waits for a 4K-capable provider still searching when 4K is preferred", async () => {
    const { session } = make(
      [
        provider("a", "external", [{ ...direct("a"), quality: 1080 }]),
        provider("stremio", "external", () => sleep(1200).then(() => [{ ...direct("stremio"), quality: 2160 }])),
      ],
      { a: { ms: 100 }, stremio: { ms: 100, quality: 2160 } },
      { settings: { ...getSettings(), preferredQuality: 2160 } },
    );
    session.start(1);
    await tick(1000);
    expect(session.getSnapshot().pick).toBeUndefined();
    await tick(1000);
    expect(session.getSnapshot().pick?.providerId).toBe("stremio");
  });

  it("commits immediately once a 4K-capable searching lane finishes empty", async () => {
    const { session } = make(
      [
        provider("a", "external", [{ ...direct("a"), quality: 1080 }]),
        provider("stremio", "external", () => sleep(600).then(() => [])),
      ],
      { a: { ms: 100 } },
      { settings: { ...getSettings(), preferredQuality: 2160 } },
    );
    session.start(1);
    await tick(400);
    expect(session.getSnapshot().pick).toBeUndefined();
    await tick(350);
    expect(session.getSnapshot().pick?.providerId).toBe("a");
  });

  it("does not wait the 4K grace window for non-4K searching lanes or when 1080p is preferred", async () => {
    const nonUhd = make(
      [
        provider("a", "external", [{ ...direct("a"), quality: 1080 }]),
        provider("other", "external", () => sleep(2000).then(() => [{ ...direct("other"), quality: 1080 }])),
      ],
      { a: { ms: 100 }, other: { ms: 100, quality: 1080 } },
      { settings: { ...getSettings(), preferredQuality: 2160 } },
    );
    nonUhd.session.start(1);
    await tick(800);
    expect(nonUhd.session.getSnapshot().pick?.providerId).toBe("a");

    const hdPref = make(
      [
        provider("a", "external", [{ ...direct("a"), quality: 1080 }]),
        provider("stremio", "external", () => sleep(2000).then(() => [{ ...direct("stremio"), quality: 2160 }])),
      ],
      { a: { ms: 100 }, stremio: { ms: 100, quality: 2160 } },
      { settings: { ...getSettings(), preferredQuality: 1080 } },
    );
    hdPref.session.start(1);
    await tick(800);
    expect(hdPref.session.getSnapshot().pick?.providerId).toBe("a");
  });

  it("never commits to a stream whose first segment won't load", async () => {
    const confirm = vi.fn(async (c: StreamCandidate) => (c.providerId === "vidrock" ? { ok: false, error: "segment HTTP 403" } : { ok: true }));
    const { session } = make(
      [provider("vidrock", "external", [direct("vidrock")], 25), provider("vixsrc", "external", [direct("vixsrc")], 23)],
      { vidrock: { ms: 50 }, vixsrc: { ms: 60 } },
      { confirm },
    );
    session.start(1);
    await tick(800);
    const snap = session.getSnapshot();
    expect(snap.pick?.providerId).toBe("vixsrc");
    expect(session.find("vidrock")?.probe).toMatchObject({ ok: false, error: "segment HTTP 403" });
  });

  it("treats a slow first-segment check as inconclusive and plays anyway", async () => {
    const confirm = vi.fn((_c: StreamCandidate, signal: AbortSignal) => sleep(60_000, signal).then(() => ({ ok: true })));
    const { session } = make([provider("vidrock", "external", [direct("vidrock")])], { vidrock: { ms: 50 } }, { confirm });
    session.start(1);
    await tick(3000);
    expect(session.getSnapshot().pick).toBeUndefined();
    await tick(1000);
    expect(session.getSnapshot().pick?.providerId).toBe("vidrock");
  });

  it("prefers a stream that proved itself over one whose first segment timed out", async () => {
    const confirm = vi.fn((c: StreamCandidate, signal: AbortSignal) =>
      c.providerId === "vidrock" ? sleep(60_000, signal).then(() => ({ ok: true })) : Promise.resolve({ ok: true }));
    const { session } = make(
      [provider("vidrock", "external", [direct("vidrock")], 30), provider("castle", "external", [direct("castle")], 10)],
      { vidrock: { ms: 50 }, castle: { ms: 60 } },
      { confirm },
    );
    session.start(1);
    await tick(3400);
    expect(session.getSnapshot().pick).toBeUndefined();
    await tick(400);
    expect(session.getSnapshot().pick?.providerId).toBe("castle");
  });

  it("gives an unproven stream its chance after a few seconds when the others are still busy", async () => {
    const confirm = vi.fn((_c: StreamCandidate, signal: AbortSignal) => sleep(60_000, signal).then(() => ({ ok: true })));
    const { session } = make(
      [provider("vidrock", "external", [direct("vidrock")]), provider("vidfast", "embed", [embed("vidfast")])],
      { vidrock: { ms: 50 }, vidfast: { ms: 30_000 } },
      { confirm },
    );
    session.start(1);
    await tick(6000);
    expect(session.getSnapshot().pick).toBeUndefined();
    await tick(2500);
    expect(session.getSnapshot().pick?.providerId).toBe("vidrock");
  });

  it("takes another ready stream when the best one's first segment is slow to come", async () => {
    const confirm = vi.fn(async (c: StreamCandidate) => {
      const segTtfbMs = c.providerId === "vidrock" ? 3000 : 200;
      await sleep(segTtfbMs);
      return { ok: true, segTtfbMs };
    });
    const plan = { vidrock: { ms: 20 }, castle: { ms: 20 } };
    const both = [provider("vidrock", "external", [direct("vidrock")], 30), provider("castle", "external", [direct("castle")], 20)];
    const { session } = make(both, plan, { confirm });
    session.start(1);
    await tick(4000);
    expect(session.getSnapshot().pick?.providerId).toBe("castle");
    // With no other stream, slow is still fine.
    const alone = make(both.slice(0, 1), plan, { confirm }).session;
    alone.start(1);
    await tick(4000);
    expect(alone.getSnapshot().pick?.providerId).toBe("vidrock");
  });

  it("holds a stream back when its first check shows it is SD", async () => {
    const confirm = vi.fn(async (c: StreamCandidate) => {
      await sleep(100);
      return { ok: true, quality: c.providerId === "vidrock" ? 480 : 1080 };
    });
    const check = async (c: StreamCandidate) => ({ ...c, probe: { ok: true, latencyMs: 20 } });
    const { session } = make(
      [provider("vidrock", "external", [direct("vidrock")], 30), provider("castle", "external", [direct("castle")], 20)],
      {},
      { confirm, probe: check },
    );
    session.start(1);
    await tick(500);
    expect(session.getSnapshot().pick?.providerId).toBe("castle");
  });

  it("reports empty with each provider's outcome when nothing is found", async () => {
    const { session } = make([
      provider("a", "external", []),
      provider("b", "external", () => Promise.reject(new Error("boom"))),
      provider("c", "embed", [embed("c")]),
    ], { c: { ok: false } });
    session.start(1);
    const picked = session.picked();
    await tick(3000);
    expect(await picked).toBeNull();
    const snap = session.getSnapshot();
    expect(snap.phase).toBe("empty");
    expect(Object.fromEntries(snap.lanes.map((l) => [l.providerId, l.status]))).toEqual({ a: "empty", b: "error", c: "found" });
    expect(snap.failed).toBe(1);
  });
});

describe("source session: HD first, SD only when there is nothing else", () => {
  it("passes over a ready SD stream for an HD one that takes longer", async () => {
    const { session } = make(
      [provider("castle", "external", [direct("castle")], 30), provider("vidfast", "embed", [embed("vidfast")])],
      { castle: { ms: 50, quality: 480 }, vidfast: { ms: 6000, quality: 1080 } },
    );
    session.start(1);
    await tick(5000);
    expect(session.getSnapshot().pick).toBeUndefined();
    await tick(4000);
    expect(session.getSnapshot().pick?.providerId).toBe("vidfast");
    expect(session.getSnapshot().ready).toBe(1);
  });

  it("plays SD once every server has answered without HD", async () => {
    const { session } = make(
      [provider("castle", "external", [direct("castle")], 30), provider("vidfast", "embed", [embed("vidfast")])],
      { castle: { ms: 50, quality: 480 }, vidfast: { ms: 6000, ok: false } },
    );
    session.start(1);
    await tick(5000);
    expect(session.getSnapshot().pick).toBeUndefined();
    await tick(4000);
    const snap = session.getSnapshot();
    expect(snap.phase).toBe("picked");
    expect(snap.pick?.providerId).toBe("castle");
  });

  it("plays the SD stream at once when the viewer asks for it", async () => {
    const { session } = make(
      [provider("castle", "external", [direct("castle")], 30), provider("vidfast", "embed", [embed("vidfast")])],
      { castle: { ms: 50, quality: 480 }, vidfast: { ms: 60_000 } },
    );
    session.start(1);
    await tick(500);
    session.pickNow();
    await tick(50);
    expect(session.getSnapshot().pick?.providerId).toBe("castle");
  });

  it("treats a stream of unknown size as HD, and the viewer's own files as they are", async () => {
    const { session } = make([provider("jellyfin", "local", [{ ...direct("jellyfin"), kind: "file" }], 20)], { jellyfin: { ms: 50, quality: 480 } });
    session.start(1);
    await tick(500);
    expect(session.getSnapshot().pick?.providerId).toBe("jellyfin");
    expect(isBelowHd({ providerId: "vidrock", probe: { ok: true, latencyMs: 1 } })).toBe(false);
  });

  it("fails over to HD before SD, whatever the SD stream scores", async () => {
    const { session } = make(
      ["a", "b", "c"].map((id, i) => provider(id, "external", [direct(id)], 30 - i * 10)),
      { a: { ms: 20 }, b: { ms: 20, quality: 480 }, c: { ms: 3000, quality: 720 } },
    );
    session.start(3);
    await tick(6000);
    const dead = session.getSnapshot().pick!;
    expect(dead.providerId).toBe("a");
    session.report(candKey(dead), false, { error: "stalled" });
    expect((await session.failover(candKey(dead)))?.providerId).toBe("c");
    session.report(candKey(session.find("c")!), false, { error: "stalled" });
    const last = session.failover(candKey(session.find("c")!));
    await tick(3000);
    expect((await last)?.providerId).toBe("b");
  });
});

describe("source session: the wanted quality before the quickest server", () => {
  /** VidRock answers at once in 720p; Cinejoy needs `ms` to find the title in 1080p. */
  const pair = (ms: number, extra: Partial<SessionDeps> = {}, cinejoy: StreamCandidate[] = [direct("cinejoy")]) =>
    make(
      [provider("vidrock", "external", [direct("vidrock")], 24.5), provider("cinejoy", "external", () => sleep(ms).then(() => cinejoy), 22.5)],
      { vidrock: { ms: 100, quality: 720 }, cinejoy: { ms: 400, quality: 1080 } },
      extra,
    );
  const picked = (s: SourceSession) => s.getSnapshot().pick?.providerId;

  it("waits for the 1080p server instead of starting in 720p, and starts the moment it is ready", async () => {
    const { session } = pair(4000);
    session.start(3);
    await tick(3900);
    expect(picked(session)).toBeUndefined();
    await tick(700);
    expect(picked(session)).toBe("cinejoy");
  });

  it("picks 1080p over a 720p server with a far better record", async () => {
    for (let i = 0; i < 8; i++) recordPlayback(request("tmdb:movie:other"), { ...direct("vidrock"), probe: { ok: true, latencyMs: 80 } }, true);
    recordPlayback(request(), { ...direct("vidrock"), probe: { ok: true, latencyMs: 80 } }, true);
    const { session } = pair(4000);
    session.start(3);
    await tick(5000);
    expect(picked(session)).toBe("cinejoy");
  });

  it("starts in 720p once nothing better is coming, and after a few seconds at most", async () => {
    const none = pair(1500, {}, []).session;
    none.start(3);
    await tick(1400);
    expect(picked(none)).toBeUndefined();
    await tick(200);
    expect(picked(none)).toBe("vidrock");

    const never = pair(60_000).session;
    never.start(3);
    await tick(5900);
    expect(picked(never)).toBeUndefined();
    await tick(400);
    expect(picked(never)).toBe("vidrock");
  });

  it("doesn't wait when 720p is what the viewer asked for, or when they press play now", async () => {
    const wants720 = pair(4000, { settings: { ...getSettings(), preferredQuality: 720 } }).session;
    wants720.start(3);
    await tick(700);
    expect(picked(wants720)).toBe("vidrock");

    const impatient = pair(4000).session;
    impatient.start(3);
    await tick(700);
    impatient.pickNow();
    await tick(50);
    expect(picked(impatient)).toBe("vidrock");
  });

  it("doesn't wait for a server that keeps failing", async () => {
    for (let i = 0; i < CIRCUIT_STREAK_THRESHOLD - 1; i++) recordLookupFailure("cinejoy", 12_000);
    const { session } = pair(4000);
    session.start(3);
    await tick(800);
    expect(picked(session)).toBe("vidrock");
  });

  it("moves a title page's pick up to 1080p when it arrives late, but never a stream being played", async () => {
    const preview = pair(7500).session;
    preview.start(1);
    await tick(6500);
    expect(picked(preview)).toBe("vidrock");
    await tick(3000);
    expect(picked(preview)).toBe("cinejoy");

    const playing = pair(7500).session;
    playing.start(3);
    await tick(6500);
    playing.report(candKey(playing.getSnapshot().pick!), true, { quality: 720 });
    await tick(3000);
    expect(picked(playing)).toBe("vidrock");
    // Checked and ready to switch to, not left on standby.
    expect(playing.find("cinejoy")?.probe?.ok).toBe(true);
  });

  it("keeps checking past a pile of 720p streams until one is full quality", async () => {
    const many = ["a", "b", "c", "d", "e", "f", "g"].map((id) => provider(id, "external", [direct(id)], 30));
    const plan: Plan = Object.fromEntries(many.map((p) => [p.id, { ms: 100, quality: 720 }]));
    const { session } = make([...many, provider("cinejoy", "external", [direct("cinejoy")], 5)], { ...plan, cinejoy: { ms: 400, quality: 1080 } });
    session.start(3);
    await tick(1500);
    expect(picked(session)).toBe("cinejoy");
  });

  it("leaves a 720p server the viewer chose for this show alone", async () => {
    recordPlayback(request(), { ...direct("vidrock"), probe: { ok: true, latencyMs: 80 } }, true, { manual: true });
    const { session } = pair(300);
    session.start(3);
    await tick(1500);
    expect(picked(session)).toBe("vidrock");
  });
});

describe("source session: anime servers first", () => {
  const anime: PlaybackRequest = { media: { key: "anilist:1", kind: "anime", title: "Anime", overview: "", genres: [] }, episode: 1, audio: "sub" };
  /** Anime servers `first` (direct), plus one movie/TV server held for the second wave. */
  function makeAnime(first: Record<string, { ms?: number; ok?: boolean; quality?: number }>, vixsrc: { ms?: number; ok?: boolean } = {}) {
    const find = vi.fn(async () => [direct("vixsrc")]);
    const plan = { ...first, vixsrc };
    const check = checker(plan);
    const session = new SourceSession(anime, {
      providers: [
        ...Object.keys(first).map((id) => provider(id, "external", [direct(id)])),
        { ...provider("vixsrc", "external", []), find },
      ],
      settings: getSettings(),
      probe: check.run,
      capture: check.run,
      confirm: async () => ({ ok: true }),
    });
    return { session, find };
  }

  it("never asks the movie and TV servers when the anime ones deliver", async () => {
    const { session, find } = makeAnime({ hianime: { ms: 50 }, megaplay: { ms: 80 } });
    session.start(3);
    await tick(10_000);
    const snap = session.getSnapshot();
    expect(snap.pick).toBeDefined();
    expect(snap.busy).toBe(false);
    expect(find).not.toHaveBeenCalled();
    // They are there to be asked, not reported as having nothing.
    expect(snap.waiting).toBe(1);
    expect(snap.lanes.map((l) => l.providerId)).toEqual(["hianime", "megaplay"]);
  });

  it("asks them at once when the anime servers have nothing", async () => {
    const { session, find } = makeAnime({ hianime: { ms: 50, ok: false }, megaplay: { ms: 80, ok: false } });
    session.start(1);
    await tick(60);
    expect(find).not.toHaveBeenCalled();
    await tick(200);
    expect(find).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().pick?.providerId).toBe("vixsrc");
  });

  it("asks them after a few seconds when the anime servers are slow, without calling the title empty meanwhile", async () => {
    const { session, find } = makeAnime({ hianime: { ms: 15_000 } });
    session.start(1);
    await tick(3900);
    expect(find).not.toHaveBeenCalled();
    expect(session.getSnapshot().phase).toBe("racing");
    await tick(400);
    expect(session.getSnapshot().pick?.providerId).toBe("vixsrc");
  });

  it("asks them before settling for SD", async () => {
    const { session } = makeAnime({ hianime: { ms: 50, quality: 480 } });
    session.start(1);
    await tick(1000);
    expect(session.getSnapshot().pick?.providerId).toBe("vixsrc");
  });

  it("asks them when the only stream dies", async () => {
    const { session, find } = makeAnime({ hianime: { ms: 50 } });
    session.start(1);
    await tick(6000);
    expect(find).not.toHaveBeenCalled();
    const dead = candKey(session.getSnapshot().pick!);
    session.report(dead, false, { error: "stalled" });
    const next = session.failover(dead);
    await tick(500);
    expect((await next)?.providerId).toBe("vixsrc");
  });

  it("asks them when the viewer names one, wants every server, or wants backups after a preview", async () => {
    const named = makeAnime({ hianime: { ms: 50 } });
    named.session.start(1);
    expect(named.session.ask("hianime")).toBe(false);
    expect(named.session.ask("vixsrc")).toBe(true);
    expect(named.find).toHaveBeenCalledTimes(1);

    const every = makeAnime({ hianime: { ms: 50 } });
    every.session.start(1).checkAll();
    expect(every.find).toHaveBeenCalledTimes(1);

    const played = makeAnime({ hianime: { ms: 50 } });
    played.session.start(1);
    await tick(6000);
    expect(played.find).not.toHaveBeenCalled();
    played.session.want(3);
    expect(played.find).toHaveBeenCalledTimes(1);
  });

  it("doesn't start anything once nobody is watching, and carries on when a screen comes back", async () => {
    const { session, find } = makeAnime({ hianime: { ms: 50, ok: false }, megaplay: { ms: 15_000 } });
    session.start(1);
    await tick(1000);
    session.stopBackground();
    await tick(20_000);
    expect(find).not.toHaveBeenCalled();
    session.retain();
    await tick(500);
    expect(session.getSnapshot().pick?.providerId).toBe("vixsrc");
  });
});

describe("source session: looking through every server", () => {
  const ids = ["vidlink", "vidmario", "vidsrcsu", "vidnest", "vidfast", "vidcore"];
  const all = () => make([provider("castle", "external", () => new Promise(() => {})), ...ids.map((id) => provider(id, "embed", [embed(id)]))], Object.fromEntries(ids.map((id) => [id, { ms: 5000 }])));

  it("opens four pages at once, those known for 4K first", async () => {
    const usual = getSettings().preferredQuality;
    updateSettings({ preferredQuality: 2160 });
    const { session, calls } = all();
    updateSettings({ preferredQuality: usual });
    session.start(6);
    await tick(50);
    session.checkAll();
    await tick(100);
    expect(calls).toHaveLength(4);
    expect(calls.slice(0, 3).sort()).toEqual(["vidcore", "vidfast", "vidnest"]);
  });

  it("doesn't wait until the stream to play has been chosen", async () => {
    // Ready at once, but its last check, which the choice waits for, takes seconds.
    const { session, calls } = make(
      [provider("vidrock", "external", [direct("vidrock")]), provider("vidcore", "embed", [embed("vidcore")])],
      {},
      { confirm: () => new Promise(() => {}) },
    );
    session.start(6);
    await tick(100);
    session.checkAll();
    await tick(100);
    expect(session.getSnapshot().pick).toBeUndefined();
    expect(calls).toEqual(["vidrock", "vidcore"]);
  });

  it("opens fewer while a film is playing", async () => {
    const watching = acquireSession(request("tmdb:movie:9"));
    watching.retain();
    watching.report(candKey(watching.addManual("https://cdn.example/film.m3u8")), true);
    const { session, calls } = all();
    session.start(6);
    await tick(50);
    session.checkAll();
    await tick(100);
    expect(calls).toHaveLength(3);
    watching.release();
  });
});

describe("source session: backups and failover", () => {
  const embeds = ["e1", "e2", "e3", "e4", "e5"].map((id) => provider(id, "embed", [embed(id)]));

  it("fills backups after the stream has had time to start, then stops", async () => {
    const { session, calls } = make([provider("d", "external", [direct("d")]), ...embeds], { d: { ms: 100 } });
    session.start(3);
    await tick(500);
    expect(session.getSnapshot().pick?.providerId).toBe("d");
    expect(calls).toEqual(["d"]);
    await tick(3000);
    expect(calls).toEqual(["d"]);
    await tick(1500);
    expect(calls.length).toBe(3);
    await tick(5000);
    const snap = session.getSnapshot();
    expect(snap.ready).toBe(3);
    expect(snap.waiting).toBe(3);
    expect(snap.busy).toBe(false);
    expect(calls.length).toBe(3);
  });

  it("returns a capture that was cut short to waiting, not failed", async () => {
    const { session } = make([...embeds], { e1: { ms: 100 }, e2: { ms: 9000 }, e3: { ms: 9000 } });
    session.start(1);
    await tick(400);
    const snap = session.getSnapshot();
    expect(snap.pick?.providerId).toBe("e1");
    expect(snap.failed).toBe(0);
    expect(snap.waiting).toBe(4);
  });

  it("moves the pick on when the player reports the stream dead", async () => {
    const { session } = make(
      [provider("a", "external", [direct("a")], 25), provider("b", "external", [direct("b")], 22)],
      { a: { ms: 20 }, b: { ms: 30 } },
    );
    session.start(2);
    await tick(600);
    const first = session.getSnapshot().pick!;
    expect(first.providerId).toBe("a");
    session.report(candKey(first), false, { error: "stalled" });
    const next = await session.failover(candKey(first));
    expect(next?.providerId).toBe("b");
    await tick(50);
    expect(session.getSnapshot().pick?.providerId).toBe("b");
    expect(session.find("a")?.probe).toMatchObject({ ok: false, error: "stalled" });
  });

  it("checks waiting servers on failover when no backup is ready, and gives up cleanly", async () => {
    const { session, calls } = make([provider("d", "external", [direct("d")]), ...embeds.slice(0, 2)], { d: { ms: 20 }, e1: { ok: false }, e2: { ms: 300 } });
    session.start(1);
    await tick(500);
    const pick = session.getSnapshot().pick!;
    session.report(candKey(pick), false);
    const next = session.failover(candKey(pick));
    await tick(1000);
    expect((await next)?.providerId).toBe("e2");
    expect(calls).toContain("e1");

    session.report(candKey((await next)!), false);
    const none = session.failover(candKey((await next)!));
    await tick(1000);
    expect(await none).toBeNull();
  });

  it("checks one server on request and shares a check that is already running", async () => {
    const { session, calls } = make([provider("d", "external", [direct("d")]), ...embeds.slice(0, 2)], { d: { ms: 20 }, e2: { ms: 200 } });
    session.start(1);
    await tick(500);
    const key = candKey(session.find("e2")!);
    const a = session.verify(key);
    const b = session.verify(key);
    await tick(400);
    expect((await a)?.probe?.ok).toBe(true);
    expect(await b).toBe(await a);
    expect(calls.filter((c) => c === "e2").length).toBe(1);
    expect(session.getSnapshot().ready).toBe(2);
  });

  it("re-captures the page of a sniffed stream that failed, instead of re-fetching the dead link", async () => {
    const capture = vi.fn(async (c: StreamCandidate) => ({ ...c, url: "https://cdn.example/fresh.m3u8", probe: { ok: true, latencyMs: 5 } }));
    const { session } = make([embeds[0]], { e1: { ms: 20 } }, { capture });
    session.start(1);
    await tick(500);
    const key = candKey(session.getSnapshot().pick!);
    session.report(key, false, { error: "HTTP 403" });
    const again = session.verify(key);
    await tick(50);
    expect((await again)?.url).toBe("https://cdn.example/fresh.m3u8");
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it("turns servers with a page into web players as a last resort", async () => {
    const { session } = make(embeds.slice(0, 2), { e1: { ok: false }, e2: { ok: false } });
    session.start(1);
    await tick(1000);
    expect(session.getSnapshot().phase).toBe("empty");
    const first = session.useWebPlayers();
    expect(first?.kind).toBe("embed");
    const snap = session.getSnapshot();
    expect(snap.phase).toBe("picked");
    expect(snap.ready).toBe(2);
  });
});

describe("source session: memory", () => {
  it("remembers a server the viewer chose by hand and goes to it first next time", async () => {
    const providers = [provider("d", "external", [direct("d")], 25), provider("e1", "embed", [embed("e1")]), provider("e2", "embed", [embed("e2")])];
    const one = make(providers, { d: { ms: 20 } });
    one.session.start(1);
    await tick(500);
    const key = candKey(one.session.find("e2")!);
    one.session.choose(key);
    void one.session.verify(key);
    await tick(100);
    one.session.report(key, true, { latencyMs: 900 });
    expect(lastPick(request())).toMatchObject({ providerId: "e2", manual: true });

    // Next episode: the chosen server is captured at once (no hold) and wins over the direct stream.
    const two = make(providers, { d: { ms: 20 }, e2: { ms: 150 } });
    two.session.start(1);
    await tick(10);
    expect(two.calls).toContain("e2");
    expect(two.calls).not.toContain("e1");
    await tick(600);
    const pick = two.session.getSnapshot().pick!;
    expect(pick.providerId).toBe("e2");
    expect(pick.why).toContain("your choice for this show");
  });

  it("gives a hand-picked server real time to arrive, and lets the viewer skip the wait", async () => {
    const providers = [provider("d", "external", [direct("d")], 25), provider("e2", "embed", [embed("e2")])];
    const one = make(providers, { d: { ms: 20 } });
    one.session.start(1);
    await tick(500);
    const key = candKey(one.session.find("e2")!);
    one.session.choose(key);
    void one.session.verify(key);
    await tick(100);
    one.session.report(key, true);

    // A capture takes seconds: the direct stream is ready long before, but the choice is waited for.
    const two = make(providers, { d: { ms: 20 }, e2: { ms: 5000 } });
    two.session.start(1);
    await tick(1500);
    expect(two.session.getSnapshot().pick).toBeUndefined();
    expect(two.session.getSnapshot().awaitingChoice).toBe("e2");
    await tick(4000);
    expect(two.session.getSnapshot().pick?.providerId).toBe("e2");

    // "Play now" stops waiting, and the capture nobody needs any more is cut short.
    const three = make(providers, { d: { ms: 20 }, e2: { ms: 5000 } });
    three.session.start(1);
    await tick(1500);
    three.session.pickNow();
    await tick(50);
    const snap = three.session.getSnapshot();
    expect(snap.pick?.providerId).toBe("d");
    expect(snap.awaitingChoice).toBeUndefined();
    expect(snap.checking.size).toBe(0);
    expect(snap.waiting).toBe(1);
  });

  it("an automatic pick does not become a manual choice", async () => {
    const { session } = make([provider("d", "external", [direct("d")])], { d: { ms: 20 } });
    session.start(1);
    await tick(500);
    session.report(candKey(session.getSnapshot().pick!), true);
    expect(lastPick(request())?.manual).toBeUndefined();
  });

  it("shares one session per request until it is invalidated", () => {
    const a = acquireSession(request("tmdb:movie:77"));
    expect(acquireSession(request("tmdb:movie:77"))).toBe(a);
    expect(acquireSession(request("tmdb:movie:78"))).not.toBe(a);
    invalidateSessions();
    expect(acquireSession(request("tmdb:movie:77"))).not.toBe(a);
  });
});

describe("source session: a search that goes on", () => {
  const trip = (id: string) => {
    for (let i = 0; i < CIRCUIT_STREAK_THRESHOLD; i++) recordLookupFailure(id);
    expect(isCircuitOpen(id)).toBe(true);
  };

  it("looks at this PC's files again when a download finishes, and keeps the search and the stream", async () => {
    let files: StreamCandidate[] = [];
    const file = { ...direct("downloads"), url: "http://127.0.0.1/local/film.mp4", kind: "file" as const, localPath: "D:/film.mp4" };
    const online = vi.fn(async () => [direct("d")]);
    const { session } = make([provider("downloads", "local", async () => files), { ...provider("d", "external", []), find: online }]);
    session.retain();
    session.start(3);
    await tick(500);
    const playing = candKey(session.getSnapshot().pick!);
    session.report(playing, true);
    files = [file];
    session.refreshLocal();
    await tick(500);
    const snap = session.getSnapshot();
    expect(snap.candidates.map((c) => c.providerId).sort()).toEqual(["d", "downloads"]);
    expect(candKey(snap.pick!)).toBe(playing);
    expect(online).toHaveBeenCalledTimes(1);
    files = [];
    session.refreshLocal();
    await tick(500);
    expect(session.getSnapshot().candidates.map((c) => c.providerId)).toEqual(["d"]);
  });

  it("goes over to a download that lands before anything plays", async () => {
    let files: StreamCandidate[] = [];
    const { session } = make([provider("downloads", "local", async () => files), provider("d", "external", [direct("d")])]);
    session.start(1);
    await tick(500);
    expect(session.getSnapshot().pick?.providerId).toBe("d");
    files = [{ ...direct("downloads"), kind: "file", localPath: "D:/film.mp4" }];
    session.refreshLocal();
    await tick(500);
    expect(session.getSnapshot().pick?.providerId).toBe("downloads");
  });

  it("doesn't call a stream 4K when this PC can only show its 1080p version", async () => {
    const { session } = make([provider("d", "external", [direct("d")])], { d: { quality: 2160 } }, { confirm: async () => ({ ok: true, quality: 1080 }) });
    session.start(1);
    await tick(1000);
    expect(session.getSnapshot().pick).toMatchObject({ quality: 1080, probe: { quality: 1080 } });
  });

  it("counts a server with several dead mirrors as one failure", async () => {
    const { session } = make([provider("d", "external", [direct("d", 1), direct("d", 2), direct("d", 3)])], {}, { confirm: async () => ({ ok: false, error: "segment HTTP 404" }) });
    session.start(1);
    await tick(4000);
    expect(session.getSnapshot().phase).toBe("empty");
    expect(getHealth("d").streak ?? 0).toBeLessThan(CIRCUIT_STREAK_THRESHOLD);
    expect(isCircuitOpen("d")).toBe(false);
  });

  it("looks once more at a stream whose first piece wasn't there yet", async () => {
    let up = false;
    const confirm = vi.fn(async (c: StreamCandidate) => (c.providerId === "late" && !up ? { ok: false, error: "segment HTTP 404" } : { ok: true }));
    const { session } = make([provider("late", "external", [direct("late")], 99), provider("b", "external", [direct("b")])], {}, { confirm });
    session.start(3);
    await tick(1500);
    // Nobody waits for it, and it isn't held against the server yet.
    expect(session.getSnapshot().pick?.providerId).toBe("b");
    expect(getHealth("late").streak ?? 0).toBeGreaterThanOrEqual(0);
    up = true;
    await tick(6000);
    expect(session.find("late")?.probe?.ok).toBe(true);
    expect(session.getSnapshot().pick?.providerId).toBe("b");
  });

  it("looks no more than once more", async () => {
    const confirm = vi.fn(async () => ({ ok: false, error: "variant HTTP 404" }));
    const { session } = make([provider("d", "external", [direct("d")])], {}, { confirm });
    session.start(1);
    await tick(30_000);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(session.find("d")?.probe?.ok).toBe(false);
  });

  it("asks resting servers when there is no other, or when the viewer looks again", async () => {
    trip("d");
    const alone = make([provider("d", "external", [direct("d")])]).session;
    alone.start(1);
    await tick(500);
    expect(alone.getSnapshot().pick?.providerId).toBe("d");

    trip("x");
    const find = vi.fn(async () => [direct("x")]);
    const both = () => [provider("e", "external", [direct("e")]), { ...provider("x", "external", []), find }];
    make(both()).session.start(1);
    await tick(500);
    expect(find).not.toHaveBeenCalled();
    const again = make(both()).session;
    again.askResting = true;
    again.start(1);
    await tick(500);
    expect(find).toHaveBeenCalled();
  });

  it("doesn't hand out a session held since an hour ago, unless it is the one playing", async () => {
    const held = acquireSession(request("tmdb:movie:80"));
    held.retain();
    expect(acquireSession(request("tmdb:movie:80"))).toBe(held);
    await tick(3600_000);
    expect(acquireSession(request("tmdb:movie:80"))).not.toBe(held);
    const playing = acquireSession(request("tmdb:movie:81"));
    playing.retain();
    const c = playing.addManual("https://a.example/film.mp4");
    playing.report(candKey(c), true);
    await tick(3600_000);
    expect(acquireSession(request("tmdb:movie:81"))).toBe(playing);
  });

  it("doesn't hold a link that ran out against its server or the show's choice", async () => {
    const { session } = make([provider("d", "external", [direct("d")])]);
    session.start(1);
    await tick(500);
    const k = candKey(session.getSnapshot().pick!);
    session.choose(k);
    session.report(k, true);
    session.report(k, false, { error: "expired stream" });
    expect(lastPick(request())).toMatchObject({ providerId: "d", manual: true });
    expect(getHealth("d").streak).toBe(0);
  });
});

describe("source session: lookup timing", () => {
  it("learns lookup time only from searches that found something", async () => {
    const quickNo = provider("quick-no", "external", []);
    const slowYes = provider("slow-yes", "external", async () => {
      await sleep(3000);
      return [direct("slow-yes")];
    });
    const { session } = make([quickNo, slowYes]);
    session.start(1);
    await tick(4000);
    expect(getHealth("quick-no").lookupMs).toBeUndefined();
    expect(getHealth("slow-yes").lookupMs).toBeGreaterThanOrEqual(3000);
  });

  it("records an unreachable server as a failed lookup, not as an empty one", async () => {
    const dead = provider("dead-srv", "external", async () => {
      throw new Error("error sending request: dns error");
    });
    const { session } = make([dead, provider("live", "external", [direct("live")])]);
    session.start(1);
    await tick(100);
    const lane = session.getSnapshot().lanes.find((l) => l.providerId === "dead-srv");
    expect(lane?.status).toBe("error");
    expect(getHealth("dead-srv").streak).toBeGreaterThan(0);
  });
});

describe("source session: streams that cost something to unlock", () => {
  const locked = (n: number, quality: number): StreamCandidate => ({
    ...direct("stremio", n),
    url: `debrid:${n}`,
    lockKey: `debrid:${n}`,
    locked: true,
    kind: "file",
    quality,
  });

  /** A Debrid-like provider: `fails` can't be unlocked. Records what was. */
  function debrid(found: StreamCandidate[], fails: Record<string, string> = {}) {
    const unlocked: string[] = [];
    const stremio: SourceProvider = {
      ...provider("stremio", "external", found, 22),
      unlock: async (c, _s, signal) => {
        unlocked.push(c.lockKey!);
        await sleep(20, signal);
        const error = fails[c.lockKey!];
        if (error) throw Object.assign(new Error(error), { dependencyOutage: true });
        return { ...c, locked: false, url: `https://rd.example/${c.lockKey!.slice(7)}.mkv` };
      },
    };
    return { stremio, unlocked };
  }
  /** Checks a file in the size it says it has. */
  const honest = async (c: StreamCandidate): Promise<StreamCandidate> => ({ ...c, probe: { ok: true, latencyMs: 10, quality: c.quality } });

  it("unlocks one, and leaves the backups alone while it works", async () => {
    const { stremio, unlocked } = debrid([locked(1, 720), locked(2, 1080), locked(3, 1080)]);
    const { session } = make([stremio], {}, { probe: honest });
    session.start(3);
    await tick(500);
    expect(unlocked).toEqual(["debrid:2"]);
    const snap = session.getSnapshot();
    expect(snap.pick?.url).toBe("https://rd.example/2.mkv");
    expect(snap.busy).toBe(false);
    expect(snap.waiting).toBe(2);
  });

  it("moves on to the next only when one fails, without blaming the server for it", async () => {
    const { stremio, unlocked } = debrid([locked(1, 1080), locked(2, 1080), locked(3, 720)], { "debrid:1": "Not stored on your Debrid service", "debrid:2": "Not stored on your Debrid service" });
    const { session } = make([stremio], {}, { probe: honest });
    session.start(3);
    await tick(500);
    expect(unlocked).toEqual(["debrid:1", "debrid:2", "debrid:3"]);
    expect(session.getSnapshot().pick?.quality).toBe(720);
    expect(getHealth("stremio").fail).toBe(0);
  });

  it("unlocks the next one when the one playing dies", async () => {
    const { stremio, unlocked } = debrid([locked(1, 1080), locked(2, 1080)]);
    const { session } = make([stremio], {}, { probe: honest });
    session.start(3);
    await tick(500);
    session.report("debrid:1", true);
    session.report("debrid:1", false, { error: "network error" });
    const next = session.failover("debrid:1");
    await tick(500);
    expect((await next)?.url).toBe("https://rd.example/2.mkv");
    expect(unlocked).toEqual(["debrid:1", "debrid:2"]);
  });

  it("adds one in the download quality when every server is checked, and one the viewer picks", async () => {
    const { stremio, unlocked } = debrid([locked(1, 2160), locked(2, 2160), locked(3, 1080), locked(4, 1080)]);
    const { session } = make([stremio], {}, { probe: honest, settings: { ...getSettings(), preferredQuality: 2160, downloadQuality: 1080 } });
    session.start(3);
    await tick(500);
    expect(unlocked).toEqual(["debrid:1"]);
    session.checkAll();
    await tick(500);
    expect(unlocked).toEqual(["debrid:1", "debrid:3"]);
    expect(session.getSnapshot().busy).toBe(false);
    const chosen = session.verify("debrid:4");
    await tick(100);
    expect((await chosen)?.probe?.ok).toBe(true);
    expect(unlocked).toEqual(["debrid:1", "debrid:3", "debrid:4"]);
  });

  it("moves on to the next when the first turns out to be another title", async () => {
    const { stremio, unlocked } = debrid([locked(1, 1080), locked(2, 1080), locked(3, 1080)].map((c) => ({ ...c, kind: "hls" as const })));
    const identity = async (c: StreamCandidate) => ({ status: c.lockKey === "debrid:1" ? ("mismatch" as const) : ("match" as const) });
    const { session } = make([stremio], {}, { probe: honest, identity });
    session.start(3);
    await tick(3000);
    expect(unlocked).toEqual(["debrid:1", "debrid:2"]);
    expect(session.getSnapshot().pick?.url).toBe("https://rd.example/2.mkv");
  });

  it("moves on to the next when the first turns out to be below HD", async () => {
    const { stremio, unlocked } = debrid([locked(1, 1080), locked(2, 1080), locked(3, 480)]);
    const small = async (c: StreamCandidate) => ({ ...c, probe: { ok: true, latencyMs: 10, quality: c.lockKey === "debrid:1" ? 480 : c.quality } });
    // In a size none of them claims to have, any one of them would do.
    const { session } = make([stremio], {}, { probe: small, settings: { ...getSettings(), preferredQuality: 2160 } });
    session.start(3);
    await tick(3000);
    expect(unlocked).toEqual(["debrid:1", "debrid:2"]);
    expect(session.getSnapshot().pick?.url).toBe("https://rd.example/2.mkv");
  });

  it("doesn't unlock the same stream twice when its check was stopped halfway", async () => {
    const { stremio, unlocked } = debrid([locked(1, 1080)]);
    let checks = 0;
    const probe = async (c: StreamCandidate, signal: AbortSignal): Promise<StreamCandidate> => {
      checks++;
      await sleep(200, signal).catch(() => {});
      return signal.aborted ? { ...c, probe: { ok: false, latencyMs: 0, error: "AbortError" } } : honest(c);
    };
    const { session } = make([stremio], {}, { probe });
    session.start(3);
    await tick(100);
    session.stopBackground();
    await tick(100);
    session.want(3);
    await tick(500);
    expect(checks).toBe(2);
    expect(unlocked).toEqual(["debrid:1"]);
    expect(session.getSnapshot().pick?.url).toBe("https://rd.example/1.mkv");
  });
});

describe("source session: audit fixes", () => {
  it("previews side-effect providers in warm mode and asks them again for real on play", async () => {
    const seen: (boolean | undefined)[] = [];
    const debridLike: SourceProvider = {
      ...provider("stremio", "external", []),
      sideEffectsOnLookup: () => true,
      find: async (_req, _s, _signal, ctx) => {
        seen.push(ctx?.warm);
        return ctx?.warm ? [] : [direct("stremio")];
      },
    };
    const plain: SourceProvider = { ...provider("vidrock", "external", [direct("vidrock")]) };
    const plainSpy = vi.spyOn(plain, "find");
    const { session } = make([debridLike, plain]);
    session.start(1);
    await tick(100);
    expect(seen).toEqual([true]);
    expect(plainSpy).toHaveBeenCalledTimes(1);
    expect(plainSpy.mock.calls[0][3]).toMatchObject({ warm: false });

    session.start(3); // Watch takes over the shared session
    await tick(100);
    expect(seen).toEqual([true, false]);
    expect(plainSpy).toHaveBeenCalledTimes(1); // only the warm provider is asked again
    expect([...session.getSnapshot().candidates].some((c) => c.providerId === "stremio")).toBe(true);
  });

  it("never captures a direct stream's API page on refresh: it reports it expired instead", async () => {
    const withPage = { ...direct("vixsrc"), pageUrl: "https://vixsrc.example/api/movie/1" };
    const capture = vi.fn();
    const { session } = make([provider("vixsrc", "external", [withPage])], {}, { capture });
    session.start(1);
    await tick(100);
    const r = await session.refresh(candKey(withPage));
    expect(capture).not.toHaveBeenCalled();
    expect(r?.probe?.ok).toBe(false);
    expect(r?.probe?.error).toBe("expired stream");
  });

  it("keeps a shared-dependency outage out of the provider's circuit breaker", async () => {
    const outage = Object.assign(new Error("enc-dec.app unavailable: HTTP 502"), { dependencyOutage: true });
    const { session } = make([
      provider("hexa-direct", "external", () => Promise.reject(outage)),
      provider("broken", "external", () => Promise.reject(new Error("boom"))),
    ]);
    session.start(1);
    await tick(100);
    expect(getHealth("hexa-direct").streak ?? 0).toBe(0);
    expect(getHealth("broken").streak).toBeGreaterThan(0);
  });

  it("gives every addon its own share of the checks", async () => {
    const from = (addonId: string, n: number) => ({ ...direct("stremio", n), url: `https://${addonId}.example/${n}.m3u8`, addonId }) as StreamCandidate;
    const asked: string[] = [];
    const { session } = make([provider("stremio", "external", [1, 2, 3, 4, 5, 6, 7, 8].map((n) => from("one", n)).concat(from("two", 1)))], {}, {
      probe: async (c, signal) => {
        asked.push(new URL(c.url).hostname);
        await sleep(200, signal);
        return { ...c, probe: { ok: false, latencyMs: 200, error: "no stream" } };
      },
    });
    session.start(1);
    await tick(50);
    expect(asked.slice(0, 4)).toContain("two.example");
  });

  it("gives every provider a turn before one provider's dead links use up the checks", async () => {
    const many = Array.from({ length: 12 }, (_, i) => direct("addon", i + 1));
    const { session, calls } = make(
      [provider("addon", "external", many, 30), provider("vidrock", "external", [direct("vidrock")], 10)],
      { addon: { ok: false, ms: 20 }, vidrock: { ms: 20 } },
    );
    session.start(1);
    await tick(400);
    // vidrock ranks lower but is checked within the first round, not after all 12 addon links.
    expect(calls.indexOf("vidrock")).toBeLessThanOrEqual(6);
    expect(session.getSnapshot().pick?.providerId).toBe("vidrock");
  });
});

describe("source session: local priority & server scheduler improvements", () => {
  const localCand = (name = "Movie.mkv", quality?: number): StreamCandidate => ({
    providerId: "local",
    providerName: "Local library",
    label: name,
    url: `asset://localhost/${encodeURIComponent(name)}`,
    kind: "file",
    via: "direct",
    localPath: `D:/Movies/${name}`,
    ...(quality ? { quality } : {}),
  });

  it("prioritizes local library files (even without a resolution tag) over 1080p online streams with history", () => {
    const req = request("tmdb:movie:500");
    // Give vidrock strong prior history (non-manual pick + playback).
    recordPlayback(req, direct("vidrock"), true);
    const localScored = score(
      { ...localCand("Film.mkv"), probe: { ok: true, latencyMs: 5 } },
      1080,
      60,
      req,
    );
    const onlineScored = score(
      { ...direct("vidrock"), quality: 1080, probe: { ok: true, latencyMs: 40, quality: 1080 } },
      1080,
      24.5,
      req,
    );
    expect(localScored.score!).toBeGreaterThan(onlineScored.score!);
    expect(localScored.why).toContain("on this PC");
  });

  it("waits briefly for a slower local lookup and promotes local over an unplayed online auto-pick", async () => {
    // Wait up to LOCAL_GRACE_MS (2.5s) before committing to an online stream.
    const a = make(
      [
        provider("local", "local", () => sleep(600).then(() => [localCand()]), 60),
        provider("vidrock", "external", [direct("vidrock")], 24.5),
      ],
      { local: { ms: 10 }, vidrock: { ms: 20, quality: 1080 } },
    );
    a.session.start(1);
    await tick(250);
    expect(a.session.getSnapshot().pick).toBeUndefined();
    await tick(600);
    expect(a.session.getSnapshot().pick?.providerId).toBe("local");

    // If local arrives after LOCAL_GRACE_MS while the viewer hasn't started playing yet, promote it.
    const b = make(
      [
        provider("local", "local", () => sleep(3000).then(() => [localCand()]), 60),
        provider("vidrock", "external", [direct("vidrock")], 24.5),
      ],
      { local: { ms: 10 }, vidrock: { ms: 20, quality: 1080 } },
    );
    b.session.start(1);
    await tick(2700);
    expect(b.session.getSnapshot().pick?.providerId).toBe("vidrock");
    await tick(500);
    expect(b.session.getSnapshot().pick?.providerId).toBe("local");
  });

  it("does not spin up background embed captures when a local file is picked", async () => {
    const { session, calls } = make(
      [
        provider("local", "local", [localCand()], 60),
        provider("vidfast", "embed", [embed("vidfast")]),
        provider("vidnest", "embed", [embed("vidnest")]),
      ],
      { local: { ms: 10 }, vidfast: { ms: 200 }, vidnest: { ms: 200 } },
    );
    session.start(1);
    await tick(100);
    expect(session.getSnapshot().pick?.providerId).toBe("local");
    session.start(3);
    await tick(10_000);
    expect(calls).toEqual(["local"]);
    expect(session.getSnapshot().waiting).toBe(2);
  });

  it("skips circuit-open external providers automatically while keeping local immune and retrying on checkAll", async () => {
    for (let i = 0; i < CIRCUIT_STREAK_THRESHOLD; i++) recordLookupFailure("dead-ext", 5000);
    for (let i = 0; i < 5; i++) recordLookupFailure("local", 500);
    expect(isCircuitOpen("dead-ext")).toBe(true);
    expect(isCircuitOpen("local")).toBe(false);

    const deadFind = vi.fn(async () => [direct("dead-ext")]);
    const deadProv: SourceProvider = {
      id: "dead-ext",
      name: "DeadExt",
      category: "external",
      priority: 22,
      isEnabled: () => true,
      find: deadFind,
    };
    const { session } = make([
      deadProv,
      provider("local", "local", [localCand()], 60),
    ], { local: { ms: 10 }, "dead-ext": { ms: 10 } });
    session.start(1);
    await tick(100);
    expect(deadFind).not.toHaveBeenCalled();
    expect(session.getSnapshot().lanes.find((l) => l.providerId === "dead-ext")).toMatchObject({
      status: "error",
      error: "circuit open",
    });
    expect(session.getSnapshot().pick?.providerId).toBe("local");

    session.checkAll();
    await tick(100);
    expect(deadFind).toHaveBeenCalledTimes(1);
  });

  it("skips obviously inapplicable direct providers up front", async () => {
    const hianimeFind = vi.fn(async () => [direct("hianime")]);
    const vixsrcFind = vi.fn(async () => [direct("vixsrc")]);
    const hianime: SourceProvider = {
      id: "hianime",
      name: "HiAnime",
      category: "external",
      priority: 26,
      isEnabled: () => true,
      find: hianimeFind,
    };
    const vixsrc: SourceProvider = {
      id: "vixsrc",
      name: "VixSrc",
      category: "external",
      priority: 23.5,
      isEnabled: () => true,
      find: vixsrcFind,
    };

    const movieCheck = checker({});
    const sMovie = new SourceSession(request("tmdb:movie:1"), {
      providers: [hianime, vixsrc],
      settings: getSettings(),
      probe: movieCheck.run,
      capture: movieCheck.run,
      confirm: async () => ({ ok: true }),
    });
    sMovie.start(1);
    await tick(50);
    expect(hianimeFind).not.toHaveBeenCalled();
    expect(vixsrcFind).toHaveBeenCalledTimes(1);

    hianimeFind.mockClear();
    vixsrcFind.mockClear();
    const dubCheck = checker({});
    const sAnimeDub = new SourceSession(
      { media: { key: "anilist:1", kind: "anime", title: "Anime", overview: "", genres: [] }, episode: 1, audio: "dub" },
      {
        providers: [hianime, vixsrc],
        settings: getSettings(),
        probe: dubCheck.run,
        capture: dubCheck.run,
        confirm: async () => ({ ok: true }),
      },
    );
    sAnimeDub.start(1);
    await tick(50);
    expect(vixsrcFind).not.toHaveBeenCalled();
    expect(hianimeFind).toHaveBeenCalledTimes(1);
  });

  it("only counts as a backup what failover would really move to", async () => {
    const past = Math.floor((Date.now() - 60_000) / 1000);
    const at = (id: string, url: string): StreamCandidate => ({ providerId: id, providerName: id, label: id, url, kind: "hls", via: "direct" });
    const open = async (backup: StreamCandidate) => {
      const { session } = make(
        [provider("vidrock", "external", [at("vidrock", "https://cdn.example/film.m3u8?t=1")], 25), provider(backup.providerId, "external", [backup], 24)],
        { vidrock: { ms: 10 }, [backup.providerId]: { ms: 20 } },
      );
      session.start(3);
      await tick(500);
      expect(session.getSnapshot().candidates.filter((c) => c.probe?.ok)).toHaveLength(2);
      const playing = candKey(session.getSnapshot().pick!);
      expect(playing).toContain("film.m3u8?t=1");
      const has = session.hasBackup(playing);
      session.report(playing, false, { error: "stalled" });
      const next = session.failover(playing);
      await tick(500);
      expect((await next) !== null).toBe(has);
      return has;
    };
    expect(await open(at("other", "https://other.example/film.m3u8"))).toBe(true);
    // The same playlist, caught on another server's page: it dies together with this one.
    expect(await open({ ...at("twin", "https://cdn.example/film.m3u8?t=1"), via: "sniffed", pageUrl: "https://twin.example/watch" })).toBe(false);
    expect(await open(at("expired", `https://old.example/film.m3u8?expires=${past}`))).toBe(false);
  });

  it("deduplicates shared CDN URLs in readyCount and avoids token-expired backups in failover", async () => {
    const pastSec = Math.floor((Date.now() - 60_000) / 1000);
    const expiredCand: StreamCandidate = {
      providerId: "stale-direct",
      providerName: "stale-direct",
      label: "stale-direct",
      url: `https://cdn.example/video.m3u8?expires=${pastSec}`,
      kind: "hls",
      via: "direct",
    };
    const { session } = make(
      [
        provider("vidrock", "external", [direct("vidrock")], 25),
        provider("stale-direct", "external", [expiredCand], 24),
        provider("e1", "embed", [embed("e1")]),
      ],
      {
        vidrock: { ms: 10 },
        "stale-direct": { ms: 20 },
        e1: { ms: 30, ok: false },
      },
    );
    session.start(3);
    await tick(500);
    const pick = session.getSnapshot().pick!;
    expect(pick.providerId).toBe("vidrock");

    // Force failover when stale-direct has an expired token and e1 fails: failover skips expired and returns null.
    session.report(candKey(pick), false, { error: "403" });
    const failedOver = session.failover(candKey(pick));
    await tick(500);
    expect(await failedOver).toBeNull();

    // Two captures resolving to the exact same CDN URL count as 1 unique stream in readyCount(),
    // so start(2) continues searching and discovers a distinct 3rd backup instead of stopping early.
    const dupSession = new SourceSession(request("tmdb:movie:99"), {
      providers: [
        provider("e1", "embed", [embed("e1")]),
        provider("e2", "embed", [embed("e2")]),
        provider("e3", "embed", [embed("e3")]),
      ],
      settings: getSettings(),
      probe: async (c) => ({
        ...c,
        url: c.providerId === "e3" ? "https://cdn.example/distinct.m3u8" : "https://cdn.example/identical.m3u8",
        kind: "hls",
        via: "sniffed",
        probe: { ok: true, latencyMs: 10 },
      }),
      capture: async (c) => ({
        ...c,
        url: c.providerId === "e3" ? "https://cdn.example/distinct.m3u8" : "https://cdn.example/identical.m3u8",
        kind: "hls",
        via: "sniffed",
        probe: { ok: true, latencyMs: 10 },
      }),
      confirm: async () => ({ ok: true }),
    });
    dupSession.start(2);
    await tick(6000);
    const firstPick = dupSession.getSnapshot().pick!;
    const failoverProm = dupSession.failover(candKey(firstPick));
    await tick(500);
    expect((await failoverProm)?.providerId).toBe("e3");
  });
});


describe("source session: several streams dying", () => {
  it("doesn't go back to the twin of one that died before", async () => {
    // Two pages that turn out to play the same film from the same place, and one that doesn't.
    const film = (pid: string) => `https://cdn.example/${pid === "e3" ? "distinct" : "identical"}.m3u8`;
    const caught = async (c: StreamCandidate): Promise<StreamCandidate> => ({ ...c, url: film(c.providerId), kind: "hls", via: "sniffed", probe: { ok: true, latencyMs: 10 } });
    const { session } = make(["e1", "e2", "e3"].map((id) => provider(id, "embed", [embed(id)])), {}, { probe: caught, capture: caught });
    session.start(3);
    await tick(8000);
    const dies = async (c: StreamCandidate) => {
      session.report(candKey(c), false, { error: "403" });
      const next = session.failover(candKey(c));
      await tick(8000);
      return next;
    };
    const first = session.getSnapshot().pick!;
    expect(first.url).toBe(film("e1"));
    const second = await dies(first);
    expect(second?.providerId).toBe("e3");
    expect(await dies(second!)).toBeNull();
  });
});

describe("source session: the viewer's connection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    __setConnectivityFetcher();
  });

  it("flags a session started with no network, and doesn't ask online servers", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const find = vi.fn(async () => [direct("vidlink-direct")]);
    const { session } = make([{ ...provider("vidlink-direct", "external", []), find }]);
    session.start(1);
    await tick(50);
    expect(find).not.toHaveBeenCalled();
    expect(session.getSnapshot().offline).toBe(true);
  });

  it("flags lookups that failed while the uplink was down", async () => {
    __setConnectivityFetcher(() => Promise.reject(new TypeError("Failed to fetch")));
    await checkReachable({ fresh: true });
    const { session } = make([provider("vidlink-direct", "external", () => Promise.reject(new Error("fetch failed")))]);
    session.start(1);
    await tick(50);
    expect(session.getSnapshot().offline).toBe(true);
    expect(getHealth("vidlink-direct").fail).toBe(0);
  });

  it("finds out by itself that the uplink is down, and blames no server for it", async () => {
    const down = () => Promise.reject(new TypeError("Failed to fetch"));
    __setConnectivityFetcher(down);
    for (let i = 0; i < 4; i++) {
      const { session } = make([provider("vidlink-direct", "external", down), provider("vidfast", "embed", [embed("vidfast")])], {
        vidfast: { ok: false, error: "timeout" },
      });
      session.start(1);
      await tick(8000);
      expect(session.getSnapshot().offline).toBe(true);
    }
    expect(getHealth("vidlink-direct").fail).toBe(0);
    expect(getHealth("vidfast").fail).toBe(0);
    expect(isCircuitOpen("vidlink-direct")).toBe(false);
  });

  it("doesn't flag ordinary server failures while online", async () => {
    __setConnectivityFetcher(() => Promise.resolve({}));
    await checkReachable({ fresh: true });
    const { session } = make([provider("vidlink-direct", "external", () => Promise.reject(new Error("500")))]);
    session.start(1);
    await tick(50);
    expect(session.getSnapshot().offline).toBeUndefined();
    expect(getHealth("vidlink-direct").fail).toBeGreaterThan(0);
  });
});

describe("source session: getting 4K for a viewer who asks for it", () => {
  const wants4k = { settings: { ...getSettings(), preferredQuality: 2160 } };
  const hd = (id: string) => provider(id, "external", [direct(id)]);
  const picked = (s: SourceSession) => s.getSnapshot().pick?.providerId;
  /** The player has shown the picked stream's first frame. */
  const plays = (s: SourceSession, quality = 1080) => s.report(candKey(s.getSnapshot().pick!), true, { quality });
  const late = (id: string, ms: number, category: SourceProvider["category"] = "external") =>
    provider(id, category, () => sleep(ms).then(() => [direct(id)]));

  /* 1: 1080p counted as all there is to wish for */

  it("goes on checking streams that may be 4K once a 1080p one is picked", async () => {
    const plan: Plan = { a: { ms: 20 }, b: { ms: 20 }, c: { ms: 20 }, d: { ms: 20, quality: 2160 } };
    const sd = ["a", "b", "c"].map((id) => provider(id, "external", [1, 2, 3].map((n) => ({ ...direct(id, n), quality: 1080 })), 30));
    const { session, calls } = make([...sd, late("d", 3000)], plan, wants4k);
    session.start(3);
    await tick(1500);
    expect(picked(session)).toBeDefined();
    const before = calls.length;
    await tick(2500);
    expect(calls).toContain("d");
    // Those that say they are 1080p can't be the 4K one: nobody needs them checked.
    expect(calls.length).toBe(before + 1);
  });

  it("lets a 4K stream replace a title page's 1080p pick, but not one that plays", async () => {
    const two = () => make([hd("a"), late("b", 7000)], { a: { ms: 50 }, b: { ms: 200, quality: 2160 } }, wants4k).session;
    const preview = two();
    preview.start(1);
    await tick(6000);
    expect(picked(preview)).toBe("a");
    await tick(2500);
    expect(picked(preview)).toBe("b");

    const playing = two();
    playing.start(3);
    await tick(6000);
    plays(playing);
    await tick(2500);
    expect(picked(playing)).toBe("a");
    expect(playing.better4k()?.providerId).toBe("b");
  });

  /* 2: a fixed list of servers that have 4K */

  it("waits for a server that has really given 4K before, whatever its name", async () => {
    for (let i = 0; i < 3; i++) record4k("other", "movie", true);
    const { session } = make([hd("a"), late("other", 1500)], { a: { ms: 50 }, other: { ms: 100, quality: 2160 } }, wants4k);
    session.start(3);
    await tick(1400);
    expect(picked(session)).toBeUndefined();
    await tick(800);
    expect(picked(session)).toBe("other");
  });

  it("waits for VidRock, which gives 4K in a third of its plays", async () => {
    const { session } = make([hd("a"), late("vidrock", 1500)], { a: { ms: 50 }, vidrock: { ms: 100, quality: 2160 } }, wants4k);
    session.start(3);
    await tick(2400);
    expect(picked(session)).toBe("vidrock");
  });

  it("stops waiting for a server that never gives it", async () => {
    for (let i = 0; i < 12; i++) record4k("flixnest", "movie", false);
    const { session } = make([hd("a"), late("flixnest", 2000)], { a: { ms: 50 }, flixnest: { ms: 100 } }, wants4k);
    session.start(3);
    await tick(700);
    expect(picked(session)).toBe("a");
  });

  it("learns from the player which servers give 4K", async () => {
    const { session } = make([provider("b", "external", [{ ...direct("b"), quality: 2160 }])], { b: { ms: 50, quality: 2160 } }, wants4k);
    session.start(3);
    await tick(500);
    const before = chance4k("b", "movie");
    plays(session, 2160);
    expect(chance4k("b", "movie")).toBeGreaterThan(before);
  });

  it("learns that a server mostly doesn't have what is asked for", async () => {
    const empty: SourceProvider = { ...hd("flixnest"), find: async () => [] };
    for (let i = 0; i < 12; i++) {
      const { session } = make([hd("a"), empty], {}, wants4k);
      session.start(3);
      await tick(200);
    }
    expect(chance4k("flixnest", "movie")).toBeLessThan(0.25);
    expect(chance4k("flixnest", "tv")).toBe(0.5);
  });

  it("learns that a server called something 4K that wasn't", async () => {
    const { session } = make([provider("b", "external", [{ ...direct("b"), quality: 2160 }])], { b: { ms: 50, quality: 2160 } }, wants4k);
    session.start(3);
    await tick(500);
    const before = chance4k("b", "movie");
    session.report(candKey(session.getSnapshot().pick!), true, { quality: 1080, onlySize: true });
    expect(chance4k("b", "movie")).toBeLessThan(before);
  });

  /* 3: fixed waits */

  it("waits for a 4K server as long as that server usually takes", async () => {
    recordLookup("flixnest", 3600);
    const { session } = make([hd("a"), late("flixnest", 4000)], { a: { ms: 50 }, flixnest: { ms: 100, quality: 2160 } }, wants4k);
    session.start(3);
    await tick(4600);
    expect(picked(session)).toBe("flixnest");
  });

  it("starts at once when the 4K server usually takes longer than anyone would wait", async () => {
    recordLookup("cinejoy", 7000);
    const { session } = make([hd("a"), late("cinejoy", 7000)], { a: { ms: 50 }, cinejoy: { ms: 100, quality: 2160 } }, wants4k);
    session.start(3);
    await tick(700);
    expect(picked(session)).toBe("a");
    plays(session);
    await tick(9000);
    expect(session.better4k()?.providerId).toBe("cinejoy");
  });

  /* 4: pages with 4K opened only for a download */

  it("opens the pages known for 4K while a 1080p film plays, one at a time", async () => {
    const pages = ["vidlink", "vidmario", "vidfast"].map((id) => provider(id, "embed", [embed(id)], id === "vidfast" ? 5 : 20));
    const plan: Plan = { a: { ms: 20 }, b: { ms: 20 }, c: { ms: 20 }, vidfast: { ms: 3000, quality: 2160 } };
    const { session, calls } = make([hd("a"), hd("b"), hd("c"), ...pages], plan, wants4k);
    session.start(3);
    await tick(600);
    plays(session);
    expect(calls).toEqual(["a", "b", "c"]);
    await tick(5000);
    expect(calls.slice(3)).toEqual(["vidfast"]);
    await tick(3000);
    expect(session.better4k()?.providerId).toBe("vidfast");
    expect(session.getSnapshot().uhd).toBe("found");
    // Found: the other pages stay closed.
    await tick(20_000);
    expect(calls.slice(3)).toEqual(["vidfast"]);
  });

  it("opens no page while the film that plays is short of buffer", async () => {
    const { session, calls } = make([hd("a"), hd("b"), hd("c"), provider("vidfast", "embed", [embed("vidfast")])], { vidfast: { ms: 2000, quality: 2160 } }, wants4k);
    session.start(3);
    await tick(600);
    plays(session);
    session.easeOff(true);
    await tick(10_000);
    expect(calls).not.toContain("vidfast");
    session.easeOff(false);
    await tick(100);
    expect(calls).toContain("vidfast");
  });

  it("keeps the next episode's search off the line too while the film is short of buffer", async () => {
    const watching = acquireSession(request("tmdb:movie:9"));
    watching.retain();
    const film = watching.addManual("https://mine.example/a.m3u8");
    watching.report(candKey(film), true, { quality: 1080 });
    watching.easeOff(true);
    const { session, calls } = make([hd("a"), provider("vidfast", "embed", [embed("vidfast")])], { vidfast: { ms: 2000, quality: 2160 } }, wants4k);
    session.start(1);
    await tick(5000);
    expect(picked(session)).toBe("a");
    expect(calls).not.toContain("vidfast");
    watching.release();
  });

  it("gives up after 45 seconds, and says that it found none", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `p${i}`);
    const { session, calls } = make([hd("a"), ...ids.map((id) => provider(id, "embed", [embed(id)]))], Object.fromEntries(ids.map((id) => [id, { ms: 9000 }])), wants4k);
    session.start(1);
    await tick(600);
    expect(session.getSnapshot().uhd).toBe("looking");
    await tick(SEARCH_LIMIT_MS + 1000);
    const asked = calls.length;
    expect(session.getSnapshot().uhd).toBe("none");
    await tick(30_000);
    expect(calls.length).toBe(asked);
    expect(session.getSnapshot().busy).toBe(false);
  });

  it("is done as soon as every server has answered", async () => {
    const { session } = make([hd("a"), provider("vidfast", "embed", [embed("vidfast")])], { a: { ms: 20 }, vidfast: { ms: 1000, quality: 1080 } }, wants4k);
    session.start(1);
    await tick(600);
    expect(session.getSnapshot().uhd).toBe("looking");
    await tick(8000);
    expect(session.getSnapshot().uhd).toBe("none");
  });

  /* 5: a slow first piece put 4K behind every 1080p stream */

  it("gives a 4K stream's first piece longer, without holding the start up", async () => {
    const confirm = vi.fn((c: StreamCandidate, signal: AbortSignal) =>
      c.providerId === "b" ? sleep(5000, signal).then(() => ({ ok: true }), () => ({ ok: false, error: "timeout" })) : Promise.resolve({ ok: true }));
    const two = () =>
      make([hd("a"), provider("b", "external", [{ ...direct("b"), quality: 2160 }])], { a: { ms: 50 }, b: { ms: 100, quality: 2160 } }, { ...wants4k, confirm }).session;
    const playing = two();
    playing.start(3);
    await tick(4200);
    expect(picked(playing)).toBe("a");
    plays(playing);
    await tick(6000);
    expect(playing.better4k()?.providerId).toBe("b");

    const preview = two();
    preview.start(1);
    await tick(10_000);
    expect(picked(preview)).toBe("b");
  });

  it("asks a 4K server that didn't answer in time once more while the film plays", async () => {
    let asked = 0;
    const answers: SessionDeps["probe"] = async (c) => {
      if (c.providerId !== "b") return { ...c, probe: { ok: true, latencyMs: 50, quality: 1080 } };
      return ++asked < times ? { ...c, probe: { ok: false, latencyMs: 5000, error: "timeout" } } : { ...c, probe: { ok: true, latencyMs: 100, quality: 2160 } };
    };
    let times = 2;
    const two = () => make([hd("a"), provider("b", "external", [{ ...direct("b"), quality: 2160 }])], {}, { ...wants4k, probe: answers }).session;
    const late = two();
    late.start(3);
    await tick(3000);
    expect(picked(late)).toBe("a");
    expect(asked).toBe(1);
    plays(late);
    await tick(1000);
    expect(late.better4k()?.providerId).toBe("b");

    // Once, and that's it.
    [asked, times] = [0, 99];
    const never = two();
    never.start(3);
    await tick(3000);
    plays(never);
    await tick(10_000);
    expect(asked).toBe(2);
    expect(never.getSnapshot().uhd).toBe("none");
  });

  /* 6: a 1080p server chosen by hand once beat 4K ever after */

  const chose = (req: PlaybackRequest, quality: number) => recordPlayback(req, { ...direct("a"), quality, probe: { ok: true, latencyMs: 50, quality } }, true, { manual: true });
  const episode = (n: number): PlaybackRequest => ({ media: { key: "tmdb:tv:7", kind: "tv", title: "Show", overview: "", genres: [] }, season: 1, episode: n });
  /** Server `a` played the episodes before this one without trouble; `b`, with the 4K, is new and a second slower. */
  const nextEpisode = (quality = 1080) => {
    const check = checker({ a: { ms: 50, quality }, b: { ms: 1200, quality: 2160 } });
    return new SourceSession(episode(2), { providers: [hd("a"), provider("b", "external", [{ ...direct("b"), quality: 2160 }])], ...wants4k, probe: check.run, capture: check.run, confirm: async () => ({ ok: true }) });
  };

  it("prefers 4K to a 1080p server chosen by hand for another episode", async () => {
    for (let i = 0; i < 6; i++) chose(episode(1), 1080);
    const session = nextEpisode();
    session.start(3);
    await tick(2500);
    expect(picked(session)).toBe("b");
  });

  it("keeps to the server chosen by hand for this very film, and to one that has this episode in 4K as well", async () => {
    for (let i = 0; i < 6; i++) chose(request(), 1080);
    const film = make([hd("a"), provider("b", "external", [{ ...direct("b"), quality: 2160 }])], { a: { ms: 50 }, b: { ms: 200, quality: 2160 } }, wants4k).session;
    film.start(3);
    await tick(1500);
    expect(picked(film)).toBe("a");
    plays(film);
    // Another one in 4K is worth telling about, but theirs isn't taken away.
    expect(film.byHand(candKey(film.getSnapshot().pick!))).toBe(true);

    for (let i = 0; i < 6; i++) chose(episode(1), 2160);
    const show = nextEpisode(2160);
    show.start(3);
    await tick(2500);
    expect(picked(show)).toBe("a");
  });

  /* 7 is the player's: src/player/moveOver.test.ts */

  it("offers only a 4K stream that is this title and has proved itself", async () => {
    const confirm = vi.fn(async (c: StreamCandidate) => (c.providerId === "dead" ? { ok: false, error: "segment HTTP 403" } : { ok: true }));
    const identity = async (c: StreamCandidate) => ({ status: c.providerId === "wrong" ? "mismatch" : "match" }) as StreamIdentity;
    const uhd = (id: string, ms: number) => provider(id, "external", () => sleep(ms).then(() => [{ ...direct(id), quality: 2160 }]));
    const four = { quality: 2160, ms: 50 };
    const { session } = make([hd("a"), uhd("wrong", 6500), uhd("dead", 6700), uhd("good", 7800)], { wrong: four, dead: four, good: four }, { ...wants4k, confirm, identity });
    session.start(3);
    await tick(6300);
    plays(session);
    await tick(1000);
    expect(session.find("dead")?.probe?.ok).toBe(false);
    expect(session.better4k()).toBeUndefined();
    await tick(1500);
    expect(session.better4k()?.providerId).toBe("good");
    // The player tried it, and it was too slow here.
    session.reject4k(candKey(session.better4k()!));
    expect(session.better4k()).toBeUndefined();
  });

  it("looks for nothing more when 1080p or 720p is what the viewer asked for", async () => {
    for (const preferredQuality of [1080, 720]) {
      const { session, calls } = make([hd("a"), hd("b"), hd("c"), provider("vidfast", "embed", [embed("vidfast")])], {}, { settings: { ...getSettings(), preferredQuality } });
      session.start(3);
      await tick(600);
      plays(session);
      await tick(60_000);
      expect(calls).toEqual(["a", "b", "c"]);
      expect(session.getSnapshot().uhd).toBeUndefined();
      expect(session.better4k()).toBeUndefined();
    }
  });

  it("doesn't touch the viewer's accounts from a title page", async () => {
    const unlock = vi.fn(async (c: StreamCandidate) => c);
    const finds: boolean[] = [];
    const debrid: SourceProvider = {
      ...provider("stremio", "external", []),
      sideEffectsOnLookup: () => true,
      unlock,
      find: async (_r, _s, _signal, ctx) => {
        finds.push(!!ctx?.warm);
        return ctx?.warm ? [] : [{ ...direct("stremio"), quality: 2160, locked: true, lockKey: "k" } as StreamCandidate];
      },
    };
    const { session } = make([hd("a"), debrid], { a: { ms: 20 }, stremio: { ms: 50, quality: 2160 } }, wants4k);
    session.start(1);
    await tick(20_000);
    expect(finds).toEqual([true]);
    expect(unlock).not.toHaveBeenCalled();
    session.want(3);
    await tick(1000);
    expect(finds).toEqual([true, false]);
    expect(unlock).toHaveBeenCalledTimes(1);
  });
});
