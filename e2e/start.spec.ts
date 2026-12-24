import { test, expect, FILMS } from "./world";

test.describe("first start", () => {
  test.use({ saved: { "abx.settings.v1": { tmdbKey: "test" } } });

  test("a new viewer gets in as a guest and sees Home", async ({ page, world }) => {
    await page.goto("/");
    await page.locator("button.guest").click();
    await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Browse by genre" })).toBeVisible();
    // Still a guest after closing and opening the app.
    await page.reload();
    await expect(page.getByRole("heading", { name: "Browse by genre" })).toBeVisible();
    expect(world.errors).toEqual([]);
  });
});

test("every main page opens without an error", async ({ page, world }) => {
  await page.goto("/");
  const nav = page.getByRole("navigation", { name: "Sections" });
  await expect(page.getByRole("heading", { name: "Browse by genre" })).toBeVisible();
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

test("search finds a film and opens it", async ({ page, world }) => {
  await page.goto("/");
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("paper");
  await page.getByRole("option", { name: /Paper Lanterns/ }).click();
  await expect(page.getByRole("heading", { name: FILMS[1].title, level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  expect(world.errors).toEqual([]);
});
