import { useMemo } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { CatalogActions, catalogHeading, catalogReason } from "../components/CatalogNeeded";
import type { Choice } from "../home/Over";
import { Pick } from "../home/Over";
import { type Over, PictureRows } from "../home/PictureRows";
import { useSeeAll } from "../home/seeAll";
import type { Lane } from "../lib/taste";
import { CatalogGrid, SORTS } from "./CatalogGrid";
import { GENRE_ROWS, SECTION, SECTION_ROWS } from "./sections";
import { genreIn, useSection } from "./useSection";

const ALL = "all";

/** Films, Series or Anime: the same picture and rows as Home, for one kind of title. */
function Section({ lane }: { lane: Lane }) {
  const { name, many } = SECTION[lane];
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const genre = genreIn(lane, params.get("genre"));
  const sort = SORTS.find((s) => s.id === params.get("sort"))?.id ?? "featured";
  const { rows, loading, ready, failed, online, catalog, genres, reload } = useSection(lane, genre);
  const { open, show, close } = useSeeAll();

  // Genre and order live in the address, so they can be linked to and Back returns to them.
  const set = (key: string, value: string | undefined) =>
    setParams(
      (cur) => {
        const next = new URLSearchParams(cur);
        if (value) next.set(key, value);
        else next.delete(key);
        // Without this, going back to the first order would close what they are looking at.
        if (open) next.set("all", "");
        return next;
      },
      { replace: true, state },
    );
  const choices: Choice[] = [
    { id: ALL, label: "All genres", on: !genre },
    ...genres.map((g) => ({ id: g.name, label: g.name, on: g.name === genre, note: g.theirs ? "Your genre" : undefined })),
    // An address can name one that isn't in the list.
    ...(genre && !genres.some((g) => g.name === genre) ? [{ id: genre, label: genre, on: true }] : []),
  ];
  const onGenre = (id: string) => set("genre", id === ALL ? undefined : id);

  const own = useMemo(() => rows.flatMap((r) => r.items.map((it) => it.media)), [rows]);
  const over: Over = {
    open,
    show,
    draw: () => (
      <CatalogGrid lane={lane} genre={genre} sort={sort} own={own} online={online} catalog={catalog} genres={choices} onGenre={onGenre} onSort={(id) => set("sort", id === "featured" ? undefined : id)} onClose={close} />
    ),
  };
  const offered = useMemo(() => new Set<string>(online ? rows.map((r) => r.id) : []), [rows, online]);

  return (
    <PictureRows
      name={genre ? `${genre} ${many}` : name}
      scope={`${lane}:${genre ?? ""}`}
      rows={rows}
      order={genre ? GENRE_ROWS : SECTION_ROWS}
      loading={loading}
      ready={ready}
      online={online}
      // Signed out, there is nothing to hold on to.
      holds={catalog}
      offered={offered}
      over={over}
      tools={online && catalog && <Pick label="Genre" value={genre ?? "All genres"} choices={choices} onPick={onGenre} />}
      none={
        !online ? (
          <>
            <h2>You're offline</h2>
            <p>What you download plays here without internet. There are no {many} on this PC yet.</p>
            <Link className="nh-side word" to="/library" viewTransition>Open Library</Link>
          </>
        ) : !catalog ? (
          <>
            <h2>{catalogHeading()}</h2>
            <p>{catalogReason()}</p>
            <div className="nh-acts">
              <CatalogActions />
              <Link to="/anime" className="btn glass sm" viewTransition>Browse anime</Link>
            </div>
          </>
        ) : !failed ? (
          <>
            <h2>Nothing here yet</h2>
            <p>There are no {genre ? `${genre} ` : ""}{many} to show right now.</p>
            {genre && <button type="button" className="nh-side word" onClick={() => onGenre(ALL)}>All genres</button>}
          </>
        ) : (
          <>
            <h2>Couldn't reach the catalog</h2>
            <p>Check your connection, then try again.</p>
            <button type="button" className="nh-side word" onClick={reload}>Try again</button>
          </>
        )
      }
      end={online
        ? <><p>That's everything for now.</p> <button type="button" onClick={show}>All {genre ? `${genre} ` : ""}{many}</button></>
        : <><p>That's everything on this PC.</p> <Link to="/library?tab=offline" viewTransition>Open downloads</Link></>}
    />
  );
}

export const NewFilms = () => <Section lane="film" />;
export const NewSeries = () => <Section lane="series" />;
export const NewAnime = () => <Section lane="anime" />;
