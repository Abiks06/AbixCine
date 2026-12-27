import { test, expect, RETURNING_GUEST } from "./world";
import type { Page } from "@playwright/test";

/** Enough films for the wall, each with a picture. */
const MANY = Array.from({ length: 40 }, (_, i) => ({
  id: 500 + i,
  media_type: "movie",
  title: `Picture ${i + 1}`,
  original_title: `Picture ${i + 1}`,
  overview: "A film that only exists in tests.",
  release_date: `${1980 + i}-05-10`,
  vote_average: 7.6,
  vote_count: 1200,
  popularity: 50,
  genre_ids: [[18, 35, 27, 80][i % 4]],
  original_language: "en",
  origin_country: ["US"],
  poster_path: `/p${i}.png`,
  backdrop_path: `/b${i}.png`,
}));
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaPj/HwAEhgKA7Zf4WQAAAABJRU5ErkJggg==", "base64");

test.use({ saved: { ...RETURNING_GUEST, "abx.newLook.v1": 1 } });

async function fill(page: Page) {
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
  await page.route("https://image.tmdb.org/**", (route) => route.fulfill({ headers, contentType: "image/png", body: PIXEL }));
  await page.route("https://api.themoviedb.org/3/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === "OPTIONS") return route.fulfill({ headers, json: {} });
    const one = MANY.find((f) => path === `/3/movie/${f.id}`);
    if (one) return route.fulfill({ headers, json: { ...one, genres: [{ id: 18, name: "Drama" }], runtime: 101, status: "Released", credits: { cast: [], crew: [] }, images: { logos: [] }, videos: { results: [] }, recommendations: { results: [] }, similar: { results: [] }, release_dates: { results: [] }, external_ids: {} } });
    if (/\/(movie|all)\b/.test(path) && !/providers/.test(path)) return route.fulfill({ headers, json: { page: 1, total_pages: 1, results: MANY } });
    return route.fallback();
  });
}
const name = (page: Page) => page.locator(".nh-wall-name");
const hero = (page: Page) => page.locator(".nh-info");
const seeAll = (page: Page) => page.getByRole("button", { name: "See all titles", exact: true }).first();

test("See all steps back to the wall, opens a title from it, and comes back to the same place", async ({ page, world }) => {
  await fill(page);
  await page.goto("/");
  await expect(hero(page)).toBeVisible();
  await expect(page.locator(".stage[data-up]")).toHaveCount(1);
  // A machine without a graphics card gets the grid, which has its own test.
  test.skip((await page.locator(".stage").getAttribute("data-mode")) !== "gl", "no graphics card here");
  const first = (await hero(page).getAttribute("aria-label"))!;

  await seeAll(page).click();
  await expect(name(page)).toHaveText(first);
  await expect(name(page)).toBeFocused();
  await expect(hero(page)).toBeHidden();
  await page.waitForTimeout(1200);

  await page.keyboard.press("ArrowRight");
  await expect(name(page)).not.toHaveText(first);
  const next = (await name(page).textContent())!;
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: next, level: 1 })).toBeVisible();
  await page.goBack();
  await expect(name(page)).toHaveText(next);
  await page.waitForTimeout(1200);

  await page.mouse.move(700, 400);
  await page.mouse.down();
  await page.mouse.move(300, 380, { steps: 6 });
  await page.mouse.up();
  // The title went along under the mouse. Another one is where it was.
  await page.mouse.move(720, 410, { steps: 3 });
  await expect(name(page)).not.toHaveText(next);
  await expect(page).toHaveURL(/\?all/); // a drag is not a click

  await page.keyboard.press("Escape");
  await expect(hero(page)).toBeVisible();
  await expect(hero(page)).toHaveAccessibleName(first);
  await expect(page.locator(".nh-card.on")).toBeFocused();
  await expect(name(page)).toHaveCount(0);
  expect(world.errors).toEqual([]);
});

test("another page opened from the wall shows its own picture, not the wall", async ({ page, world }) => {
  await page.emulateMedia({ reducedMotion: "reduce" }); // nothing drifts, so two pictures can be compared
  await fill(page);
  await page.goto("/");
  await expect(page.locator(".stage[data-up]")).toHaveCount(1);
  test.skip((await page.locator(".stage").getAttribute("data-mode")) !== "gl", "no graphics card here");
  const films = page.locator(".lb-nav").getByRole("link", { name: "Films" });
  /** The part of the window with nothing but the picture in it. */
  const picture = async () => {
    await page.mouse.move(720, 450);
    return (await page.screenshot({ clip: { x: 1000, y: 120, width: 380, height: 260 } })).toString("base64");
  };
  await films.click();
  await expect(page).toHaveURL(/movies/);
  await expect(hero(page)).toBeVisible();
  await page.waitForTimeout(1200);
  const right = await picture();

  await page.locator(".lb-nav").getByRole("link", { name: "Home" }).click();
  await seeAll(page).click();
  await expect(name(page)).toBeFocused();
  await page.waitForTimeout(800);
  expect(await picture()).not.toBe(right);
  await films.click();
  await expect(hero(page)).toBeVisible();
  await expect(name(page)).toHaveCount(0);
  await expect.poll(picture).toBe(right);

  // And the wall can be opened again.
  await page.locator(".lb-nav").getByRole("link", { name: "Home" }).click();
  await seeAll(page).click();
  await expect(name(page)).toBeFocused();
  expect(world.errors).toEqual([]);
});

test("a wider window shows more titles, and a tall one the next row as well", async ({ page, world }) => {
  await fill(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/");
  await expect(hero(page)).toBeVisible();
  const whole = () =>
    page.locator(".nh-card").evaluateAll((all) => all.filter((c) => {
      const b = c.getBoundingClientRect();
      return b.width > 0 && b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight;
    }).length);
  await expect.poll(whole).toBeGreaterThanOrEqual(4);
  expect(await whole()).toBeLessThan(8);
  await page.setViewportSize({ width: 1920, height: 1080 });
  await expect.poll(whole).toBeGreaterThanOrEqual(11);
  // The title and its buttons still have their place between what is above and the rows.
  const box = async (sel: string) => (await page.locator(sel).first().boundingBox())!;
  const fits = async (above: string) => {
    const [bar, name, buttons, row] = [await box(above), await box(".nh-info .nh-title"), await box(".nh-info .nh-acts"), await box(".nh-row.on")];
    return bar.y + bar.height <= name.y && buttons.y + buttons.height <= row.y;
  };
  for (const [width, height] of [[1920, 1080], [1536, 864], [1920, 900]]) {
    await page.setViewportSize({ width, height });
    await expect.poll(() => fits(".topbar"), `${width} by ${height}`).toBe(true);
  }
  await page.goto("/#/movies");
  await expect(hero(page)).toBeVisible();
  for (const [width, height] of [[1920, 1080], [1536, 864], [1920, 900]]) {
    await page.setViewportSize({ width, height });
    await expect.poll(() => fits(".nh-tools .nt-pick"), `Films, ${width} by ${height}`).toBe(true);
  }
  expect(world.errors).toEqual([]);
});

test("without a graphics card, See all is a plain grid with the same titles", async ({ page, world }) => {
  await page.addInitScript(() => {
    const real = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
      return kind === "webgl" ? null : (real as (...a: unknown[]) => unknown).call(this, kind, ...rest);
    } as typeof real;
  });
  await fill(page);
  await page.goto("/");
  await expect(hero(page)).toBeVisible();
  await seeAll(page).click();
  const cards = page.locator(".nh-all .nh-card");
  await expect(page.getByRole("heading", { name: "All titles" })).toBeVisible();
  await expect(cards).toHaveCount(40);
  await expect(cards.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowRight");
  const title = (await page.locator(".nh-all .nh-card:focus b").textContent())!;
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page.locator(".nh-all .nh-card:focus b")).toHaveText(title);
  await page.getByRole("button", { name: "Close all titles" }).click();
  await expect(cards).toHaveCount(0);
  await expect(hero(page)).toBeVisible();
  expect(world.errors).toEqual([]);
});
