import { lazy, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { CatalogActions, catalogReason } from "../components/CatalogNeeded";
import { HOME_ROWS } from "../lib/homeRows";
import { useOnlineStatus } from "../lib/online";
import { hasTmdb } from "../lib/tmdb";
import type { Media } from "../lib/types";
import { useHomeRows } from "../lib/useHome";
import { WALL_MAX } from "../wall/layout";
import { everything, gatherMore } from "./everything";
import { type Over, PictureRows } from "./PictureRows";
import { loadWall, reachForWall, useSeeAll } from "./seeAll";

const SeeAll = lazy(() => loadWall().then((m) => ({ default: m.SeeAll })));

/** Home has been left alone this long: time to look further. */
const GATHER_MS = 4000;
/** Rows whose titles can be turned away: suggestions, and in Next up also what they started. */
const OFFERED = new Set(["next", "new", "because", "hot", "maker", "gems"]);

/** The new Home: what to go on with, what is new, and what they may like. */
export function NewHome() {
  const nav = useNavigate();
  const online = useOnlineStatus();
  const { rows, all, turnedAway, loading, ready } = useHomeRows();
  const seeAll = useSeeAll();

  // The other titles of "See all" come once nothing here is waiting for the network.
  const [settled, setSettled] = useState(false);
  const enough = (extra: Media[]) => everything(all, extra, turnedAway).length >= WALL_MAX;
  const isEnough = useRef(enough);
  isEnough.current = enough;
  const calmed = settled && !loading && online;
  useEffect(() => {
    if (!calmed) return;
    const t = setTimeout(() => void gatherMore((extra) => isEnough.current(extra)), GATHER_MS);
    return () => clearTimeout(t);
  }, [calmed]);

  const { open, show, close } = seeAll;
  const over = useMemo((): Over => ({
    open,
    show,
    flies: true,
    draw: ({ current, onNear, onGone }) => (
      <SeeAll open={open} origin={current} own={all} turnedAway={turnedAway} loading={loading} online={online} onClose={close} onNear={onNear} onGone={onGone} />
    ),
  }), [open, show, close, all, turnedAway, loading, online]);

  return (
    <PictureRows
      name="Home"
      scope="home"
      rows={rows}
      order={HOME_ROWS}
      loading={loading}
      ready={ready}
      online={online}
      holds
      offered={OFFERED}
      over={over}
      onSettled={() => setSettled(true)}
      notice={online && !hasTmdb() && <><span>{catalogReason()}</span><CatalogActions /></>}
      none={<>
        <h2>{online ? "Nothing to show right now" : "You're offline"}</h2>
        <p>{online ? "The film and series lists didn't load. They come back by themselves when the connection does." : "Films and episodes you download play here without internet. You haven't downloaded any yet."}</p>
        <Link className="nh-side word" to="/library" viewTransition>Open Library</Link>
      </>}
      end={online
        ? <>That's everything for now. <button type="button" onClick={show} onPointerEnter={reachForWall} onFocus={reachForWall}>See all titles</button></>
        : <>That's everything on this PC. <button type="button" onClick={() => nav("/library?tab=offline", { viewTransition: true })}>Open downloads</button></>}
    />
  );
}
