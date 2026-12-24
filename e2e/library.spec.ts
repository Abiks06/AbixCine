import { test, expect, FILM, FILMS, keyOf } from "./world";

const title = (i: number) => `/#/title/${encodeURIComponent(keyOf(FILMS[i]))}`;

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

test("a deleted collection comes back in its place", async ({ page, world }) => {
  await page.goto(title(0));
  await page.getByRole("button", { name: "My List", exact: true }).click();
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
