import { type CSSProperties, Fragment, useState } from "react";
import { Link } from "react-router-dom";
import { kindLabel } from "../../components/Card";
import { CollectionPicker } from "../../components/CollectionPicker";
import { DownloadMenu } from "../../components/DownloadMenu";
import { Icon } from "../../components/Icon";
import { RateButtons } from "../../components/RateButtons";
import { SmartSource } from "../../components/SmartSource";
import { openExternal } from "../../lib/external";
import { fmtAgo, fmtDate, fmtMoney } from "../../lib/format";
import { genreHref } from "../../lib/genre";
import { useOpenPerson } from "../../lib/person";
import { isYouTubeId } from "../../lib/trailer";
import { boxOffice, crewPerson, factsOf, leads, niceStatus } from "../rules";
import type { TitleModel } from "../useTitle";
import { Sheet } from "../../home/Over";
import { endsWords } from "./words";

/** What people need now and then: getting it, choosing where it plays from, their say on it, and all there is to know. */
export function More({ t, mediaKey, onTrailer, onClose }: { t: TitleModel; mediaKey: string; onTrailer: () => void; onClose: () => void }) {
  const { d, anime } = t;
  const openPerson = useOpenPerson();
  const [servers, setServers] = useState(false);
  const makers = leads(d);
  const money = boxOffice(d);
  const most = money ? Math.max(money.budget, money.revenue) : 1;
  const bar = (n: number) => ({ transform: `scaleX(${Math.max(0.03, n / most)})` }) as CSSProperties;
  const facts = factsOf(d, anime);
  const rest = [d.certification && `Age rating ${d.certification}`, t.hotRank?.label, t.film && t.endsAt && endsWords(t.endsAt)].filter(Boolean);
  const from = d.key.startsWith("anilist:") ? "AniList" : "TMDB";
  const votes = d.voteCount ? ` from ${d.voteCount.toLocaleString()} votes` : "";

  return (
    <Sheet title={d.title} onClose={onClose}>
      <section className="nt-do">
        {t.req && <DownloadMenu req={t.req} detail={d} what={t.what} />}
        <div className="nt-acts">
          {isYouTubeId(d.trailerYouTubeId) && (
            <button type="button" className="nh-side word" onClick={onTrailer} aria-haspopup="dialog"><Icon name="film" size={18} /> Watch trailer</button>
          )}
          {!t.unreleased && <RateButtons media={d} aliases={[mediaKey, d.canonicalKey]} />}
          <CollectionPicker media={d} />
        </div>
        <button type="button" className="nt-fold" aria-expanded={servers} onClick={() => setServers((x) => !x)}>
          <span>Quality and servers</span>
          <Icon name="chevR" size={18} />
        </button>
        {/* Looking for servers starts here, never by itself: it costs time and network. */}
        {servers && (t.req ? <SmartSource req={t.req} detail={d} what={t.what} onPlay={t.playFrom} /> : <NoServers t={t} />)}
      </section>

      <section>
        <h3>About</h3>
        {d.tagline && <p className="nt-tag">{d.tagline}</p>}
        {d.overview && <p>{d.overview}</p>}
        {d.originalTitle && d.originalTitle !== d.title && <p>Original title: {d.originalTitle}</p>}
        <p>{[kindLabel(d.kind, d.format), d.seasonLabel, d.status && niceStatus(d.status).toLowerCase()].filter(Boolean).join(", ")}</p>
        {/* On the first view too, but a short window may have no room for them there. */}
        {rest.length > 0 && <p>{rest.join(", ")}</p>}
        {d.genres.length > 0 && (
          <p>
            {d.genres.map((g, i) => {
              const href = genreHref(d.key, g);
              return <Fragment key={g}>{i > 0 && ", "}{href ? <Link to={href} viewTransition title={`Browse ${g}`}>{g}</Link> : g}</Fragment>;
            })}
          </p>
        )}
        {d.rating ? <p>Rated {d.rating.toFixed(1)} out of 10 on {from}{votes}</p> : null}
      </section>

      {makers.length > 0 && (
        <section>
          <h3>Made by</h3>
          <div className="nt-makers">
            {makers.map(({ role, person }) => (
              <button key={`${role}-${person.name}`} type="button" onClick={() => openPerson(crewPerson(person, anime, role))}>
                {person.photo ? <img src={person.photo} alt="" loading="lazy" /> : <b aria-hidden>{person.name[0]}</b>}
                <span><small>{role}</small>{person.name}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {money && (
        <section>
          <h3>Box office</h3>
          <p className="nt-big">{money.ratio.toFixed(1)}× what it cost</p>
          <dl className="nt-money">
            <dt>Cost</dt><dd><i style={bar(money.budget)} /></dd><dd>{fmtMoney(money.budget)}</dd>
            <dt>Made</dt><dd><i style={bar(money.revenue)} /></dd><dd>{fmtMoney(money.revenue)}</dd>
          </dl>
        </section>
      )}

      <section>
        <h3>Details</h3>
        {facts.length > 0 ? (
          <dl className="nt-facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
        ) : (
          <p>Fetching the details…</p>
        )}
        <div className="nt-acts">
          {d.imdbId && <button type="button" className="nh-side word" onClick={() => openExternal(`https://www.imdb.com/title/${d.imdbId}/`)}>IMDb <Icon name="arrowUR" size={16} /></button>}
          {d.homepage && <button type="button" className="nh-side word" onClick={() => openExternal(d.homepage!)}>Official site <Icon name="arrowUR" size={16} /></button>}
        </div>
        <p>Data from {from}{d.fetchedAt ? `, updated ${fmtAgo(d.fetchedAt)}` : ""}</p>
      </section>
    </Sheet>
  );
}

/** Why there is nothing to choose from. */
function NoServers({ t }: { t: TitleModel }) {
  const { d } = t;
  if (!t.ready) return <p>Finding where this plays…</p>;
  if (t.unreleased) return <p>{d.releaseDate ? `It comes out on ${fmtDate(d.releaseDate)}. Servers appear once it does.` : "It isn't out yet. Servers appear once it is."}</p>;
  if (t.cinemaOnly) {
    return (
      <>
        <p>{d.digitalReleaseDate ? `It is still in cinemas and comes to streaming on ${fmtDate(d.digitalReleaseDate)}. Servers rarely have it before then.` : "It is still in cinemas. Servers rarely have a film before it comes to streaming."}</p>
        <button type="button" className="nh-side word" onClick={t.checkAnyway}>Look anyway</button>
      </>
    );
  }
  return <p>{!t.film && !t.hasEpisodes ? "No episodes are out yet." : "Finding where this plays…"}</p>;
}
