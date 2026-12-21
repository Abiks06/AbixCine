import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  isTauri: () => true,
}));

import { addonStreamUrl, native, unwrapProxyUrl } from "./native";

describe("addon stream links", () => {
  it("go through the proxy in the app even when the addon asked for no headers", () => {
    expect(native).toBe(true);
    const url = "https://cdn.example/film.mkv?t=1";
    const out = addonStreamUrl(url);
    expect(out).not.toBe(url);
    expect(unwrapProxyUrl(out).url).toBe(url);
    expect(unwrapProxyUrl(addonStreamUrl(url, { referer: "https://a.example/" })).headers.referer).toBe("https://a.example/");
  });

  it("leave servers on this PC and other kinds of link alone", () => {
    for (const url of ["http://127.0.0.1:11470/x/0", "http://localhost:11470/x", "http://[::1]:80/x", "magnet:?xt=urn:btih:abc", "not a url"]) {
      expect(addonStreamUrl(url)).toBe(url);
    }
  });
});
