import { type CSSProperties, useEffect, useState } from "react";
import type { Listed } from "../people";
import { photoDim } from "../photo";

/** With nothing to show by then, their name comes first and the photo follows. */
const NAME_FIRST_MS = 350;
const DIM_WAIT_MS = 250;
/** Narrower than this and it would be a blur across the side: it is shown near its own size. */
const LARGE = 320;

interface Seen {
  p: Listed;
  photo?: string;
  dim: number;
  small: boolean;
}
const keyOf = (s: Seen) => `${s.p.name}|${s.p.role}|${s.photo ?? ""}`;
const wait = <T,>(ms: number, then: T) => new Promise<T>((r) => setTimeout(() => r(then), ms));

/** The side of Details: whoever is pointed at, over the title's picture. Their name is in the list too, so this is only to see. */
export function PersonSide({ who }: { who: Listed | null }) {
  const [{ now, was }, turn] = useState<{ now: Seen | null; was: Seen | null }>({ now: null, was: null });
  useEffect(() => {
    let over = false;
    const show = (to: Seen | null) => {
      if (!over) turn((x) => ((x.now && keyOf(x.now)) === (to && keyOf(to)) ? x : { now: to, was: x.now }));
    };
    const url = who?.photo;
    if (!who || !url) return show(who && { p: who, dim: 1, small: false });
    const named = setTimeout(() => show({ p: who, dim: 1, small: false }), NAME_FIRST_MS);
    const image = new Image();
    image.src = url;
    image.decode().then(
      async () => {
        const dim = await Promise.race([photoDim(who.face ?? url), wait(DIM_WAIT_MS, 0.85)]);
        clearTimeout(named);
        show({ p: who, photo: url, dim, small: image.naturalWidth < LARGE });
      },
      () => {}, // the name is enough
    );
    return () => {
      over = true;
      clearTimeout(named);
    };
  }, [who]);
  // A full photo comes in over the one before it. Anything less would let that one show through.
  const covers = Boolean(now?.photo && !now.small);
  return (
    <aside className="nd-side" aria-hidden>
      {was && <Figure key={keyOf(was)} s={was} as={covers ? "under" : "out"} />}
      {now && <Figure key={keyOf(now)} s={now} as="in" />}
    </aside>
  );
}

function Figure({ s: { p, photo, dim, small }, as }: { s: Seen; as: string }) {
  return (
    <figure className={`${as} ${photo ? (small ? "small" : "") : "bare"}`} style={{ "--dim": dim } as CSSProperties}>
      {photo && <img src={photo} alt="" />}
      <figcaption>
        {p.voice?.face && <img src={p.voice.face} alt="" />}
        <b>{p.name}</b>
        <span>{p.role}</span>
      </figcaption>
    </figure>
  );
}
