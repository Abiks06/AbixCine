import type { Page } from "@playwright/test";
import { NAVY, ORANGE, png } from "./picture";
import { desktopShell } from "./shell";
import { detail, expect, FILM, keyOf, RETURNING_GUEST, test, wholeFile } from "./world";

/**
 * A downloaded film on a network that leads nowhere: Windows calls the PC online, the title's details
 * come out of the app's own store, and no picture on the web answers.
 */
test.use({ saved: { ...RETURNING_GUEST, "abx.settings.v1": { ...RETURNING_GUEST["abx.settings.v1"], downloadsPath: "C:\\Films" } } });

const headers = { "access-control-allow-origin": "*" };
const saved = (logo: boolean) => ({
  id: "dl-1",
  mediaKey: keyOf(FILM),
  canonicalKey: keyOf(FILM),
  title: FILM.title,
  mediaKind: "movie",
  isFilm: true,
  quality: 2160,
  container: "mp4",
  webReady: true,
  providerId: "vix",
  providerName: "Vix",
  filePath: "C:\\Films\\film.mp4",
  fileSize: 1000,
  subtitlePaths: [],
  posterPath: "C:\\Films\\art\\poster.png",
  backdropPath: "C:\\Films\\art\\wide.png",
  ...(logo ? { logoPath: "C:\\Films\\art\\logo.png" } : {}),
  downloadedAt: 1,
});

async function watch(page: Page, logo: boolean) {
  await desktopShell(page, { items: [saved(logo)] });
  await page.route("http://asset.localhost/**", (route) => {
    const url = route.request().url();
    if (url.includes("film.mp4")) return wholeFile(route);
    return route.fulfill({ headers, contentType: "image/png", body: url.includes("logo") ? png(300, 60, ORANGE) : png(320, 180, NAVY) });
  });
  await page.route(`https://api.themoviedb.org/3/movie/${FILM.id}?**`, (route) =>
    route.fulfill({ headers: { ...headers, "access-control-allow-headers": "*" }, json: { ...detail(FILM), backdrop_path: "/wide.png", poster_path: "/tall.png", images: { logos: [{ iso_639_1: "en", file_path: "/logo.png" }] } } }),
  );
  await page.route("https://image.tmdb.org/**", (route) => route.abort("internetdisconnected"));
  await page.goto(`/#/watch/${encodeURIComponent(keyOf(FILM))}`);
  await expect.poll(() => page.locator("video").first().evaluate((v: HTMLVideoElement) => v.currentTime).catch(() => 0), { timeout: 15_000 }).toBeGreaterThan(0.3);
  await page.mouse.move(500, 300);
  await page.mouse.move(520, 320);
  await expect(page.locator(".server-pill")).toContainText("Downloaded");
}

/** Pictures on the page that show as a broken one. */
const broken = (page: Page) =>
  page.locator(".player img").evaluateAll((all) => (all as HTMLImageElement[]).filter((i) => i.complete && !i.naturalWidth && i.getClientRects().length).map((i) => i.src));

test("a downloaded film shows its own lettering and picture when none on the web answers", async ({ page }) => {
  await watch(page, true);
  const name = page.locator(".ptitle img");
  await expect(name).toBeVisible();
  await expect(name).toHaveAttribute("src", /asset\.localhost.*logo\.png/);
  await expect(page.locator(".popen img").first()).toHaveAttribute("src", /asset\.localhost.*wide\.png/);
  expect(await broken(page)).toEqual([]);
});

test("a film downloaded before its lettering was saved shows its name in words", async ({ page }) => {
  await watch(page, false);
  await expect(page.locator(".ptitle")).toContainText(FILM.title);
  await expect(page.locator(".ptitle img")).toHaveCount(0);
  expect(await broken(page)).toEqual([]);
});
