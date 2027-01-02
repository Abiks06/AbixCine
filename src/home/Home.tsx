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
import { useMoreRows } from "./useMore";

const SeeAll = lazy(() => loadWall().then((m) => ({ default: m.SeeAll })));

/** Home has been left alone this long: time to look further. */
const GATHER_MS = 4000;
/** Rows whose titles can be turned away: suggestions, and in Next up also what they started. */
const OFFERED = new Set(["next", "new", "because", "hot", "maker", "gems"]);

/** The new Home: what to go on with, what is new, and what they may like. */
export function NewHome() {
  const nav = useNavigate();
  const online = useOnlineStatus();
  const home = useHomeRows();
  const { rows: top, turnedAway, loading, ready } = home;
  const { rows: below, more, reach } = useMoreRows(home, online);
  const rows = useMemo(() => [...top, ...below], [top, below]);
  const ids = below.map((r) => r.id).join("|");
  const order = useMemo(() => [...HOME_ROWS, ...ids.split("|")], [ids]);
  const offered = useMemo(() => new Set([...OFFERED, ...ids.split("|")]), [ids]);
  const all = useMemo(() => [...home.all, ...below.flatMap((r) => r.items.map((it) => it.media))], [home.all, below]);
  const deeper = useMemo(() => ({ more: more && (online || below.length > 0), reach }), [more, reach, online, below.length]);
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
      order={order}
      loading={loading}
      ready={ready}
      online={online}
      holds
      offered={offered}
      over={over}
      onSettled={() => setSettled(true)}
      notice={online && !hasTmdb() && <><span>{catalogReason()}</span><CatalogActions /></>}
      none={<>
        <h2>{online ? "Nothing to show right now" : "You're offline"}</h2>
        <p>{online ? "The film and series lists didn't load. They come back by themselves when the connection does." : "Films and episodes you download play here without internet. You haven't downloaded any yet."}</p>
        <Link className="nh-side word" to="/library" viewTransition>Open Library</Link>
      </>}
      deeper={deeper}
      end={(toTop) => (
        <>
          <p>{online ? "That's everything for now." : "That's all there is to see without internet."}</p>
          {online ? (
            <>
              <button type="button" onClick={show} onPointerEnter={reachForWall} onFocus={reachForWall}>See all titles</button>
              {hasTmdb() && <Link to="/movies?all" viewTransition>All films</Link>}
              {hasTmdb() && <Link to="/series?all" viewTransition>All series</Link>}
              <Link to="/anime?all" viewTransition>All anime</Link>
            </>
          ) : (
            <button type="button" onClick={() => nav("/library?tab=offline", { viewTransition: true })}>Open downloads</button>
          )}
          {rows.length > 2 && <button type="button" onClick={toTop}>Back to the top</button>}
        </>
      )}
    />
  );
}
