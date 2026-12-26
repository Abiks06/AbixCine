import { test, expect, RETURNING_GUEST } from "./world";
import type { Page } from "@playwright/test";

/** Films, Series, Anime and Search in the new look: what only a real window can tell. What is on them is `checklist.test.tsx`'s. */

const film = (i: number, title = `Picture ${i}`) => ({
  id: 500 + i, media_type: "movie", title, original_title: title, overview: "A film that only exists in tests.", release_date: `${1980 + (i % 40)}-05-10`,
  vote_average: 7.6, vote_count: 1200, popularity: 50, genre_ids: [18], original_language: "en", origin_country: ["US"], poster_path: `/p${i}.png`, backdrop_path: `/b${i}.png`,
});
const some = (from: number, n: number, name?: string) => Array.from({ length: n }, (_, i) => film(from + i, name && `${name} ${i + 1}`));
const DUNE = [film(900, "Dune"), film(901, "Dune: Part Two")];
const PERSON = { id: 77, media_type: "person", name: "Denis Example", profile_path: "/d.png", known_for_department: "Directing", known_for: [{ title: "Dune" }], popularity: 40 };
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaPj/HwAEhgKA7Zf4WQAAAABJRU5ErkJggg==", "base64");

test.use({ saved: { ...RETURNING_GUEST, "abx.newLook.v1": 1 } });
test.beforeEach(async ({ page }) => {
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
  await page.route("https://image.tmdb.org/**", (route) => route.fulfill({ headers, contentType: "image/png", body: PIXEL }));
  await page.route("https://api.themoviedb.org/3/**", (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const send = (body: unknown) => route.fulfill({ headers, json: body });
    if (route.request().method() === "OPTIONS") return send({});
    const one = path.match(/^\/3\/movie\/(\d+)$/);
    if (one) {
      const n = Number(one[1]) - 500;
      return send({ ...(DUNE.find((d) => d.id === n + 500) ?? film(n, n >= 260 ? `Scare ${Math.floor((n - 240) / 20)} ${((n - 240) % 20) + 1}` : undefined)), genres: [{ id: 18, name: "Drama" }], runtime: 101, status: "Released", credits: { cast: [], crew: [] }, images: { logos: [] }, videos: { results: [] }, recommendations: { results: [] }, similar: { results: [] }, release_dates: { results: [] }, external_ids: {} });
    }
    if (path === "/3/person/77") return send({ id: 77, name: PERSON.name, known_for_department: "Directing", combined_credits: { cast: [], crew: [] } });
    if (path === "/3/search/multi") return send({ results: /dune/i.test(url.searchParams.get("query")!) ? [...DUNE, PERSON] : /denis/i.test(url.searchParams.get("query")!) ? [PERSON] : [] });
    if (path.startsWith("/3/watch/providers")) return send({ results: [{ provider_id: 8, provider_name: "Netflix", display_priority: 1 }, { provider_id: 9, provider_name: "Showmax", display_priority: 2 }] });
    const nr = Number(url.searchParams.get("page") ?? 1);
    if (url.searchParams.get("with_watch_providers")) return send({ results: some(url.searchParams.get("with_watch_providers") === "9" ? 200 : 100, 12, url.searchParams.get("with_watch_providers") === "9" ? "Max" : "Stream") });
    if (url.searchParams.get("with_genres") === "27") return send({ results: nr > 12 ? [] : some(240 + nr * 20, 20, `Scare ${nr}`) });
    if (/\/(movie|all)\b/.test(path)) return send({ results: nr > 1 ? [] : some(1, 40) });
    return route.fallback();
  });
});

const hero = (page: Page) => page.locator(".nh-info");
const on = (page: Page) => page.locator(".nh-row.on .nh-card.on");
const keys = async (page: Page, ...ks: string[]) => {
  for (const k of ks) await page.keyboard.press(k);
};

test("the keyboard reaches every part of Films: rows, streaming service, genres and the bar", async ({ page, world }) => {
  await page.goto("/#/movies");
  await expect(on(page)).toBeFocused();
  await expect(page.locator(".stage")).toHaveCount(1);
  await expect(page.locator(".nh-row")).not.toHaveCount(1);

  const service = page.getByRole("button", { name: /^Streaming service/ });
  for (let i = 0; i < 6 && !(await service.isVisible() && await page.locator(".nh-row.on .nt-pick").count()); i++) await keys(page, "ArrowDown");
  await expect(hero(page)).toHaveAccessibleName("Stream 1");
  await keys(page, "ArrowUp");
  await expect(service).toBeFocused();
  await keys(page, "Enter", "ArrowDown", "Enter");
  await expect(hero(page)).toHaveAccessibleName("Max 1");

  await page.getByRole("button", { name: /^Genre/ }).focus();
  await keys(page, "ArrowDown");
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeFocused();
  await keys(page, "ArrowUp");
  await expect(page.getByRole("button", { name: /^Genre/ })).toBeFocused();
  await keys(page, "ArrowUp");
  await expect(page.locator(".topbar nav a.active")).toBeFocused();
  expect(world.errors).toEqual([]);
  expect(world.strays).toEqual([]);
});

test("a genre, all of its films side by side, one of them, and Back to the same place", async ({ page, world }) => {
  await page.goto("/#/movies");
  await expect(hero(page)).toBeVisible();
  await page.getByRole("button", { name: /^Genre/ }).click();
  await page.getByRole("button", { name: "Horror", exact: true }).click();
  await expect(page).toHaveURL(/genre=Horror/);
  await expect(hero(page)).toHaveAccessibleName("Scare 1 1");

  await page.locator(".topbar").getByRole("button", { name: "All films" }).click();
  const cards = page.locator(".nh-all .nh-card");
  await expect(page.getByRole("heading", { name: "Horror films", level: 2 })).toBeVisible();
  await expect(cards.first()).toBeFocused();
  // It loads a little ahead, and goes on as they scroll.
  await page.waitForTimeout(500);
  const loaded = await cards.count();
  expect(loaded).toBeLessThan(240);
  await page.locator(".nh-all").evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect.poll(() => cards.count()).toBeGreaterThan(loaded);
  const far = cards.nth(loaded + 3);
  const title = (await far.locator("b").textContent())!;
  await far.click();
  await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page.locator(".nh-all .nh-card:focus b")).toHaveText(title);
  await expect(page.locator(".nh-all .nh-card:focus")).toBeInViewport();

  await keys(page, "Escape");
  await expect(cards).toHaveCount(0);
  await expect(on(page)).toBeFocused();
  await expect(page).toHaveURL(/#\/movies\?genre=Horror$/);
  expect(world.errors).toEqual([]);
});

test("search: type, look, open, and Back to the title it was left from", async ({ page, world }) => {
  await page.goto("/#/movies");
  await expect(hero(page)).toBeVisible();
  await page.goto("/#/search");
  const box = page.getByRole("textbox", { name: "Search" });
  await expect(box).toBeFocused();
  await page.keyboard.type("dune");
  await expect(hero(page)).toHaveAccessibleName("Dune");
  await expect(box).toBeFocused();
  await expect(page).toHaveURL(/search\?q=dune/);

  // Into the words, down to the row, along it.
  await keys(page, "ArrowDown");
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeFocused();
  await keys(page, "ArrowDown", "ArrowRight");
  await expect(hero(page)).toHaveAccessibleName("Dune: Part Two");
  await keys(page, "Enter");
  await expect(page.getByRole("heading", { name: "Dune: Part Two", level: 1 })).toBeVisible();
  await page.goBack();
  await expect(hero(page)).toHaveAccessibleName("Dune: Part Two");
  await expect(on(page)).toBeFocused();
  await expect(box).toHaveValue("dune");

  // Someone's name: they come first, and Enter opens them.
  await box.fill("denis example");
  await expect(hero(page)).toHaveAccessibleName("Denis Example");
  await keys(page, "Enter");
  await expect(page.getByRole("dialog").getByText("Denis Example").first()).toBeVisible();
  expect(world.errors).toEqual([]);
  expect(world.strays).toEqual([]);
});

test("nothing covers anything else in the smallest window", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  for (const address of ["/#/movies", "/#/search?q=dune"]) {
    await page.goto(address);
    await expect(hero(page)).toBeVisible();
    await expect(page.locator(".nh-row.on .nh-card").first()).toBeVisible();
    const gaps = await page.evaluate(() => {
      const box = (s: string) => [...document.querySelectorAll(s)].map((e) => e.getBoundingClientRect());
      const tools = box(".nh-tools > *");
      return {
        words: box(".nh-title")[0].top - Math.max(...tools.map((b) => b.bottom)),
        row: box(".nh-row.on h2")[0].top - box(".nh-acts")[0].bottom,
        right: innerWidth - Math.max(...tools.map((b) => b.right)),
      };
    });
    expect(Math.min(gaps.words, gaps.row, gaps.right)).toBeGreaterThanOrEqual(0);
  }
});

test("Back is in the same place on every page, and leads out of it", async ({ page, world }) => {
  await page.goto("/#/");
  const back = page.getByRole("button", { name: "Back", exact: true });
  // Nothing is behind the page the app opens on.
  await expect(back).toBeDisabled();
  const at = await back.boundingBox();
  for (const link of ["Films", "Library", "Settings"]) {
    await page.locator(".topbar").getByRole("link", { name: new RegExp(`^${link}`) }).click();
    await expect(back).toBeEnabled();
    expect(await back.boundingBox()).toEqual(at);
  }
  await expect(page).toHaveURL(/#\/settings/);
  await back.click();
  await expect(page).toHaveURL(/#\/library/);
  await back.click();
  await expect(page).toHaveURL(/#\/movies/);
  await back.click();
  await expect(page).toHaveURL(/#\/$/);
  expect(world.errors).toEqual([]);
});
