import { anilistDetail, type AnimeList, animeLists, hasAnimeList } from "../lib/anilist";
import { isKept } from "../lib/cache";
import { getDetail, peekDetail } from "../lib/catalog";
import type { Ask } from "../lib/moreRows";
import { waitFor } from "../lib/requests";
import { hasDiscovered, isTmdbShared, localTitles, providerTitles, tmdbDiscover } from "../lib/tmdb";
import { runLookup } from "../lib/useRecommendations";
import type { Answer, Source } from "./more";

/** A minute's requests that these rows may bring the total to. The rest is for what someone opens. */
const MOST = { tmdb: { shared: 100, own: 900 }, anilist: 18 };
/** Minutes a list is kept. */
const KEEP = 720;

const isAnime = (a: Ask) => a.from === "studio" || a.from === "anime" || (a.from === "person" && a.source === "anilist") || (a.from === "like" && a.key.startsWith("anilist:"));

async function load(ask: Ask, page: number, beside: readonly Ask[]): Promise<Answer> {
  switch (ask.from) {
    case "like": {
      // An anime's own entry is one request; its whole story, which its page shows, is several.
      const d = await (isAnime(ask) ? anilistDetail(ask.key) : getDetail(ask.key));
      // Under the key it has in their history.
      return { items: d.related, detail: { ...d, key: ask.key } };
    }
    case "person":
      return { items: (await runLookup({ kind: ask.as, source: ask.source, id: ask.id, name: ask.name, role: ask.role, weight: 1 }))?.person?.items ?? [] };
    case "studio":
      return { items: (await runLookup({ kind: "studio", id: ask.id, name: ask.name, weight: 1 }))?.person?.items ?? [] };
    case "saga":
      return { items: (await runLookup({ kind: "collection", id: ask.id }))?.collection?.parts ?? [] };
    case "list":
      return { items: await tmdbDiscover(ask.kind, page > 1 ? { ...ask.params, page } : ask.params, KEEP) };
    case "service":
      return { items: await providerTitles(ask.kind, ask.id) };
    case "country":
      return { items: await localTitles(ask.kind, ask.code) };
    case "anime": {
      const lists = [page > 1 ? { ...ask.list, page } : ask.list, ...beside.flatMap((b): AnimeList[] => (b.from === "anime" ? [b.list] : []))];
      return { items: (await animeLists(lists))[0] };
    }
    case "held":
      return { items: [] };
  }
}

const atHand = (a: Ask) =>
  a.from === "held" || (a.from === "list" && hasDiscovered(a.kind, a.params, KEEP)) || (a.from === "anime" && hasAnimeList(a.list)) || (a.from === "like" && Boolean(peekDetail(a.key)));

function kept(a: Ask): boolean {
  switch (a.from) {
    case "like": {
      const [from, ...id] = a.key.split(":");
      return isKept(`${from}:detail`, id.join(":"));
    }
    case "person":
      return isKept(a.source === "tmdb" ? "tmdb:person" : "anilist:staff", a.id);
    case "studio":
      return isKept("anilist:studio", a.id);
    case "saga":
      return isKept("tmdb:collection", a.id);
    case "list":
      return isKept("tmdb:discover", `${a.kind}:${JSON.stringify(a.params)}`);
    case "anime":
      return isKept("anilist:list", JSON.stringify(a.list));
    // What a service or a country has to offer is no use without internet.
    default:
      return false;
  }
}

/** The catalogues, within their limits. */
export const catalogues: Source = {
  load,
  kept,
  wait: (ask) => (atHand(ask) ? 0 : isAnime(ask) ? waitFor("anilist", MOST.anilist) : waitFor("tmdb", isTmdbShared() ? MOST.tmdb.shared : MOST.tmdb.own)),
};
