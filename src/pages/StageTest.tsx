import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Navigate } from "react-router-dom";
import { Art } from "../components/Art";
import { kindLabel } from "../components/Card";
import { TitleArt } from "../components/TitleArt";
import { loadHotAnime } from "../lib/anilist";
import { fmtRuntime } from "../lib/format";
import { useAllProgress } from "../lib/progress";
import { loadHotTmdb } from "../lib/tmdb";
import type { Media } from "../lib/types";
import { useAsync } from "../lib/useAsync";
import { useFeatured } from "../lib/useLogos";
import { useWatchlist } from "../lib/watchlist";
import { newLook } from "../stage/look";
import { placeWords, prepareForStage, showOnStage, theStage, useStagePage } from "../stage/StageHost";

const GROUPS = ["Yours", "Films", "Series", "Anime", "Covers only"] as const;
type Group = (typeof GROUPS)[number];
const NONE: Media[] = [];

/** Frames drawn in the last second, and how the picture is being drawn. */
function useReadout() {
  const [text, setText] = useState("");
  useEffect(() => {
    let frames = 0;
    let raf = requestAnimationFrame(function count() {
      frames++;
      raf = requestAnimationFrame(count);
    });
    const timer = setInterval(() => {
      const s = theStage();
      setText(`${frames} frames a second · ${s?.mode === "gl" ? "graphics card" : "still pictures"} · ${s?.moving ? "drawing" : "resting"}`);
      frames = 0;
    }, 1000);
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(timer);
    };
  }, []);
  return text;
}

/**
 * A bare page for judging the big picture with real titles, before any screen is built on it. Reached
 * from Settings while the new look is switched on; the new Home replaces it.
 */
export function StageTest() {
  return newLook() ? <PictureTest /> : <Navigate to="/" replace />;
}

function PictureTest() {
  useStagePage();
  const progress = useAllProgress();
  const saved = useWatchlist();
  const films = useAsync(() => loadHotTmdb("movie"), []);
  const series = useAsync(() => loadHotTmdb("tv"), []);
  const anime = useAsync(() => loadHotAnime(), []);
  const [group, setGroup] = useState<Group>("Yours");
  const [at, setAt] = useState(0);
  const row = useRef<HTMLDivElement>(null);
  const copy = useRef<HTMLDivElement>(null);
  const readout = useReadout();

  const lists = useMemo<Record<Group, Media[]>>(() => {
    const mine = [...progress.map((p) => p.media), ...saved.map((w) => w.media)];
    const yours = mine.filter((m, i) => mine.findIndex((x) => x.key === m.key) === i);
    const lane = (x: { data?: { media: Media }[] }) => x.data?.map((e) => e.media) ?? NONE;
    const all = [...yours, ...lane(films), ...lane(series), ...lane(anime)];
    return {
      Yours: yours,
      Films: lane(films),
      Series: lane(series),
      Anime: [...yours.filter((m) => m.kind === "anime"), ...lane(anime)].filter((m, i, l) => l.findIndex((x) => x.key === m.key) === i),
      "Covers only": all.filter((m) => m.poster).slice(0, 24).map((m) => ({ ...m, key: `${m.key}#cover`, backdrop: undefined })),
    };
  }, [progress, saved, films, series, anime]);
  const shown = lists[group];
  const m = shown[Math.min(at, shown.length - 1)];
  const [featured] = useFeatured(useMemo(() => (m && !m.key.includes("#") ? [m] : NONE), [m]));

  const go = useCallback((next: number, card?: HTMLElement | null) => {
    const target = shown[next];
    if (!target) return;
    const el = card ?? row.current?.querySelectorAll<HTMLElement>("button")[next];
    const r = el?.getBoundingClientRect();
    showOnStage(target, {
      from: r ? [(r.left + r.width / 2) / window.innerWidth, (r.top + r.height / 2) / window.innerHeight] : undefined,
      way: next > at ? 1 : next < at ? -1 : 0,
    });
    setAt(next);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
    for (const near of [shown[next + 1], shown[next - 1]]) if (near) prepareForStage(near);
  }, [shown, at]);

  const first = shown[0];
  useEffect(() => {
    setAt(0);
    if (first) showOnStage(first);
  }, [group, first?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = copy.current;
    if (!el) return;
    const place = () => {
      const r = el.getBoundingClientRect();
      placeWords(r.top, r.right);
    };
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [m?.key]);

  return (
    <div className="stage-test">
      <div className="st-bar">
        <h1>Picture test</h1>
        <div className="st-groups" role="group" aria-label="Titles">
          {GROUPS.map((g) => (
            <button key={g} type="button" aria-pressed={g === group} onClick={() => setGroup(g)}>{g} {lists[g].length}</button>
          ))}
        </div>
        <button type="button" onClick={() => theStage()?.forceReset()}>Reset the graphics card</button>
        <span className="st-readout">{readout}</span>
      </div>
      {m ? (
        <div className="st-copy" ref={copy}>
          <TitleArt media={featured ?? m} />
          <p className="st-facts">{[m.year, featured?.runtime && fmtRuntime(featured.runtime), kindLabel(m.kind, m.format), m.genres[0], m.rating && `${m.rating.toFixed(1)} of 10`].filter(Boolean).join("   ")}</p>
          <p className="st-plot">{m.overview}</p>
        </div>
      ) : (
        <p className="st-copy">Nothing to show here yet.</p>
      )}
      <div
        className="st-row"
        ref={row}
        onKeyDown={(e) => {
          const by = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
          if (!by) return;
          e.preventDefault();
          go(at + by);
        }}
      >
        {shown.map((x, i) => (
          <button key={x.key} type="button" aria-label={x.title} aria-current={i === at} onClick={(e) => go(i, e.currentTarget)}>
            <Art media={x} variant="backdrop" size="sm" />
            <span>{x.title}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
