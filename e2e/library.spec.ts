import { test, expect, FILM, FILMS, OLD_LOOK, keyOf } from "./world";

const title = (i: number) => `/#/title/${encodeURIComponent(keyOf(FILMS[i]))}`;

test.describe("old look", () => {
  test.use({ saved: OLD_LOOK });
  test("Undo can be clicked while the quick view is open", async ({ page, world }) => {
    await page.goto(title(0));
    const other = FILMS[1].title;
    const card = page.getByRole("article").filter({ hasText: other }).first();
    await card.hover();
    await card.getByRole("button", { name: `Quick view ${other}` }).click();
    const quick = page.getByRole("dialog", { name: `${other} quick view` });
    await quick.getByRole("button", { name: "Add to My List" }).click();
    await quick.getByRole("button", { name: "Remove from My List" }).click();
    // A real click: it fails when the dimmed background or the drawer lies over the message.
    await page.getByRole("status").getByRole("button", { name: "Undo" }).click();
    await expect(quick.getByRole("button", { name: "Remove from My List" })).toBeVisible();
    expect(world.errors).toEqual([]);
  });
});

test("a deleted collection comes back in its place", async ({ page, world }) => {
  await page.goto(title(0));
  await page.getByRole("button", { name: "Add to My List", exact: true }).click();
  await page.goto("/#/library");
  const names = page.locator(".ml-col-pill .ml-col-chip span");
  for (const name of ["First", "Second", "Third"]) {
    await page.getByRole("button", { name: "New collection" }).click();
    await page.getByPlaceholder("Collection name…").fill(name);
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(names.filter({ hasText: name })).toBeVisible();
  }
  const before = await names.allTextContents();
  await page.getByRole("button", { name: "Delete collection Second" }).click();
  await expect(names).toHaveCount(2);
  await page.getByRole("status").filter({ hasText: "Deleted collection" }).getByRole("button", { name: "Undo" }).click();
  await expect(names).toHaveText(before);
  // And it is saved that way.
  await page.reload();
  await expect(names).toHaveText(before);
  await page.getByRole("button", { name: /^All saved/ }).click();
  await expect(page.getByRole("link", { name: new RegExp(FILM.title) }).first()).toBeVisible();
  expect(world.errors).toEqual([]);
});

test.describe("old look", () => {
  test.use({ saved: OLD_LOOK });
  test("Library, Settings and what opens over a picture wear the new look, and the old look has none of it", async ({ page, world }) => {
    const type = (s: string) => page.locator(s).first().evaluate((e) => getComputedStyle(e).fontFamily);
    await page.goto("/#/library");
    await expect(page.locator("main .page-title, main h1").first()).toBeVisible();
    expect(await type("main .btn, main button")).not.toMatch(/Host Grotesk/);
    await expect(page.locator("html.new-look")).toHaveCount(0);

    await page.addInitScript(() => localStorage.setItem("abx.newLook.v1", "1"));
    await page.reload();
    await expect(page.locator("html.new-look")).toHaveCount(1);
    expect(await type("main .btn, main button")).toMatch(/Host Grotesk/);
    await page.getByRole("link", { name: "Settings" }).click();
    await expect(page.locator("html.over-picture")).toHaveCount(0);

    await page.goto(title(0));
    await expect(page.locator("html.over-picture")).toHaveCount(1);
    await page.keyboard.press("Control+k");
    const palette = page.locator(".palette");
    await expect(palette).toBeVisible();
    await expect(palette.locator("input")).toBeFocused();
    expect(await type(".palette")).toMatch(/Host Grotesk/);
    await page.keyboard.press("Escape");
    await expect(palette).toHaveCount(0);

    // An address no page answers to stands outside the app, and still wears the look.
    await page.goto("/#/no/such/page");
    await expect(page.getByRole("button", { name: "Back to Home" })).toBeVisible();
    await expect(page.locator("html.new-look:not(.over-picture)")).toHaveCount(1);
    expect(world.errors.filter((e) => !/404/.test(String(e)))).toEqual([]);
  });
});
