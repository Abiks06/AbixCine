import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { encodeKey, isUnreleasedMedia } from "../lib/catalog";
import { burst } from "../lib/burst";
import { playHref } from "../lib/play";
import { toggleList, useSaved } from "../lib/watchlist";
import { isPersonQuery, peekSearch, searchAll, searchPeople } from "../lib/search";
import { loadHotAnime, peekHotAnime } from "../lib/anilist";
import { mergeHot, type HotEntry } from "../lib/hot";
import { hasTmdb, loadHotTmdb, peekHotTmdb, type PersonHit } from "../lib/tmdb";
import { useAsync } from "../lib/useAsync";
import { clearHistory, forgetQuery, rememberQuery, rememberTitle, useSearchHistory } from "../lib/history";
import type { Media } from "../lib/types";
import { Ambient } from "../components/Ambient";
import { Art } from "../components/Art";
import { Card, CardSkeleton, kindLabel, seedState, tagForMorph } from "../components/Card";
import { Icon } from "../components/Icon";
import { PeopleRow } from "../components/PeopleRow";

const TABS = [
  { id: "all", label: "All" },
  { id: "movie", label: "Films" },
  { id: "tv", label: "Series" },
  { id: "anime", label: "Anime" },
] as const;
type Tab = (typeof TABS)[number]["id"];

/** What's hot this week across films, series and anime, for the empty search page. */
function useHotPicks(limit = 12): Media[] {
  const tmdb = hasTmdb();
  const hot = useAsync(
    async () => {
      const [films, shows, anime] = await Promise.all([
        tmdb ? loadHotTmdb("movie").catch(() => [] as HotEntry[]) : [],
        tmdb ? loadHotTmdb("tv").catch(() => [] as HotEntry[]) : [],
        loadHotAnime().catch(() => [] as HotEntry[]),
      ]);
      return [films, shows, anime];
    },
    [tmdb],
    { keepPrevious: true, initialData: [tmdb ? peekHotTmdb("movie") ?? [] : [], tmdb ? peekHotTmdb("tv") ?? [] : [], peekHotAnime() ?? []] },
  );
  return useMemo(() => mergeHot(hot.data ?? [], limit).map((e) => e.media), [hot.data, limit]);
}

/** Play and save for the top result, beside its link (buttons can't sit inside an anchor). */
function TopHitActions({ media, onOpen }: { media: Media; onOpen: () => void }) {
  const nav = useNavigate();
  const saved = useSaved(media.key);
  return (
    <div className="th-acts">
      {!isUnreleasedMedia(media) && (
        <button
          type="button"
          className="btn play sm"
          onClick={() => {
            onOpen();
            nav(playHref(media), { viewTransition: true, state: { from: "app" } });
          }}
        >
          <Icon name="play" size={14} /> Play
        </button>
      )}
      <button
        type="button"
        className={`btn glass sm icon ${saved ? "on" : ""}`}
        aria-pressed={saved}
        aria-label={saved ? "Remove from My List" : "Add to My List"}
        title={saved ? "In My List" : "Add to My List"}
        onClick={(e) => {
          if (!saved) burst(e.currentTarget);
          toggleList(media);
        }}
      >
        <Icon name={saved ? "check" : "plus"} size={15} />
      </button>
    </div>
  );
}

export function Search() {
  const [params, setParams] = useSearchParams();
  // setSearchParams gets a new identity on every navigation. The search effect below must not
  // re-run because of that: it would write the old query back over a ?q= that just arrived from
  // outside (the palette's "See all results"), and the two would overwrite each other forever.
  const writeParams = useRef(setParams);
  writeParams.current = setParams;
  const urlQ = params.get("q") ?? "";
  const urlQRef = useRef(urlQ);
  urlQRef.current = urlQ;
  const [q, setQ] = useState(urlQ);
  const [tab, setTab] = useState<Tab>("all");
  const [results, setResults] = useState<Media[] | null>(() => (urlQ ? peekSearch(urlQ) ?? null : null));
  const [people, setPeople] = useState<{ q: string; hits: PersonHit[] }>({ q: "", hits: [] });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const history = useSearchHistory();
  const nav = useNavigate();
  const hotPicks = useHotPicks();

  useEffect(() => {
    input.current?.focus();
  }, []);

  // The palette's "See all results" lands here with a new ?q= while this page is already open.
  useEffect(() => {
    setQ((cur) => (cur.trim() === urlQ ? cur : urlQ));
  }, [urlQ]);

  // Debounced search across both catalogs; the latest query wins.
  useEffect(() => {
    const term = q.trim();
    // Only when it changed: writing it back on arrival would drop the rest of the address.
    if (term !== urlQRef.current) writeParams.current(term ? { q: term } : {}, { replace: true });
    setFailed(false);
    if (term.length < 2) {
      setBusy(false);
      return setResults(null);
    }
    let live = true;
    // Films, series and people come back in one TMDB answer, so asking for both costs nothing more.
    const findPeople = () => void searchPeople(term).then((hits) => live && setPeople({ q: term, hits }));
    const hit = peekSearch(term);
    if (hit) {
      setBusy(false);
      setResults(hit);
      findPeople();
      return () => {
        live = false;
      };
    }
    setBusy(true);
    const t = setTimeout(async () => {
      findPeople();
      try {
        const r = await searchAll(term);
        if (!live) return;
        setResults(r);
        // Settled on a query that found something: remember it.
        if (r.length) rememberQuery(term);
      } catch {
        if (live) {
          setResults([]);
          setFailed(true);
        }
      } finally {
        if (live) setBusy(false);
      }
    }, 240);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, attempt]);

  const count = (t: Tab) => (t === "all" ? results?.length ?? 0 : results?.filter((m) => m.kind === t).length ?? 0);
  // A filter with nothing in it for this query falls back to All.
  const active: Tab = tab !== "all" && results && count(tab) === 0 ? "all" : tab;
  const shown = results?.filter((m) => active === "all" || m.kind === active) ?? [];
  const opened = (m: Media) => {
    rememberQuery(q);
    rememberTitle(m);
  };
  const shownPeople = results && active === "all" && people.q === q.trim() ? people.hits : [];
  // Typed someone's name: they are the answer, above whatever titles share a word with it.
  const personFirst = isPersonQuery(shownPeople[0], q);
  const peopleRow = <PeopleRow people={shownPeople} onOpen={() => rememberQuery(q)} />;
  // The best match gets a banner of its own; the rest fill the grid.
  const top = shown[0];
  const rest = top?.backdrop ? shown.slice(1) : shown;

  return (
    <div className="page">
      {/* The room behind the glass takes its colour from the best match. */}
      {top?.backdrop && <Ambient media={top} />}
      <div className="search-box">
        <Icon name="search" size={30} />
        <input
          ref={input}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && q) setQ("");
            else if (e.key === "Enter" && top) {
              opened(top);
              nav(`/title/${encodeKey(top.key)}`, { viewTransition: true, state: seedState(top) });
            }
          }}
          placeholder="Search films, series, anime and people"
          spellCheck={false}
          aria-label="Search"
        />
        {busy && <span className="mini-spin" />}
        {q && <button className="search-clear" onClick={() => (setQ(""), input.current?.focus())} aria-label="Clear search"><Icon name="x" size={16} /></button>}
      </div>
      <div className="tabs">
        {TABS.map((t) => (
          <button key={t.id} className={`chip ${active === t.id ? "on" : ""}`} disabled={!!results && t.id !== "all" && count(t.id) === 0} onClick={() => setTab(t.id)}>
            {t.label}
            {results && <small>{count(t.id)}</small>}
          </button>
        ))}
      </div>
      {results === null ? (
        busy ? (
          <div className="grid">{Array.from({ length: 8 }, (_, i) => <CardSkeleton key={i} />)}</div>
        ) : history.queries.length || history.titles.length ? (
          <div className="history">
            {history.queries.length > 0 && (
              <section className="history-block">
                <div className="history-head">
                  <span>Recent searches</span>
                  <button className="link-btn" onClick={clearHistory}>Clear history</button>
                </div>
                <div className="history-chips">
                  {history.queries.map((h) => (
                    <span key={h.q} className="history-chip">
                      <button onClick={() => setQ(h.q)} title={h.q}><Icon name="clock" size={13} /> <span>{h.q}</span></button>
                      <button className="x" aria-label={`Forget ${h.q}`} onClick={() => forgetQuery(h.q)}><Icon name="x" size={12} /></button>
                    </span>
                  ))}
                </div>
              </section>
            )}
            {history.titles.length > 0 && (
              <section className="history-block">
                <div className="history-head"><span>Recently opened</span></div>
                <div className="grid">{history.titles.map((h, i) => <Card key={h.media.key} media={h.media} index={i} />)}</div>
              </section>
            )}
            {hotPicks.length > 0 && (
              <section className="history-block">
                <div className="history-head"><span>Hot right now</span></div>
                <div className="grid">{hotPicks.slice(0, 6).map((m, i) => <Card key={m.key} media={m} index={i} />)}</div>
              </section>
            )}
          </div>
        ) : (
          <>
          <div className="empty">
            <span className="empty-ic"><Icon name="search" size={26} /></span>
            <h3>Search every catalog at once</h3>
            <p>Films, series and anime in one box. Add a year to narrow it down, like “Dune 2021”.</p>
            {hotPicks.length === 0 && (
              <div className="search-starters" aria-label="Suggested searches">
                {["Dune", "Severance", "Frieren", "Spirited Away", "Interstellar", "The Bear"].map((term) => (
                  <button key={term} type="button" className="chip" onClick={() => setQ(term)}>
                    {term}
                  </button>
                ))}
              </div>
            )}
          </div>
          {hotPicks.length > 0 && (
            <section className="history-block">
              <div className="history-head"><span>Hot right now</span></div>
              <div className="grid">{hotPicks.map((m, i) => <Card key={m.key} media={m} index={i} />)}</div>
            </section>
          )}
          </>
        )
      ) : shown.length === 0 && failed ? (
        busy ? null : (
          <div className="empty">
            <span className="empty-ic"><Icon name="offline" size={26} /></span>
            <h3>Couldn't search right now</h3>
            <p>The catalogs didn't answer, so this isn't a "no results". Check your connection, then try again.</p>
            <button type="button" className="btn play sm" onClick={() => setAttempt((n) => n + 1)}>
              <Icon name="refresh" size={15} /> Try again
            </button>
          </div>
        )
      ) : shown.length === 0 && shownPeople.length > 0 ? (
        peopleRow
      ) : shown.length === 0 ? (
        busy ? null : (
          <div className="empty">
            <span className="empty-ic"><Icon name="search" size={26} /></span>
            <h3>No results for “{q.trim()}”</h3>
            <p>Check the spelling, try fewer words, or search the original title.</p>
          </div>
        )
      ) : (
        <div className={`results ${busy ? "stale" : ""}`}>
          {personFirst && peopleRow}
          {top?.backdrop && (
            <div className="top-hit-box" key={top.key}>
            <Link className="top-hit" to={`/title/${encodeKey(top.key)}`} state={seedState(top)} viewTransition onClick={(e) => (tagForMorph(e), opened(top))}>
              <div className="art-wrap"><Art media={top} variant="backdrop" eager /></div>
              <div className="th-shade" />
              <div className="th-copy">
                <span className="th-eyebrow">Top result</span>
                <strong>{top.title}</strong>
                <span className="meta">
                  <span className="badge">{kindLabel(top.kind, top.format)}</span>
                  {top.seasonCount ? "All seasons" : top.year}
                  {top.rating ? <span className="star">★ {top.rating.toFixed(1)}</span> : null}
                  {top.genres.slice(0, 2).join(" · ")}
                </span>
                {top.overview && <p>{top.overview}</p>}
              </div>
              <span className="th-go" aria-hidden><Icon name="arrowR" size={18} /></span>
            </Link>
            <TopHitActions media={top} onOpen={() => opened(top)} />
            </div>
          )}
          {!personFirst && peopleRow}
          <div className="grid" key={`${active}`}>
            {rest.map((m, i) => (
              <Card key={m.key} media={m} index={i} onOpen={() => opened(m)} sub={m.seasonCount ? <><span className="badge">Series</span>All seasons</> : undefined} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
