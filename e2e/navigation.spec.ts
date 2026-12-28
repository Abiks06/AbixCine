import { test, expect, FILMS, OLD_LOOK, keyOf } from "./world";
import type { Page } from "@playwright/test";

const scrolled = (page: Page) => page.locator("main.main").evaluate((el) => el.scrollTop);
const direction = (page: Page) => page.evaluate(() => document.documentElement.dataset.nav);

test("the app's background shows while the page it opens on is still loading", async ({ page, world }) => {
  let arrive = () => {};
  const held = new Promise<void>((resolve) => (arrive = resolve));
  await page.route(/\/assets\/Library-[^/]*\.js$/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto("/#/library", { waitUntil: "commit" });
  await expect(page.locator("#root > .app")).toBeAttached();
  await expect(page.locator("main.main")).toHaveCount(0);
  arrive();
  await expect(page.locator("main .page-title, main h1, main h2").first()).toBeVisible();
  expect(world.errors).toEqual([]);
});

test.describe("old look", () => {
  test.use({ saved: OLD_LOOK });
  test("Back lands where the page was left, and a new page starts at its top", async ({ page, world }) => {
    await page.setViewportSize({ width: 1440, height: 500 });
    await page.goto(`/#/title/${encodeURIComponent(keyOf(FILMS[0]))}`);
    const heading = (i: number) => page.getByRole("heading", { name: FILMS[i].title, level: 1 });
    await expect(heading(0)).toBeVisible();
    const card = page.getByRole("article").filter({ hasText: FILMS[1].title }).first();
    await card.scrollIntoViewIfNeeded();
    const left = await scrolled(page);
    expect(left).toBeGreaterThan(100);
    await card.getByRole("link").first().click();
    await expect(heading(1)).toBeVisible();
    expect(await direction(page)).toBe("forward");
    expect(await scrolled(page)).toBe(0);
    await page.goBack();
    await expect(heading(0)).toBeVisible();
    expect(await direction(page)).toBe("back");
    await expect.poll(async () => Math.abs((await scrolled(page)) - left)).toBeLessThan(30);
    expect(world.errors).toEqual([]);
  });
});
