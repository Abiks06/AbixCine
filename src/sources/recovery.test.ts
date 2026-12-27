import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __setConnectivityFetcher, checkReachable } from "../lib/connectivity";
import { __setDownloadsStateForTest } from "../lib/downloads";
import { getSettings, updateSettings } from "../lib/settings";
import type { PlaybackRequest } from "../lib/types";
import { badUrl, chosenServer, CIRCUIT_STREAK_THRESHOLD, circuitRemainingMs, getHealth, isCircuitOpen, lastPick, recordLookupFailure, recordPlayback, recordProbe, resetHealth } from "./health";
import { candKey, score, verifyEmbed } from "./registry";
import { invalidateSessions, SourceSession, type SessionDeps } from "./session";
import type { SourceProvider, StreamCandidate } from "./types";

/** What happens after something fails: how long it is held against a server, and how it gets out of that. */

const sniff = vi.hoisted(() => vi.fn());
const http = vi.hoisted(() => vi.fn());
vi.mock("./native", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./native")>()),
  native: true,
  sniff,
  httpFetch: http,
}));

const request = (key = "tmdb:movie:1"): PlaybackRequest => ({ media: { key, kind: "movie", title: "Test", overview: "", genres: [] } });
const episode = (n: number): PlaybackRequest => ({ media: { key: "tmdb:tv:9", kind: "tv", title: "Show", overview: "", genres: [] }, season: 1, episode: n });

const direct = (pid: string, url = `https://${pid}.example/1.m3u8`): StreamCandidate => ({ providerId: pid, providerName: pid, label: pid, url, kind: "hls", via: "direct" });
const embed = (pid: string): StreamCandidate => ({
  providerId: pid,
  providerName: pid,
  label: pid,
  url: `https://${pid}.example/embed`,
  pageUrl: `https://${pid}.example/embed`,
  kind: "embed",
  via: "embed",
});
const provider = (id: string, find: () => Promise<StreamCandidate[]>, category: SourceProvider["category"] = "external", priority = 24): SourceProvider => ({
  id,
  name: id,
  category,
  priority,
  isEnabled: () => true,
  find,
});
const gives = (...found: StreamCandidate[]) => () => Promise.resolve(found);

const works = async (c: StreamCandidate): Promise<StreamCandidate> => ({ ...c, probe: { ok: true, latencyMs: 20, quality: 1080 } });
const never = () => new Promise<never>(() => {});

function make(providers: SourceProvider[], extra: Partial<SessionDeps> = {}, req = request()) {
  return new SourceSession(req, { providers, settings: getSettings(), probe: works, capture: works, confirm: async () => ({ ok: true }), ...extra });
}
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const lane = (s: SourceSession, id: string) => s.getSnapshot().lanes.find((l) => l.providerId === id);
const trip = (id: string) => {
  for (let i = 0; i < CIRCUIT_STREAK_THRESHOLD; i++) recordLookupFailure(id);
};

const MIN = 60_000;
const HOUR = 60 * MIN;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  __setConnectivityFetcher(() => Promise.resolve({}));
});
afterEach(() => {
  vi.restoreAllMocks();
  __setConnectivityFetcher();
  vi.useRealTimers();
  invalidateSessions();
  resetHealth();
  localStorage.clear();
});

describe("a link that wouldn't play", () => {
  const link = direct("d");

  it("is passed over for minutes the first time, and longer each time it fails again", async () => {
    recordPlayback(request(), link, false);
    expect(badUrl(link.url)).toBe(true);
    await tick(11 * MIN);
    expect(badUrl(link.url)).toBe(false);

    recordPlayback(request(), link, false);
    await tick(11 * MIN);
    expect(badUrl(link.url)).toBe(true);
    await tick(2 * HOUR);
    expect(badUrl(link.url)).toBe(false);

    recordPlayback(request(), link, false);
    await tick(3 * HOUR);
    expect(badUrl(link.url)).toBe(true);
    await tick(22 * HOUR);
    expect(badUrl(link.url)).toBe(false);
  });

  it("counts a player's quick retries as one failure", async () => {
    for (let i = 0; i < 3; i++) {
      recordPlayback(request(), link, false);
      await tick(5000);
    }
    await tick(11 * MIN);
    expect(badUrl(link.url)).toBe(false);
  });

  it("starts over once it has played", async () => {
    recordPlayback(request(), link, false);
    await tick(11 * MIN);
    recordPlayback(request(), link, false);
    recordPlayback(request(), link, true);
    expect(badUrl(link.url)).toBe(false);
    recordPlayback(request(), link, false);
    await tick(11 * MIN);
    expect(badUrl(link.url)).toBe(false);
  });

  it("reads what earlier versions saved (a time, and nothing else)", async () => {
    localStorage.setItem("abx.badurls.v1", JSON.stringify({ "https://old.example/a.m3u8": Date.now() - MIN, "https://old.example/b.m3u8": Date.now() - HOUR }));
    vi.resetModules();
    const fresh = await import("./health");
    expect(fresh.badUrl("https://old.example/a.m3u8")).toBe(true);
    expect(fresh.badUrl("https://old.example/b.m3u8")).toBe(false);
  });
});

describe("the server the viewer chose for a show", () => {
  it("is still theirs after one failure, once its link counts again", async () => {
    const c = direct("mine");
    recordPlayback(episode(1), c, true, { manual: true });
    recordPlayback(episode(1), c, false);
    recordProbe({ ...c, probe: { ok: false, latencyMs: 1, error: "HTTP 500" } });
    // Its link just failed, so it isn't gone back to now...
    expect(lastPick(episode(1))).toBeUndefined();
    await tick(11 * MIN);
    // ...but nobody else was chosen, so the choice stands.
    expect(lastPick(episode(2))).toMatchObject({ providerId: "mine", manual: true });
  });

  it("isn't replaced by a server that stood in for it", () => {
    recordPlayback(episode(1), direct("mine"), true, { manual: true });
    recordPlayback(episode(2), direct("other"), true);
    expect(chosenServer(episode(3))).toBe("mine");
    recordPlayback(episode(3), direct("other"), true, { manual: true });
    expect(chosenServer(episode(4))).toBe("other");
  });

  it("is asked even while it rests, without holding the others up", async () => {
    recordPlayback(request(), direct("mine"), true, { manual: true });
    trip("mine");
    const find = vi.fn(never);
    const session = make([provider("mine", find), provider("other", gives(direct("other")))]);
    session.start(1);
    await tick(1000);
    expect(find).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().pick?.providerId).toBe("other");
  });
});

describe("what isn't held against a server", () => {
  it("a link that ran out", () => {
    recordProbe({ ...direct("d"), probe: { ok: false, latencyMs: 1, error: "expired" } });
    recordProbe({ ...direct("d"), probe: { ok: false, latencyMs: 1, error: "token expired" } });
    expect(getHealth("d").fail).toBe(0);
  });

  it("failing again when it was only asked because nobody else had the title", async () => {
    trip("d");
    const before = circuitRemainingMs("d");
    const session = make([provider("d", () => Promise.reject(new Error("HTTP 500")))]);
    session.start(1);
    await tick(500);
    expect(lane(session, "d")?.status).toBe("error");
    expect(circuitRemainingMs("d")).toBeLessThanOrEqual(before);
  });

  it("an earlier failure, once it delivers in the same search", async () => {
    let up = false;
    const probe = async (c: StreamCandidate) => (up ? works(c) : { ...c, probe: { ok: false, latencyMs: 5, error: "HTTP 500" } });
    const session = make([provider("d", gives(direct("d")))], { probe });
    session.start(1);
    await tick(500);
    expect(getHealth("d").streak).toBe(1);
    up = true;
    await session.verify(candKey(direct("d")));
    expect(getHealth("d").streak).toBe(0);
    expect(getHealth("d").ok).toBeGreaterThan(0);
  });
});

describe("one stream behind two servers", () => {
  const same = "https://cdn.example/film.m3u8";
  // Two servers whose pages lead to the same address.
  const twins = () => [provider("a", gives(embed("a")), "embed", 20), provider("b", gives(embed("b")), "embed", 19)];
  const capture = async (c: StreamCandidate): Promise<StreamCandidate> => ({ ...c, url: same, kind: "hls", via: "sniffed", probe: { ok: true, latencyMs: 20, quality: 1080 } });

  it("counts as one ready stream", async () => {
    const session = make(twins(), { probe: capture, capture });
    session.start(1).checkAll();
    await tick(6000);
    const snap = session.getSnapshot();
    expect(snap.candidates.filter((c) => c.probe?.ok)).toHaveLength(2);
    expect(snap.ready).toBe(1);
  });

  it("isn't gone over to when it has just died, while another stream may come", async () => {
    let release!: (c: StreamCandidate[]) => void;
    const late = () => new Promise<StreamCandidate[]>((r) => (release = r));
    const session = make([...twins(), provider("late", late)], { probe: (c) => (c.providerId === "late" ? works(c) : capture(c)), capture });
    session.start(3).checkAll();
    await tick(6000);
    const first = session.getSnapshot().pick!;
    session.report(candKey(first), true);
    session.report(candKey(first), false, { error: "stalled" });
    await tick(500);
    expect(session.getSnapshot().pick).toBeUndefined();
    release([direct("late")]);
    await tick(1000);
    expect(session.getSnapshot().pick?.providerId).toBe("late");
  });
});

describe("a check that never answers", () => {
  it("of the first piece of video doesn't leave the server on Checking", async () => {
    const session = make([provider("stuck", gives(direct("stuck")), "external", 30), provider("fine", gives(direct("fine")), "external", 10)], {
      confirm: (c) => (c.providerId === "stuck" ? never() : Promise.resolve({ ok: true })),
    });
    session.start(1);
    await tick(5000);
    const snap = session.getSnapshot();
    expect(snap.pick?.providerId).toBe("fine");
    expect(snap.checking.size).toBe(0);
    expect(snap.busy).toBe(false);
  });

  it("of the running time doesn't hold the pick up", async () => {
    const session = make([provider("d", gives(direct("d")))], { identity: never });
    session.start(1);
    await tick(3500);
    expect(session.getSnapshot().pick?.providerId).toBe("d");
    expect(session.getSnapshot().verifying.size).toBe(0);
  });

  it("while getting a new link gives up in the end", async () => {
    const page = { ...embed("e"), kind: "hls" as const, via: "sniffed" as const, url: "https://cdn.example/e.m3u8" };
    const session = make([provider("e", gives(page))], { capture: never });
    session.start(1);
    await tick(500);
    let got: unknown = "waiting";
    void session.refresh(candKey(page)).then((r) => (got = r));
    await tick(40_000);
    expect(got).toBeNull();
  });
});

describe("asking a server again", () => {
  it("keeps the count of what it has when a second lookup returns the same", async () => {
    const session = make([{ ...provider("d", gives(direct("d"))), sideEffectsOnLookup: () => true }]);
    session.start(1);
    await tick(500);
    session.want(3);
    await tick(500);
    expect(lane(session, "d")).toMatchObject({ status: "found", count: 1 });
  });

  it("looks up a server that failed, and checks what it has, though a stream is chosen already", async () => {
    let up = false;
    const find = vi.fn(() => (up ? Promise.resolve([direct("d")]) : Promise.reject(new Error("HTTP 500"))));
    const session = make([provider("d", find), provider("ok", gives(direct("ok")))]);
    session.start(1);
    await tick(1000);
    expect(lane(session, "d")).toMatchObject({ status: "error" });
    up = true;
    expect(session.retry("d")).toBe(true);
    expect(lane(session, "d")).toMatchObject({ status: "searching", error: undefined });
    await tick(500);
    expect(lane(session, "d")).toMatchObject({ status: "found", count: 1 });
    expect(session.find("d")?.probe?.ok).toBe(true);
    expect(session.getSnapshot().pick?.providerId).toBe("ok");
  });

  it("asks a resting server when the viewer says so", async () => {
    trip("d");
    const find = vi.fn(gives(direct("d")));
    const session = make([provider("d", find), provider("ok", gives(direct("ok")))]);
    session.start(1);
    await tick(500);
    expect(lane(session, "d")).toMatchObject({ status: "error", error: "circuit open" });
    expect(find).not.toHaveBeenCalled();
    session.retry("d");
    await tick(500);
    expect(find).toHaveBeenCalledTimes(1);
    expect(isCircuitOpen("d")).toBe(false);
  });

  it("really loads a page whose host was down a minute ago", async () => {
    sniff.mockImplementation((_u: string, _t: number, signal?: AbortSignal) => new Promise((r) => signal?.addEventListener("abort", () => r(null), { once: true })));
    http.mockRejectedValue(new Error("error sending request: dns error: No such host is known"));
    const page = embed("downhost");
    const session = make([provider("downhost", gives(page), "embed")], { probe: verifyEmbed, capture: verifyEmbed });
    // Two dead ends: from here on the host is skipped without looking.
    for (const n of [1, 2]) await verifyEmbed({ ...page, url: `${page.url}/${n}`, pageUrl: `${page.url}/${n}` });
    sniff.mockClear();
    await verifyEmbed(page);
    expect(sniff).not.toHaveBeenCalled();
    session.start(1);
    await tick(3000);
    sniff.mockReset();
    sniff.mockResolvedValue({ url: "https://media.example/master.m3u8", kind: "hls", headers: {}, subtitles: [], verified: true, quality: 720 });
    http.mockResolvedValue({ status: 200, url: "", body: "<html>" });
    const again = await session.verify(candKey(page));
    expect(sniff).toHaveBeenCalled();
    expect(again?.probe?.ok).toBe(true);
  });
});

describe("a file saved on this PC", () => {
  const file: StreamCandidate = { providerId: "downloads", providerName: "Downloads", label: "Film", url: "http://127.0.0.1/local/film.mp4", kind: "file", via: "direct", localPath: "D:/film.mp4" };

  it("that stops playing brings in the servers that weren't asked because of it", async () => {
    __setDownloadsStateForTest({
      root: "D:/",
      jobs: [],
      items: [{ id: "dl", mediaKey: "tmdb:movie:1", canonicalKey: "tmdb:movie:1", title: "Test", mediaKind: "movie", isFilm: true, filePath: "D:/film.mp4", downloadedAt: 1 }],
    } as never);
    const online = vi.fn(gives(direct("d")));
    const session = make([provider("downloads", gives(file), "local", 70), provider("d", online)]);
    session.start(1);
    await tick(500);
    const snap = session.getSnapshot();
    expect(snap.pick?.providerId).toBe("downloads");
    expect([...(snap.notAsked?.keys() ?? [])]).toEqual(["d"]);
    expect(online).not.toHaveBeenCalled();
    session.report(candKey(file), false, { error: "won't play" });
    expect(session.getSnapshot().phase).toBe("racing");
    await tick(500);
    expect(session.getSnapshot().pick?.providerId).toBe("d");
    expect(session.getSnapshot().notAsked).toBeUndefined();
    __setDownloadsStateForTest({ root: null, jobs: [], items: [] });
  });
});

describe("the connection coming back", () => {
  it("asks what couldn't be asked without it", async () => {
    const line = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const find = vi.fn(gives(direct("d")));
    const session = make([provider("d", find)]);
    session.retain();
    session.start(1);
    await tick(100);
    expect(session.getSnapshot().offline).toBe(true);
    expect(lane(session, "d")).toMatchObject({ status: "empty", error: "offline" });
    line.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await tick(1000);
    expect(session.getSnapshot().offline).toBeUndefined();
    expect(session.getSnapshot().pick?.providerId).toBe("d");
    session.dispose();
  });

  it("doesn't start a search for a film that is saved on this PC", async () => {
    const line = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const find = vi.fn(gives(direct("d")));
    const file = { ...direct("downloads", "http://127.0.0.1/local/film.mp4"), kind: "file" as const, localPath: "D:/film.mp4" };
    const session = make([provider("downloads", gives(file), "local", 70), provider("d", find)]);
    session.retain();
    session.start(1);
    await tick(500);
    line.mockReturnValue(true);
    window.dispatchEvent(new Event("online"));
    await tick(1000);
    expect(find).not.toHaveBeenCalled();
    expect([...session.getSnapshot().notAsked!.keys()]).toEqual(["d"]);
    // The viewer can still look, and the file stays the one that plays.
    session.askOthers();
    await tick(500);
    expect(find).toHaveBeenCalledTimes(1);
    expect(session.getSnapshot().pick?.providerId).toBe("downloads");
    session.dispose();
  });

  it("asks again the servers that failed because the line was down", async () => {
    __setConnectivityFetcher(() => Promise.reject(new TypeError("Failed to fetch")));
    let up = false;
    const find = vi.fn(() => (up ? Promise.resolve([direct("d")]) : Promise.reject(new Error("fetch failed"))));
    const session = make([provider("d", find)]);
    session.retain();
    session.start(1);
    await tick(500);
    expect(session.getSnapshot().phase).toBe("empty");
    expect(session.getSnapshot().offline).toBe(true);
    up = true;
    __setConnectivityFetcher(() => Promise.resolve({}));
    await checkReachable({ fresh: true });
    await tick(500);
    expect(session.getSnapshot().pick?.providerId).toBe("d");
    session.dispose();
  });
});

describe("a file on this PC that was asked for", () => {
  const mine = (id: "local" | "downloads"): StreamCandidate => ({ ...direct(id, "http://127.0.0.1/local/film.mp4"), kind: "file", localPath: "D:/film.mp4" });

  it("starts at once and asks no server, before the list of downloads was read as well", async () => {
    for (const id of ["local", "downloads"] as const) {
      const find = vi.fn(never);
      const session = make([provider(id, gives(mine(id)), "local", 60), provider("d", find)]);
      session.retain();
      session.start(3, { ownFirst: true });
      await tick(50);
      expect(session.getSnapshot().pick?.providerId).toBe(id);
      expect(session.getSnapshot().busy).toBe(false);
      await tick(20_000);
      expect(find).not.toHaveBeenCalled();
      expect([...session.getSnapshot().notAsked!.keys()]).toEqual(["d"]);
      session.dispose();
    }
  });

  it("gives way to the servers when it isn't there, or won't open", async () => {
    for (const found of [[], [mine("local")]]) {
      const session = make([provider("local", gives(...found), "local", 60), provider("d", gives(direct("d")))], {
        probe: async (c) => (c.providerId === "local" ? { ...c, probe: { ok: false, latencyMs: 1, error: "file was moved or deleted" } } : works(c)),
      });
      session.retain();
      session.start(3, { ownFirst: true });
      await tick(3000);
      expect(session.getSnapshot().pick?.providerId).toBe("d");
      session.dispose();
    }
  });

  it("is looked for first for the next episode too", async () => {
    const find = vi.fn(never);
    recordPlayback(episode(1), mine("local"), true);
    const session = make([provider("local", gives(mine("local")), "local", 60), provider("d", find)], {}, episode(2));
    session.retain();
    session.start(3);
    await tick(50);
    expect(session.getSnapshot().pick?.providerId).toBe("local");
    expect(find).not.toHaveBeenCalled();
    session.dispose();
  });

  it("is never taken for another title because of its length", async () => {
    const req = { ...request(), media: { ...request().media, runtime: 150 } } as PlaybackRequest;
    const session = make([provider("local", gives(mine("local")), "local", 60)], { identity: async () => null }, req);
    session.retain();
    session.start(3, { ownFirst: true });
    await tick(50);
    session.report(candKey(mine("local")), true, { durationSec: 5400 });
    await tick(50);
    expect(session.getSnapshot().candidates[0].identity).toBeUndefined();
    session.dispose();
  });
});

describe("what plays", () => {
  it("is the pick, also when another stream had been picked", async () => {
    const session = make([provider("a", gives(direct("a")), "external", 30), provider("b", gives(direct("b")), "external", 10)]);
    session.start(3);
    await tick(1000);
    expect(session.getSnapshot().pick?.providerId).toBe("a");
    session.report(candKey(direct("b")), true);
    expect(session.getSnapshot().pick?.providerId).toBe("b");
  });

  it("goes by what was just learned when a server's stream fails", async () => {
    const two = [direct("a", "https://a.example/1.m3u8"), direct("a", "https://a.example/2.m3u8")];
    const session = make([provider("a", gives(...two))]);
    session.start(3);
    await tick(1000);
    const before = session.get(two[1].url)!.score!;
    session.report(two[0].url, false, { error: "stalled" });
    expect(session.get(two[1].url)!.score!).toBeLessThan(before);
  });

  it("brings the viewer's subtitles, when two streams are otherwise equal", () => {
    updateSettings({ subtitlePref: { mode: "on", lang: "fr" } });
    const ready = (lang: string): StreamCandidate => ({ ...direct("d"), subtitles: [{ url: "https://s.example/1.vtt", lang, label: lang }], probe: { ok: true, latencyMs: 100, quality: 1080 } });
    const [fr, de] = ["fr", "de"].map((l) => score(ready(l), 1080, 0, request()));
    expect(fr.score! - de.score!).toBeCloseTo(6);
    expect(fr.why).toContain("your subtitles");
    // Never enough to take a smaller picture for.
    const small = score({ ...ready("fr"), probe: { ok: true, latencyMs: 100, quality: 720 } }, 1080, 0, request());
    expect(small.score!).toBeLessThan(de.score!);
  });
});
