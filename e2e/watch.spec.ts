import { test, expect, offer, FILM, keyOf } from "./world";
import type { Page } from "@playwright/test";

const video = (page: Page) => page.locator("video").first();
const at = (page: Page) => video(page).evaluate((v: HTMLVideoElement) => v.currentTime);
const paused = (page: Page) => video(page).evaluate((v: HTMLVideoElement) => v.paused);

async function play(page: Page) {
  await page.goto(`/#/title/${encodeURIComponent(keyOf(FILM))}`);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => at(page).catch(() => 0), { timeout: 15_000 }).toBeGreaterThan(0.5);
}
/** The controls hide by themselves: moving the pointer brings them back. */
const wake = async (page: Page) => {
  await page.mouse.move(500, 300);
  await page.mouse.move(520, 320);
};

test("a film plays, in the best version, and seeks", async ({ page, world }) => {
  await play(page);
  expect(await video(page).evaluate((v: HTMLVideoElement) => v.videoHeight)).toBe(360);
  await wake(page);
  await page.getByRole("button", { name: "Forward 10 seconds" }).click();
  await expect.poll(() => at(page)).toBeGreaterThan(10);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => at(page)).toBeLessThan(10);
  expect(world.errors).toEqual([]);
});

test("the panels open one after the other while the film plays on", async ({ page, world }) => {
  await play(page);
  await wake(page);
  await page.getByRole("button", { name: /Test Addon/ }).click();
  const panel = page.locator(".psheet.open");
  for (const name of ["Subtitles", "Audio", "Picture", "Servers"]) {
    await panel.getByRole("tab", { name }).click();
    await expect(panel.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true");
  }
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  const before = await at(page);
  await expect.poll(() => at(page)).toBeGreaterThan(before);
  expect(world.errors).toEqual([]);
});

test("Space pauses after the Fullscreen button was used, and leaves fullscreen alone", async ({ page, world }) => {
  await play(page);
  await wake(page);
  await page.getByRole("button", { name: "Fullscreen" }).click();
  const full = () => page.evaluate(() => !!document.fullscreenElement);
  await expect.poll(full).toBe(true);
  await page.keyboard.press("Space");
  await expect.poll(() => paused(page)).toBe(true);
  expect(await full()).toBe(true);
  await page.keyboard.press("Space");
  await expect.poll(() => paused(page)).toBe(false);
  expect(await full()).toBe(true);
  expect(world.errors).toEqual([]);
});

test("dragging the seek bar moves the film once, where it is let go", async ({ page, world }) => {
  await play(page);
  await wake(page);
  const seeks = await video(page).evaluateHandle((v: HTMLVideoElement) => {
    const log: number[] = [];
    v.addEventListener("seeking", () => log.push(v.currentTime));
    return log;
  });
  const bar = (await page.getByRole("slider", { name: "Seek" }).boundingBox())!;
  const y = bar.y + bar.height / 2;
  await page.mouse.move(bar.x + bar.width * 0.2, y);
  await page.mouse.move(bar.x + bar.width * 0.4, y, { steps: 5 });
  expect(await seeks.jsonValue()).toEqual([]);
  await page.mouse.down();
  await page.mouse.move(bar.x + bar.width * 0.75, y, { steps: 10 });
  expect(await seeks.jsonValue()).toEqual([]);
  await page.mouse.up();
  await expect.poll(() => at(page)).toBeGreaterThan(23.5);
  expect(await seeks.jsonValue()).toHaveLength(1);
  expect((await seeks.jsonValue())[0]).toBeCloseTo(24, 0);
  expect(world.errors).toEqual([]);
});

for (const [style, font] of [["Mono", "JetBrains Mono"], ["Rounded", "Nunito"]]) {
  test(`subtitles show in the ${style} style chosen in Settings`, async ({ page, world }) => {
    await page.goto("/#/settings#subtitles");
    // Left on Auto, an English film has none.
    await page.getByRole("button", { name: "Always On", exact: true }).click();
    await page.getByRole("button", { name: style, exact: true }).click();
    await play(page);
    const line = page.locator(".sub-cue", { hasText: "A line that stays" });
    await expect(line).toBeVisible();
    expect(await line.evaluate((e) => getComputedStyle(e).fontFamily)).toContain(font);
    // The font itself came with the app, rather than a stand-in from this PC.
    expect(await page.evaluate((f) => [...document.fonts].some((x) => x.family.includes(f) && x.status === "loaded"), font)).toBe(true);
    expect(world.errors).toEqual([]);
  });
}

test("the place is remembered", async ({ page, world }) => {
  await play(page);
  await wake(page);
  await page.getByRole("button", { name: "Forward 10 seconds" }).click();
  await expect.poll(() => at(page)).toBeGreaterThan(11);
  await wake(page);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("heading", { name: FILM.title, level: 1 })).toBeVisible();
  // The button says Resume only further into a film than this short clip goes.
  await page.getByRole("button", { name: /^(Play|Resume)/ }).first().click();
  await expect.poll(() => at(page).catch(() => 0), { timeout: 15_000 }).toBeGreaterThan(9);
  expect(world.errors).toEqual([]);
});

test("the film goes on in a smaller version when the big one breaks off", async ({ page }) => {
  let failed = 0;
  // Only the big version is broken from here on: the player has to change to the small one.
  await page.route(/media\.test\/large-[3-7]\.m4s/, (route) => (failed++, route.abort("connectionreset")));
  await play(page);
  await expect.poll(() => at(page), { timeout: 25_000 }).toBeGreaterThan(17);
  expect(failed).toBeGreaterThan(0);
  expect(await video(page).evaluate((v: HTMLVideoElement) => v.videoHeight)).toBe(180);
});

for (const [kind, file] of [["a DASH stream", "film.mpd"], ["a plain file", "film.mp4"]]) {
  test(`${kind} plays, seeks and pauses`, async ({ page, world }) => {
    await offer(page, [{ name: "Test 1080p", file }]);
    await play(page);
    await wake(page);
    await page.getByRole("button", { name: "Forward 10 seconds" }).click();
    await expect.poll(() => at(page)).toBeGreaterThan(10.5);
    await page.keyboard.press("Space");
    await expect.poll(() => paused(page)).toBe(true);
    expect(world.errors).toEqual([]);
  });
}

test("the film goes on from another server at the same spot, at the chosen speed", async ({ page }) => {
  // A server that stops answering gets its tries first, and the buffer plays out meanwhile.
  test.setTimeout(75_000);
  await offer(page, [
    { name: "First 1080p", file: "large.m3u8" },
    { name: "Second 720p", file: "small.m3u8" },
  ]);
  let failed = 0;
  await page.route(/media\.test\/large-[3-7]\.m4s/, (route) => (failed++, route.abort("connectionreset")));
  await play(page);
  await page.keyboard.press(">");
  const speed = () => video(page).evaluate((v: HTMLVideoElement) => v.playbackRate);
  const chosen = await speed();
  expect(chosen).toBeGreaterThan(1);
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.videoHeight), { timeout: 50_000 }).toBe(180);
  // It takes over where the first one stopped, about 12 seconds in, not from the start.
  await expect.poll(() => at(page)).toBeGreaterThan(9);
  expect(await speed()).toBe(chosen);
  expect(failed).toBeGreaterThan(0);
});

test("a server that refuses after its check hands over in seconds, not after the whole start time", async ({ page }) => {
  await offer(page, [
    { name: "First 1080p", file: "large.m3u8" },
    { name: "Second 720p", file: "small.m3u8" },
  ]);
  await play(page);
  let refused = 0;
  await page.route(/media\.test\/small\.m3u8/, (route) => (refused++, route.fulfill({ status: 503, headers: { "access-control-allow-origin": "*" }, body: "" })));
  await wake(page);
  await page.getByRole("button", { name: /Test Addon/ }).click();
  const panel = page.locator(".psheet.open");
  await panel.getByRole("button", { name: /^Also / }).click();
  await panel.locator(".sv-version").first().click();
  await expect.poll(() => refused, { timeout: 5000 }).toBeGreaterThan(0);
  // The first one again, at the same spot. The timer that notices a silent server takes 20 seconds.
  await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.readyState >= 3 && v.videoHeight), { timeout: 10_000 }).toBe(360);
  expect(await at(page)).toBeGreaterThan(0.5);
});
