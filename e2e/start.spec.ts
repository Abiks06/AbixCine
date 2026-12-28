import { fill } from "./picture";
import { test, expect, FILMS, OLD_LOOK, RETURNING_GUEST } from "./world";
import type { Page } from "@playwright/test";

for (const [look, start] of [["new", {}], ["old", { "abx.newLook.v1": 0 }]] as const) {
  test.describe(`${look} look`, () => {
    test.beforeEach(({ page }) => fill(page));
    const home = (page: Page) => (look === "new" ? page.locator(".nh-info").getByRole("button", { name: "Play", exact: true }) : page.getByRole("heading", { name: "Hot right now" }));

    test.describe("first start", () => {
      test.use({ saved: { "abx.settings.v1": { tmdbKey: "test" }, ...start } });

      test("a new viewer gets in as a guest and sees Home", async ({ page, world }) => {
        await page.goto("/");
        await page.locator("button.guest").click();
        await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
        await expect(home(page)).toBeVisible();
        // Still a guest after closing and opening the app.
        await page.reload();
        await expect(home(page)).toBeVisible();
        expect(world.errors).toEqual([]);
      });
    });

    test.describe("a returning viewer", () => {
      test.use({ saved: look === "new" ? RETURNING_GUEST : OLD_LOOK });

      test("every main page opens without an error", async ({ page, world }) => {
        await page.goto("/");
        const nav = page.getByRole("navigation", { name: "Sections" });
        await expect(home(page)).toBeVisible();
        for (const [link, path] of [["Films", "movies"], ["Series", "series"], ["Anime", "anime"], ["Library", "library"]]) {
          await nav.getByRole("link", { name: link }).click();
          await expect(page).toHaveURL(new RegExp(`#/${path}`));
          await expect(page.locator("main .page-title, main h1, main h2").first()).toBeVisible();
          await expect(page.getByText("This screen hit a snag")).toHaveCount(0);
        }
        await page.getByRole("link", { name: "Settings" }).click();
        await expect(page).toHaveURL(/#\/settings/);
        await expect(page.getByText("This screen hit a snag")).toHaveCount(0);
        expect(world.errors).toEqual([]);
        expect(world.strays).toEqual([]);
      });

      test("an address no page answers to offers the way Home", async ({ page }) => {
        await page.goto("/#/no/such/page");
        await expect(page.getByRole("heading", { name: "Nothing lives at this address" })).toBeVisible();
        await page.getByRole("button", { name: "Back to Home" }).click();
        await expect(home(page)).toBeVisible();
      });
    });
  });
}

test("search finds a film and opens it", async ({ page, world }) => {
  await page.goto("/");
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("paper");
  await page.getByRole("option", { name: /Paper Lanterns/ }).click();
  await expect(page.getByRole("heading", { name: FILMS[1].title, level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  expect(world.errors).toEqual([]);
});
