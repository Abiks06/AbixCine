import { test, expect, FILM, FILMS, RETURNING_GUEST, keyOf } from "./world";
import type { Page } from "@playwright/test";

const progress = { [keyOf(FILM)]: { media: { ...FILM, key: keyOf(FILM), kind: "movie", genres: [] }, position: 600, duration: 6000, updatedAt: 1 } };
// Home suggests nothing without a picture, and the films here have none. Saved ones always show.
const saved = FILMS.slice(1, 4).map((f, i) => ({ media: { ...FILM, ...f, key: keyOf(f), kind: "movie", genres: [] }, addedAt: 100 - i }));
test.use({ saved: { ...RETURNING_GUEST, "abx.progress.v1": progress, "abx.watchlist.v1": saved } });

const inWindow = (page: Page) => page.locator(".nh-info");
const turnOn = (page: Page) => page.addInitScript(() => localStorage.setItem("abx.newLook.v1", "1"));
/** Before the first page only: what the switch in Settings does has to hold. */
const turnOff = (page: Page) => page.addInitScript(() => localStorage.getItem("abx.newLook.v1") ?? localStorage.setItem("abx.newLook.v1", "0"));

test("the new Home and top bar come with their switch, and go with it", async ({ page, world }) => {
  await turnOff(page);
  await page.goto("/");
  await expect(page.getByText("Browse by genre")).toBeVisible();
  await expect(page.locator(".stage, .nh, .lb")).toHaveCount(0);

  await page.goto("/#/settings");
  await page.getByRole("button", { name: /Appearance/ }).or(page.getByRole("tab", { name: /Appearance/ })).first().click();
  const look = page.getByLabel(/^New look/);
  const trailers = page.getByLabel(/Trailer previews/);
  await expect(trailers).toBeDisabled();
  await look.check();
  await expect(trailers).toBeChecked();
  await page.getByRole("navigation", { name: "Sections" }).getByRole("link", { name: "Home" }).click();
  await expect(inWindow(page).getByRole("heading", { name: FILM.title })).toBeVisible();
  await expect(page.locator(".stage")).toHaveCount(1);

  await page.getByRole("link", { name: "Settings" }).click();
  await page.getByRole("button", { name: /Appearance/ }).or(page.getByRole("tab", { name: /Appearance/ })).first().click();
  await look.uncheck();
  await expect(page.locator(".stage, .lb")).toHaveCount(0);
  expect(world.errors).toEqual([]);
});

test("the keyboard moves through the new Home, and Back returns to the same title", async ({ page, world }) => {
  await turnOn(page);
  await page.goto("/");
  await expect(inWindow(page)).toHaveAccessibleName(FILM.title);
  await expect(page.locator(".nh-card.on")).toBeFocused();
  await expect(inWindow(page).getByRole("button", { name: "Resume" })).toBeVisible();

  await page.keyboard.press("ArrowDown");
  await expect(inWindow(page)).not.toHaveAccessibleName(FILM.title);
  await page.keyboard.press("ArrowRight");
  const card = page.locator(".nh-card.on");
  await expect(card).toHaveAttribute("data-i", "1");
  await expect(card).toBeFocused();
  const key = await card.getAttribute("data-media-key");
  const title = FILMS.find((f) => keyOf(f) === key)!.title;
  await expect(inWindow(page)).toHaveAccessibleName(title);

  await page.keyboard.press("i");
  await expect(page.getByRole("dialog", { name: `${title} quick view` })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(card).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
  await page.goBack();
  await expect(inWindow(page)).toHaveAccessibleName(title);
  await expect(page.locator(".nh-card.on")).toHaveAttribute("data-media-key", key!);
  expect(world.errors).toEqual([]);
});

test("a click in the new Home's row opens its title, and what was removed can come back", async ({ page, world }) => {
  await turnOn(page);
  await page.goto("/");
  await expect(inWindow(page)).toHaveAccessibleName(FILM.title);
  await page.getByRole("button", { name: "Remove from Next up" }).click();
  await expect(inWindow(page)).not.toHaveAccessibleName(FILM.title);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(inWindow(page)).toHaveAccessibleName(FILM.title);

  await page.locator(".nh").hover({ position: { x: 600, y: 200 } });
  await page.mouse.wheel(0, 120);
  await expect(inWindow(page)).not.toHaveAccessibleName(FILM.title);
  const title = (await inWindow(page).getAttribute("aria-label"))!;
  await page.locator(".nh-card.on").click();
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
  expect(world.errors).toEqual([]);
});
