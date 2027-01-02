import { describe, expect, it } from "vitest";
import type { DownloadedEntry, DownloadJob } from "../lib/downloads";
import { aboutLeft, arrange, episodeList, finished, groupLine, overall, percentOf, secondsLeft, unfound } from "./transfers";

const job = (id: string, status: DownloadJob["status"], more: Partial<DownloadJob> = {}) =>
  ({ id, status, mediaKey: "tv:1", canonicalKey: "tv:1", title: "Silo", isFilm: false, season: 1, episode: 1, percent: 0, bytesDownloaded: 0, speedBps: 0, createdAt: 1, ...more }) as DownloadJob;
const item = (episode: number, more: Partial<DownloadedEntry> = {}) =>
  ({ id: `i${episode}`, mediaKey: "tv:1", canonicalKey: "tv:1", title: "Silo", isFilm: false, season: 1, episode, fileSize: 1e9, downloadedAt: episode, providerId: "p", ...more }) as DownloadedEntry;
const season = (more = {}) => ({ batchKey: "tv:1|1", title: "Silo", canonicalKey: "tv:1", season: 1, total: 6, queued: 3, failed: 1, ...more });
const none = { seasons: {} };

describe("downloads by what they need", () => {
  it("never shows a stopped or held episode among the ones under way", () => {
    const a = arrange([job("a", "downloading"), job("b", "failed", { episode: 2 }), job("c", "awaitingQuality", { episode: 3 }), job("d", "paused", { episode: 4 }), job("e", "completed", { episode: 5 }), job("f", "cancelled", { episode: 6 })], none, []);
    expect(Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v.flatMap((t: { jobs: DownloadJob[] }) => t.jobs.map((j) => j.id))]))).toEqual({ active: ["a"], failed: ["b"], answer: ["c"], paused: ["d"] });
  });

  it("asks about each server the viewer picked that failed, but not about a full disk", () => {
    const stuck = { picked: true, error: "Segment stalled" };
    const a = arrange([job("a", "failed", { ...stuck, episode: 1 }), job("b", "failed", { ...stuck, episode: 2 }), job("c", "awaitingQuality", { episode: 3 }), job("d", "failed", { picked: true, episode: 4, error: "Disk full: free some space" })], none, []);
    expect(a.answer.map((t) => t.jobs.map((j) => j.id))).toEqual([["a"], ["b"], ["c"]]);
    expect(new Set(a.answer.map((t) => t.id)).size).toBe(3);
    expect(a.failed.map((t) => t.jobs.map((j) => j.id))).toEqual([["d"]]);
  });

  it("counts a season as what is saved, under way and still being looked for", () => {
    const a = arrange([job("a", "downloading", { episode: 3, percent: 50, speedBps: 1024 * 1024 }), job("b", "queued", { episode: 4 })], { seasons: { "tv:1|1": season() } }, [item(1), item(2)]);
    const [t] = a.active;
    expect([t.saved, t.finding, t.total]).toEqual([2, 2, 6]);
    expect(percentOf(t)).toBe(42);
    expect(groupLine(t)).toBe("2 of 6 saved · finding a server for 2 · 1.0 MB/s");
  });

  it("shows a season nothing has been found for yet, but not what Smart Offline does quietly", () => {
    expect(arrange([], { seasons: { x: season({ queued: 0, failed: 0 }) } }, []).active).toHaveLength(1);
    expect(arrange([], { seasons: { x: season({ silent: true }) } }, []).active).toHaveLength(0);
  });

  it("says how long is left only when it knows how much there is", () => {
    const known = [job("a", "downloading", { totalBytes: 600, bytesDownloaded: 100, speedBps: 1 }), job("b", "queued", { totalBytes: 100 })];
    expect(secondsLeft(known)).toBe(600);
    expect(secondsLeft([known[0], job("c", "queued")])).toBeUndefined();
    expect([aboutLeft(30), aboutLeft(600), aboutLeft(4000), aboutLeft(undefined)]).toEqual(["less than a minute left", "about 10 min left", "about 1h 5m left", ""]);
    expect(overall(arrange(known, none, []))).toContain("1 downloading · 1 waiting");
  });

  it("lists what finished by season, newest first, without the files they put there themself", () => {
    const f = finished([item(1), item(2), item(9, { season: 2, id: "s2" }), item(4, { providerId: "local-vault", canonicalKey: "x", mediaKey: "x" })]);
    expect(f.map((x) => [x.season, x.episodes, x.size])).toEqual([[2, 1, 1e9], [1, 2, 2e9]]);
  });

  it("names episodes in words and keeps what no server had by season and resolution", () => {
    expect([episodeList([4]), episodeList([7, 5, 6, 1, 3, 4]), episodeList([1, 2])]).toEqual(["Episode 4", "Episodes 1, 3 to 7", "Episodes 1, 2"]);
    const u = (n: number, q: number) => ({ canonicalKey: "tv:1", title: "Silo", season: 1, episode: { number: n, title: "", season: 1 }, preferredQuality: q, preferredFormat: "mp4", qualityPolicy: "strict", at: 1 }) as const;
    expect(unfound([u(1, 1080), u(2, 1080), u(3, 720)]).map((x) => [x.quality, x.list.length])).toEqual([[1080, 2], [720, 1]]);
  });
});
