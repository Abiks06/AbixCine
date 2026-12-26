import { GENRES, sameGenre } from "../lib/genre";
import type { HotEntry } from "../lib/hot";
import { type HomeItem, Names, type TitleRow } from "../lib/homeRows";
import { isUnreleasedMedia } from "../lib/normalizer";
import type { RecommendationRow } from "../lib/recommend";
import type { Lane } from "../lib/taste";
import type { Media } from "../lib/types";

/** The rows of Films, Series and Anime, in the order they are shown. */
export const SECTION_ROWS = ["hot", "because", "new", "maker", "service", "theme", "genre", "because2", "actor", "local", "collection", "gems", "popular", "top"] as const;
type SectionRowId = (typeof SECTION_ROWS)[number];
/** The rows of one genre. */
export const GENRE_ROWS = ["popular", "new", "top"] as const;
type GenreRowId = (typeof GENRE_ROWS)[number];

/** What one of the page's titles is called, and several. */
export const SECTION: Record<Lane, { name: string; many: string; path: string; airing: string }> = {
  film: { name: "Films", many: "films", path: "/movies", airing: "In cinemas now" },
  series: { name: "Series", many: "series", path: "/series", airing: "On the air" },
  anime: { name: "Anime", many: "anime", path: "/anime", airing: "Airing this season" },
};

const ROW_MAX = 20;
/** Fewer than this is no row to go through. */
const ROW_MIN = 4;

type Titles = readonly Media[] | undefined;
export interface SectionInput {
  lane: Lane;
  /** This week's chart, the first one first. */
  hot: readonly HotEntry[] | undefined;
  airing: Titles;
  popular?: Titles;
  top: Titles;
  service?: { id: number; name: string; items: readonly Media[]; pick: TitleRow["pick"] };
  genre?: { name: string; items: readonly Media[] };
  local?: { country: string; items: readonly Media[] };
  /** The rows made from their history, given what the page already shows. */
  personal: (taken: (m: Media) => boolean) => readonly RecommendationRow[];
  /** "Not interested". */
  turnedAway: ReadonlySet<string>;
  /** Watched, or being watched. */
  seen: (m: Media) => boolean;
}

const ANY_GENRE = Object.values(GENRES).flat();
/** The recommender names a row in two parts, for the old look's lettering. */
function nameOf(r: RecommendationRow): string {
  if (r.kind === "because") return `${r.eyebrow} ${r.accentWord}`;
  if (r.kind === "gems") return "Hidden gems";
  // Two genres they like, or a subject such as "Time Travel" with a genre that says little beside it.
  if (r.kind === "theme") return r.accentWord !== "for you" && ANY_GENRE.some((g) => sameGenre(g, r.title)) ? `${r.title} with ${r.accentWord}` : `${r.title} for you`;
  return `${r.title} ${r.accentWord}`;
}

/** Put rows together, no title in two of them. */
function collector<Id extends string>(turnedAway: ReadonlySet<string>) {
  const used = new Names();
  const rows: Partial<Record<Id, TitleRow>> = {};
  const canShow = (m: Media) => Boolean(m.poster || m.backdrop) && !turnedAway.has(m.key) && !isUnreleasedMedia(m);
  const put = (id: Id, title: string, items: readonly HomeItem[], x: { min?: number; whole?: boolean } & Pick<TitleRow, "of" | "pick"> = {}) => {
    const { min = ROW_MIN, whole, ...rest } = x;
    const own = new Names();
    const kept: HomeItem[] = [];
    for (const it of items) {
      if (kept.length >= ROW_MAX) break;
      if (!canShow(it.media) || own.has(it.media) || (!whole && used.has(it.media))) continue;
      own.add(it.media);
      kept.push(it);
    }
    if (kept.length < min) return;
    kept.forEach((it) => used.add(it.media));
    rows[id] = { id, title, items: kept, ...rest };
  };
  return { used, rows, put };
}
const plain = (xs: Titles): HomeItem[] => (xs ?? []).map((media) => ({ media }));

/**
 * One section: this week's chart first, then what is made for them and what is out now, one row at a
 * time. None of them empty and no title twice, except on a streaming service: its list is an answer
 * to a question of its own, and one with its best titles missing would be wrong.
 */
export function buildSectionRows({ lane, hot, airing, popular, top, service, genre, local, personal, turnedAway, seen }: SectionInput): TitleRow[] {
  const { used, rows, put } = collector<SectionRowId>(turnedAway);
  const unseen = (xs: Titles) => plain(xs?.filter((m) => !seen(m)));
  // The chart is the week's own: what they have watched keeps its place in it.
  put("hot", "Hot right now", (hot ?? []).map((h, i) => ({ media: h.media, note: `Number ${i + 1}${h.tag ? `, ${h.tag.charAt(0).toLowerCase()}${h.tag.slice(1)}` : " this week"}` })), { min: 1 });
  put("new", SECTION[lane].airing, unseen(airing), { min: 1 });

  for (const r of personal(used.has)) {
    const id: SectionRowId = r.kind === "director" || r.kind === "studio" ? "maker" : r.kind === "because" && rows.because ? "because2" : r.kind;
    if (!rows[id]) put(id, nameOf(r), plain(r.items), { min: 2 });
  }
  if (service) put("service", `Popular on ${service.name}`, plain(service.items), { min: 1, whole: true, of: String(service.id), pick: service.pick });
  if (genre) put("genre", `${genre.name} ${SECTION[lane].many}`, unseen(genre.items));
  if (local) put("local", `Popular in ${local.country}`, unseen(local.items));
  put("popular", "All-time popular", unseen(popular));
  put("top", "Top rated", unseen(top), { min: 1 });
  return SECTION_ROWS.flatMap((id) => rows[id] ?? []);
}

/** One genre. What they have watched stays: this is where they come to look for something they know, too. */
export function buildGenreRows(lists: Partial<Record<GenreRowId, readonly Media[]>>, turnedAway: ReadonlySet<string>): TitleRow[] {
  const { rows, put } = collector<GenreRowId>(turnedAway);
  put("popular", "Popular", plain(lists.popular), { min: 1 });
  put("top", "Top rated", plain(lists.top), { min: 1 });
  put("new", "New", plain(lists.new), { min: 1 });
  return GENRE_ROWS.flatMap((id) => rows[id] ?? []);
}
