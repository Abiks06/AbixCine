import { useOpenPerson } from "../lib/person";
import type { PersonHit } from "../lib/tmdb";

const JOBS: Record<string, string> = { Acting: "Actor", Directing: "Director", Writing: "Writer", Production: "Producer", Sound: "Composer", Camera: "Cinematographer" };
export const personJob = (p: PersonHit) => (p.department ? JOBS[p.department] ?? p.department : undefined);

/** People whose name matches a search: who they are and what you'd know them from. */
export function PeopleRow({ people, onOpen }: { people: readonly PersonHit[]; onOpen?: () => void }) {
  const open = useOpenPerson();
  if (!people.length) return null;
  return (
    <section className="people-row" aria-label="People">
      {people.map((p) => (
        <button
          key={p.id}
          type="button"
          className="people-chip"
          onClick={() => {
            onOpen?.();
            open({ id: p.id, source: "tmdb", name: p.name, photo: p.photo, role: personJob(p) });
          }}
        >
          <span className="people-av" style={p.photo ? { backgroundImage: `url(${p.photo})` } : undefined} />
          <span className="people-txt">
            <strong>{p.name}</strong>
            <small>{[personJob(p), p.knownFor.slice(0, 2).join(", ")].filter(Boolean).join(" · ")}</small>
          </span>
        </button>
      ))}
    </section>
  );
}
