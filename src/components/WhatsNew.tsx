import { useState } from "react";
import { noteLines } from "../lib/releaseNotes";

/** How many points show before someone asks for the rest. */
const FEW = 3;

/** What a new version brings. It belongs above or beside every button that installs one, to be read before it is pressed. */
export function WhatsNew({ notes }: { notes?: string }) {
  const [all, setAll] = useState(false);
  const [about, ...points] = noteLines(notes);
  if (!about) return <p className="whats-new">This version came without a description.</p>;
  return (
    <div className="whats-new">
      <div className="wn-text">
        <p>{about}</p>
        {points.length > 0 && <ul>{(all ? points : points.slice(0, FEW)).map((p, i) => <li key={i}>{p}</li>)}</ul>}
      </div>
      {points.length > FEW && (
        <button type="button" className="link-btn" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${points.length} changes`}
        </button>
      )}
    </div>
  );
}
