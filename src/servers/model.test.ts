import { describe, expect, it } from "vitest";
import { localStatusError } from "../sources/registry";
import type { Lane, SessionSnapshot } from "../sources/session";
import type { StreamCandidate } from "../sources/types";
import { reasonFor, serverView, settle, type Group, type ServerView, type ViewOptions } from "./model";
import { failureWords, laneWords, nameList, restLabel, speedLabel, subtitleLabel } from "./words";

const cand = (id: string, over: Partial<StreamCandidate> = {}): StreamCandidate => ({
  providerId: id,
  providerName: id,
  label: id,
  url: `https://${id}.example/a.m3u8`,
  kind: "hls",
  via: "direct",
  probe: { ok: true, latencyMs: 300, quality: 1080 },
  ...over,
});
const failed = (id: string, error: string, over: Partial<StreamCandidate> = {}) => cand(id, { probe: { ok: false, latencyMs: 1, error }, ...over });
const waiting = (id: string) => cand(id, { probe: undefined });
const lane = (providerId: string, status: Lane["status"], over: Partial<Lane> = {}): Lane => ({ providerId, name: providerId, category: "external", status, count: 0, ...over });

function snapOf(candidates: StreamCandidate[], over: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    req: { media: { key: "tmdb:movie:1", kind: "movie", title: "Film", overview: "", genres: [] } },
    phase: "racing",
    candidates,
    checking: new Set(),
    verifying: new Set(),
    lanes: candidates.map((c) => lane(c.providerId, "found")),
    ready: candidates.filter((c) => c.probe?.ok).length,
    suspect: 0,
    waiting: 0,
    failed: 0,
    busy: false,
    ...over,
  };
}
const look = (snap: SessionSnapshot, opts: ViewOptions = {}) => serverView(snap, { offline: false, restMs: () => 0, wanted: 1080, ...opts });
const names = (list: { name: string }[]) => list.map((e) => e.name);

describe("servers: one entry each", () => {
  it("shows the pick on top and the rest under it", () => {
    const [a, b, c] = [cand("a"), cand("b"), cand("c")];
    const v = look(snapOf([a, b, c], { pick: b }));
    expect(v.recommended?.name).toBe("b");
    expect(names(v.others)).toEqual(["a", "c"]);
  });

  it("puts a server's streams in one entry, its best in front and its sizes inside", () => {
    const at = (n: number, quality: number) => cand("addon", { url: `https://addon.example/${n}.m3u8`, probe: { ok: true, latencyMs: 300, quality } });
    const v = look(snapOf([at(1, 1080), at(2, 1080), at(3, 2160), at(4, 720)]));
    expect(v.others).toHaveLength(1);
    expect(v.others[0]).toMatchObject({ name: "addon", quality: "1080p" });
    expect(v.others[0].versions.map((x) => x.label)).toEqual(["1080p", "4K", "720p"]);
  });

  it("shows a server that is asked in two ways once", () => {
    const web = cand("vidlink", { providerName: "VidLink" });
    const straight = cand("vidlink-direct", { providerName: "VidLink", probe: { ok: true, latencyMs: 300, quality: 720 } });
    expect(names(look(snapOf([web, straight])).others)).toEqual(["VidLink"]);
    // One of the two failing doesn't put a server that works among those that don't.
    const v = look(snapOf([web], { lanes: [lane("vidlink", "found"), lane("vidlink-direct", "error", { name: "VidLink", error: "HTTP 500" })] }));
    expect([names(v.others), names(v.unavailable)]).toEqual([["VidLink"], []]);
  });

  it("keeps two addons that come through one provider apart", () => {
    const addon = (id: string) => cand("stremio", { providerName: id, url: `https://${id}.example/a.m3u8`, ...({ addonId: id } as object) });
    expect(names(look(snapOf([addon("One"), addon("Two")])).others)).toEqual(["One", "Two"]);
  });

  it("lists every file of the viewer's own by its name", () => {
    const file = (n: number) => cand("local", { providerName: "Library", label: `Film cut ${n}.mkv`, url: `asset://film${n}.mkv`, localPath: `D:/${n}.mkv`, kind: "file" });
    expect(look(snapOf([file(1), file(2)])).others[0].versions.map((x) => x.label)).toEqual(["Film cut 1.mkv, 1080p", "Film cut 2.mkv, 1080p"]);
  });

  it("merges a stream that two servers lead to, and names the other way there", () => {
    const same = "https://cdn.example/film.m3u8";
    const v = look(snapOf([cand("a", { url: same, pageUrl: "https://a.example/1", via: "sniffed" }), cand("b", { url: same, pageUrl: "https://b.example/1", via: "sniffed" }), cand("c")]));
    expect(names(v.others)).toEqual(["a", "c"]);
    expect(v.others[0].also).toEqual(["b"]);
  });

  it("names the one that is playing when it is the other way to the same stream", () => {
    const same = "https://cdn.example/film.m3u8";
    const b = cand("b", { url: same, pageUrl: "https://b.example/1", via: "sniffed" });
    const v = look(snapOf([cand("a", { url: same, pageUrl: "https://a.example/1", via: "sniffed" }), b]), { playingKey: "https://b.example/1" });
    expect(v.recommended).toMatchObject({ name: "b", kind: "playing", also: ["a"] });
    expect(v.others).toEqual([]);
  });
});

describe("servers: which list", () => {
  it("never recommends a stream that is probably another title, and lists it last", () => {
    const odd = cand("odd", { identity: { status: "mismatch", durationSec: 5280, expectedSec: 9000, off: "short" } });
    const v = look(snapOf([odd, cand("b")], { suspect: 1 }));
    expect(v.recommended).toBeUndefined();
    expect(names(v.others)).toEqual(["b", "odd"]);
    expect(v.others[1]).toMatchObject({ suspect: true, note: "Might be a different title: runs 1 h 28 min, should be 2 h 30 min" });
  });

  it("tells unchecked, unavailable, asked and without it apart", () => {
    const v = look(
      snapOf([waiting("w"), failed("f", "timeout")], {
        checking: new Set(),
        lanes: [lane("w", "found"), lane("f", "found"), lane("s", "searching"), lane("e", "error", { error: "HTTP 500" }), lane("t", "timeout"), lane("n", "empty")],
        busy: true,
      }),
    );
    expect(names(v.pending)).toEqual(["w"]);
    expect(v.unavailable.map((e) => [e.name, e.note, e.ask])).toEqual([
      ["f", "Didn't answer in time", undefined],
      ["e", "Has an error on its side", "e"],
      ["t", "Didn't answer in time", "t"],
    ]);
    expect(v.asking).toEqual(["s"]);
    expect(v.missing).toEqual(["n"]);
  });

  it("says how much longer a resting server rests", () => {
    const v = look(snapOf([], { lanes: [lane("r", "error", { error: "circuit open" })] }), { restMs: () => 200_000 });
    expect(v.unavailable[0]).toMatchObject({ ask: "r", note: "Resting after errors, asked again in 4 minutes" });
  });

  it("never blames the connection for this PC's own files", () => {
    const v = look(snapOf([], { offline: true, lanes: [lane("local", "error", { category: "local" }), lane("x", "empty", { error: "offline" })] }), { offline: true });
    expect(v.unavailable.map((e) => e.note)).toEqual(["Your folders couldn't be read", "Not asked, because you're offline"]);
  });

  it("keeps a saved file on top and calls the servers that weren't needed neither missing nor unavailable", () => {
    const file = cand("downloads", { providerName: "Downloads", kind: "file", url: "asset://film.mp4", localPath: "D:/film.mp4" });
    const v = look(snapOf([file], { pick: file, lanes: [lane("downloads", "found", { category: "local" }), lane("x", "empty")], notAsked: new Map([["x", "X"]]) }), { offline: true });
    expect(v.recommended?.reason).toBe("Saved on this PC · 1080p · plays without a connection");
    expect(v).toMatchObject({ missing: [], unavailable: [], notAsked: ["X"], summary: "Plays from this PC. No connection needed." });
  });

  it("keeps the row of a server that was asked again while it answers", () => {
    const asked = new Set(["d"]);
    const row = (l: Lane) => look(snapOf([], { lanes: [l], busy: l.status === "searching" }), { asked }).unavailable[0];
    expect(row(lane("d", "searching"))).toMatchObject({ id: "lane:d", state: "checking" });
    expect(row(lane("d", "empty"))).toMatchObject({ id: "lane:d", state: "failed", note: "Doesn't have this one" });
  });
});

describe("servers: in words", () => {
  it("says once that it is the viewer's choice", () => {
    const mine = cand("a", { why: ["your choice for this show"] });
    expect(look(snapOf([mine], { pick: mine })).recommended).toMatchObject({ kind: "choice", reason: "1080p, as you asked · starts fast" });
  });

  const said = (over: Partial<StreamCandidate>, opts = {}) => reasonFor(cand("a", over), { wanted: 1080, ...opts });

  it("says why this one", () => {
    expect(said({ why: ["direct stream", "played this show before"] })).toBe("1080p, as you asked · played this show before · starts fast");
    expect(said({ why: ["your choice for this show"] })).toBe("Your choice for this show · 1080p, as you asked · starts fast");
    expect(said({ probe: { ok: true, latencyMs: 300, quality: 720 } }, { busy: true })).toBe("720p, the best so far · starts fast");
    expect(said({ probe: { ok: true, latencyMs: 300, quality: 720 } })).toBe("720p, the best there is right now · starts fast");
    expect(said({ probe: { ok: true, latencyMs: 300, quality: 2160 } })).toBe("4K, sharper than you asked for · starts fast");
    expect(said({ probe: { ok: true, latencyMs: 0 } })).toBe("The first one that works");
  });

  it("doesn't hide what is against it", () => {
    expect(said({ why: ["played this show before", "format may not play"] })).toBe("1080p, as you asked · played this show before · this PC may not play its format");
  });

  it("doesn't count the time it took to catch a stream as its speed", () => {
    expect(speedLabel(cand("a", { via: "sniffed", probe: { ok: true, latencyMs: 8000 } }))).toBeNull();
    expect(speedLabel(cand("a", { via: "sniffed", probe: { ok: true, latencyMs: 8000, segTtfbMs: 400 } }))).toBe("starts fast");
    expect(speedLabel(cand("a", { probe: { ok: true, latencyMs: 3000, segTtfbMs: 2000 } }))).toBe("slow to start");
  });

  it("puts the viewer's subtitles first", () => {
    const subtitles = ["de", "eng", "fr"].map((l) => ({ lang: l, label: l, url: l }));
    expect(subtitleLabel(cand("a", { subtitles }), "en")).toBe("English subtitles and 2 more");
    expect(subtitleLabel(cand("a", { subtitles: subtitles.slice(0, 1) }), "en")).toBe("German subtitles");
    expect(subtitleLabel(cand("a"), "en")).toBeNull();
  });

  it("explains failures without codes", () => {
    const why = (error: string) => failureWords(failed("a", error));
    expect(why("no stream")).toBe("Doesn't have this one");
    expect(why("server unreachable")).toBe("Couldn't be reached");
    expect(why("variant HTTP 403")).toBe("Refused to play");
    expect(why("segment HTTP 404")).toBe("Its video is gone");
    expect(why("HTTP 502")).toBe("Has an error on its side");
    expect(why("token expired")).toBe("Its link ran out");
    expect(why("something new")).toBe("Wouldn't play");
    expect(why("Your Debrid account has expired")).toBe("Your Debrid account has expired");
    expect(laneWords(lane("a", "error", { error: "no stream" }), false, 0)).toBe("Couldn't be reached");
  });

  it("says what is wrong with a file on this PC, and never shows a program's own error", () => {
    const why = (error: string) => failureWords(failed("downloads", error, { localPath: "D:/film.mp4", kind: "file" }));
    expect(why(localStatusError("outside-library"))).toBe("File is outside the downloads and library folders");
    for (const reason of ["missing", "empty", "permission", "unreachable"]) expect(why(localStatusError(reason))).not.toBe("This file couldn't be opened");
    expect(why("Cannot read properties of null (reading 'ok')")).toBe("This file couldn't be opened");
  });

  it("counts and lists", () => {
    expect([restLabel(20_000), restLabel(60_000), restLabel(61_000)]).toEqual(["less than a minute", "a minute", "2 minutes"]);
    expect([nameList(["a"]), nameList(["a", "b", "c"]), nameList(["a", "b", "c", "d"])]).toEqual(["a", "a, b and c", "a, b and 2 more"]);
  });

  it("sums up where things stand", () => {
    const summary = (snap: SessionSnapshot) => look(snap).summary;
    expect(summary(snapOf([]))).toBe("Every server is switched off.");
    expect(summary(snapOf([], { lanes: [lane("a", "searching"), lane("b", "searching")], busy: true }))).toBe("Asking 2 servers…");
    const a = cand("a");
    expect(summary(snapOf([a], { pick: a, busy: true, lanes: [lane("a", "found"), lane("b", "searching")] }))).toBe("1 server ready, still asking 1 more.");
    expect(summary(snapOf([a, cand("b")], { pick: a }))).toBe("2 servers ready.");
    expect(summary(snapOf([failed("a", "timeout")]))).toBe("No server could play this just now.");
    expect(summary(snapOf([], { lanes: [lane("a", "empty")] }))).toBe("No server has this yet.");
    expect(summary(snapOf([], { offline: true, lanes: [lane("a", "empty", { error: "offline" })] }))).toBe("You're offline. Files on this PC still play.");
    expect(summary(snapOf([a], { awaitingChoice: "b", busy: true, lanes: [lane("a", "found"), lane("b", "searching", { name: "Mine" })] }))).toBe("Waiting for Mine, your choice for this show.");
  });

  it("says that 4K is being looked for, and that it wasn't found", () => {
    const a = cand("a");
    const summary = (over: Partial<SessionSnapshot>, list = [a]) => look(snapOf(list, { pick: a, ...over })).summary;
    expect(summary({ uhd: "looking", busy: true })).toBe("1 server ready, still looking for 4K.");
    expect(summary({ uhd: "none" })).toBe("1 server ready. Looked for 4K and found none.");
    expect(summary({ uhd: "none" }, [a, failed("b", "timeout", { quality: 2160 })])).toBe("1 server ready. Looked for 4K and found none that plays well here.");
    expect(summary({ uhd: "found" })).toBe("1 server ready.");
  });
});

describe("servers: staying put", () => {
  const others = new Set<Group>(["others"]);
  const view = (list: StreamCandidate[], pick?: StreamCandidate): ServerView => look(snapOf(list, { pick }));
  const id = (n: string) => `${n}|${n}`;

  it("adds new ones below, though they are better", () => {
    const first = settle(null, view([cand("a"), cand("b")]), others);
    expect(first.others).toEqual([id("a"), id("b")]);
    expect(settle(first, view([cand("c"), cand("b"), cand("a")]), others).others).toEqual([id("a"), id("b"), id("c")]);
  });

  it("keeps a row in its place when its server stops working", () => {
    const first = settle(null, view([cand("a"), cand("b"), cand("c")]), others);
    const next = settle(first, view([cand("b"), cand("c"), failed("a", "timeout")]), others);
    expect(next.others).toEqual([id("a"), id("b"), id("c")]);
    expect(next.unavailable).toEqual([]);
  });

  it("changes places with the one it takes over from", () => {
    const [a, b, c] = [cand("a"), cand("b"), cand("c")];
    const first = settle(null, view([a, b, c], a), others);
    expect(first).toMatchObject({ top: id("a"), others: [id("b"), id("c")] });
    expect(settle(first, view([b, a, c], b), others)).toMatchObject({ top: id("b"), others: [id("a"), id("c")] });
  });

  it("moves a row out of a folded list, and leaves it where it is in an open one", () => {
    const before = view([cand("a"), waiting("w"), waiting("x")]);
    const after = view([cand("w"), cand("a"), waiting("x")]);
    const folded = settle(settle(null, before, others), after, others);
    expect(folded).toMatchObject({ others: [id("a"), id("w")], pending: [id("x")] });
    const open = new Set<Group>(["others", "pending"]);
    expect(settle(settle(null, before, open), after, open)).toMatchObject({ others: [id("a")], pending: [id("w"), id("x")] });
    // The one being checked for the viewer stays, whatever is folded.
    expect(settle(settle(null, before, others), after, others, id("w"))).toMatchObject({ others: [id("a")], pending: [id("w"), id("x")] });
  });
});
