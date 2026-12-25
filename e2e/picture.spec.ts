import { test, expect, FILM, RETURNING_GUEST, keyOf } from "./world";

const progress = { [keyOf(FILM)]: { media: { ...FILM, key: keyOf(FILM), kind: "movie", genres: [] }, position: 600, duration: 6000, updatedAt: 1 } };
test.use({ saved: { ...RETURNING_GUEST, "abx.progress.v1": progress } });

test("the new picture stays hidden until its switch is on, and goes when the page is left", async ({ page, world }) => {
  await page.goto("/#/stage");
  await expect(page.getByText("Browse by genre")).toBeVisible();
  await expect(page.locator(".stage")).toHaveCount(0);

  await page.goto("/#/settings");
  await page.getByRole("button", { name: /Appearance/ }).or(page.getByRole("tab", { name: /Appearance/ })).first().click();
  await page.getByLabel(/New look \(early test\)/).check();
  await page.getByRole("link", { name: "Open the picture test" }).click();
  await expect(page.getByRole("button", { name: FILM.title })).toBeVisible();
  await expect(page.locator(".stage")).toHaveCount(1);

  await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Home" }).click();
  await expect(page.locator(".stage")).toHaveCount(0);
  expect(world.errors).toEqual([]);
});
