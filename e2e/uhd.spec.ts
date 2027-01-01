import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { test, expect, offer, FILM, keyOf, RETURNING_GUEST } from "./world";

/**
 * For a viewer whose setting is 4K: the 1080p server answers first, the 4K one while the film plays.
 * media/uhd.m4s is a real 3840×2160 piece (H.264 and AAC, 4.16 s, made with WebCodecs), teal with a
 * white block that runs across it. The film itself is the small clip of the other tests. Both are
 * repeated to some 400 seconds, since nothing changes near the end of a film.
 */
const FOUR_K = { ...RETURNING_GUEST, "abx.settings.v1": { ...RETURNING_GUEST["abx.settings.v1"], preferredQuality: 2160 } };
test.use({ saved: FOUR_K });

const read = (name: string) => readFileSync(fileURLToPath(new URL(`./media/${name}`, import.meta.url)));
const HEADERS = { "access-control-allow-origin": "*" };
const PIECES = 100;
const UHD_PIECES = 96;
const UHD_SEC = 4.16;

/** The same piece, `sec` later in the film: every track's start time is moved (`rates`: ticks per second, by track). */
function later(piece: Buffer, sec: number, rates: number[]): Buffer {
  const out = Buffer.from(piece);
  for (let i = out.indexOf("traf"); i >= 0; i = out.indexOf("traf", i + 4)) {
    const track = out.readUInt32BE(out.indexOf("tfhd", i) + 8);
    const start = out.indexOf("tfdt", i) + 8;
    out.writeBigUInt64BE(out.readBigUInt64BE(start) + BigInt(Math.round(sec * rates[track - 1])), start);
  }
  return out;
}
const playlist = (init: string, name: string, pieces: number, sec: number) =>
  ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:5", "#EXT-X-PLAYLIST-TYPE:VOD", `#EXT-X-MAP:URI="${init}"`, ...Array.from({ length: pieces }, (_, i) => `#EXTINF:${sec},\n${name}-${i}.m4s`), "#EXT-X-ENDLIST"].join("\n");
const master = (...versions: [width: number, height: number, rate: number, codec: string, file: string][]) =>
  ["#EXTM3U", ...versions.map(([w, h, rate, codec, file]) => `#EXT-X-STREAM-INF:BANDWIDTH=${rate},RESOLUTION=${w}x${h},CODECS="${codec},mp4a.40.2"\n${file}`)].join("\n");

/** `answers`: the 4K server says nothing until then. `slow`: how long each of its pieces takes, in ms. */
async function servers(page: Page, { answers = Promise.resolve(), slow = 0 }: { answers?: Promise<void>; slow?: number } = {}) {
  const asked = { uhd: 0 };
  const uhd = read("uhd.m4s");
  await page.route(/media\.test\/(film|long|uhd)[\w-]*\.(m3u8|m4s)/, async (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    const text = (body: string) => route.fulfill({ headers: { ...HEADERS, "content-type": "application/vnd.apple.mpegurl" }, body });
    const video = (body: Buffer) => route.fulfill({ headers: { ...HEADERS, "content-type": "video/mp4" }, body });
    if (name === "film.m3u8") return text(master([1280, 720, 2_000_000, "avc1.42C016", "long-small.m3u8"], [1920, 1080, 6_000_000, "avc1.42C016", "long-large.m3u8"]));
    const size = name.match(/^long-(large|small)\.m3u8$/)?.[1];
    if (size) return text(playlist(`${size}-init.mp4`, `long-${size}`, PIECES, 4));
    const piece = name.match(/^long-(large|small)-(\d+)\.m4s$/);
    if (piece) return video(later(read(`${piece[1]}-${Number(piece[2]) % 8}.m4s`), Math.floor(Number(piece[2]) / 8) * 32, [10240, 44100]));
    if (name === "uhd.m3u8") {
      await answers;
      return text(master([3840, 2160, 20_000_000, "avc1.640033", "uhd-list.m3u8"]));
    }
    if (name === "uhd-list.m3u8") return text(playlist("uhd-init.mp4", "uhd", UHD_PIECES, UHD_SEC));
    const n = name.match(/^uhd-(\d+)\.m4s$/);
    if (!n) return route.fallback();
    asked.uhd += 1;
    if (slow) await new Promise((r) => setTimeout(r, slow));
    return video(later(uhd, Number(n[1]) * UHD_SEC, [12800, 48000])).catch(() => {});
  });
  return asked;
}

const film = (page: Page) => page.locator("video:not(.standby)");
const look = (page: Page) => film(page).evaluate((v: HTMLVideoElement) => ({ at: v.currentTime, height: v.videoHeight, paused: v.paused, muted: v.muted, volume: v.volume, speed: v.playbackRate }));
const at = async (page: Page) => (await look(page)).at;
async function play(page: Page) {
  await page.goto(`/#/title/${encodeURIComponent(keyOf(FILM))}`);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => at(page).catch(() => 0), { timeout: 15_000 }).toBeGreaterThan(0.5);
}
/** Writes down what is on screen at every frame the page draws: where the film is, and how big its picture. */
const record = (page: Page) =>
  page.evaluate(() => {
    const seen: [now: number, at: number, height: number][] = [];
    Object.assign(window, { seen });
    const frame = (now: number) => {
      const v = document.querySelector<HTMLVideoElement>("video:not(.standby)");
      seen.push([now, v?.currentTime ?? -1, v?.videoHeight ?? 0]);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
/**
 * Around the change, in ms: how far the new picture was from the film's spot, the longest the film
 * stood still, and what it lost against the clock in the three seconds around it (on a busy PC, also by itself).
 */
const change = (page: Page, speed: number) =>
  page.evaluate((speed) => {
    const { seen } = window as unknown as { seen: [number, number, number][] };
    const to = seen.findIndex(([, , h]) => h === 2160);
    const near = seen.filter(([now]) => Math.abs(now - seen[to][0]) < 1500);
    let still = 0;
    let since = near[0][0];
    for (let i = 1; i < near.length; i++) {
      if (near[i][1] !== near[i - 1][1]) since = near[i][0];
      still = Math.max(still, near[i][0] - since);
    }
    const off = (a: (typeof seen)[0], b: (typeof seen)[0]) => Math.round(b[1] * 1000 - a[1] * 1000 - (b[0] - a[0]) * speed);
    return { jump: off(seen[to - 1], seen[to]), still: Math.round(still), lost: off(near[0], near[near.length - 1]), frames: near.length };
  }, speed);
const gate = () => {
  let open!: () => void;
  return { opened: new Promise<void>((r) => (open = r)), open: () => open() };
};
const BOTH = [{ name: "First 1080p", file: "film.m3u8" }, { name: "Second 4K", file: "uhd.m3u8" }];

test("a 4K server that answers late takes the film over at the same spot", async ({ page, world }) => {
  test.setTimeout(60_000);
  const late = gate();
  await offer(page, BOTH);
  await servers(page, { answers: late.opened });
  await play(page);
  expect((await look(page)).height).toBe(360);
  await page.keyboard.press(">");
  await page.keyboard.press("ArrowDown");
  const before = await look(page);
  expect(before.speed).toBeGreaterThan(1);
  await record(page);
  late.open();
  await expect.poll(async () => (await look(page)).height, { timeout: 40_000 }).toBe(2160);
  await page.waitForTimeout(1600);
  const now = await look(page);
  expect(now).toMatchObject({ paused: false, muted: false, speed: before.speed, volume: before.volume });
  const seen = await change(page, before.speed);
  test.info().annotations.push({ type: "change", description: JSON.stringify(seen) });
  console.log("change to 4K (ms):", JSON.stringify(seen));
  expect(Math.abs(seen.jump)).toBeLessThan(100);
  expect(seen.still).toBeLessThan(250);
  expect(Math.abs(seen.lost)).toBeLessThan(500);
  // The new stream's own picture, not the old one under a new name.
  const colour = await film(page).evaluate((v: HTMLVideoElement) => {
    const c = document.createElement("canvas").getContext("2d")!;
    c.drawImage(v, 0, 0, 16, 9);
    return [...c.getImageData(1, 1, 1, 1).data.slice(0, 3)];
  });
  expect(Math.abs(colour[0] - 20) + Math.abs(colour[1] - 150) + Math.abs(colour[2] - 130)).toBeLessThan(40);
  await expect(page.locator("video")).toHaveCount(1);
  await expect(page.locator(".pload-card")).toBeHidden();
  expect(world.errors).toEqual([]);
});

test("with upscaling on, the film stays in sight while it changes to 4K", async ({ page, world }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => localStorage.setItem("abx.enhance.v1", "film"));
  const late = gate();
  await offer(page, BOTH);
  await servers(page, { answers: late.opened });
  await play(page);
  await expect(page.locator(".enhance-canvas")).toHaveClass(/\bon\b/, { timeout: 15_000 });
  // At every frame the page draws: the film's size, and whether the film itself is hidden.
  await page.evaluate(() => {
    const drawn: [height: number, hidden: boolean][] = [];
    Object.assign(window, { drawn });
    const frame = () => {
      const v = document.querySelector<HTMLVideoElement>("video:not(.standby)");
      if (v) drawn.push([v.videoHeight, getComputedStyle(v).opacity === "0"]);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  late.open();
  await expect.poll(async () => (await look(page)).height, { timeout: 40_000 }).toBe(2160);
  await page.waitForTimeout(1500);
  // 4K in this window needs no enlarging, so from the first frame on it is the film itself that shows.
  const after = await page.evaluate(() => (window as unknown as { drawn: [number, boolean][] }).drawn.filter(([h]) => h === 2160).map(([, hidden]) => hidden));
  expect(after.length).toBeGreaterThan(10);
  expect(after.filter(Boolean)).toEqual([]);
  expect((await look(page)).paused).toBe(false);
  expect(world.errors).toEqual([]);
});

test("a paused film changes to 4K on the same frame, and stays paused", async ({ page }) => {
  test.setTimeout(60_000);
  const late = gate();
  await offer(page, BOTH);
  await servers(page, { answers: late.opened });
  await play(page);
  await page.keyboard.press("Space");
  await expect.poll(async () => (await look(page)).paused).toBe(true);
  const spot = await at(page);
  late.open();
  await expect.poll(async () => (await look(page)).height, { timeout: 30_000 }).toBe(2160);
  const now = await look(page);
  expect(now.paused).toBe(true);
  expect(Math.abs(now.at - spot)).toBeLessThan(0.05);
  await page.keyboard.press("Space");
  await expect.poll(() => at(page)).toBeGreaterThan(spot + 0.5);
});

test("a 4K server too slow for the film leaves it alone", async ({ page }) => {
  test.setTimeout(75_000);
  await offer(page, BOTH);
  const asked = await servers(page, { slow: 3500 });
  await play(page);
  await expect.poll(() => page.locator("video.standby").count(), { timeout: 30_000 }).toBe(1);
  await expect.poll(() => page.locator("video.standby").count(), { timeout: 35_000 }).toBe(0);
  expect(asked.uhd).toBeGreaterThan(1);
  const now = await look(page);
  expect(now).toMatchObject({ height: 360, paused: false, muted: false });
  await expect.poll(() => at(page)).toBeGreaterThan(now.at + 0.5);
});

test("the server list says that 4K was looked for and not found", async ({ page }) => {
  await offer(page, BOTH.slice(0, 1));
  await servers(page);
  await play(page);
  await page.mouse.move(500, 300);
  await page.mouse.move(520, 320);
  await page.getByRole("button", { name: /Test Addon/ }).click();
  await expect(page.locator(".psheet.open")).toContainText("Looked for 4K and found none.");
});

test.describe("for a viewer whose setting is 1080p", () => {
  test.use({ saved: RETURNING_GUEST });
  test("nothing changes", async ({ page }) => {
    await offer(page, BOTH);
    await servers(page);
    await play(page);
    await expect.poll(() => at(page), { timeout: 25_000 }).toBeGreaterThan(14);
    expect((await look(page)).height).toBe(360);
    await expect(page.locator("video")).toHaveCount(1);
    await expect(page.getByText("4K is ready")).toHaveCount(0);
    await page.mouse.move(500, 300);
    await page.mouse.move(520, 320);
    await page.getByRole("button", { name: /Test Addon/ }).click();
    await expect(page.locator(".psheet.open")).not.toContainText("ooked for 4K");
  });
});
