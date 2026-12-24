import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test as base, expect, type Page, type Route } from "@playwright/test";

/**
 * The outside world, canned: a small catalog, one Stremio addon with a playable stream, and nothing
 * else. A request to anywhere unexpected is refused and listed in `world.strays`.
 */

export interface Film {
  id: number;
  title: string;
  release_date: string;
}

export const FILMS: Film[] = [
  { id: 101, title: "The Quiet Harbor", release_date: "2019-05-10" },
  { id: 102, title: "Paper Lanterns", release_date: "2021-03-02" },
  { id: 103, title: "North of Winter", release_date: "2016-11-18" },
  { id: 104, title: "Glass Orchard", release_date: "2022-08-26" },
  { id: 105, title: "The Long Signal", release_date: "2018-02-09" },
  { id: 106, title: "Salt and Copper", release_date: "2020-10-01" },
];
export const FILM = FILMS[0];
export const keyOf = (f: Film) => `tmdb:movie:${f.id}`;

const raw = (f: Film) => ({
  ...f,
  media_type: "movie",
  original_title: f.title,
  overview: `${f.title} is a film that only exists in tests.`,
  vote_average: 7.6,
  vote_count: 1200,
  popularity: 50,
  genre_ids: [18],
  original_language: "en",
  origin_country: ["US"],
  poster_path: null,
  backdrop_path: null,
});

const detail = (f: Film) => ({
  ...raw(f),
  imdb_id: `tt00${f.id}00`,
  external_ids: { imdb_id: `tt00${f.id}00` },
  genres: [{ id: 18, name: "Drama" }],
  // No runtime: the test clip is 32 seconds, and the app refuses a stream far shorter than its film.
  runtime: 0,
  status: "Released",
  release_dates: { results: [] },
  credits: { cast: [], crew: [] },
  recommendations: { results: FILMS.filter((o) => o !== f).map(raw) },
  similar: { results: [] },
  images: { logos: [] },
  videos: { results: [] },
});

function tmdb(url: URL): unknown {
  const path = url.pathname.replace(/^\/3/, "");
  const movie = path.match(/^\/movie\/(\d+)$/);
  if (movie) {
    const f = FILMS.find((x) => x.id === Number(movie[1]));
    return f ? detail(f) : null;
  }
  if (path === "/search/multi") {
    const q = (url.searchParams.get("query") ?? "").toLowerCase();
    return { results: FILMS.filter((f) => f.title.toLowerCase().includes(q)).map(raw) };
  }
  if (path === "/configuration") return { images: {} };
  if (path.startsWith("/watch/providers")) return { results: [] };
  if (/\/(movie|all)\b/.test(path)) return { page: 1, total_pages: 1, results: FILMS.map(raw) };
  return { page: 1, total_pages: 1, results: [] };
}

const media = (name: string) => fileURLToPath(new URL(`./media/${name}`, import.meta.url));
const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({ status, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" }, json: body });

export interface World {
  /** Requests to places the tests know nothing about. */
  strays: string[];
  /** Uncaught errors and console errors. */
  errors: string[];
}

async function build(page: Page, world: World) {
  page.on("pageerror", (e) => world.errors.push(`uncaught: ${e.message}`));
  page.on("console", (m) => {
    // The browser's own line for a request that was refused or missing says nothing about the app.
    if (m.type() === "error" && !/Failed to load resource/.test(m.text())) world.errors.push(m.text());
  });
  await page.route(/^https?:\/\/(?!localhost:4173)/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === "OPTIONS") return json(route, {});
    switch (url.hostname) {
      case "api.themoviedb.org": {
        const body = tmdb(url);
        return body ? json(route, body) : json(route, { status_message: "Not found" }, 404);
      }
      case "graphql.anilist.co":
        return json(route, { data: { Page: { pageInfo: { hasNextPage: false }, media: [], airingSchedules: [] } } });
      case "addon.test":
        if (url.pathname === "/manifest.json")
          return json(route, { id: "test.addon", name: "Test Addon", version: "1.0.0", resources: ["stream"], types: ["movie"], idPrefixes: ["tt"] });
        if (url.pathname.startsWith("/stream/"))
          return json(route, { streams: [{ name: "Test 1080p", title: "Test stream 1080p", url: "https://media.test/master.m3u8", subtitles: [{ id: "en", lang: "eng", url: "https://media.test/en.vtt" }] }] });
        return json(route, {}, 404);
      // In the desktop app every stream goes through its own proxy, which carries the address in `u`.
      case "abxs.localhost":
      case "media.test": {
        const wrapped = url.searchParams.get("u");
        const path = wrapped ? new URL(Buffer.from(wrapped, "base64").toString()).pathname : url.pathname;
        const file = media(path.slice(1));
        if (!existsSync(file)) return json(route, {}, 404);
        return route.fulfill({
          path: file,
          headers: { "access-control-allow-origin": "*", "content-type": file.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : file.endsWith(".vtt") ? "text/vtt" : "video/mp4" },
        });
      }
      // Asked on every visit, and the app does without either.
      case "abixcine-api.onrender.com":
      case "api.theintrodb.org":
        return json(route, {}, 503);
      default:
        world.strays.push(`${req.method()} ${url.origin}${url.pathname}`);
        return route.abort("connectionrefused");
    }
  });
}

/** Someone who has used the app before, as a guest, with the test addon as their only server. */
export const RETURNING_GUEST = {
  "abx.auth.v1": { user: null, guest: true, tmdbProxy: false },
  "abx.settings.v1": { tmdbKey: "test", autoplayNext: false },
  "abx.stremio.v1": { addons: [{ id: "test.addon", name: "Test Addon", manifestUrl: "https://addon.test/manifest.json", resources: ["stream"], types: ["movie"], idPrefixes: ["tt"] }] },
};

export const test = base.extend<{ world: World; saved: Record<string, unknown> }>({
  /** What the app finds in its storage. Set it with `test.use({ saved: … })`. */
  saved: [RETURNING_GUEST, { option: true }],
  world: [
    async ({ page, saved }, use) => {
      const world: World = { strays: [], errors: [] };
      await build(page, world);
      await page.addInitScript((entries) => {
        // Only on the first load: a reload must find what the app itself saved.
        if (sessionStorage.getItem("e2e")) return;
        sessionStorage.setItem("e2e", "1");
        for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, JSON.stringify(v));
      }, saved);
      await use(world);
    },
    { auto: true },
  ],
});
export { expect };
