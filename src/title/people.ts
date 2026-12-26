import { crewJobs, type CastMember, type CrewMember } from "../lib/credits";
import type { PersonTarget } from "../lib/person";
import type { MediaDetail } from "../lib/types";
import { largePhoto, realPhoto } from "./photo";
import { castPerson, crewPerson, sourceOf } from "./rules";

/** Someone in a title's Details. */
export interface Listed {
  name: string;
  /** Who they play, or what they did. Empty when it isn't known. */
  role: string;
  /** For the list. */
  face?: string;
  /** Large, for the side of the page. Without one the title's own picture stays there. */
  photo?: string;
  /** Anime: who gives this character their voice. */
  voice?: { name: string; face?: string };
  /** Whose card to open. A character nobody is known to voice has none. */
  who?: PersonTarget;
}

export interface Group {
  title: string;
  people: Listed[];
}

/** Said the way people say it, where the credits use a trade name. */
const PLAIN: Record<string, string> = {
  "Director of Photography": "Cinematographer",
  "Original Music Composer": "Composer",
  Music: "Composer",
  Novel: "Wrote the novel",
};
const didWhat = (c: CrewMember) => crewJobs(c).map((job) => PLAIN[job] ?? job).join(", ");

function inCast(c: CastMember, anime: boolean): Listed {
  const pictures = { face: realPhoto(c.photo), photo: largePhoto(c.photo) };
  if (sourceOf(c, anime) !== "anilist") return { name: c.name, role: c.character ?? "", ...pictures, who: castPerson(c, anime) };
  // An anime is known by its characters: here `name` and `photo` are the character's, and `character` is
  // how large the part is.
  if (!c.actor) return { name: c.name, role: c.character ? `${c.character} character` : "", ...pictures };
  const face = realPhoto(c.actorPhoto);
  return {
    name: c.name,
    role: `Voiced by ${c.actor}`,
    ...pictures,
    voice: { name: c.actor, face },
    who: { ...castPerson(c, anime), photo: face, role: `Voice of ${c.name}` },
  };
}

const behind = (c: CrewMember, anime: boolean): Listed => {
  const role = didWhat(c);
  return { name: c.name, role, face: realPhoto(c.photo), photo: largePhoto(c.photo), who: { ...crewPerson(c, anime, role), photo: realPhoto(c.photo) } };
};

/** Everyone known for a title, in the order they are listed: who is in it, then who made it. */
export function peopleOf(d: Pick<MediaDetail, "cast" | "crew">, anime: boolean): Group[] {
  const cast = d.cast.map((c) => inCast(c, anime));
  return [
    { title: cast.some((p) => p.voice) ? "Characters and voices" : "Cast", people: cast },
    { title: "Behind the camera", people: d.crew.map((c) => behind(c, anime)) },
  ].filter((g) => g.people.length > 0);
}

/** How many of a group to show at first. Hiding only a few behind "Show all" would save nobody anything. */
export const atFirst = (count: number) => (count > 15 ? 12 : count);
