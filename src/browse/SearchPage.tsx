import { useEffect, useMemo, useRef, useState } from "react";
import { Link, NavigationType, useNavigate, useNavigationType, useSearchParams } from "react-router-dom";
import { kindLabel, seedState } from "../components/Card";
import { Icon } from "../components/Icon";
import { type Over, PictureRows } from "../home/PictureRows";
import { useSeeAll } from "../home/seeAll";
import { asMedia } from "../home/words";
import { encodeKey } from "../lib/catalog";
import { groupDownloadedTitles, useDownloadedItems } from "../lib/downloads";
import { clearHistory, forgetQuery, rememberQuery, rememberTitle, useSearchHistory } from "../lib/history";
import type { HomeItem, TitleRow } from "../lib/homeRows";
import { useOnlineStatus } from "../lib/online";
import { useOpenPerson } from "../lib/person";
import { personJob } from "../lib/personJob";
import { isPersonQuery } from "../lib/search";
import type { Media } from "../lib/types";
import { useHotPicks } from "../lib/useHotPicks";
import { TitleGrid } from "../wall/TitleGrid";
import { useFind } from "./useFind";

const TABS = [
  { id: "all", label: "All" },
  { id: "movie", label: "Films" },
  { id: "tv", label: "Series" },
  { id: "anime", label: "Anime" },
] as const;
type Tab = (typeof TABS)[number]["id"];
const STARTERS = ["Dune", "Severance", "Frieren", "Spirited Away", "Interstellar", "The Bear"];
const ORDER = ["titles", "people", "opened", "hot"] as const;
/** Typed someone's name: they are the answer, above whatever titles share a word with it. */
const PERSON_FIRST = ["people", "titles"] as const;
const NOTHING: ReadonlySet<string> = new Set();

const noteOf = (m: Media) => [m.seasonCount ? "All seasons" : m.year, kindLabel(m.kind, m.format)].filter(Boolean).join("  ");

/** Search: a box at the top, and what it finds as rows with the best match filling the window. */
export function NewSearch() {
  const [params, setParams] = useSearchParams();
  // The address changes hands both ways: typing writes it, and the search in the top bar or a
  // person's page arrives with one. What was written from here must not come back as if it were new.
  const urlQ = params.get("q") ?? "";
  const [q, setQ] = useState(urlQ);
  const wrote = useRef(urlQ);
  useEffect(() => {
    if (urlQ === wrote.current) return;
    wrote.current = urlQ;
    setQ(urlQ);
  }, [urlQ]);
  const write = useRef(setParams);
  write.current = setParams;
  const term = q.trim();
  useEffect(() => {
    if (term === wrote.current) return;
    wrote.current = term;
    write.current(term ? { q: term } : {}, { replace: true });
  }, [term]);

  const online = useOnlineStatus();
  const { found, people, busy, again } = useFind(online ? q : "");
  const [tab, setTab] = useState<Tab>("all");
  const history = useSearchHistory();
  const hot = useHotPicks();
  const downloaded = useDownloadedItems();
  const nav = useNavigate();
  const openPerson = useOpenPerson();
  const { open, show, close } = useSeeAll();

  const input = useRef<HTMLInputElement>(null);
  const [typing, setTyping] = useState(false);
  const back = useNavigationType() === NavigationType.Pop;
  const came = useRef(back && urlQ !== "" && found !== null);
  useEffect(() => {
    // Back from a title: on the card they left from. Otherwise typing starts at once.
    if (!came.current) input.current?.focus({ preventScroll: true });
  }, []);

  const count = (t: Tab) => (t === "all" ? found?.titles.length ?? 0 : found?.titles.filter((m) => m.kind === t).length ?? 0);
  // A filter with nothing in it for these words falls back to All.
  const active: Tab = tab !== "all" && found && count(tab) === 0 ? "all" : tab;
  const titles = useMemo(() => (found?.titles ?? []).filter((m) => active === "all" || m.kind === active), [found, active]);
  const shownPeople = active === "all" ? people : undefined;
  const personFirst = isPersonQuery(shownPeople?.[0], found?.q ?? "");

  // Without internet the words are still looked for, among what is on this PC.
  const onDisk = useMemo(() => {
    if (online) return undefined;
    const words = term.toLowerCase();
    return groupDownloadedTitles(downloaded).map((g) => g.media).filter((m) => m.title.toLowerCase().includes(words));
  }, [online, downloaded, term]);

  const rows = useMemo((): TitleRow[] => {
    const row = (id: string, title: string, items: HomeItem[]) => (items.length ? [{ id, title, items }] : []);
    if (onDisk) return row("titles", term ? `“${term}” on this PC` : "On this PC", onDisk.map((media) => ({ media, note: "On this PC" })));
    if (found) {
      const of = TABS.find((t) => t.id === active)!;
      const a = row("titles", `${active === "all" ? "Results" : of.label} for “${found.q}”`, titles.map((media) => ({ media, note: media.seasonCount ? "All seasons" : undefined })));
      const b = row("people", "People", (shownPeople ?? []).map((person) => ({ media: asMedia(person), person })));
      return personFirst ? [...b, ...a] : [...a, ...b];
    }
    if (term.length >= 2) return [];
    const opened = history.titles.map((h) => h.media);
    return [
      ...row("opened", "Recently opened", opened.map((media) => ({ media }))),
      ...row("hot", "Hot right now", hot.filter((h) => !opened.some((m) => m.key === h.media.key)).map((h) => ({ media: h.media, note: h.tag }))),
    ];
  }, [onDisk, term, found, active, titles, shownPeople, personFirst, history.titles, hot]);

  const onOpen = (item: HomeItem) => {
    if (!found) return;
    rememberQuery(found.q);
    if (!item.person) rememberTitle(item.media);
  };
  // Enter opens the best match, also when it was pressed before the answer was there.
  const best = rows[0]?.items[0];
  const [entered, setEntered] = useState("");
  const enter = (item: HomeItem) => {
    onOpen(item);
    const p = item.person;
    if (p) openPerson({ id: p.id, source: "tmdb", name: p.name, photo: p.photo, role: personJob(p) });
    else nav(`/title/${encodeKey(item.media.key)}`, { viewTransition: true, state: seedState(item.media) });
  };
  useEffect(() => {
    if (!entered || busy) return;
    setEntered("");
    if (entered === term && best) enter(best);
  }, [entered, busy]); // eslint-disable-line react-hooks/exhaustive-deps

  const over: Over = {
    open,
    show,
    draw: () => (
      <TitleGrid
        name={found ? `${active === "all" ? "Everything" : TABS.find((t) => t.id === active)!.label} for “${found.q}”` : "Results"}
        titles={titles}
        noteOf={noteOf}
        none={!busy && <p role="status">Nothing was found.</p>}
        onOpen={(media) => onOpen({ media })}
        onClose={close}
      />
    ),
  };

  const say = (text: string) => {
    setQ(text);
    input.current?.focus({ preventScroll: true });
  };
  const empty = term.length < 2;
  const starters = (
    <div className="nb-chips" aria-label="Suggested searches" role="group">
      {STARTERS.map((s) => <button key={s} type="button" className="nb-chip" onClick={() => say(s)}>{s}</button>)}
    </div>
  );

  return (
    <PictureRows
      name="Search"
      scope={`search:${found ? `${active}:${found.q}` : ""}`}
      rows={rows}
      order={personFirst ? PERSON_FIRST : ORDER}
      loading={busy && !found}
      online={online}
      holds={false}
      single
      offered={NOTHING}
      over={found?.titles.length ? over : undefined}
      quiet={typing}
      onOpen={onOpen}
      tools={
        <>
          <div className="nb-box" role="search">
            <Icon name="search" size={24} />
            <input
              ref={input}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onFocus={() => setTyping(true)}
              onBlur={() => setTyping(false)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && q) setQ("");
                else if (e.key === "Enter" && !e.nativeEvent.isComposing && !empty) {
                  // What opens can take the focus at once, and the same press would close it again.
                  e.preventDefault();
                  if (busy) setEntered(term);
                  else if (best) enter(best);
                }
              }}
              placeholder="Films, series, anime and people"
              spellCheck={false}
              autoComplete="off"
              aria-label="Search"
            />
            {busy && <span className="mini-spin" />}
            {q && <button type="button" onClick={() => say("")} aria-label="Clear search" title="Clear (Esc)"><Icon name="x" size={20} /></button>}
          </div>
          {found && found.titles.length > 0 ? (
            <div className="nb-tabs">
              {TABS.map((t) => (
                <button key={t.id} type="button" className="nb-tab" aria-pressed={active === t.id} disabled={t.id !== "all" && count(t.id) === 0} onClick={() => setTab(t.id)}>
                  {t.label} <small>{count(t.id)}</small>
                </button>
              ))}
              <button type="button" className="nb-tab" onClick={show}><Icon name="grid" size={18} /> All results</button>
            </div>
          ) : (
            empty && online && history.queries.length > 0 && (
              <div className="nb-chips" role="group" aria-label="Recent searches">
                {history.queries.map((h) => (
                  <span key={h.q} className="nb-chip">
                    <button type="button" onClick={() => say(h.q)} title={h.q}>{h.q}</button>
                    <button type="button" aria-label={`Forget ${h.q}`} title="Forget" onClick={() => forgetQuery(h.q)}><Icon name="x" size={16} /></button>
                  </span>
                ))}
                <button type="button" className="nb-tab" onClick={clearHistory}>Clear history</button>
              </div>
            )
          )}
        </>
      }
      none={
        !online ? (
          <>
            <h2>{term ? `“${term}” isn't on this PC` : "You're offline"}</h2>
            <p>Without internet, search looks through what you have downloaded.</p>
            <Link className="nh-side word" to="/library?tab=offline" viewTransition>Open downloads</Link>
          </>
        ) : empty ? (
          <>
            <h2>Search everything at once</h2>
            <p>Films, series, anime and people. Add a year to narrow it down, like “Dune 2021”.</p>
            {starters}
          </>
        ) : found?.failed ? (
          <>
            <h2>Couldn't search right now</h2>
            <p>The catalogs didn't answer, so this isn't a "no results". Check your connection, then try again.</p>
            <button type="button" className="nh-side word" onClick={again}>Try again</button>
          </>
        ) : (
          <>
            <h2>No results for “{found?.q ?? term}”</h2>
            <p>Check the spelling, try fewer words, or search the original title.</p>
          </>
        )
      }
      end={found && online && <>That's everything for “{found.q}”. {titles.length > 0 && <button type="button" onClick={show}>All {titles.length} side by side</button>}</>}
    />
  );
}
