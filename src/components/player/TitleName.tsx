import { useLayoutEffect, useRef, useState } from "react";
import type { PlayerMedia } from "./shared";

/**
 * The title in the player's corner: in its own lettering once that picture is there, in words until
 * then and whenever it can't be had. A downloaded title brings its lettering along, so that one is
 * tried first: the address on the web is no use on a train.
 */
export function TitleName({ title, media }: { title: string; media?: PlayerMedia }) {
  const [shown, setShown] = useState<string>();
  const [bad, setBad] = useState<readonly string[]>([]);
  const img = useRef<HTMLImageElement>(null);
  const src = [media?.saved?.logo, media?.logo].find((u): u is string => !!u && !bad.includes(u));
  // One already in memory is there at once: no moment in words first.
  useLayoutEffect(() => {
    if (src && img.current?.complete && img.current.naturalWidth > 0) setShown(src);
  }, [src]);
  const ready = !!src && shown === src;
  return (
    <>
      {src && (
        <img
          key={src}
          ref={img}
          className="plogo"
          src={src}
          alt={title}
          style={ready ? undefined : { display: "none" }}
          onLoad={() => setShown(src)}
          onError={() => setBad((b) => [...b, src])}
        />
      )}
      {!ready && <div className="pt">{title}</div>}
    </>
  );
}
