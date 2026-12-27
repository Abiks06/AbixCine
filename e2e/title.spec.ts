import { test, expect, FILM, FILMS, RETURNING_GUEST, SHOW, keyOf } from "./world";
import type { Locator, Page } from "@playwright/test";
import { desktopShell } from "./shell";

/** The title page of the new look: what only a real window can tell. What is on it is `checklist.test.tsx`'s. */

test.use({ saved: { ...RETURNING_GUEST, "abx.newLook.v1": 1, "abx.settings.v1": { ...RETURNING_GUEST["abx.settings.v1"], downloadsPath: "C:\\Films" } } });
const go = (page: Page, key: string) => page.goto(`/#/title/${encodeURIComponent(key)}`);
const show = `tmdb:tv:${SHOW.id}`;
const box = async (l: Locator) => (await l.boundingBox())!;

test("the keyboard reaches everything on a film's page, and Play comes first", async ({ page, world }) => {
  await go(page, keyOf(FILM));
  const play = page.getByRole("button", { name: "Play", exact: true });
  await expect(play).toBeFocused();
  await expect(page.locator(".tp")).toHaveCount(0);

  await page.keyboard.press("ArrowDown");
  const cards = page.getByRole("region", { name: "More like this" }).locator(".nh-card");
  await expect(cards.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(cards.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(cards.first()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(play).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("button", { name: "Back", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(play).toBeFocused();

  await page.keyboard.press("i");
  const more = page.getByRole("dialog", { name: FILM.title });
  await expect(more).toBeVisible();
  await more.getByRole("button", { name: "Quality and servers" }).click();
  await expect(more.getByText("Test Addon").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(more).toHaveCount(0);
  await expect(play).toBeFocused();
  expect(world.errors).toEqual([]);
  expect(world.strays).toEqual([]);
});

test("one title leads to the next, and Back returns to the card they left from", async ({ page, world }) => {
  await go(page, keyOf(FILM));
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeFocused();
  for (const k of ["ArrowDown", "ArrowRight", "ArrowRight", "Enter"]) await page.keyboard.press(k);
  await expect(page.getByRole("heading", { name: FILMS[3].title, level: 1 })).toBeVisible();
  await expect(page.locator(".stage")).toHaveCount(1);
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("heading", { name: FILM.title, level: 1 })).toBeVisible();
  await expect(page.locator(".nh-card[data-i='2']")).toBeFocused();
  expect(world.errors).toEqual([]);
});

test("a film series that comes late takes its place above, and the row in use stays put", async ({ page }) => {
  const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
  let arrive!: () => void;
  const late = new Promise<void>((r) => (arrive = r));
  await page.route(`https://api.themoviedb.org/3/movie/${FILM.id}?**`, async (route) => {
    const body = { id: FILM.id, title: FILM.title, overview: "", release_date: FILM.release_date, belongs_to_collection: { id: 9, name: "Harbor Collection" }, genres: [], credits: { cast: [], crew: [] }, images: { logos: [] }, videos: { results: [] }, recommendations: { results: FILMS.slice(1).map((f) => ({ ...f, media_type: "movie", poster_path: "/p.png", backdrop_path: null, genre_ids: [18], vote_average: 7, vote_count: 900, popularity: 9 })) }, similar: { results: [] }, release_dates: { results: [] }, external_ids: {} };
    await route.fulfill({ headers, json: body });
  });
  await page.route("https://api.themoviedb.org/3/collection/9**", async (route) => {
    await late;
    await route.fulfill({ headers, json: { id: 9, name: "Harbor Collection", parts: FILMS.slice(0, 3).map((f) => ({ ...f, media_type: "movie", poster_path: "/p.png", backdrop_path: null, genre_ids: [18] })) } });
  });
  await go(page, keyOf(FILM));
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  const alike = page.getByRole("region", { name: "More like this" });
  await expect(alike.locator(".nh-card").first()).toBeFocused();
  const { y } = await box(alike);
  arrive();
  const saga = page.locator(".nh-row.for-saga");
  await expect(saga).toHaveCount(1);
  await expect.poll(async () => Math.abs((await box(alike)).y - y)).toBeLessThan(2);
  await expect(alike.locator(".nh-card").first()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(saga.locator(".nh-card:focus")).toHaveCount(1);
  await expect.poll(async () => Math.abs((await box(saga)).y - y)).toBeLessThan(2);
});

test("a long season: few cards are drawn, any episode is a number away, and seasons change from the row's name", async ({ page, world }) => {
  await go(page, show);
  await expect(page.getByRole("button", { name: "Play episode 1", exact: true })).toBeFocused();
  expect(await page.locator(".ne-card").count()).toBeLessThan(20);

  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("button", { name: /^Play episode 1,/ })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("button", { name: "Season: Season 1" })).toBeFocused();

  const jump = page.getByPlaceholder("Go to episode");
  await jump.fill("5");
  await jump.fill("55");
  await expect(page.getByRole("button", { name: /^Play episode 55,/ })).toBeInViewport();
  await expect(jump).toBeFocused();

  await page.getByRole("button", { name: "Season: Season 1" }).press("Enter");
  const list = page.getByRole("dialog", { name: "Season" });
  await expect(list.getByRole("button", { name: /^Season 1/ })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(list).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Play episode 1, Lamp 2\.1/ })).toBeInViewport();
  await expect(jump).toHaveCount(0);

  await page.getByRole("button", { name: /^Play episode 2, Lamp 2\.2/ }).click();
  await expect(page).toHaveURL(/#\/watch\/.*s=2&e=2/);
  expect(world.errors).toEqual([]);
});

test("nothing overlaps, whatever the window's height", async ({ page }) => {
  await go(page, show);
  await expect(page.getByRole("button", { name: "Play episode 1", exact: true })).toBeFocused();
  for (const [width, height] of [[900, 600], [1100, 700], [1280, 720], [1280, 781], [1280, 800], [1280, 861], [1920, 1080]]) {
    await page.setViewportSize({ width, height });
    // The whole height the lettering may take, not only what this title's name takes of it.
    const order = [".topbar", ".nh-title", ".nh-facts", ".nh-plot", ".nh-play", ".nt-head", ".nh-row.on .nh-pic"];
    await expect
      .poll(async () => {
        const at = await Promise.all(order.map((s) => box(page.locator(s).first())));
        const over = order.slice(1).filter((_, i) => at[i + 1].y < at[i].y + at[i].height - 1);
        return [...over, ...(at.at(-1)!.y + at.at(-1)!.height > height ? ["the window's edge"] : [])];
      }, { message: `${width}×${height}` })
      .toEqual([]);
  }
});

test("downloads: an episode's options open whole over the row, and the season's in its own panel", async ({ page, world }) => {
  await desktopShell(page);
  // One episode is already on its way.
  await page.addInitScript((key) => {
    const { invoke } = (window as unknown as { __TAURI_INTERNALS__: { invoke(cmd: string, args: unknown): void } }).__TAURI_INTERNALS__;
    invoke("download_start", { req: { root: "C:\\Films", mediaKey: key, canonicalKey: key, title: "x", mediaKind: "tv", isFilm: false, season: 1, episode: 1, providerId: "p", providerName: "P", url: "", kind: "hls" } });
  }, show);
  await go(page, show);
  await expect(page.getByRole("button", { name: "Play episode 1", exact: true })).toBeFocused();
  // The cards come a moment after Play: until then Down has nowhere to go.
  await expect(page.locator(".ne-card [data-hit]").first()).toBeVisible();
  for (const k of ["ArrowDown", "Tab", "Tab", "Enter"]) await page.keyboard.press(k);
  const options = page.getByRole("dialog", { name: "Episode 1 download options" });
  await expect(options).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("ArrowDown");
  await expect(options.getByRole("button").first()).toBeFocused();
  // On top, not only inside the window.
  expect(await options.evaluate((el) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + 6)); })).toBe(true);
  await page.keyboard.press("Escape");
  await expect(options).toHaveCount(0);

  await page.getByRole("button", { name: /^Season downloads/ }).click();
  const panel = page.getByRole("dialog", { name: "Season 1 downloads" });
  await expect(panel.getByRole("status")).toContainText("1 downloading");
  await panel.getByRole("button", { name: "Set it up" }).click();
  await expect(panel.getByRole("dialog", { name: "Smart Offline" })).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(panel.getByRole("dialog")).toHaveCount(0);
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  expect(world.errors).toEqual([]);
});
