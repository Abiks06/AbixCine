import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { SectionHead } from "../components/SectionHead";
import { groupDownloadedTitles, useDownloadedItems } from "../lib/downloads";
import { useOnlineStatus } from "../lib/online";
import { useProgressStore } from "../lib/progress";
import { LocalCard } from "./OnThisPc";
import { localTitles, sortTitles } from "./titles";

/** The downloads on the classic Home, what is being watched first. */
export function SavedStrip({ limit }: { limit: number }) {
  const nav = useNavigate();
  const online = useOnlineStatus();
  const items = useDownloadedItems();
  const progress = useProgressStore();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- progress: watching one moves it
  const titles = useMemo(() => sortTitles(localTitles(groupDownloadedTitles(items), []), "watching"), [items, progress]);
  if (!titles.length) return null;
  return (
    <section className="shelf">
      <SectionHead eyebrow={online ? undefined : "You're offline · these play now"} title="On" accentWord="this PC" to={titles.length > limit ? "/library?tab=offline" : undefined} />
      <div className="lc-grid">
        {titles.slice(0, limit).map((t) => (
          <LocalCard key={t.id} title={t} open={false} onOpen={(id) => nav(`/library?tab=offline&open=${encodeURIComponent(id)}`, { viewTransition: true })} />
        ))}
      </div>
    </section>
  );
}
