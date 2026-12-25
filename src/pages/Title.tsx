import { Fragment, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { AudioToggle } from "../components/AudioToggle";
import { Ambient } from "../components/Ambient";
import { Art, sized } from "../components/Art";
import { Card, CardSkeleton, kindLabel, seedState } from "../components/Card";
import { CatalogActions } from "../components/CatalogNeeded";
import { CollectionPicker } from "../components/CollectionPicker";
import { DownloadPrefsPill, EpisodeDownloadControl } from "../components/DownloadControl";
import { DownloadMenu } from "../components/DownloadMenu";
import { openQualityReviewModal } from "../components/DownloadQualityModal";
import { Icon } from "../components/Icon";
import { RateButtons } from "../components/RateButtons";
import { SmartOfflinePill } from "../components/SmartOfflinePill";
import { SmartSource } from "../components/SmartSource";
import { TitleArt } from "../components/TitleArt";
import { TrailerModal } from "../components/TrailerModal";
import { burst } from "../lib/burst";
import { decodeKey, encodeKey } from "../lib/catalog";
import { fmtSpeed } from "../lib/downloads";
import { openExternal } from "../lib/external";
import { fmtAgo, fmtDate, fmtLocal, fmtMoney } from "../lib/format";
import { genreHref } from "../lib/genre";
import { useOpenPerson } from "../lib/person";
import { isYouTubeId } from "../lib/trailer";
import type { MediaDetail } from "../lib/types";
import { useSlidingIndicator } from "../lib/useSlidingIndicator";
import { useSourceSession } from "../sources/useSourceSession";
import { boxOffice, castPerson, crewPerson, factsOf, leads, niceStatus } from "../title/rules";
import type { EpisodeRow } from "../title/season";
import { useTitle, type SeasonModel, type TitleModel } from "../title/useTitle";

type Tab = "showcase" | "cast" | "details" | "more";
type EpView = "list" | "grid";

const VIEW_KEY = "abx.epview";
const loadView = (): EpView | null => {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === "list" || v === "grid" ? v : null;
  } catch {
    return null;
  }
};
const still780 = (url?: string) => sized(url, "w780");
/** Each card starts a little after the one before it. */
const delay = (i: number, most: number) => ({ ["--i" as string]: Math.min(i, most) });

/** The title page's layout. What it shows and does comes from `useTitle`. */
export function Title() {
  const key = decodeKey(useParams().key ?? "");
  const t = useTitle(key);
  const nav = useNavigate();
  const morphTitle = (useLocation().state as { morph?: string } | null)?.morph === "title";
  const openPerson = useOpenPerson();
  const tabInd = useSlidingIndicator();
  const seasonInd = useSlidingIndicator();
  const viewInd = useSlidingIndicator();
  const [tab, setTab] = useState<Tab | null>(null);
  const [view, setView] = useState<EpView | null>(loadView);
  const [synopsisFull, setSynopsisFull] = useState(false);
  const [trailerOpen, setTrailerOpen] = useState(false);

  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = stripRef.current;
    const on = strip?.querySelector<HTMLElement>("button.on");
    if (!strip || !on) return;
    const sr = strip.getBoundingClientRect();
    const br = on.getBoundingClientRect();
    if (br.left < sr.left || br.right > sr.right) strip.scrollBy({ left: br.left - sr.left - (sr.width - br.width) / 2, behavior: "smooth" });
  }, [t.page, key]);
  useEffect(() => {
    setTab(null);
    setSynopsisFull(false);
  }, [key]);

  if (t.state === "failed") {
    return (
      <div className="page empty">
        <span className="empty-ic"><Icon name="info" size={28} /></span>
        <h3>{t.heading}</h3>
        <p>{t.why}</p>
        <div className="acts">
          {t.needsCatalog ? (
            <CatalogActions />
          ) : (
            <button className="btn play sm" onClick={t.retry}><Icon name="refresh" size={15} /> Try again</button>
          )}
          <button className="btn glass sm" onClick={() => nav("/")}>Back to Home</button>
        </div>
      </div>
    );
  }
  if (t.state === "waiting") {
    return (
      <div className="tp" aria-busy>
        <div className="tp-stage sk" />
      </div>
    );
  }

  const { d, ready, film, anime, season, saga, saved } = t;

  const tabs: [Tab, string][] = t.episodic
    ? [
        ["cast", anime ? "Characters & crew" : "Cast & crew"],
        ["details", "Technical sheet"],
        ["more", "More like this"],
      ]
    : [
        ["showcase", "Cast & related"],
        ["cast", anime ? "Full characters & crew" : "Full cast & crew"],
        ["details", "Technical sheet"],
        ["more", "More like this"],
      ];
  const defaultTab: Tab = t.episodic ? "cast" : "showcase";
  const curTab: Tab = tab && tabs.some(([id]) => id === tab) ? tab : defaultTab;
  const chooseView = (v: EpView) => {
    setView(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* ignore */
    }
  };
  const slate = leads(d);
  const money = boxOffice(d);
  const most = money ? Math.max(money.budget, money.revenue) : 1;

  return (
    <div className="tp">
      <Ambient media={d} />
      <div className="tp-stage" style={{ viewTransitionName: "hero" }}>
        <Art media={d} variant="backdrop" hd priority />
        <div className="tp-scrim" />
      </div>

      <div className="pad tp-body">
        <button className="back" onClick={() => (((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0 ? nav(-1) : nav("/"))}>
          <Icon name="back" size={16} /> Back
        </button>

        <div className="tp-top">
          <div className="tp-poster-col">
            <div className="tp-poster gate-frame">
              <Art media={d} variant="poster" size="lg" priority />
              <span className="gate-brackets" aria-hidden><i /></span>
            </div>
          </div>

          <div className="tp-info">
            <div className="kicker">
              <b>{kindLabel(d.kind, d.format)}</b>
              {d.genres.length > 0 && <><i /><span>{d.genres.slice(0, 3).map((g, i) => {
                const href = genreHref(d.key, g);
                return (
                  <Fragment key={g}>
                    {i > 0 && " · "}
                    {href ? <Link className="genre-link" to={href} viewTransition title={`Browse ${g}`}>{g}</Link> : g}
                  </Fragment>
                );
              })}</span></>}
              {d.seasonLabel && <><i /><span>{d.seasonLabel}</span></>}
            </div>

            <TitleArt media={d} vtName={morphTitle ? "hero-title" : undefined} />
            {d.originalTitle && d.originalTitle !== d.title && <div className="tp-orig">{d.originalTitle}</div>}
            {d.tagline && <div className="tagline">“{d.tagline}”</div>}

            <div className="tp-meta-bar">
              {t.hotRank && (
                <span className="hot-rank" title="Ranked by what people are watching this week">
                  <Icon name="flame" size={13} />
                  {t.hotRank.label}
                </span>
              )}
              {d.rating ? (
                <span className="tp-rating-chip" title={`Rated ${d.rating.toFixed(1)}/10 on ${key.startsWith("anilist:") ? "AniList" : "TMDB"}`}>
                  <Icon name="star" size={13} />
                  <b>{d.rating.toFixed(1)}</b>
                  {d.voteCount ? <small>{d.voteCount >= 1000 ? `${(d.voteCount / 1000).toFixed(1)}k` : d.voteCount}</small> : null}
                </span>
              ) : null}
              <div className="specs">
                {d.year ? <span>{d.year}</span> : null}
                {d.certification && <span className="cert">{d.certification}</span>}
                {t.length && <span>{t.length}</span>}
                {!film && d.runtime ? <span>{d.runtime}m/ep</span> : null}
                {d.status && <span>{niceStatus(d.status)}</span>}
                {film && t.endsAt && <span>Ends {fmtLocal(t.endsAt, { hour: "2-digit", minute: "2-digit", hour12: false })}</span>}
              </div>
            </div>

            {d.overview && (
              <div className="tp-hero-plot">
                <p className={`tp-synopsis-hero ${synopsisFull ? "expanded" : ""}`}>{d.overview}</p>
                {d.overview.length > 220 && (
                  <button
                    type="button"
                    className="link-btn tp-plot-more"
                    onClick={() => setSynopsisFull((x) => !x)}
                    aria-expanded={synopsisFull}
                  >
                    {synopsisFull ? "Show less" : "Read more"}
                  </button>
                )}
              </div>
            )}

            {t.unreleased && (
              <div className="airing"><Icon name="clock" size={14} /> {d.releaseDate ? `Releases ${fmtDate(d.releaseDate)}` : "Not released yet"}</div>
            )}
            {t.cinemaOnly && (
              <div className="airing">
                <Icon name="clock" size={14} />{" "}
                {d.digitalReleaseDate ? `In cinemas now · streaming from ${fmtDate(d.digitalReleaseDate)}` : "In cinemas now · no digital release announced yet"}
              </div>
            )}
            {t.airing && (
              <div className={`airing ${t.airing.tone === "caught-up" ? "caught-up" : t.airing.tone === "new" ? "new-ep" : ""}`}>
                <Icon name={t.airing.tone === "caught-up" ? "check" : "clock"} size={14} />{" "}
                {t.airing.text}
              </div>
            )}

            <div className="acts">
              {t.canPlay ? (
                <button className="btn play" onClick={t.play}><Icon name="play" size={16} /> {t.playLabel}</button>
              ) : t.failure ? (
                <span className="tp-load-fail" role="alert">
                  {t.failure.why}
                  <button type="button" className="btn play sm" onClick={t.retry}><Icon name="refresh" size={15} /> Try again</button>
                </span>
              ) : !ready ? (
                <button className="btn play" disabled><span className="mini-spin" /> Loading</button>
              ) : null}
              {t.req && <DownloadMenu req={t.req} detail={d} what={t.what} />}
              {t.audio && <AudioToggle value={t.audio} onChange={t.changeAudio} />}
              <button type="button" className={`btn glass ${saved ? "on" : ""}`} onClick={(e) => { if (!saved) burst(e.currentTarget); t.toggleSaved(); }} aria-pressed={saved}>
                <Icon name={saved ? "check" : "bookmark"} size={17} /> {saved ? "In My List" : "My List"}
              </button>
              <CollectionPicker media={d} iconOnly />
              {!t.unreleased && <RateButtons media={d} aliases={[key, d.canonicalKey]} />}
              {isYouTubeId(d.trailerYouTubeId) && (
                <button type="button" className="btn glass icon" onClick={() => setTrailerOpen(true)} aria-haspopup="dialog" aria-label="Watch trailer" title="Watch trailer"><Icon name="film" size={17} /></button>
              )}
              <ServersPopover title={t} />
            </div>

            {t.resume && (
              <div className="resume">
                <div className="resume-bar"><i style={{ transform: `scaleX(${t.resume.part})` }} /></div>
                <span>{t.resume.minutesLeft}m left{t.resume.episode != null ? ` in E${t.resume.episode}` : ""}</span>
              </div>
            )}
          </div>
        </div>

        {season && <Episodes title={t} season={season} titleKey={key} view={view} chooseView={chooseView} seasonInd={seasonInd} viewInd={viewInd} stripRef={stripRef} />}

        {saga && <Saga saga={saga} />}

        <div className="tabbar" role="tablist" ref={tabInd}>
          {tabs.map(([id, label]) => (
            <button key={id} role="tab" aria-selected={curTab === id} className={curTab === id ? "on" : ""} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>

        <div className="tp-section" key={curTab}>
          {curTab === "showcase" && (
            <div className="tp-showcase">
              {(!ready || d.cast.length > 0) && (
                <div className="tp-showcase-block">
                  <div className="tp-subhead">
                    <h3>Principal <em>{anime ? "characters" : "cast"}</em></h3>
                    {d.cast.length > 10 && (
                      <button type="button" className="more" onClick={() => setTab("cast")}>
                        View all {d.cast.length} <Icon name="arrowUR" size={13} />
                      </button>
                    )}
                  </div>
                  <div className="people">
                    {!ready && Array.from({ length: 6 }, (_, i) => <div key={i} className="person"><div className="person-img sk" /></div>)}
                    {d.cast.slice(0, 10).map((c, i) => <Person key={c.name + i} i={i} photo={c.photo} name={c.name} roles={[c.character, c.actor && `CV ${c.actor}`]} open={() => openPerson(castPerson(c, anime))} />)}
                  </div>
                </div>
              )}

              {(!ready || d.related.length > 0) && (
                <div className="tp-showcase-block">
                  <div className="tp-subhead">
                    <h3>More <em>like this</em></h3>
                    {d.related.length > 8 && (
                      <button type="button" className="more" onClick={() => setTab("more")}>
                        View all {d.related.length} <Icon name="arrowUR" size={13} />
                      </button>
                    )}
                  </div>
                  <div className="grid">
                    {!ready && Array.from({ length: 4 }, (_, i) => <CardSkeleton key={i} />)}
                    {d.related.slice(0, 8).map((m, i) => <Card key={m.key} media={m} index={i} />)}
                  </div>
                </div>
              )}

              {ready && d.cast.length === 0 && d.related.length === 0 && (
                <Details d={d} anime={anime} />
              )}
            </div>
          )}

          {curTab === "cast" && (
            <div className="people">
              {!ready && Array.from({ length: 8 }, (_, i) => <div key={i} className="person"><div className="person-img sk" /></div>)}
              {ready && d.cast.length === 0 && d.crew.length === 0 && <p className="muted">No cast listed.</p>}
              {d.cast.map((c, i) => <Person key={c.name + i} i={i} photo={c.photo} name={c.name} roles={[c.character, c.actor && `CV ${c.actor}`]} open={() => openPerson(castPerson(c, anime))} />)}
              {d.crew.length > 0 && (
                <>
                  <p className="overline people-hd">Behind the camera</p>
                  {d.crew.map((c, i) => <Person key={`${c.name}-${c.job}-${i}`} crew i={i} photo={c.photo} name={c.name} roles={[c.job]} open={() => openPerson(crewPerson(c, anime))} />)}
                </>
              )}
            </div>
          )}

          {curTab === "details" && (
            <div className="tp-details-wrap">
              {(slate.length > 0 || money) && (
                <div className="tp-monograph compact">
                  {slate.length > 0 && (
                    <div className="tp-slate">
                      {slate.map(({ role, person }) => (
                        <button
                          key={`${role}-${person.name}`}
                          type="button"
                          className="tp-credit tp-credit-btn"
                          onClick={() => openPerson(crewPerson(person, anime, role))}
                        >
                          <span className="tp-credit-av" style={person.photo ? { backgroundImage: `url(${person.photo})` } : undefined}>
                            {!person.photo && person.name[0]}
                          </span>
                          <div>
                            <small>{role}</small>
                            <strong>{person.name}</strong>
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                  {money && (
                    <aside className="tp-telemetry-card">
                      <div className="tp-roi">
                        <div className="tp-roi-head">
                          <span>Box Office Performance</span>
                          <b>{money.ratio.toFixed(1)}× budget</b>
                        </div>
                        <div className="tp-roi-bars">
                          <div className="tp-roi-row">
                            <span>Budget</span>
                            <div className="tp-roi-track"><i style={{ transform: `scaleX(${Math.max(0.08, money.budget / most)})` }} /></div>
                            <b>{fmtMoney(money.budget)}</b>
                          </div>
                          <div className="tp-roi-row rev">
                            <span>Revenue</span>
                            <div className="tp-roi-track"><i style={{ transform: `scaleX(${Math.max(0.08, money.revenue / most)})` }} /></div>
                            <b>{fmtMoney(money.revenue)}</b>
                          </div>
                        </div>
                      </div>
                    </aside>
                  )}
                </div>
              )}
              <Details d={d} anime={anime} />
            </div>
          )}

          {curTab === "more" && (
            <div className="grid">
              {!ready && Array.from({ length: 4 }, (_, i) => <CardSkeleton key={i} />)}
              {ready && d.related.length === 0 && <p className="muted">Nothing related yet.</p>}
              {d.related.map((m, i) => <Card key={m.key} media={m} index={i} />)}
            </div>
          )}
        </div>
        <div style={{ height: 96 }} />
      </div>
      {trailerOpen && isYouTubeId(d.trailerYouTubeId) && (
        <TrailerModal id={d.trailerYouTubeId} title={d.title} onClose={() => setTrailerOpen(false)} />
      )}
    </div>
  );
}

function Person({ i, photo, name, roles, crew, open }: { i: number; photo?: string; name: string; roles: (string | undefined)[]; crew?: boolean; open: () => void }) {
  return (
    <button type="button" className={crew ? "person crew person-btn" : "person person-btn"} style={delay(i, 10)} onClick={open}>
      <div className="person-img" style={photo ? { backgroundImage: `url(${photo})` } : undefined}>{!photo && name[0]}</div>
      <div className="person-name">{name}</div>
      {roles.map((role, n) => role && <div key={n} className="person-role">{role}</div>)}
    </button>
  );
}

interface EpisodesProps {
  title: TitleModel;
  season: SeasonModel;
  titleKey: string;
  view: EpView | null;
  chooseView: (v: EpView) => void;
  seasonInd: (el: HTMLDivElement | null) => void;
  viewInd: (el: HTMLDivElement | null) => void;
  stripRef: React.RefObject<HTMLDivElement>;
}

function Episodes({ title, season: s, titleKey, view, chooseView, seasonInd, viewInd, stripRef }: EpisodesProps) {
  const { d, canonicalKey, audio } = title;
  const { number, choices, pages, mark, downloads, jump, coming, watchedRun } = s;
  const hasStills = pages.shown.some((e) => e.still) || !!d.backdrop;
  const layout = !hasStills ? "compact" : (view ?? "list") === "list" ? "list" : "";
  const hidden = s.showWatched ? 0 : watchedRun;
  return (
    <section className="tp-episodes" aria-label="Episodes">
      <div className="tp-eps-head">
        <div className="tp-eps-left">
          <h2 className="tp-eps-title">Episodes</h2>
          {choices.any && (
            <div className="season-pick" role="group" aria-label="Seasons" ref={seasonInd}>
              {choices.seasons.map((x) => {
                const parts = x.cours && x.cours.length > 1 ? ` · ${x.cours.length} parts merged` : "";
                return (
                  <button key={x.number} className={x.number === number ? "on" : ""} aria-pressed={x.number === number} title={`${x.name}${x.year ? ` (${x.year})` : ""} · ${x.episodeCount} episodes${parts}`} onClick={() => s.pick(x.number)}>
                    S{x.number}
                  </button>
                );
              })}
              {choices.specials.map((sp) => (
                <button key={`special-${sp.number}`} className={number === sp.number ? "on" : ""} aria-pressed={number === sp.number} title={`${sp.name} · ${sp.episodeCount} special${sp.episodeCount === 1 ? "" : "s"}`} onClick={() => s.pick(sp.number)}>
                  {choices.specials.length > 1 ? sp.name : "Specials"}
                </button>
              ))}
              {choices.upcoming.map((u) => (
                <span key={`upcoming-${u.number}-${u.name}`} className="chip muted" title={`${u.name}${u.year ? ` (${u.year})` : ""} · Unaired / TBA`} aria-disabled="true">
                  S{u.number} TBA
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="tabbar-end">
          <div className="view-pick" role="group" aria-label="Episode layout" ref={viewInd}>
            <button className={view !== "grid" ? "on" : ""} aria-pressed={view !== "grid"} title="Editorial list" aria-label="Editorial list" onClick={() => chooseView("list")}><Icon name="rows" size={15} /></button>
            <button className={view === "grid" ? "on" : ""} aria-pressed={view === "grid"} title="Compact grid" aria-label="Compact grid" onClick={() => chooseView("grid")}><Icon name="grid" size={15} /></button>
          </div>
          {mark && (
            <button type="button" className={`chip ${mark.all ? "on" : ""}`} onClick={mark.toggle} title={mark.all ? `Mark Season ${number} unwatched` : `Mark all Season ${number} episodes watched`}>
              <Icon name="check" size={12} /> {mark.all ? `S${number} watched` : `Mark S${number} watched`}
            </button>
          )}
          {downloads && (
            <>
              <DownloadPrefsPill />
              <SmartOfflinePill canonicalKey={canonicalKey} mediaKey={titleKey} title={d.title} />
              <SeasonButton season={s} downloads={downloads} />
            </>
          )}
        </div>
      </div>

      {downloads?.bar && <SeasonBar number={number} downloads={downloads} />}

      {!s.waiting && s.count === 0 ? (
        <div className="empty" style={{ padding: "40px 0" }}>
          <p>No aired episodes available for this season yet.</p>
          {s.elsewhere != null && (
            <button className="btn glass sm" onClick={() => s.pick(s.elsewhere!)}>Go to Season {s.elsewhere}</button>
          )}
        </div>
      ) : (
        <>
          {jump.useful && (
            <div className="ep-tools">
              {pages.labels && (
                <div className="season-strip" ref={stripRef}>
                  {pages.labels.map((label, p) => (
                    <button key={p} className={p === pages.current ? "on" : ""} onClick={() => s.setPage(p)}>{label}</button>
                  ))}
                </div>
              )}
              <form className="ep-jump" onSubmit={(ev) => { ev.preventDefault(); jump.go(); }}>
                <Icon name="search" size={14} />
                <input value={jump.text} onChange={(ev) => jump.type(ev.target.value)} placeholder="Jump to episode" inputMode="numeric" aria-label="Jump to episode number" />
                {jump.text && <button className="chip" type="submit">Play E{jump.text}</button>}
              </form>
            </div>
          )}

          <div className={`ep-grid swap ${title.switching ? "out" : ""} ${layout}`} key={`${number}-${audio}-${pages.current}`}>
            {s.waiting && Array.from({ length: 6 }, (_, i) => <div key={i} className="ep-card skeleton" />)}
            {!s.waiting && watchedRun > 0 && (
              <button
                type="button"
                className={s.showWatched ? "ep-fold open" : "ep-fold"}
                onClick={() => s.setShowWatched(!s.showWatched)}
                aria-label={`${s.showWatched ? "Hide" : "Show"} ${watchedRun} watched episodes`}
              >
                <Icon name="check" size={14} />
                <span>
                  <strong>Episodes {pages.shown[0].number}–{pages.shown[watchedRun - 1].number}</strong> watched
                </span>
                <em>{s.showWatched ? "Hide" : "Show"}</em>
              </button>
            )}
            {!s.waiting && s.rows.slice(hidden).map((row, i) => row.aired
              ? <AiredEpisode key={row.ep.number} title={title} season={s} row={row} i={i} />
              : <UnairedEpisode key={row.ep.number} title={title} season={s} row={row} i={i} />)}
            {coming && (
              <div className="ep-slot unaired">
                <div className="ep-thumb-wrap">
                  <button type="button" className="ep-thumb-hit" onClick={coming.look} aria-label={`Check Episode ${coming.episode}`}>
                    <div className="ec-th">
                      {d.backdrop && <img src={still780(d.backdrop)} alt="" loading="lazy" decoding="async" className="dim" />}
                      <span className="ec-num">{coming.episode}</span>
                      <span className="ec-ribbon muted">{coming.when}</span>
                    </div>
                  </button>
                </div>
                <div className="ep-card-body">
                  <div className="ep-card-head">
                    <button type="button" className="ec-t" onClick={coming.look}>
                      {coming.title} · Coming next
                    </button>
                  </div>
                  <div className="ec-d">Airs {coming.when}</div>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}

interface EpisodeProps {
  title: TitleModel;
  season: SeasonModel;
  row: EpisodeRow;
  i: number;
}

function UnairedEpisode({ title: { d }, season, row, i }: EpisodeProps) {
  const { ep } = row;
  const still = ep.still ?? still780(d.backdrop);
  const look = () => season.look(row);
  return (
    <div
      className="ep-slot unaired"
      style={delay(i, 8)}
      title={ep.airDate ? `Episode ${ep.number} airs ${fmtDate(ep.airDate)} · Click to check servers anyway` : `Episode ${ep.number} hasn't aired yet · Click to check servers anyway`}
    >
      <div className="ep-thumb-wrap">
        <button type="button" className="ep-thumb-hit" onClick={look} aria-label={`Check Episode ${ep.number}: ${ep.title}`}>
          <div className="ec-th">
            {still && <img src={still} alt="" loading="lazy" decoding="async" className="dim" />}
            <span className="ec-num">{ep.number}</span>
            <span className="ec-ribbon muted">{row.airs}</span>
            {ep.runtime ? <span className="ec-rt">{ep.runtime}m</span> : null}
          </div>
        </button>
      </div>
      <div className="ep-card-body">
        <div className="ep-card-head">
          <button type="button" className="ec-t" onClick={look}>{ep.title}</button>
        </div>
        <div className="ec-d">{row.note}</div>
      </div>
    </div>
  );
}

function AiredEpisode({ title: { d, audio }, season, row, i }: EpisodeProps) {
  const { ep, watched, download } = row;
  const still = ep.still ?? still780(d.backdrop);
  const play = () => season.play(row);
  const markLabel = watched ? `Mark E${ep.number} unwatched` : `Mark E${ep.number} watched`;
  return (
    <div className={`ep-slot ${row.current ? "cur" : ""} ${watched ? "seen" : ""}`} style={delay(i, 8)}>
      <div className="ep-thumb-wrap">
        <button type="button" className="ep-thumb-hit" onClick={play} aria-label={`Play Episode ${ep.number}: ${ep.title}`}>
          <div className="ec-th">
            {still && <img src={still} alt="" loading="lazy" decoding="async" className={ep.still ? "" : "dim"} />}
            <span className="ec-num">{ep.number}</span>
            {row.ribbon && <span className="ec-ribbon">{row.ribbon}</span>}
            {ep.runtime ? <span className="ec-rt">{ep.runtime}m</span> : null}
            <span className="ec-play"><Icon name="play" size={18} /></span>
            {row.part != null && <div className="ec-bar"><i style={{ transform: `scaleX(${row.part})` }} /></div>}
            {download?.percent != null && (
              <div className="ec-dl-bar" aria-hidden>
                <i style={{ transform: `scaleX(${Math.max(0.03, download.percent / 100)})` }} />
              </div>
            )}
          </div>
        </button>
        <button type="button" className={`ep-mark-btn ${watched ? "on" : ""}`} title={markLabel} aria-label={markLabel} onClick={(ev) => { ev.stopPropagation(); season.markEpisode(row); }}>
          <Icon name="check" size={12} />
        </button>
      </div>
      <div className="ep-card-body">
        <div className="ep-card-head">
          <button type="button" className="ec-t" onClick={play}>{ep.title}</button>
          {download && (
            <EpisodeDownloadControl
              detail={d}
              season={season.number}
              ep={ep}
              audio={audio}
              entry={download.entry}
              job={download.job}
              resolving={download.resolving}
              onPlayOffline={() => season.playSaved(row)}
            />
          )}
        </div>
        {(watched || row.minutesLeft != null) && (
          <div className={`ec-status ${watched ? "seen" : ""}`}>
            {row.minutesLeft != null ? `${row.minutesLeft}m left` : "Watched"}
          </div>
        )}
        <div className="ec-d">{row.note}</div>
      </div>
    </div>
  );
}

type Downloads = NonNullable<SeasonModel["downloads"]>;

/** Download the season, or stop what is on its way. */
function SeasonButton({ season: { number, count }, downloads }: { season: SeasonModel; downloads: Downloads }) {
  const { action } = downloads;
  if (action.kind === "saved") {
    return (
      <span className="ep-season-done" title={`All aired episodes in Season ${number} are saved offline`}>
        <Icon name="check" size={13} /> S{number} offline
      </span>
    );
  }
  if (action.kind === "get") {
    return (
      <button type="button" className="btn glass sm ep-season-dl" onClick={downloads.get} title={`Queue ${action.missing} episode${action.missing === 1 ? "" : "s"} in ${downloads.quality} for offline download`}>
        <Icon name="download" size={14} />
        <span>{action.missing < count ? `Download S${number} (${action.missing})` : `Download S${number}`}</span>
      </button>
    );
  }
  if (downloads.confirming) {
    return (
      <div className="ep-season-confirm">
        <button type="button" className="btn glass sm danger" onClick={downloads.end}>Confirm {action.kind} S{number}</button>
        <button type="button" className="btn glass sm" onClick={downloads.keep}>Keep</button>
      </div>
    );
  }
  return action.kind === "stop" ? (
    <button type="button" className="btn glass sm ep-season-dl active" onClick={downloads.stop} title={`Click to stop & clear all Season ${number} downloads`}>
      <span className="mini-spin" />
      <span>{`Stop S${number} (${action.done}/${action.total})`}</span>
    </button>
  ) : (
    <button type="button" className="btn glass sm ep-season-dl active" onClick={downloads.stop} title={`Stop & clear Season ${number} held/paused/failed queue`}>
      <Icon name="x" size={14} />
      <span>Stop S{number} ({action.held})</span>
    </button>
  );
}

function SeasonBar({ number, downloads }: { number: number; downloads: Downloads }) {
  const { progress: p, batch } = downloads;
  const speed = fmtSpeed(p.speedBps);
  return (
    <div className="ep-season-prog" role="region" aria-label={`Season ${number} download progress`}>
      <div className="ep-sp-head">
        <span className="ep-sp-stat">
          <strong>Season {number} offline</strong>
          <small>
            {p.completed} of {p.total} episodes offline
            {batch ? ` · queueing E${batch.currentEp ?? "…"} (${batch.queued}/${batch.total})` : ""}
            {p.active > 0 ? ` · ${p.active} downloading` : ""}
            {p.awaitingQuality > 0 ? ` · ${p.awaitingQuality} awaiting choice` : ""}
            {p.paused > 0 ? ` · ${p.paused} paused` : ""}
            {p.failed > 0 ? ` · ${p.failed} failed` : ""}
            {speed ? ` · ${speed}` : ""}
          </small>
        </span>
        <span className="ep-sp-right">
          {p.awaitingQuality > 0 && (
            <button type="button" className="chip dlq-badge-warn ep-sp-stop" onClick={() => openQualityReviewModal()}>
              <Icon name="info" size={11} /> Review quality ({p.awaitingQuality})
            </button>
          )}
          {p.downloadingQualities.map((q) => <span key={`dl-${q}`} className="dlq-badge-q" title={`Currently downloading in ${q}`}>{q} ↓</span>)}
          {p.downloadedQualities.map((q) => <span key={`sv-${q}`} className="dlq-badge-q verified" title={`Saved offline in ${q}`}>{q}</span>)}
          <b>{Math.round(p.percent)}%</b>
          {p.active > 0 && (
            <button type="button" className="chip ep-sp-stop" title={`Pause active Season ${number} downloads`} onClick={downloads.pause}>
              <Icon name="pause" size={11} /> Pause S{number}
            </button>
          )}
          {(p.paused > 0 || p.failed > 0) && (
            <button type="button" className="chip ep-sp-stop" title={`Resume or retry Season ${number} downloads`} onClick={downloads.resume}>
              <Icon name="play" size={11} /> Resume S{number}
            </button>
          )}
          {downloads.canStop && (downloads.confirming ? (
            <>
              <button type="button" className="chip danger ep-sp-stop" onClick={downloads.end}>Confirm stop</button>
              <button type="button" className="chip ep-sp-stop" onClick={downloads.keep}>Keep</button>
            </>
          ) : (
            <button type="button" className="chip danger ep-sp-stop" title={`Stop & clear all Season ${number} transfers`} onClick={downloads.stop}>
              <Icon name="x" size={11} /> Stop S{number}
            </button>
          ))}
        </span>
      </div>
      <div className="ep-sp-track" aria-hidden>
        <div className="ep-sp-active" style={{ transform: `scaleX(${Math.max(0.01, p.percent / 100)})` }} />
        <div className="ep-sp-done" style={{ transform: `scaleX(${Math.max(0, p.completedPercent / 100)})` }} />
      </div>
    </div>
  );
}

function Saga({ saga }: { saga: NonNullable<TitleModel["saga"]> }) {
  const nav = useNavigate();
  const seen = saga.parts.filter((p) => p.seen).length;
  return (
    <section className="tp-collection" aria-label={saga.name}>
      <div className="tp-col-head">
        <div>
          <span className="overline">Part of the saga</span>
          <h2>{saga.name}</h2>
        </div>
        <span className="shelf-note">
          {seen > 0 ? `${seen}/${saga.parts.length} watched` : `${saga.parts.length} films`}
        </span>
      </div>
      <div className="tp-col-grid">
        {saga.parts.map(({ media, here, seen: watched }, i) => (
          <button
            key={media.key}
            type="button"
            className={`tp-col-card ${here ? "current" : ""} ${watched ? "seen" : ""}`}
            onClick={() => !here && nav(`/title/${encodeKey(media.key)}`, { viewTransition: true, state: seedState(media) })}
            aria-current={here ? "page" : undefined}
          >
            <div className="tp-col-art">
              <Art media={media} variant="poster" size="sm" />
              <span className="tp-col-num">#{i + 1}</span>
              {watched && (
                <span className="tp-col-seen" title="Watched">
                  <Icon name="check" size={11} />
                </span>
              )}
            </div>
            <div className="tp-col-meta">
              <strong>{media.title}</strong>
              <small>
                {media.year ?? "TBA"}
                {here ? " · Viewing" : ""}
              </small>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}

/** On-demand Servers button + anchored drawer keeping hero actions focused and uncluttered. */
function ServersPopover({ title: { req, d, what, ready, unreleased, cinemaOnly, film, hasEpisodes, checkAnyway, playFrom } }: { title: TitleModel }) {
  const [open, setOpen] = useState(false);
  // Lazily activate the source session ONLY when the user opens the Servers popover so browsing
  // Title pages never auto-spawns hidden WebView2 sniffer windows in the background.
  const { snap } = useSourceSession(open ? req : null, 1);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const readyCount = snap?.ready ?? 0;
  const busy = Boolean(snap?.busy);
  // How the search is going is the open panel's to say: a label that changes here would change the
  // button's width and push it onto another line.
  const statusText = req ? null : !ready ? "Loading" : "Unavailable";

  return (
    <div className={`tp-servers-wrap ${open ? "open" : ""}`} ref={wrapRef}>
      <button
        type="button"
        className={`btn glass tp-servers-btn ${open ? "on" : ""}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((o) => !o)}
        title="Inspect streaming servers & quality sources"
      >
        <i className={`tp-srv-dot ${readyCount > 0 ? "ok" : busy ? "busy" : ""}`} aria-hidden />
        <span>Servers</span>
        {statusText && <small>{statusText}</small>}
      </button>

      {open && (
        <div className="tp-servers-pop" role="dialog" aria-label={`Streaming servers for ${d.title}`}>
          {req ? (
            <SmartSource
              req={req}
              detail={d}
              what={what}
              onPlay={(srv) => {
                setOpen(false);
                playFrom(srv);
              }}
            />
          ) : (
            <aside className="smart">
              <div className="h"><span><Icon name="layers" size={16} /> Servers</span></div>
              <div className="smart-note">
                {!ready
                  ? "Finding where this plays…"
                  : unreleased
                    ? d.releaseDate
                      ? `Not out yet — releases ${fmtDate(d.releaseDate)}. Servers will appear once it's available.`
                      : "Not released yet — servers will appear once it's available."
                    : cinemaOnly
                      ? (
                          <>
                            {d.digitalReleaseDate
                              ? `Still in cinemas — digital release ${fmtDate(d.digitalReleaseDate)}. Servers rarely carry it before then.`
                              : "Still in cinemas — servers rarely carry a film before its digital release."}{" "}
                            <button type="button" className="btn glass sm" onClick={checkAnyway}>Check servers anyway</button>
                          </>
                        )
                    : !film && !hasEpisodes
                      ? "No aired episodes available yet."
                      : "Loading season…"}
              </div>
            </aside>
          )}
        </div>
      )}
    </div>
  );
}

/** Technical colophon fact sheet. Rows with no data are left out. */
function Details({ d, anime }: { d: MediaDetail; anime: boolean }) {
  const shown = factsOf(d, anime);
  return (
    <div className="facts">
      {shown.length === 0 ? (
        <p className="muted">Fetching the details…</p>
      ) : (
        <dl>
          {shown.map(([k, v], i) => (
            <div key={k} className="fact" style={{ ["--i" as string]: Math.min(i, 12) }}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="facts-foot">
        {d.imdbId && (
          <button
            type="button"
            className="btn glass sm"
            onClick={() => openExternal(`https://www.imdb.com/title/${d.imdbId}/`)}
          >
            IMDb <Icon name="arrowUR" size={13} />
          </button>
        )}
        {d.homepage && (
          <button
            type="button"
            className="btn glass sm"
            onClick={() => openExternal(d.homepage!)}
          >
            Official site <Icon name="arrowUR" size={13} />
          </button>
        )}
        <span className="muted">
          Data from {d.key.startsWith("anilist:") ? "AniList" : "TMDB"}
          {d.fetchedAt ? ` · updated ${fmtAgo(d.fetchedAt)}` : ""}
        </span>
      </div>
    </div>
  );
}
