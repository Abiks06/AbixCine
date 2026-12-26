import type { PersonHit } from "./tmdb";

/** What someone does, in a word. */
const JOBS: Record<string, string> = { Acting: "Actor", Directing: "Director", Writing: "Writer", Production: "Producer", Sound: "Composer", Camera: "Cinematographer" };
export const personJob = (p: PersonHit) => (p.department ? JOBS[p.department] ?? p.department : undefined);
