import { afterEach, describe, expect, it, vi } from "vitest";
import type { DownloadedEntry } from "./downloads";
import type { SmartOfflineRule } from "./smartOffline";
import type { MediaDetail } from "./types";

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => true, invoke: async () => 500 * 1024 ** 3 }));

const DAY = 86_400_000;
const show = { key: "tmdb:tv:1", kind: "tv", title: "Show", seasons: [{ number: 1, name: "Season 1", episodeCount: 3, status: "aired" }] } as unknown as MediaDetail;
vi.mock("./catalog", () => ({ getDetail: async () => show, getSeasonEpisodes: async () => [] }));

const seen = { position: 100, duration: 100, updatedAt: Date.now() - 3 * DAY, completed: true };
vi.mock("./progress", async (real) => ({
  ...(await real<typeof import("./progress")>()),
  getRawEntry: () => ({ position: 100, duration: 100, season: 1, episode: 2, episodes: { "s1:e1": seen, "s1:e2": seen } }),
}));

let files: DownloadedEntry[] = [];
const removed: string[] = [];
let settled: () => Promise<void> = async () => {};
vi.mock("./downloads", async (real) => ({
  ...(await real<typeof import("./downloads")>()),
  downloadsReady: async () => {},
  downloadsFolderSettled: () => settled(),
  downloadsInitialized: () => true,
  getDownloadedEntries: () => files,
  getDownloadJobs: () => [],
  removeDownloadedItem: async (id: string) => {
    removed.push(id);
    files = files.filter((f) => f.id !== id);
    return true;
  },
}));

const { __setSmartOfflineRulesForTest, getSmartOfflineRule, runSmartOffline, setSmartOfflineRule } = await import("./smartOffline");
const { updateSettings } = await import("./settings");

const file = (episode: number) =>
  ({ id: `f${episode}`, mediaKey: "tmdb:tv:1", canonicalKey: "tmdb:tv:1", title: "Show", mediaKind: "tv", isFilm: false, season: 1, episode, filePath: `C:/dl/${episode}.mp4`, fileSize: 1e9, subtitlePaths: [], downloadedAt: 0 }) as unknown as DownloadedEntry;
const rule: SmartOfflineRule = { canonicalKey: "tmdb:tv:1", mediaKey: "tmdb:tv:1", title: "Show", keepNext: 1, cleanup: "watched", auto: {}, own: { f1: 1, f2: 1 }, updatedAt: 1 };

describe("a Smart Offline run", () => {
  const begin = () => {
    updateSettings({ downloadsPath: "C:/dl" });
    __setSmartOfflineRulesForTest({ "tmdb:tv:1": rule });
    files = [file(1), file(2)];
    removed.length = 0;
  };
  afterEach(() => {
    settled = async () => {};
    __setSmartOfflineRulesForTest({});
  });

  it("removes what it downloaded and they have watched", async () => {
    begin();
    await runSmartOffline("tmdb:tv:1");
    expect(removed).toEqual(["f1", "f2"]);
  });

  it("deletes nothing more once they choose to keep watched episodes", async () => {
    begin();
    let asked = 0;
    settled = async () => {
      // Once before anything is planned, then before each file.
      if (++asked === 3) setSmartOfflineRule(rule, { cleanup: "never" });
    };
    await runSmartOffline("tmdb:tv:1");
    expect(removed).toEqual(["f1"]);
    expect(getSmartOfflineRule("tmdb:tv:1")?.cleanup).toBe("never");
  });
});
