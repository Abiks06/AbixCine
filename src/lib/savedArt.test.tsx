// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadedEntry } from "./downloads";
import type { MediaDetail } from "./types";

const h = vi.hoisted(() => ({ calls: [] as { cmd: string; args: Record<string, unknown> }[], items: [] as unknown[] }));
vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => true,
  convertFileSrc: (p: string) => `http://asset.localhost/${p}`,
  invoke: (cmd: string, args: Record<string, unknown>) => {
    h.calls.push({ cmd, args });
    return Promise.resolve({ jobs: [], items: h.items });
  },
}));

import { Art } from "../components/Art";
import { TitleName } from "../components/player/TitleName";
import { __setDownloadsStateForTest, fillSavedArt, findOfflineDetail, getDownloadedEntries, savedPictures } from "./downloads";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WEB = "https://image.tmdb.org/t/p";
const entry = (id: string, extra: Partial<DownloadedEntry> = {}) =>
  ({ id, providerId: "vix", providerName: "Vix", canonicalKey: "tmdb:movie:1", mediaKey: "tmdb:movie:1", title: "Harbour", mediaKind: "movie", isFilm: true, filePath: `C:\\V\\${id}.mkv`, fileSize: 1, subtitlePaths: [], posterPath: "poster.jpg", backdropPath: "wide.jpg", downloadedAt: 1, ...extra }) as DownloadedEntry;
const detail = (key: string, extra: Partial<MediaDetail> = {}) =>
  ({ key, canonicalKey: key, title: "Harbour", kind: "movie", overview: "", genres: [], cast: [], crew: [], related: [], poster: `${WEB}/original/p.jpg`, backdrop: `${WEB}/original/b.jpg`, logo: `${WEB}/w500/l.png`, ...extra }) as MediaDetail;
const fills = () => h.calls.filter((c) => c.cmd === "download_fill_art");

let box: HTMLDivElement;
let root: Root;
beforeEach(() => {
  h.calls.length = 0;
  h.items = [];
  box = document.createElement("div");
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});
const fire = (el: Element | null, type: "load" | "error") => act(async () => void el!.dispatchEvent(new Event(type)));

describe("the pictures saved with a download", () => {
  it("are found by any of the title's keys, whichever file has them", () => {
    const items = [entry("a", { posterPath: undefined, mediaKey: "tmdb:movie:99" }), entry("b", { logoPath: "logo.png" })];
    const want = { poster: "http://asset.localhost/poster.jpg", backdrop: "http://asset.localhost/wide.jpg", logo: "http://asset.localhost/logo.png" };
    expect(savedPictures("tmdb:movie:1", items)).toEqual(want);
    expect(savedPictures("tmdb:movie:2", items)).toBeUndefined();
    expect(findOfflineDetail("tmdb:movie:1", items)).toMatchObject(want);
  });

  it("that are missing are asked for when the title's details come in, and shown once they are there", async () => {
    vi.useFakeTimers();
    __setDownloadsStateForTest({ items: [entry("old"), entry("whole", { logoPath: "logo.png" }), entry("other", { canonicalKey: "tmdb:movie:7", mediaKey: "tmdb:movie:7" })] });
    h.items = [entry("old", { logoPath: "logo.png" })];
    fillSavedArt(detail("tmdb:movie:1"));
    expect(fills()).toEqual([{ cmd: "download_fill_art", args: { ids: ["old"], posterUrl: `${WEB}/w500/p.jpg`, backdropUrl: `${WEB}/w1280/b.jpg`, logoUrl: `${WEB}/w500/l.png` } }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getDownloadedEntries()[0].logoPath).toBe("logo.png");
    fillSavedArt(detail("tmdb:movie:1"));
    expect(fills()).toHaveLength(1);
  });

  it("are asked for again after a minute, not at every look, while they can't be had", async () => {
    vi.useFakeTimers();
    __setDownloadsStateForTest({ items: [entry("a", { canonicalKey: "tmdb:movie:3", mediaKey: "tmdb:movie:3" })] });
    h.items = getDownloadedEntries();
    for (let i = 0; i < 5; i++) fillSavedArt(detail("tmdb:movie:3"));
    expect(fills()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(61_000);
    fillSavedArt(detail("tmdb:movie:3"));
    expect(fills()).toHaveLength(2);
  });

  it("are left alone for a title without lettering, or without downloads", () => {
    __setDownloadsStateForTest({ items: [entry("a", { canonicalKey: "tmdb:movie:4", mediaKey: "tmdb:movie:4" })] });
    fillSavedArt(detail("tmdb:movie:4", { logo: undefined }));
    fillSavedArt(detail("tmdb:movie:5"));
    expect(fills()).toEqual([]);
  });
});

describe("the title in the player's corner", () => {
  const words = () => box.querySelector(".pt")?.textContent;
  const img = () => box.querySelector("img");
  const show = (media: Parameters<typeof TitleName>[0]["media"]) => act(async () => root.render(<TitleName title="Harbour" media={media} />));

  it("is in words until its lettering is there, and again when that can't be had", async () => {
    await show({ title: "Harbour", logo: "https://web/logo.png" });
    expect(words()).toBe("Harbour");
    expect(img()!.style.display).toBe("none");
    await fire(img(), "load");
    expect(words()).toBeUndefined();
    expect(img()!.style.display).toBe("");

    await show({ title: "Harbour", logo: "https://web/other.png" });
    expect(words()).toBe("Harbour");
    await fire(img(), "error");
    expect(words()).toBe("Harbour");
    expect(img()).toBeNull();
  });

  it("takes the saved lettering first, then the web's", async () => {
    await show({ title: "Harbour", logo: "https://web/logo.png", saved: { logo: "http://asset.localhost/logo.png" } });
    expect(img()!.src).toBe("http://asset.localhost/logo.png");
    await fire(img(), "error");
    expect(img()!.src).toBe("https://web/logo.png");
    expect(words()).toBe("Harbour");
  });
});

describe("a picture the web doesn't give", () => {
  const img = () => box.querySelector("img")!;
  const d = detail("tmdb:movie:1");

  it("comes from the download", async () => {
    __setDownloadsStateForTest({ items: [entry("a")] });
    await act(async () => root.render(<Art media={d} variant="backdrop" hd />));
    expect(img().src).toBe(`${WEB}/w1280/b.jpg`);
    await fire(img(), "error");
    expect(img().src).toBe("http://asset.localhost/wide.jpg");
    expect(img().srcset).toBe("");
    // That file is gone as well: on to the poster, as before, and the poster's own saved copy.
    await fire(img(), "error");
    expect(box.querySelector("img.art-fg")!.getAttribute("src")).toMatch(/\/p\.jpg$/);
    await fire(box.querySelector("img.art-fg"), "error");
    expect(box.querySelector("img.art-fg")!.getAttribute("src")).toBe("http://asset.localhost/poster.jpg");
    await fire(box.querySelector("img.art-fg"), "error");
    expect(box.querySelector(".art-fallback")).not.toBeNull();
  });

  it("is the title's colour when nothing was downloaded, as before", async () => {
    __setDownloadsStateForTest({ items: [] });
    await act(async () => root.render(<Art media={d} />));
    await fire(img(), "error");
    expect(box.querySelector(".art-fallback")).not.toBeNull();
  });
});
