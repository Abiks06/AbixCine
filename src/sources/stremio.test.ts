import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadDebridConfig, saveDebridConfig } from "../lib/debrid";
import { getSettings } from "../lib/settings";
import type { MediaDetail, PlaybackRequest } from "../lib/types";
import { httpFetch, unwrapProxyUrl } from "./native";
import { candKey } from "./registry";
import {
  addStremioAddon,
  fetchStremioManifest,
  fetchStremioSubtitles,
  getStremioConfig,
  listStremioAddons,
  removeStremioAddon,
  resolveStremioStreams,
  STREMIO_STORAGE_KEY,
  stremioProvider,
  toggleStremioAddon,
  unlockDebridStream,
  type StremioAddonConfig,
  type StremioStreamCandidate,
} from "./stremio";

vi.mock("./native", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./native")>();
  return {
    ...actual,
    httpFetch: vi.fn(),
  };
});

const mockHttpFetch = vi.mocked(httpFetch);

// The anime id maps come from GitHub: never the real network here, or a slow line fails the test.
beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 }))));
afterEach(() => vi.unstubAllGlobals());

const HASH_CACHED = "c".repeat(40);
const HASH_UNCACHED = "d".repeat(40);

function makeAddon(overrides: Partial<StremioAddonConfig> = {}): StremioAddonConfig {
  return {
    id: "com.test.addon",
    name: "TestAddon",
    manifestUrl: "https://addon.example/manifest.json",
    baseUrl: "https://addon.example",
    enabled: true,
    resources: ["stream"],
    types: ["movie", "series"],
    idPrefixes: ["tt"],
    ...overrides,
  };
}

function makeReq(overrides: Partial<MediaDetail> = {}, season?: number, episode?: number): PlaybackRequest {
  return {
    media: {
      key: "tmdb:movie:603",
      kind: "movie",
      title: "The Matrix",
      overview: "",
      genres: [],
      imdbId: "tt0133093",
      ...overrides,
    } as MediaDetail,
    season,
    episode,
  };
}

beforeEach(() => {
  mockHttpFetch.mockReset();
  localStorage.removeItem(STREMIO_STORAGE_KEY);
  localStorage.removeItem("abx.debrid.v1");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("fetchStremioManifest & addon storage", () => {
  it("normalizes stremio:// URLs, preserves config path prefixes, and validates manifest", async () => {
    mockHttpFetch.mockResolvedValueOnce({
      status: 200,
      url: "https://torrentio.example/providers=yts/manifest.json",
      body: JSON.stringify({
        id: "com.stremio.torrentio.addon",
        name: "Torrentio",
        version: "0.0.15",
        description: "Torrent streams",
        resources: ["stream"],
        types: ["movie", "series", "anime"],
        idPrefixes: ["tt", "kitsu"],
      }),
    });

    const addon = await fetchStremioManifest("stremio://torrentio.example/providers=yts/manifest.json");
    expect(mockHttpFetch).toHaveBeenCalledWith(
      "https://torrentio.example/providers=yts/manifest.json",
      { Accept: "application/json" },
    );
    expect(addon).toMatchObject({
      id: "com.stremio.torrentio.addon",
      name: "Torrentio",
      manifestUrl: "https://torrentio.example/providers=yts/manifest.json",
      baseUrl: "https://torrentio.example/providers=yts",
      enabled: true,
      types: ["movie", "series", "anime"],
    });
  });

  it("uses the Debrid key from Settings, and takes over one an early version kept with the add-ons", () => {
    const old = { provider: "torbox", apiKey: "old", enabled: true };
    const keep = (debrid: unknown) => localStorage.setItem(STREMIO_STORAGE_KEY, JSON.stringify({ addons: [], torrentMode: true, debrid }));
    keep(old);
    expect(getStremioConfig().debrid).toEqual(old);
    expect(loadDebridConfig()).toEqual(old); // so Settings shows it, and can remove it
    expect(localStorage.getItem(STREMIO_STORAGE_KEY)).not.toContain("old");
    expect(getStremioConfig().torrentMode).toBe(true);
    saveDebridConfig(null);
    expect(getStremioConfig().debrid).toBeNull();

    saveDebridConfig({ provider: "realdebrid", apiKey: "new" });
    keep(old);
    expect(getStremioConfig().debrid).toMatchObject({ provider: "realdebrid", apiKey: "new" });
    expect(localStorage.getItem(STREMIO_STORAGE_KEY)).not.toContain("old");
  });

  it("rejects invalid manifests and respects AbortSignal", async () => {
    mockHttpFetch.mockResolvedValueOnce({ status: 404, url: "x", body: "" });
    await expect(fetchStremioManifest("https://bad.example/manifest.json")).rejects.toThrow("HTTP 404");

    mockHttpFetch.mockResolvedValueOnce({ status: 200, url: "x", body: JSON.stringify({ name: "NoId" }) });
    await expect(fetchStremioManifest("https://bad.example")).rejects.toThrow("missing a valid 'id'");

    const ctl = new AbortController();
    ctl.abort();
    await expect(fetchStremioManifest("https://bad.example/manifest.json", ctl.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("persists addons in abx.stremio.v1 and supports settings override", async () => {
    mockHttpFetch.mockResolvedValueOnce({
      status: 200,
      url: "https://one.example/manifest.json",
      body: JSON.stringify({ id: "one", name: "One", version: "1.0.0", resources: ["stream"], types: ["movie"] }),
    });

    await addStremioAddon("https://one.example/manifest.json");
    expect(listStremioAddons()).toHaveLength(1);
    expect(stremioProvider.isEnabled(getSettings())).toBe(true);

    toggleStremioAddon("one", false);
    expect(listStremioAddons()[0].enabled).toBe(false);
    expect(stremioProvider.isEnabled(getSettings())).toBe(false);

    const overrideAddon = makeAddon({ id: "override", name: "Override" });
    const overridden = getStremioConfig({ stremio: { addons: [overrideAddon], torrentMode: true } });
    expect(overridden.addons).toHaveLength(1);
    expect(overridden.addons[0].id).toBe("override");
    expect(overridden.torrentMode).toBe(true);

    removeStremioAddon("one");
    expect(listStremioAddons()).toHaveLength(0);
  });
});

describe("stremioProvider & resolveStremioStreams", () => {
  it("queries enabled addons in parallel, isolates failures, and maps direct HTTP(S) streams with proxyHeaders", async () => {
    const addonA = makeAddon({ id: "a", name: "AddonA", baseUrl: "https://a.example", manifestUrl: "https://a.example/manifest.json" });
    const addonB = makeAddon({ id: "b", name: "AddonB", baseUrl: "https://b.example", manifestUrl: "https://b.example/manifest.json" });

    mockHttpFetch.mockImplementation(async (url) => {
      if (url === "https://a.example/stream/movie/tt0133093.json") {
        return {
          status: 200,
          url,
          body: JSON.stringify({
            streams: [
              {
                name: "AddonA 1080p",
                title: "The.Matrix.1999.1080p.m3u8",
                url: "https://cdn.a.example/matrix/master.m3u8",
                behaviorHints: {
                  proxyHeaders: {
                    request: {
                      Referer: "https://player.a.example/watch",
                      "User-Agent": "CustomUA/1.0",
                    },
                  },
                },
                subtitles: [
                  { url: "https://cdn.a.example/subs/en.vtt", lang: "eng" },
                  { url: "https://cdn.a.example/thumbnails.vtt", lang: "en" },
                ],
              },
              {
                name: "AddonA DASH",
                url: "https://cdn.a.example/matrix/manifest.mpd",
              },
              {
                name: "AddonA MKV",
                url: "https://cdn.a.example/matrix/movie.mkv",
                behaviorHints: { notWebReady: true, videoSize: 2_500_000_000 },
              },
            ],
          }),
        };
      }
      if (url === "https://b.example/stream/movie/tt0133093.json") {
        return { status: 502, url, body: "bad gateway" };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const out = await resolveStremioStreams(makeReq(), { addons: [addonA, addonB] });
    expect(out).toHaveLength(3);

    const hls = out[0];
    expect(hls.providerId).toBe("stremio");
    expect(hls.kind).toBe("hls");
    expect(hls.quality).toBe(1080);
    expect(hls.headers).toEqual({
      referer: "https://player.a.example/watch",
      origin: "https://player.a.example",
      ua: "CustomUA/1.0",
    });
    const unwrapped = unwrapProxyUrl(hls.url);
    expect(unwrapped.proxied).toBe(true);
    expect(unwrapped.url).toBe("https://cdn.a.example/matrix/master.m3u8");
    expect(unwrapped.headers.referer).toBe("https://player.a.example/watch");
    expect(hls.subtitles).toHaveLength(1);
    expect(hls.subtitles![0].lang).toBe("en");
    expect(unwrapProxyUrl(hls.subtitles![0].url).url).toBe("https://cdn.a.example/subs/en.vtt");

    expect(out[1].kind).toBe("dash");
    expect(unwrapProxyUrl(out[1].url).url).toBe("https://cdn.a.example/matrix/manifest.mpd");

    expect(out[2].kind).toBe("file");
    expect(out[2].notWebReady).toBe(true);
    expect(out[2].sizeBytes).toBe(2_500_000_000);
  });

  it("queries series/anime as /stream/series/{imdbId}:{season}:{episode}.json and resolves cached torrents via debrid", async () => {
    const addon = makeAddon({
      id: "torrentio",
      name: "Torrentio",
      baseUrl: "https://torrentio.example",
      manifestUrl: "https://torrentio.example/manifest.json",
    });

    mockHttpFetch.mockImplementation(async (url, _headers, init) => {
      if (url === "https://torrentio.example/stream/series/tt0944947:1:2.json") {
        return {
          status: 200,
          url,
          body: JSON.stringify({
            streams: [
              {
                name: "Torrentio\n1080p",
                title: "Show.S01E02.1080p.WEB-DL.mkv",
                infoHash: HASH_CACHED,
                fileIdx: 1,
                sources: ["tracker:udp://tracker.opentrackr.org:1337/announce", "dht:1234"],
                behaviorHints: { filename: "Show.S01E02.1080p.WEB-DL.mkv" },
              },
              {
                name: "Torrentio\n720p",
                title: "Show.S01E02.720p.Uncached.mkv",
                infoHash: HASH_UNCACHED,
                fileIdx: 0,
              },
            ],
          }),
        };
      }
      if (url === `https://api.real-debrid.com/rest/1.0/torrents/instantAvailability/${HASH_CACHED}/${HASH_UNCACHED}`) {
        return {
          status: 200,
          url,
          body: JSON.stringify({
            [HASH_CACHED]: { rd: [{ "2": { filename: "Show.S01E02.1080p.WEB-DL.mkv", filesize: 1_800_000_000 } }] },
            [HASH_UNCACHED]: [],
          }),
        };
      }
      if (url === "https://api.real-debrid.com/rest/1.0/torrents/addMagnet") {
        expect(init?.body).toContain(HASH_CACHED);
        expect(init?.body).toContain("tracker.opentrackr.org");
        return { status: 201, url, body: JSON.stringify({ id: "RD1" }) };
      }
      if (url === "https://api.real-debrid.com/rest/1.0/torrents/info/RD1") {
        return {
          status: 200,
          url,
          body: JSON.stringify({
            id: "RD1",
            status: "downloaded",
            links: ["https://real-debrid.com/d/FILE1"],
          }),
        };
      }
      if (url === "https://api.real-debrid.com/rest/1.0/unrestrict/link") {
        return {
          status: 200,
          url,
          body: JSON.stringify({
            download: "https://s2.real-debrid.com/d/PLAY/Show.S01E02.1080p.WEB-DL.mkv",
            filename: "Show.S01E02.1080p.WEB-DL.mkv",
            filesize: 1_800_000_000,
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const req = makeReq({ key: "anilist:154587", kind: "anime", title: "Frieren", imdbId: "tt0944947" }, 1, 2);
    const out = await resolveStremioStreams(req, {
      addons: [addon],
      debrid: { provider: "realdebrid", apiKey: "rd-secret" },
    });

    // Looking it up leaves the account alone: the torrent is added when the stream is needed.
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ locked: true, quality: 1080, debridProvider: "realdebrid", infoHash: HASH_CACHED });
    expect(mockHttpFetch.mock.calls.some(([url]) => url.endsWith("/addMagnet"))).toBe(false);

    const open = await unlockDebridStream(out[0], { provider: "realdebrid", apiKey: "rd-secret" });
    expect(candKey(open)).toBe(candKey(out[0]));
    expect(open).toMatchObject({
      locked: false,
      providerId: "stremio",
      providerName: "Torrentio",
      url: "https://s2.real-debrid.com/d/PLAY/Show.S01E02.1080p.WEB-DL.mkv",
      kind: "file",
      via: "direct",
      debridProvider: "realdebrid",
      infoHash: HASH_CACHED,
      fileIdx: 1,
      quality: 1080,
      sizeBytes: 1_800_000_000,
    });
    expect(out[0].label).toContain("RD");
  });

  describe("when Debrid gets in the way", () => {
    const addons = [makeAddon({ id: "one", name: "One", baseUrl: "https://one.example", manifestUrl: "https://one.example/manifest.json" })];
    const film = () => makeReq({ key: "tmdb:movie:9", kind: "movie", title: "Film", imdbId: "tt0000009" });
    const torrent = { name: "T 1080p", title: "Film.1080p.mkv", infoHash: HASH_CACHED, fileIdx: 0 };
    const answers = (streams: unknown[], debrid: (url: string) => Promise<{ status: number; url: string; body: string }>) =>
      mockHttpFetch.mockImplementation(async (url) =>
        url.includes("/stream/") ? { status: 200, url, body: JSON.stringify({ streams }) } : debrid(url),
      );

    it("says so when the key is refused and there is nothing else to play", async () => {
      answers([torrent], async (url) => ({ status: 401, url, body: "{}" }));
      const debrid = { provider: "realdebrid" as const, apiKey: "bad" };
      await expect(resolveStremioStreams(film(), { addons, debrid })).rejects.toMatchObject({ message: expect.stringMatching(/key was refused/), dependencyOutage: true });
      answers([torrent, { name: "Direct", url: "https://cdn.example/film.mp4" }], async (url) => ({ status: 401, url, body: "{}" }));
      expect(await resolveStremioStreams(film(), { addons, debrid })).toHaveLength(1);
    });

    it("returns the other streams in time when a torrent takes too long", async () => {
      vi.useFakeTimers();
      try {
        answers([torrent, { name: "Direct", url: "https://cdn.example/film.mp4" }], () => new Promise(() => {}));
        const got = resolveStremioStreams(film(), { addons, debrid: { provider: "torbox", apiKey: "k" } });
        await vi.advanceTimersByTimeAsync(13_000);
        expect(await got).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("unlocking a Debrid stream", () => {
    const locked = (n: number, torrent = false): StremioStreamCandidate => ({
      providerId: "stremio",
      providerName: "One",
      label: `One ${n}`,
      url: `debrid:${n}`,
      lockKey: `debrid:${n}`,
      locked: true,
      kind: "file",
      via: "direct",
      debridTarget: { magnetUri: `magnet:?xt=urn:btih:${String(n).repeat(40)}`, ...(torrent ? { torrent: true } : {}) },
    });

    it("stops asking for a while after the service refused, but not with another key", async () => {
      mockHttpFetch.mockImplementation(async (url) => ({ status: 429, url, body: "{}" }));
      const debrid = { provider: "realdebrid" as const, apiKey: "limited" };
      await expect(unlockDebridStream(locked(1), debrid)).rejects.toMatchObject({ message: expect.stringMatching(/limiting requests/), dependencyOutage: true });
      const asked = mockHttpFetch.mock.calls.length;
      await expect(unlockDebridStream(locked(2), debrid)).rejects.toThrow(/limiting requests/);
      expect(mockHttpFetch.mock.calls).toHaveLength(asked);
      await expect(unlockDebridStream(locked(2), { ...debrid, apiKey: "other" })).rejects.toThrow(/limiting requests/);
      expect(mockHttpFetch.mock.calls.length).toBeGreaterThan(asked);
    });

    it("falls back to the torrent itself only in torrent mode", async () => {
      mockHttpFetch.mockImplementation(async (url) => ({ status: 200, url, body: JSON.stringify({ id: "T", status: "downloading" }) }));
      const debrid = { provider: "realdebrid" as const, apiKey: "k" };
      await expect(unlockDebridStream(locked(3), debrid)).rejects.toThrow("Not stored on your Debrid service");
      const torrent = await unlockDebridStream(locked(3, true), debrid);
      expect(torrent).toMatchObject({ locked: false, url: `magnet:?xt=urn:btih:${"3".repeat(40)}`, notWebReady: true });
      expect(torrent.debridProvider).toBeUndefined();
    });
  });

  it("offers more cached torrents when 4K is preferred, and adds none of them by itself", async () => {
    const hashes = [1, 2, 3, 4, 5, 6].map((n) => String(n).repeat(40));
    const offered = async (preferredQuality: number) => {
      mockHttpFetch.mockImplementation(async (url) => {
        const ok = (body: unknown) => ({ status: 200, url, body: JSON.stringify(body) });
        if (url.includes("/stream/")) {
          return ok({ streams: hashes.map((infoHash, i) => ({ name: i ? "T 2160p" : "T 1080p", title: `Film.${i ? 2160 : 1080}p.${i}.mkv`, infoHash, fileIdx: 0 })) });
        }
        if (url.includes("/instantAvailability/")) return ok(Object.fromEntries(hashes.map((h) => [h, { rd: [{ "1": { filename: "a.mkv", filesize: 1 } }] }])));
        throw new Error(`Unexpected URL: ${url}`);
      });
      const settings = { ...getSettings(), preferredQuality, downloadQuality: preferredQuality };
      return resolveStremioStreams(makeReq({ key: "tmdb:movie:9", kind: "movie", title: "Film", imdbId: "tt0000009" }), {
        addons: [makeAddon({ id: "one", name: "One", baseUrl: "https://one.example", manifestUrl: "https://one.example/manifest.json" })],
        debrid: { provider: "realdebrid", apiKey: "rd-secret" },
        settings,
      } as Parameters<typeof resolveStremioStreams>[1]);
    };
    expect(await offered(1080)).toHaveLength(3);
    const uhd = await offered(2160);
    expect(uhd).toHaveLength(5);
    expect(uhd.every((c) => c.locked)).toBe(true);
  });

  it("emits magnet metadata cleanly when torrentMode is enabled without Debrid", async () => {
    const addon = makeAddon({ id: "torrentio", name: "Torrentio", baseUrl: "https://torrentio.example" });
    mockHttpFetch.mockResolvedValueOnce({
      status: 200,
      url: "https://torrentio.example/stream/movie/tt0133093.json",
      body: JSON.stringify({
        streams: [
          {
            name: "Torrentio 2160p",
            title: "The.Matrix.1999.4K.mkv",
            infoHash: HASH_CACHED,
            fileIdx: 0,
            sources: ["tracker:udp://tracker.example:6969/announce"],
            behaviorHints: { filename: "The.Matrix.1999.4K.mkv", videoSize: 8_000_000_000 },
          },
        ],
      }),
    });

    const disabledOut = await resolveStremioStreams(makeReq(), { addons: [addon], debrid: null, torrentMode: false });
    expect(disabledOut).toEqual([]);

    mockHttpFetch.mockResolvedValueOnce({
      status: 200,
      url: "https://torrentio.example/stream/movie/tt0133093.json",
      body: JSON.stringify({
        streams: [
          {
            name: "Torrentio 2160p",
            title: "The.Matrix.1999.4K.mkv",
            infoHash: HASH_CACHED,
            fileIdx: 0,
            sources: ["tracker:udp://tracker.example:6969/announce"],
            behaviorHints: { filename: "The.Matrix.1999.4K.mkv", videoSize: 8_000_000_000 },
          },
        ],
      }),
    });

    const torrentOut = await resolveStremioStreams(makeReq(), { addons: [addon], debrid: null, torrentMode: true });
    expect(torrentOut).toHaveLength(1);
    expect(torrentOut[0]).toMatchObject({
      providerId: "stremio",
      kind: "file",
      infoHash: HASH_CACHED,
      fileIdx: 0,
      trackers: ["udp://tracker.example:6969/announce"],
      notWebReady: true,
      quality: 2160,
      sizeBytes: 8_000_000_000,
    });
    expect(torrentOut[0].magnet).toContain(`magnet:?xt=urn:btih:${HASH_CACHED}`);
    expect(torrentOut[0].url).toBe(torrentOut[0].magnet);
  });

  it("returns empty array when imdbId is unavailable or AbortSignal is aborted", async () => {
    const addon = makeAddon();
    const noImdbReq = makeReq({ imdbId: undefined, key: "tmdb:movie:999" });
    expect(await resolveStremioStreams(noImdbReq, { addons: [addon] })).toEqual([]);
    expect(mockHttpFetch).not.toHaveBeenCalled();

    const ctl = new AbortController();
    ctl.abort();
    expect(await stremioProvider.find(makeReq(), getSettings(), ctl.signal)).toEqual([]);
  });
});

describe("fetchStremioSubtitles", () => {
  it("queries /subtitles/{type}/{id}.json across subtitle-capable addons and normalizes tracks", async () => {
    const subAddon = makeAddon({
      id: "os-addon",
      name: "OpenSubtitles",
      baseUrl: "https://os.example",
      resources: [{ name: "subtitles", types: ["movie", "series"], idPrefixes: ["tt"] }],
    });
    const streamOnlyAddon = makeAddon({
      id: "stream-only",
      name: "StreamOnly",
      baseUrl: "https://stream.example",
      resources: ["stream"],
    });

    mockHttpFetch.mockImplementation(async (url) => {
      if (url === "https://os.example/subtitles/series/tt0944947:1:3/videoHash=0123456789abcdef.json") {
        return {
          status: 200,
          url,
          body: JSON.stringify({
            subtitles: [
              { id: "1", url: "https://os.example/dl/en.srt", lang: "eng", SubFileName: "Show.S01E03.SDH.srt" },
              { id: "2", url: "https://os.example/dl/pt.vtt", lang: "pob" },
              { id: "3", url: "javascript:alert(1)", lang: "eng" },
            ],
          }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const subs = await fetchStremioSubtitles([subAddon, streamOnlyAddon], {
      imdbId: "tt0944947",
      kind: "tv",
      season: 1,
      episode: 3,
      videoHash: "0123456789abcdef",
    });

    expect(mockHttpFetch).toHaveBeenCalledTimes(1);
    expect(subs).toHaveLength(2);
    expect(subs[0]).toMatchObject({
      addonId: "os-addon",
      addonName: "OpenSubtitles",
      lang: "en",
      langName: "English",
      format: "srt",
      isHearingImpaired: true,
      url: "https://os.example/dl/en.srt",
      source: "online",
    });
    expect(subs[1]).toMatchObject({
      lang: "pt-br",
      langName: "Portuguese (Brazil)",
      format: "vtt",
    });
  });

  it("handles AbortSignal and addon failures gracefully", async () => {
    const subAddon = makeAddon({ id: "sub", resources: ["subtitles"] });
    mockHttpFetch.mockRejectedValueOnce(new Error("network down"));
    expect(await fetchStremioSubtitles([subAddon], { imdbId: "tt0133093", kind: "movie" })).toEqual([]);

    const ctl = new AbortController();
    ctl.abort();
    expect(await fetchStremioSubtitles([subAddon], { imdbId: "tt0133093" }, ctl.signal)).toEqual([]);
  });
});
