import type { Page } from "@playwright/test";
import { NAVY, ORANGE, stage } from "./picture";
import { expect, FILM, keyOf, RETURNING_GUEST, test } from "./world";

/** The curtain: at launch, and in the top bar in the colour of the title someone is on. */
test.describe.configure({ mode: "parallel" });

/** Every state the launch was in, from the first moment of the page. */
const watchLaunch = (page: Page) =>
  page.addInitScript(() => {
    const seen: string[] = ((window as unknown as { seen: string[] }).seen = []);
    new MutationObserver(() => {
      const now = document.querySelector(".launch")?.className;
      if (now && seen.at(-1) !== now) seen.push(now);
    }).observe(document, { subtree: true, childList: true, attributes: true });
  });
const seen = (page: Page) => page.evaluate(() => (window as unknown as { seen: string[] }).seen);

test("the app starts behind a closed curtain, which opens and is gone", async ({ page }) => {
  await watchLaunch(page);
  await page.goto("/");
  await expect.poll(() => seen(page)).toEqual(["launch closed", "launch opening"]);
  await expect(page.locator(".launch")).toHaveCount(0);
});

test("there is no curtain for someone who wants less motion", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await watchLaunch(page);
  await page.goto("/");
  await expect(page.locator(".curtain").first()).toBeVisible();
  expect(await seen(page)).toEqual([]);
});

/** The middle of the mark's cloth, as red, green and blue. */
const cloth = (page: Page, bar: string) =>
  page.locator(`${bar} .fold-3`).first().evaluate((e) => {
    const c = document.createElement("canvas").getContext("2d")!;
    c.fillStyle = getComputedStyle(e).fill;
    c.fillRect(0, 0, 1, 1);
    const [r, g, b] = c.getImageData(0, 0, 1, 1).data;
    return { r, g, b };
  });

for (const [look, bar] of [[0, ".topbar-brand"], [1, ".lb-mark"]] as const) {
  test.describe(look ? "new look" : "old look", () => {
    test.use({ saved: { ...RETURNING_GUEST, "abx.newLook.v1": look } });
    test("the top bar's curtain is red, until a title gives it its colour", async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto("/");
      const red = await cloth(page, bar);
      expect(red.r).toBeGreaterThan(2 * Math.max(red.g, red.b));

      const blueOver = async (colour: typeof NAVY) => {
        await stage(page, colour);
        await page.goto("about:blank");
        await page.goto(`/#/title/${encodeURIComponent(keyOf(FILM))}`);
        await expect(page.getByRole("heading", { name: FILM.title }).first()).toBeVisible();
        return async () => {
          const { r, b } = await cloth(page, bar);
          return b - r;
        };
      };
      await expect.poll(await blueOver(NAVY)).toBeGreaterThan(60);
      await expect.poll(await blueOver(ORANGE)).toBeLessThan(-60);
    });
  });
}
