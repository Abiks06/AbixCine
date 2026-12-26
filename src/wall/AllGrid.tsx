import { useEffect, useRef, useSyncExternalStore } from "react";
import { kindLabel } from "../components/Card";
import { everything, moreTitles, onMoreTitles } from "../home/everything";
import type { Media } from "../lib/types";
import { TitleGrid } from "./TitleGrid";

/** All the wall's titles as an ordinary page, for a PC that can't draw the wall. */
export function AllGrid({ own, turnedAway, loading, online, onClose }: { own: readonly Media[]; turnedAway: ReadonlySet<string>; loading: boolean; online: boolean; onClose: () => void }) {
  const more = useSyncExternalStore(onMoreTitles, moreTitles);
  // Titles that arrive join at the end: nothing moves away from under them.
  const held = useRef<readonly Media[]>([]);
  const titles = online ? everything([...held.current, ...own], more, turnedAway) : everything(own, [], turnedAway);
  useEffect(() => {
    held.current = titles;
  });
  return (
    <TitleGrid
      name="All titles"
      titles={titles}
      noteOf={(m) => [m.year, kindLabel(m.kind, m.format)].filter(Boolean).join("  ")}
      none={<p role="status">{loading ? "Loading titles" : online ? "There are no titles to show right now." : "You're offline, and nothing is downloaded on this PC yet."}</p>}
      onClose={onClose}
    />
  );
}
