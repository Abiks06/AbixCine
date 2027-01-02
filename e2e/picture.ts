import { deflateSync, crc32 } from "node:zlib";
import type { Page } from "@playwright/test";
import { FILM, FILMS } from "./world";

/** A film with a picture of one colour, and whether what is written on the colours it gives can be read. */

export type Rgb = [number, number, number];
export const ORANGE: Rgb = [246, 146, 50];
export const NAVY: Rgb = [24, 42, 96];
const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };

/** A picture of one colour. */
export function png(w: number, h: number, colour: Rgb) {
  const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: w }, () => Buffer.from(colour))]);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const size = Buffer.alloc(13);
  size.writeUInt32BE(w, 0);
  size.writeUInt32BE(h, 4);
  size.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", size), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}

const CAST = ["Mara Finch", "Tomas Reyes", "Ilse Brandt", "Noor Haddad", "Pavel Orlov", "June Achebe", "Rafael Lima", "Bartholomew Featherstonehaugh"].map((name, i) => ({ id: 900 + i, name, character: `Part ${i + 1}`, order: i, profile_path: i === 1 ? null : `/face${i}.png` }));
const CREW = ["Ada Stone", "Bo Reed"].map((name, i) => ({ id: 950 + i, name, job: ["Director", "Screenplay"][i], department: ["Directing", "Writing"][i], profile_path: `/crew${i}.png` }));

/** The film with people in it, a picture of this colour, and someone's card with another film on it. */
export async function stage(page: Page, colour: Rgb = ORANGE) {
  await page.route(`https://api.themoviedb.org/3/movie/${FILM.id}?**`, async (route) => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ headers });
    const body = { id: FILM.id, title: FILM.title, original_title: FILM.title, overview: "A harbour town keeps one secret too many, and one night the tide brings it in.", tagline: "Still water.", release_date: FILM.release_date, vote_average: 7.6, vote_count: 1200, runtime: 0, status: "Released", budget: 1e7, revenue: 5e7, homepage: "https://example.com", imdb_id: "tt0010100", external_ids: { imdb_id: "tt0010100" }, genres: [{ id: 18, name: "Drama" }], original_language: "en", poster_path: null, backdrop_path: "/wide.png", release_dates: { results: [] }, credits: { cast: CAST, crew: CREW }, recommendations: { results: [] }, similar: { results: [] }, images: { logos: [] }, videos: { results: [] } };
    return route.fulfill({ headers, json: body });
  });
  await page.route("https://api.themoviedb.org/3/person/**", (route) =>
    route.request().method() === "OPTIONS"
      ? route.fulfill({ headers })
      : route.fulfill({ headers, json: { id: 900, name: "Mara Finch", biography: "A short life.", known_for_department: "Acting", profile_path: null, external_ids: {}, images: { profiles: [] }, combined_credits: { cast: [{ ...FILMS[1], media_type: "movie", character: "Nel", overview: "", vote_average: 7, vote_count: 900, popularity: 9, genre_ids: [18], poster_path: "/tall.png", backdrop_path: null }], crew: [] } } }),
  );
  await page.route("https://image.tmdb.org/**", (route) => {
    const wide = route.request().url().includes("wide");
    return route.fulfill({ headers, contentType: "image/png", body: wide ? png(320, 180, colour) : png(route.request().url().includes("w500") ? 500 : 60, 90, [120, 90, 80]) });
  });
}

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

/** Lists full of films with pictures, as the real ones are. */
export async function fill(page: Page) {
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

/**
 * Every text and icon inside `scope` against what it is painted on, as drawn: words need 4.5 to 1,
 * icons on their own 3 to 1. Resolves to those that fall short, or to a complaint when it finds fewer
 * than `least` texts. What is written over a picture isn't measured: the picture could be anything.
 */
export const faint = (page: Page, scope: string, least: number) =>
  page.evaluate(
    async ({ scope, least }) => {
      // Something still fading in is faint for a moment, whatever its colours.
      const fades = document.getAnimations().filter((a) => a.playState === "running" && a.effect?.getComputedTiming().endTime !== Infinity);
      await Promise.race([Promise.allSettled(fades.map((a) => a.finished)), new Promise((r) => setTimeout(r, 2000))]);
      const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
      const paint = (layers: [colour: string, opacity: number][]) => {
        ctx.clearRect(0, 0, 1, 1);
        for (const [c, o] of layers) {
          ctx.globalAlpha = o;
          ctx.fillStyle = c;
          ctx.fillRect(0, 0, 1, 1);
        }
        return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
      };
      const light = (rgb: number[]) => {
        const [r, g, b] = rgb.map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      // Afterglow's light is a picture, here of one colour.
      let room: string | undefined;
      const { colour } = document.documentElement.dataset;
      if (colour === "glow") {
        const img = Object.assign(new Image(), { src: getComputedStyle(document.documentElement).getPropertyValue("--stage-glow").slice(5, -2) });
        await img.decode();
        ctx.drawImage(img, 0, 0, 1, 1);
        room = `rgb(${[...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).join(" ")})`;
      }
      const under = (el: Element) => {
        const out: [string, number][] = [];
        for (let e: Element | null = el; e; e = e.parentElement) {
          const css = getComputedStyle(e);
          // The highlight that slides to the chosen one is its row's, behind it.
          const row = e.matches(".on") && e.closest("[data-ind]");
          if (row) out.unshift([getComputedStyle(row, "::before").backgroundColor, 1]);
          const thumb = e.matches(":is(.seg, .sd) > .on") && e.parentElement!.querySelector(".seg-thumb, .th2");
          if (thumb) out.unshift([getComputedStyle(thumb).backgroundColor, 1]);
          if (css.backgroundColor !== "rgba(0, 0, 0, 0)") out.unshift([css.backgroundColor, 1]);
          if (room && e.matches(".app, .nd-sheet")) out.unshift([room, 1]);
        }
        return out;
      };
      const seen = (el: Element) => {
        let o = 1;
        for (let e: Element | null = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity);
        return o;
      };
      const out = new Set<string>();
      let count = 0;
      const check = (el: Element, colour: string, words: string, need: number) => {
        if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || el.closest(":disabled, .disabled, .nd-face, .art-wrap, .art, .qd-frame, .hp-media, .sub-preview-stage, .how-app")) return;
        const layers = under(el);
        const [x, y] = [light(paint(layers)), light(paint([...layers, [colour, seen(el)]]))].sort((p, q) => q - p);
        const ratio = (x + 0.05) / (y + 0.05);
        if (ratio < need) out.add(`${words.slice(0, 40)} (${el.closest("[class]")?.className}): ${ratio.toFixed(2)}`);
      };
      for (const root of document.querySelectorAll(scope)) {
        const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (walk.nextNode()) {
          const el = walk.currentNode.parentElement!;
          const words = walk.currentNode.textContent!.trim();
          if (!words || el.matches("option, script, style")) continue;
          count++;
          check(el, getComputedStyle(el).color, words, 4.5);
        }
        for (const el of root.querySelectorAll<HTMLInputElement>("input:not([type=checkbox], [type=range], [type=radio]), textarea, select")) {
          check(el, getComputedStyle(el).color, `the field ${el.placeholder || el.ariaLabel}`, 4.5);
          if (el.placeholder && !el.value) check(el, getComputedStyle(el, "::placeholder").color, `the hint ${el.placeholder}`, 4.5);
        }
        for (const el of root.querySelectorAll("svg")) check(el, getComputedStyle(el).color, `the icon of ${el.closest("button, a, label")?.getAttribute("aria-label") ?? el.parentElement?.textContent}`, 3);
      }
      if (count < least) out.add(`only ${count} texts found in ${scope}`);
      return [...out];
    },
    { scope, least },
  );
