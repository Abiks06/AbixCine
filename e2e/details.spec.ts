import type { Page } from "@playwright/test";
import { faint, NAVY, ORANGE, stage } from "./picture";
import { desktopShell } from "./shell";
import { test, expect, FILM, FILMS, RETURNING_GUEST, keyOf } from "./world";

/** Details in the new look: what only a real window can tell. What is in it is `checklist.test.tsx`'s. */

test.use({ saved: { ...RETURNING_GUEST, "abx.newLook.v1": 1, "abx.settings.v1": { ...RETURNING_GUEST["abx.settings.v1"], downloadsPath: "C:\\Films" } } });

const details = (page: Page) => page.locator(".nd:not(.leaving)");
const name = (page: Page, who: string) => details(page).locator("[data-p]", { hasText: who });
const side = (page: Page) => page.locator(".nd-side figure.in b");
async function open(page: Page) {
  await page.goto(`/#/title/${encodeURIComponent(keyOf(FILM))}`);
  await expect(page.locator("html")).toHaveAttribute("data-stage-page", /./);
  await page.getByRole("button", { name: "Details", exact: true }).click();
  await expect(details(page)).toBeVisible();
}

test("pointing at someone turns the picture into them, passing over them doesn't, and a click opens their card", async ({ page, world }) => {
  await stage(page);
  await open(page);
  // The list slides in under a pointer that is resting: that isn't pointing.
  await page.waitForTimeout(700);
  await expect(side(page)).toHaveCount(0);

  const seen = await page.evaluateHandle(() => {
    const names: string[] = [];
    new MutationObserver(() => {
      const now = document.querySelector(".nd-side figure.in b")?.textContent;
      if (now && names.at(-1) !== now) names.push(now);
    }).observe(document.querySelector(".nd-side")!, { childList: true, subtree: true });
    return names;
  });
  // On a busy PC the test's own mouse is slow enough on the way to count as pointing: the page passes over itself.
  const mara = (await name(page, "Mara Finch").elementHandle())!;
  await name(page, "Ilse Brandt").evaluate(async (ilse, mara) => {
    const over = (el: Node) => el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", movementX: 30 }));
    over(mara);
    await new Promise((r) => setTimeout(r, 40));
    over(ilse);
  }, mara);
  await name(page, "Ilse Brandt").hover();
  await expect(side(page)).toHaveText("Ilse Brandt");
  expect(await seen.evaluate((x) => x)).toEqual(["Ilse Brandt"]);
  await expect(name(page, "Ilse Brandt")).toHaveClass(/\bon\b/);

  // Without a photo the title's picture stays, with their name on it.
  await name(page, "Tomas Reyes").hover();
  await expect(side(page)).toHaveText("Tomas Reyes");
  await expect(page.locator(".nd-side figure.in.bare")).toHaveCount(1);

  // Away from the list, the title's picture is back.
  await page.mouse.move(20, 300);
  await page.locator(".nd-plot").hover();
  await expect(side(page)).toHaveCount(0);

  await name(page, "Mara Finch").click();
  await expect(page.locator(".pm-close")).toBeVisible();
  expect(world.errors).toEqual([]);
});

test("a name on the title page opens Details at them, and closing it returns to the name", async ({ page, world }) => {
  await stage(page);
  await page.goto(`/#/title/${encodeURIComponent(keyOf(FILM))}`);
  const line = page.locator(".nt-who");
  await expect(line).toHaveText("Directed by Ada Stone, with Mara Finch and Tomas Reyes");
  await line.getByRole("button", { name: "Ada Stone" }).click();
  await expect(name(page, "Ada Stone")).toBeFocused();
  await expect(name(page, "Ada Stone")).toBeInViewport({ ratio: 1 });
  await expect(side(page)).toHaveText("Ada Stone");

  // The hand that clicked is over someone else's name now, and never quite still.
  const other = (await name(page, "Mara Finch").boundingBox())!;
  await page.evaluate(([x, y]) => {
    const on = document.elementFromPoint(x, y)!;
    for (let i = 0; i < 6; i++) on.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "mouse", movementX: i % 2 ? 1 : -1 }));
  }, [other.x + 60, other.y + 20]);
  await page.waitForTimeout(300);
  await expect(side(page)).toHaveText("Ada Stone");

  await page.keyboard.press("Escape");
  await expect(page.locator(".nd")).toHaveCount(0);
  await expect(line.getByRole("button", { name: "Ada Stone" })).toBeFocused();

  // The arrows find the names between the top bar and Play.
  await page.keyboard.press("ArrowRight");
  await expect(line.getByRole("button", { name: "Mara Finch" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(line.getByRole("button", { name: "Ada Stone" })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("button", { name: "Back", exact: true })).toBeFocused();
  expect(world.errors).toEqual([]);
});

test("coming back from someone's film finds Details open, with them", async ({ page, world }) => {
  await stage(page);
  await open(page);
  await name(page, "Mara Finch").click();
  await page.locator(".person-scrim").getByRole("link", { name: new RegExp(FILMS[1].title) }).first().click();
  await expect(page.getByRole("heading", { name: FILMS[1].title, level: 1 })).toBeVisible();
  await expect(page.locator(".nd")).toHaveCount(0);

  await page.goBack();
  await expect(page.locator(".pm-close")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".pm-close")).toHaveCount(0);
  await expect(details(page)).toBeVisible();
  await expect(name(page, "Mara Finch")).toBeFocused();
  await expect(side(page)).toHaveText("Mara Finch");

  // The top bar's Back closes Details before it leaves the title.
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.locator(".nd")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: FILM.title, level: 1 })).toBeVisible();
  await expect(page.getByRole("button", { name: "Details", exact: true })).toBeFocused();
  expect(world.errors).toEqual([]);
});

test("the keyboard alone reaches everyone and everything", async ({ page, world }) => {
  await stage(page);
  await page.goto(`/#/title/${encodeURIComponent(keyOf(FILM))}`);
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeFocused();
  await page.keyboard.press("i");
  await expect(details(page).getByRole("button", { name: "Play", exact: true })).toBeFocused();

  // Down through what can be done with it, to the people.
  for (let i = 0; i < 6 && !(await page.evaluate(() => document.activeElement?.matches("[data-p]"))); i++) await page.keyboard.press("ArrowDown");
  await name(page, "Mara Finch").focus();
  await page.keyboard.press("ArrowRight");
  await expect(name(page, "Tomas Reyes")).toBeFocused();
  const below = await page.evaluate(() => {
    const all = [...document.querySelectorAll<HTMLElement>("[data-p]")];
    const from = document.activeElement!.getBoundingClientRect();
    return all.find((x) => x.getBoundingClientRect().top > from.top + 10 && Math.abs(x.getBoundingClientRect().left - from.left) < 4)!.querySelector("b")!.textContent!;
  });
  await page.keyboard.press("ArrowDown");
  await expect(name(page, below)).toBeFocused();
  await expect(side(page)).toHaveText(below);

  // Tab leaves the cast for the crew, not the next name.
  await page.keyboard.press("Tab");
  await expect(name(page, "Ada Stone")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".pm-close")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".pm-close")).toHaveCount(0);
  await expect(name(page, "Ada Stone")).toBeFocused();

  // The page goes on past the last button, so that the facts can be read.
  const top = () => page.locator(".nd-page").evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop);
  for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowDown");
  await expect.poll(top).toBeLessThan(5);
  await page.keyboard.press("Escape");
  await expect(page.locator(".nd")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Play", exact: true })).toBeFocused();
  expect(world.errors).toEqual([]);
});

test.describe("with a finger", () => {
  test.use({ hasTouch: true });
  test("the first tap shows someone, the second opens their card", async ({ page }) => {
    await stage(page);
    await open(page);
    await name(page, "Ilse Brandt").tap();
    await expect(side(page)).toHaveText("Ilse Brandt");
    await expect(page.locator(".pm-close")).toHaveCount(0);
    await name(page, "Noor Haddad").tap();
    await expect(side(page)).toHaveText("Noor Haddad");
    await expect(page.locator(".pm-close")).toHaveCount(0);
    await name(page, "Noor Haddad").tap();
    await expect(page.locator(".pm-close")).toBeVisible();
  });
});

for (const [kind, colour] of [["light", ORANGE], ["dark", NAVY]] as const) {
  test(`everything can be read on a ${kind} page, its menus too`, async ({ page }) => {
    await desktopShell(page);
    await stage(page, colour);
    await open(page);
    await expect(page.locator("html")).toHaveAttribute("data-stage-page", kind);
    await page.waitForTimeout(600);
    expect(await faint(page, ".nd-sheet", 30)).toEqual([]);
    const tools = details(page).locator(".nd-tools");
    await tools.locator(".dl-split-caret").click();
    await expect(tools.locator(".dl-pop")).toBeVisible();
    expect(await faint(page, ".nd-sheet", 30)).toEqual([]);
    await tools.getByRole("button", { name: "Collect" }).click();
    await expect(tools.locator(".col-pick-pop")).toBeVisible();
    await expect(tools.locator(".dl-pop")).toHaveCount(0);
    expect(await faint(page, ".nd-sheet", 30)).toEqual([]);
    await tools.getByRole("button", { name: "Quality and servers" }).click();
    await expect(tools.getByText("Test Addon").first()).toBeVisible();
    await expect(tools.locator(".col-pick-pop")).toHaveCount(0);
    expect(await faint(page, ".nd-sheet", 30)).toEqual([]);
    // Each opens under the line of buttons, as wide as the page.
    const [line, menu] = [(await tools.boundingBox())!, (await tools.locator(".nd-servers").boundingBox())!];
    expect(menu.width).toBeGreaterThan(line.width * 0.9);
  });
}

// The last is TV mode on a 1440 by 900 screen: the window's own zoom leaves this many points.
for (const [width, height] of [[1440, 900], [1180, 720], [900, 600], [960, 600]]) {
  test(`fits a window of ${width} by ${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await stage(page);
    await page.goto(`/#/title/${encodeURIComponent(keyOf(FILM))}`);
    await expect(page.locator(".nt-who button")).toHaveCount(3);
    // On the title page the names keep to one line, and nothing is written over anything else.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const at = [".topbar", ".nh-title", ".nh-facts", ".nt-who", ".nh-plot", ".nh-acts", ".nh-rows"].map((s) => [s, document.querySelector(s)!.getBoundingClientRect()] as const);
          const out: string[] = at.slice(1).filter(([, r], i) => r.top < at[i][1].bottom - 1).map(([s]) => s);
          const line = document.querySelector(".nt-who")!;
          if (line.getBoundingClientRect().height > 30) out.push("the names take two lines");
          return out;
        }),
      )
      .toEqual([]);
    await open(page);
    await page.waitForTimeout(700);
    const wrong = await page.evaluate(() => {
      const sheet = document.querySelector(".nd-sheet")!.getBoundingClientRect();
      const page = document.querySelector(".nd-page")!;
      const out = [...document.querySelectorAll<HTMLElement>(".nd-sheet :is(button, a, b, p, h2, dd)")].filter((e) => e.offsetWidth && e.getBoundingClientRect().right > sheet.right + 1).map((e) => e.textContent!);
      if (page.scrollWidth > page.clientWidth) out.push("scrolls sideways");
      for (const e of document.querySelectorAll<HTMLElement>(".nd-names b, .nd-names b + span")) if (e.scrollWidth > e.clientWidth) out.push(`${e.textContent} is cut short`);
      const play = document.querySelector(".nd .nh-play")!.getBoundingClientRect();
      if (play.bottom > innerHeight) out.push("Play is out of sight");
      const nav = document.querySelector(".lb-nav")!.getBoundingClientRect();
      if (nav.right > sheet.right) out.push("the top bar's names run onto the picture");
      return out;
    });
    expect(wrong).toEqual([]);
    await expect(details(page).getByRole("button", { name: "Close" })).toBeInViewport();
  });
}
