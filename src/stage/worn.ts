import type { PictureColours } from "./colours";
import { GLOW_H, GLOW_W } from "./glow";

/**
 * The colours of the title someone was last on. Library, Settings and what opens there have no picture
 * of their own: they wear these. They change when a title is opened, not when one is pointed at, and
 * are kept on this PC, so the app opens in them.
 */
const KEY = "abx.worn.v1";
/** A film played straight from Library never had its picture up. It is read once the film has got going. */
const READ_MS = 4000;

interface Worn {
  day: boolean;
  page: string;
  ink: string;
  accent: string;
  shade: string;
  light: string;
  /** Its light, as a small picture (glow.ts). Empty when it couldn't be drawn. */
  glow: string;
}

const COLOUR = /^(rgb|hsl|oklch)\([\d.%\s-]{1,40}\)$/;
const GLOW = /^data:image\/(jpeg|png);base64,[\w+/=]{1,20000}$/;

function read(): Worn | null {
  try {
    const w = JSON.parse(localStorage.getItem(KEY) ?? "null") as Worn | null;
    if (!w || typeof w.day !== "boolean") return null;
    if (![w.page, w.ink, w.accent, w.shade, w.light].every((c) => typeof c === "string" && COLOUR.test(c))) return null;
    return { ...w, glow: typeof w.glow === "string" && GLOW.test(w.glow) ? w.glow : "" };
  } catch {
    return null;
  }
}

let worn = read();
let up: { key: string; colours: PictureColours; standIn: boolean } | null = null;
let opened: string | null = null;

/** Drawn large enough that the window can stretch it without showing its cells. */
function drawGlow(cells: Uint8ClampedArray): string {
  try {
    const small = Object.assign(document.createElement("canvas"), { width: GLOW_W, height: GLOW_H });
    const large = Object.assign(document.createElement("canvas"), { width: GLOW_W * 8, height: GLOW_H * 8 });
    const ctx = large.getContext("2d")!;
    small.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(cells), GLOW_W, GLOW_H), 0, 0);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(small, 0, 0, large.width, large.height);
    return large.toDataURL("image/jpeg", 0.92);
  } catch {
    return "";
  }
}

function wear({ shade, light, glow, full }: PictureColours) {
  worn = { ...full, shade, light, glow: drawGlow(glow) };
  try {
    localStorage.setItem(KEY, JSON.stringify(worn));
  } catch {
    /* they hold until the app closes */
  }
  const { classList } = document.documentElement;
  if (classList.contains("new-look") && !classList.contains("over-picture")) dress();
  else putGlow();
}

function settle() {
  // The very first picture will do until a title has been opened.
  if (up && (!worn || (up.key === opened && !up.standIn))) wear(up.colours);
}

/** This title's picture fills the window now. A `standIn` is drawn when there is none to be had: the last colours stay. */
export function pictureUp(key: string, colours: PictureColours, standIn = false) {
  up = { key, colours, standIn };
  settle();
}

/** Someone opened this title. */
export function titleOpened(key: string) {
  if (opened === key) return;
  opened = key;
  settle();
}

/** Someone plays this title, perhaps from a page that never showed its picture. */
export function titlePlayed(key: string) {
  titleOpened(key);
  if (up?.key === key) return;
  // Offline, or without a picture, the last colours stay.
  setTimeout(() => void readFor(key).catch(() => {}), READ_MS);
}

async function readFor(key: string) {
  const [{ lookupMedia }, { shotFor }, { open }, { sized }] = await Promise.all([import("../lib/dossier"), import("./art"), import("./open"), import("../components/Art")]);
  const m = lookupMedia(key);
  const [src] = m ? await shotFor(m).sources() : [];
  if (!src || opened !== key || up?.key === key) return;
  const picture = await open(sized(src, "w300") ?? src);
  picture.image.close();
  if (opened === key) wear(picture.colours);
}

const putGlow = () => document.documentElement.style.setProperty("--stage-glow", worn?.glow ? `url("${worn.glow}")` : "none");

/** Puts them on a page that has no picture. One that has takes its own (Stage.wear). */
export function dress() {
  const root = document.documentElement;
  if (worn) {
    for (const name of ["shade", "light", "page", "ink", "accent"] as const) root.style.setProperty(`--stage-${name}`, worn[name]);
    root.dataset.stagePage = worn.day ? "light" : "dark";
  }
  putGlow();
  root.dataset.mode = root.dataset.colour === "full" && root.dataset.stagePage === "light" ? "light" : "dark";
}
