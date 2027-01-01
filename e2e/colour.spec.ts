import type { Page } from "@playwright/test";
import { faint, NAVY, ORANGE, stage, type Rgb } from "./picture";
import { desktopShell, type Seed } from "./shell";
import { test, expect, FILM, FILMS, RETURNING_GUEST, SHOW, keyOf } from "./world";

/** Library, Settings and what opens over any page, in the colours of the title someone was last on. */

const media = (i: number) => ({ key: keyOf(FILMS[i]), kind: "movie", title: FILMS[i].title, year: 2019 + i, genres: ["Drama"], rating: 7.6, overview: "A film." });
const day = 86_400_000;
const saved = {
  ...RETURNING_GUEST,
  "abx.newLook.v1": 1,
  "abx.settings.v1": { ...RETURNING_GUEST["abx.settings.v1"], theme: "noir", downloadsPath: "C:\\Films", libraryPaths: ["D:\\Media"], addonUrls: ["https://addon.test/manifest.json"] },
  "abx.watchlist.v1": [0, 1, 2, 3].map((i) => ({ media: media(i), addedAt: 100 - i })),
  "abx.progress.v1": {
    [keyOf(FILMS[1])]: { media: media(1), position: 600, duration: 6000, updatedAt: Date.now() - day, schemaVersion: 2, episodes: { main: { position: 600, duration: 6000, updatedAt: Date.now() - day } } },
    [keyOf(FILMS[2])]: { media: media(2), position: 6000, duration: 6000, updatedAt: Date.now() - 2 * day, finished: true, schemaVersion: 2, episodes: { main: { position: 6000, duration: 6000, updatedAt: Date.now() - 2 * day, completed: true } } },
  },
  "abx.collections.v1": [{ id: "c1", name: "Rainy days", keys: [keyOf(FILM)], items: [media(0)], createdAt: 1, updatedAt: 1 }],
};
test.use({ saved });
test.describe.configure({ mode: "parallel" });

const file = (i: number) => ({ mediaKey: keyOf(FILMS[i]), canonicalKey: keyOf(FILMS[i]), title: FILMS[i].title, mediaKind: "movie", isFilm: true, year: 2019, quality: 1080, providerId: "p", providerName: "Test Addon" });
const job = (i: number, status: string, more = {}) => ({ ...file(i), id: `j${i}`, root: "C:\\Films", url: "", kind: "hls", status, bytesDownloaded: 4e8, totalBytes: 1e9, speedBps: 2e6, percent: 40, createdAt: 1, updatedAt: 1, ...more });
const episode = (n: number) => ({ ...file(0), mediaKey: `tmdb:tv:${SHOW.id}`, canonicalKey: `tmdb:tv:${SHOW.id}`, title: SHOW.name, mediaKind: "tv", isFilm: false, season: 1, episode: n, episodeTitle: `Lamp ${n}` });
const disk: Seed = {
  jobs: [job(0, "downloading"), job(1, "paused"), job(3, "failed", { error: "The server stopped answering." }), job(4, "queued")],
  items: [
    { ...file(2), id: "i2", filePath: "C:\\Films\\north.mp4", fileSize: 2e9, subtitlePaths: [], downloadedAt: 1 },
    ...[1, 2].map((n) => ({ ...episode(n), id: `e${n}`, filePath: `C:\\Films\\lamp${n}.mp4`, fileSize: 5e8, subtitlePaths: [], downloadedAt: n })),
  ],
  files: [{ path: "D:\\Media\\Dune.1984.mkv", name: "Dune.1984.mkv", size: 4e9 }],
  update: { rid: 1, currentVersion: "0.0.0", version: "9.9.9", body: "Quicker to start.\n\n**Better**\n- One\n- Two\n- Three\n- Four", rawJson: {} },
};

const root = (page: Page) => page.locator("html");
async function visit(page: Page, colour: Rgb, how: string) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript((h) => localStorage.getItem("abx.colour.v1") ?? localStorage.setItem("abx.colour.v1", h), how);
  await stage(page, colour);
  await page.goto(`/#/title/${encodeURIComponent(keyOf(FILM))}`);
  await expect(root(page)).toHaveAttribute("data-stage-page", colour === ORANGE ? "light" : "dark");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("abx.worn.v1"))).not.toBeNull();
}
/** What can't be read there, once it has settled. */
async function unread(page: Page, where: string, scope: string, least: number) {
  await page.waitForTimeout(350);
  return (await faint(page, scope, least)).map((x) => `${where}: ${x}`);
}

for (const [name, colour, how] of [["a light page", ORANGE, "full"], ["a dark page", NAVY, "full"], ["Afterglow", ORANGE, "glow"], ["Tint", ORANGE, "tint"]] as const) {
  test(`every page without a picture can be read: ${name}`, async ({ page }) => {
    test.setTimeout(90_000);
    await desktopShell(page, disk);
    await visit(page, colour, how);
    const bad: string[] = [];

    for (const [tab, least] of [["list", 25], ["history", 15], ["offline", 25], ["downloads", 40]] as const) {
      await page.goto(`/#/library?tab=${tab}`);
      await expect(page.getByLabel("Library sections").getByRole("tab", { selected: true })).toBeVisible();
      bad.push(...(await unread(page, `Library, ${tab}`, ".app", least)));
    }
    await page.goto("/#/settings");
    const sections = page.getByLabel("Settings sections").getByRole("button");
    await expect(sections).toHaveCount(11);
    // They are one long page.
    bad.push(...(await unread(page, "Settings", ".app", 250)));
    await page.getByPlaceholder("Find a setting").fill("colour");
    bad.push(...(await unread(page, "Settings, searching", ".app", 15)));
    await page.goto("/#/nowhere");
    bad.push(...(await unread(page, "No such page", ".app", 5)));
    expect([...new Set(bad)]).toEqual([]);
  });

  test(`everything that opens over a page can be read: ${name}`, async ({ page }) => {
    test.setTimeout(90_000);
    await desktopShell(page, disk);
    await visit(page, colour, how);
    const bad: string[] = [];

    // It looks for a new version a little after it opens.
    await expect(page.locator(".update-toast")).toBeVisible({ timeout: 15_000 });
    // Over a picture first, then over a page without one.
    for (const at of ["the title page", "Library"]) {
      if (at === "Library") await page.goto("/#/library?tab=list");
      bad.push(...(await unread(page, `The new version, ${at}`, ".update-toast", 8)));
      await page.getByRole("button", { name: "Downloads queue" }).click();
      bad.push(...(await unread(page, `Downloads list, ${at}`, ".dl-queue-pop", 10)));
      await page.keyboard.press("Escape");
      await expect(page.locator(".dl-queue-pop")).toHaveCount(0);
      await page.keyboard.press("Control+k");
      bad.push(...(await unread(page, `Search window, ${at}`, ".palette", 10)));
      await page.locator(".palette input").fill("paper");
      await expect(page.locator(".palette").getByText(FILMS[1].title).first()).toBeVisible();
      bad.push(...(await unread(page, `Search window with an answer, ${at}`, ".palette", 5)));
      await page.keyboard.press("Escape");
      if (await page.locator(".palette").count()) await page.keyboard.press("Escape");
      await expect(page.locator(".palette")).toHaveCount(0);
    }

    const card = page.getByRole("article").filter({ hasText: FILMS[1].title }).first();
    await card.getByRole("link").first().focus();
    await page.keyboard.press("i");
    bad.push(...(await unread(page, "Quick view", ".qd-drawer", 10)));
    await page.getByRole("dialog").getByRole("button", { name: "Remove from My List" }).click({ timeout: 8000 });
    bad.push(...(await unread(page, "Message", ".toast", 2)));
    await page.keyboard.press("Escape");

    await page.goto(`/#/title/${encodeURIComponent(keyOf(FILM))}`);
    await page.locator(".nt-who").getByRole("button", { name: "Mara Finch" }).click();
    await page.locator(".nd [data-p]", { hasText: "Mara Finch" }).click();
    await expect(page.locator(".pm-close")).toBeVisible();
    bad.push(...(await unread(page, "Someone's card", ".person-modal", 4)));
    await page.goto(`/#/title/${encodeURIComponent(`tmdb:tv:${SHOW.id}`)}`);
    await page.getByRole("button", { name: /^Season downloads/ }).click();
    bad.push(...(await unread(page, "Season downloads", ".nt-sheet", 8)));
    expect([...new Set(bad)]).toEqual([]);
  });

  test.describe("signed in", () => {
    const user = { id: "u1", email: "someone@example.test", name: "Sam", avatarHue: 200, createdAt: "2025-01-01T00:00:00Z" };
    test.use({ saved: { ...saved, "abx.auth.v1": { user, accessToken: "t", refreshToken: "r", tmdbProxy: false, online: true, owner: "u1" }, "abx.outbox.v1": { "/watchlist/x": { method: "DELETE", at: 1, by: "u1" } } } });
    test(`every question and menu can be read: ${name}`, async ({ page }) => {
      test.setTimeout(90_000);
      await desktopShell(page, { ...disk, update: undefined, jobs: [job(0, "awaitingQuality", { preferredQuality: 2160, requestedQuality: 2160, availableQuality: 1080 })] });
      await visit(page, colour, how);
      const bad: string[] = [];

      await expect(page.locator(".dl-modal")).toBeVisible();
      bad.push(...(await unread(page, "Another quality", ".dl-modal", 8)));
      await page.keyboard.press("Escape");
      await expect(page.locator(".dl-modal")).toHaveCount(0);

      for (const at of ["the title page", "Library"]) {
        if (at === "Library") await page.goto("/#/library?tab=offline");
        await page.getByRole("button", { name: "Account", exact: true }).click();
        bad.push(...(await unread(page, `Account menu, ${at}`, ".menu", 4)));
        await page.locator(".menu").getByText("Sign out").click();
        await expect(page.locator(".dl-modal")).toBeVisible({ timeout: 15_000 });
        bad.push(...(await unread(page, `Signing out, ${at}`, ".dl-modal", 5)));
        await page.keyboard.press("Escape");
        await expect(page.locator(".dl-modal")).toHaveCount(0);
      }
      await page.locator(".lc-hit", { hasText: "Dune" }).click();
      await page.getByRole("button", { name: /^(What is this|Wrong title)/ }).click();
      bad.push(...(await unread(page, "Which title is this file", ".dl-modal", 3)));
      await page.keyboard.press("Escape");

      await page.goto("/#/library?tab=list");
      await page.getByRole("article").first().hover();
      await expect(page.locator(".hover-preview")).toBeVisible();
      bad.push(...(await unread(page, "Preview", ".hover-preview", 5)));

      await page.goto(`/#/title/${encodeURIComponent(`tmdb:tv:${SHOW.id}`)}`);
      await page.getByRole("button", { name: /^Season/ }).first().click();
      bad.push(...(await unread(page, "Seasons", ".nt-list", 4)));
      expect([...new Set(bad)]).toEqual([]);
    });
  });
}

test.describe("signed out", () => {
  test.use({ saved: { ...saved, "abx.auth.v1": { user: null, guest: false, tmdbProxy: false } } });
  test("signing in can be read, whatever was open last", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("abx.worn.v1", JSON.stringify({ day: true, page: "rgb(246 146 50)", ink: "rgb(30 14 4)", accent: "rgb(30 14 4)", shade: "hsl(30 60% 7%)", light: "oklch(0.86 0.11 60)", glow: "" })));
    await page.goto("/");
    await expect(page.locator(".auth-card")).toBeVisible();
    await expect(root(page)).toHaveAttribute("data-colour", "tint");
    expect(await unread(page, "Sign in", ".app", 8)).toEqual([]);
  });
});

const ground = (page: Page) => page.evaluate(() => getComputedStyle(document.body).getPropertyValue("--bg").trim());

test("the colours change when a title is opened, not when one is pointed at, and are there after a restart", async ({ page, world }) => {
  await visit(page, ORANGE, "full");
  await page.goto("/#/library?tab=list");
  await expect(root(page)).toHaveAttribute("data-mode", "light");
  const orange = await ground(page);

  // Home shows other pictures. Library stays with the title that was opened.
  await page.route("https://image.tmdb.org/**", (route) => route.abort());
  await page.goto("/#/");
  await expect(page.locator(".nh-info")).toBeVisible();
  for (const k of ["ArrowDown", "ArrowRight", "ArrowRight"]) await page.keyboard.press(k);
  await page.waitForTimeout(600);
  await page.goto("/#/library?tab=list");
  await expect(page.getByLabel("Library sections")).toBeVisible();
  expect(await ground(page)).toBe(orange);

  // From the first thing drawn, before any picture has been asked for.
  await page.reload();
  await expect(page.getByLabel("Library sections")).toBeVisible();
  expect(await ground(page)).toBe(orange);
  expect(world.errors).toEqual([]);
});

test("How much colour is chosen with the arrow keys, at once and for good, and the old look keeps its theme", async ({ page, world }) => {
  await visit(page, ORANGE, "full");
  await page.goto("/#/settings#appearance");
  const choice = page.getByRole("radiogroup", { name: "How much colour" });
  await expect(choice.getByRole("radio", { name: /^Full colour/ })).toBeChecked();
  await expect(page.locator(".theme-card")).toHaveCount(0);
  await choice.getByRole("radio", { checked: true }).focus();
  await page.keyboard.press("ArrowLeft");
  await expect(choice.getByRole("radio", { name: /^Afterglow/ })).toBeChecked();
  await expect(choice.getByRole("radio", { name: /^Afterglow/ })).toBeFocused();
  await expect(root(page)).toHaveAttribute("data-colour", "glow");
  await expect(root(page)).toHaveAttribute("data-mode", "dark");
  await page.reload();
  await expect(root(page)).toHaveAttribute("data-colour", "glow");

  await page.evaluate(() => localStorage.setItem("abx.newLook.v1", "0"));
  await page.reload();
  await expect(root(page)).toHaveAttribute("data-theme", "noir");
  await expect(root(page)).not.toHaveAttribute("data-colour", /./);
  await expect(page.locator(".theme-card.on")).toHaveCount(1);
  expect(world.errors).toEqual([]);
});
