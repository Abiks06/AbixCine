import { historyOf, serveCatalogue } from "./catalogue";
import { test, expect, RETURNING_GUEST } from "./world";
import type { Page } from "@playwright/test";

/** Home's rows below its first eight, with a catalogue the size of the real ones (catalogue.ts). */

// About 20 seconds each alone, and several times that while all four run at once.
test.setTimeout(150_000);

const GUEST = { ...RETURNING_GUEST, "abx.newLook.v1": 1 };
const hero = (page: Page) => page.locator(".nh-info");
const row = (page: Page) => page.locator(".nh-row.on");
const card = (page: Page) => page.locator(".nh-card.on");

interface Seen { name: string; keys: string[] }
const nowOn = (page: Page) =>
  page.evaluate((): (Seen & { r: number }) | null => {
    const on = document.querySelector<HTMLElement>(".nh-row.on");
    return on && { r: Number(on.dataset.r), name: on.getAttribute("aria-label")!, keys: [...on.querySelectorAll<HTMLElement>("[data-media-key]")].map((c) => c.dataset.mediaKey!) };
  });

/** Opened again with everything kept, as someone who comes back finds it: nothing moves into place any more. */
async function openHome(page: Page) {
  await page.goto("/");
  await expect(card(page)).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(".nh-row").nth(6)).toBeAttached({ timeout: 20_000 });
  await page.waitForTimeout(800);
  await page.reload();
  await expect(card(page)).toBeFocused({ timeout: 20_000 });
  await expect(page.locator(".nh-row").nth(6)).toBeAttached({ timeout: 20_000 });
}
/** Goes down row by row with `step`, until row `to` or until a step leads nowhere new. */
async function goDown(page: Page, to: number, step: () => Promise<unknown>): Promise<Seen[]> {
  const seen: Seen[] = [(await nowOn(page))!];
  while (seen.length <= to) {
    await step();
    const moved = await page.waitForFunction((r) => document.querySelector<HTMLElement>(".nh-row.on")?.dataset.r === String(r), seen.length, { timeout: 2500 }).then(() => true, () => false);
    if (!moved) break;
    seen.push((await nowOn(page))!);
  }
  return seen;
}
/** How far the page has gone past the row they are on: 0 when it stands at the bottom of the window where it belongs. */
const past = (page: Page) =>
  page.evaluate(() => {
    const on = document.querySelector<HTMLElement>(".nh-row.on")!;
    return Math.round(document.querySelector(".nh-rows")!.scrollTop) - on.offsetTop;
  });
const noneTwice = (rows: Seen[]) => {
  const keys = rows.filter((r) => r.name !== "My List").flatMap((r) => r.keys);
  expect(keys.length).toBeGreaterThan(0);
  expect(new Set(keys).size).toBe(keys.length);
  expect(new Set(rows.map((r) => r.name)).size).toBe(rows.length);
};

test.describe("someone who has watched a lot", () => {
  const saved = historyOf({ films: 40, shows: 15, anime: 8, going: 3, saved: 8, loved: 6, notForMe: 3 });
  test.use({ saved: { ...GUEST, ...saved } });

  test("finds row after row far down Home, and comes back to the same place from a title", async ({ page, world }) => {
    await serveCatalogue(page);
    await openHome(page);
    const rows = await goDown(page, 20, () => page.keyboard.press("ArrowDown"));
    expect(rows).toHaveLength(21);
    noneTwice(rows);
    expect(rows.slice(6).some((r) => /^Because you (finished|loved|saved) /.test(r.name))).toBe(true);
    // Nothing they have finished, and nothing that isn't for them.
    const done = Object.values(saved["abx.progress.v1"]).filter((p) => "finished" in p).map((p) => p.media.key);
    const no = saved["abx.ratings.v1"].filter((x) => x.rating === "no").map((x) => x.media.key);
    const below = new Set(rows.slice(1).flatMap((r) => r.keys));
    expect([...done, ...no].filter((key) => below.has(key))).toEqual([]);
    // Only the rows at the window are drawn.
    expect(await page.locator(".nh-row:has(.nh-card)").count()).toBeLessThanOrEqual(3);

    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(card(page)).toHaveAttribute("data-i", "2");
    const was = { name: await row(page).getAttribute("aria-label"), key: await card(page).getAttribute("data-media-key"), top: await page.locator(".nh-rows").evaluate((el) => Math.round(el.scrollTop)) };
    // The window follows the card a moment later, so that holding a key down stays smooth.
    await expect(hero(page)).toHaveAttribute("data-media-key", was.key!);
    const title = (await hero(page).getAttribute("aria-label"))!;
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: title, level: 1 })).toBeVisible();
    await page.goBack();
    await expect(hero(page)).toHaveAccessibleName(title);
    await expect(row(page)).toHaveAttribute("aria-label", was.name!);
    await expect(card(page)).toHaveAttribute("data-media-key", was.key!);
    await expect(card(page)).toBeFocused();
    await expect.poll(() => page.locator(".nh-rows").evaluate((el) => Math.round(el.scrollTop))).toBe(was.top);

    // The rows above are the ones they passed, and below it goes on.
    await page.keyboard.press("ArrowUp");
    await expect(row(page)).toHaveAttribute("aria-label", rows[19].name);
    expect((await nowOn(page))!.keys).toEqual(rows[19].keys);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await expect.poll(async () => (await nowOn(page))?.r).toBe(21);
    expect(world.errors).toEqual([]);
  });

  test("sees what is already known without internet, and is told what can't play", async ({ page, context, world }) => {
    const catalogue = await serveCatalogue(page);
    await openHome(page);
    await goDown(page, 7, () => page.keyboard.press("ArrowDown"));
    await page.waitForTimeout(600);
    catalogue.down = true;
    await context.setOffline(true);
    await expect(hero(page)).toContainText("Needs internet to play");
    await expect(hero(page).getByRole("button", { name: /^(Play|Resume)/ })).toHaveCount(0);
    for (let i = 0; i < 40 && !(await page.locator(".nh-end :focus").count()); i++) {
      await page.keyboard.press("ArrowDown");
      await page.waitForTimeout(120);
    }
    await expect(page.locator(".nh-end")).toContainText("That's all there is to see without internet.");
    await expect(page.getByRole("button", { name: "Open downloads" })).toBeFocused();
    expect((await nowOn(page))!.r).toBeGreaterThan(5);
    expect(world.errors).toEqual([]);
  });
});

test.describe("someone new", () => {
  test.use({ saved: GUEST });

  test("gets a long Home too, with the wheel, and a proper end with a way to everything", async ({ page, world }) => {
    await serveCatalogue(page);
    await openHome(page);
    await page.locator(".nh").hover({ position: { x: 600, y: 200 } });
    // One turn of the wheel is one row, and a turn right after it belongs to the same movement.
    const turn = async (by: number) => {
      await page.waitForTimeout(430);
      await page.mouse.wheel(0, by);
    };
    const first = await goDown(page, 9, () => turn(120));
    expect(first).toHaveLength(10);
    while ((await nowOn(page))!.r > 0) {
      const { r } = (await nowOn(page))!;
      await page.keyboard.press("ArrowUp");
      await page.waitForFunction((was) => Number(document.querySelector<HTMLElement>(".nh-row.on")?.dataset.r) < was, r);
    }
    const rows = await goDown(page, 120, () => page.keyboard.press("ArrowDown"));
    expect(rows.slice(0, 10)).toEqual(first);
    expect(rows.length).toBeGreaterThan(25);
    noneTwice(rows);
    expect(rows.every((r, i) => !i || r.keys.length >= 6)).toBe(true);

    // The keys reach everything at the end, and go back to the last row.
    const end = page.locator(".nh-end");
    await expect(end).toContainText("That's everything for now.");
    await expect(end.getByRole("button", { name: "See all titles" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(end.getByRole("link", { name: "All films" })).toBeFocused();
    await expect(end.getByRole("link", { name: "All films" })).toBeInViewport();
    await page.keyboard.press("ArrowUp");
    await expect(card(page)).toBeFocused();
    await expect.poll(() => past(page)).toBe(0);
    // So does the wheel.
    await turn(120);
    await expect.poll(() => past(page)).toBeGreaterThan(50);
    await turn(-120);
    await expect.poll(() => past(page)).toBe(0);
    expect((await nowOn(page))!.r).toBe(rows.length - 1);
    await end.getByRole("button", { name: "Back to the top" }).click();
    await expect.poll(async () => (await nowOn(page))?.r).toBe(0);
    await expect(card(page)).toBeFocused();
    await expect(card(page)).toBeInViewport();
    expect(world.errors).toEqual([]);
  });
});

test.describe("with a finger", () => {
  test.use({ saved: GUEST, hasTouch: true });

  test("the rows go on as well", async ({ page, world }) => {
    await serveCatalogue(page);
    await openHome(page);
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y == null ? [] : [{ x: 700, y }] });
    await page.locator(".nh-rows").evaluate((el) => el.addEventListener("scroll", () => ((el as HTMLElement).dataset.went = `${(el as HTMLElement).dataset.went ?? ""} ${el.scrollTop}`)));
    for (let i = 0; i < 5; i++) {
      await touch("touchStart", 860);
      for (let y = 800; y >= 260; y -= 60) {
        await touch("touchMove", y);
        if (y === 440) await page.waitForTimeout(200);
      }
      const went = (await page.locator(".nh-rows").getAttribute("data-went"))!.trim().split(" ").map(Number);
      // Nothing takes the page from under the finger: not rows that arrive, nor a row it pauses on.
      expect(Math.max(...went.map((top, i) => (went[i - 1] ?? 0) - top))).toBeLessThan(30);
      await touch("touchEnd");
      // What they stop on is the title in the window, with its cards.
      await page.waitForTimeout(700);
      await expect.poll(() => past(page)).toBe(0);
      await expect(card(page)).toBeInViewport();
      await page.locator(".nh-rows").evaluate((el) => delete (el as HTMLElement).dataset.went);
    }
    expect((await nowOn(page))!.r).toBeGreaterThan(7);
    expect(world.errors).toEqual([]);
  });
});
