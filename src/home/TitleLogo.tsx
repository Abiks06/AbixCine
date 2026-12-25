import { useEffect, useState } from "react";
import { sized } from "../components/Art";
import { fetchPicture } from "../stage/open";

const W = 40;
const H = 20;
const dark = new Map<string, Promise<boolean>>();

/** Whether a set of pixels is lettering too dark to read on a dark picture. Clear pixels don't count. */
export function isDarkInk(px: Uint8ClampedArray): boolean {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] < 120) continue;
    sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    n++;
  }
  return n > 0 && sum / n < 88;
}

function measure(src: string): Promise<boolean> {
  const known = dark.get(src);
  if (known) return known;
  const p = fetchPicture(src)
    .then((blob) => createImageBitmap(blob, { resizeWidth: W, resizeHeight: H }))
    .then((bitmap) => {
      const ctx = new OffscreenCanvas(W, H).getContext("2d", { willReadFrequently: true });
      ctx?.drawImage(bitmap, 0, 0);
      bitmap.close();
      return ctx ? isDarkInk(ctx.getImageData(0, 0, W, H).data) : false;
    })
    .catch(() => false);
  dark.set(src, p);
  if (dark.size > 400) dark.delete(dark.keys().next().value!);
  return p;
}

/** A title's own lettering. Dark lettering turns white, and it stays hidden until that is known. */
export function TitleLogo({ src, title, small, onFail, onShown }: { src: string; title: string; small?: boolean; onFail?: () => void; onShown?: () => void }) {
  const url = sized(src, small ? "w300" : "w500") ?? src;
  const [white, setWhite] = useState<boolean>();
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let live = true;
    void measure(sized(src, "w300") ?? src).then((d) => live && setWhite(d));
    return () => {
      live = false;
    };
  }, [src]);
  const ready = loaded && white !== undefined;
  useEffect(() => {
    if (ready) onShown?.();
  }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <img
      className={`${small ? "nh-mini" : "nh-logo"} ${ready ? "in" : ""} ${white ? "white" : ""}`}
      src={url}
      alt={small ? "" : title}
      decoding="async"
      draggable={false}
      onLoad={() => setLoaded(true)}
      onError={onFail}
    />
  );
}
