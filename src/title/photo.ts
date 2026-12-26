import { sized } from "../components/Art";
import { draw2d, fetchPicture } from "../stage/open";

/** AniList sends this grey stand-in for people it has no photo of. */
const STAND_IN = /anilistcdn\/(?:character|staff)\/\w+\/default\./;
const ANILIST = /^(https:\/\/s\d+\.anilist\.co\/file\/anilistcdn\/(?:character|staff)\/)medium(\/.+)$/;

/** The photo, when there really is one. */
export const realPhoto = (url: string | undefined) => (url && !STAND_IN.test(url) ? url : undefined);

/** The same photo, large enough to fill the side of a page. AniList has none wider than 230 pixels. */
export const largePhoto = (url: string | undefined) => realPhoto(sized(url, "w500")?.replace(ANILIST, "$1large$2"));

/** About as bright as the pages photos sit on (0 to 255). */
const CALM = 92;
/** Dimmer than this and a face looks switched off. */
const DIMMEST = 0.68;
const W = 40;
const H = 20;

/** How much of its brightness a photo keeps, so that a white press wall doesn't glare. `d` is the RGBA of a small copy. */
export function dimOf(d: Uint8ClampedArray): number {
  let light = 0;
  for (let i = 0; i < d.length; i += 4) light += 0.21 * d[i] + 0.72 * d[i + 1] + 0.07 * d[i + 2];
  return Math.max(DIMMEST, Math.min(1, CALM / (light / (d.length / 4) || 1)));
}

const known = new Map<string, Promise<number>>();

/**
 * `dimOf` for a photo at this address; the small one will do. It is read apart from the <img> that
 * shows it: an <img> asked to be readable shows nothing at all when the browser holds an older copy.
 * A photo that can't be read keeps all its brightness.
 */
export function photoDim(url: string): Promise<number> {
  const had = known.get(url);
  if (had) return had;
  const reading = (async () => {
    const image = await createImageBitmap(await fetchPicture(url), { resizeWidth: W, resizeHeight: H, resizeQuality: "medium" });
    const { ctx } = draw2d(W, H);
    ctx.drawImage(image, 0, 0);
    image.close();
    return dimOf(ctx.getImageData(0, 0, W, H).data);
  })().catch(() => {
    known.delete(url);
    return 1;
  });
  known.set(url, reading);
  return reading;
}
