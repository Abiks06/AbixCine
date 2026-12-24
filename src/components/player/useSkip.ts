import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chapterTicks, chapterTitleAt, preferFileSkip, skipFromChapters, type Chapter } from "../../lib/chapters";
import { fetchSkipSegments, mergeSkipRanges, type SkipSegments } from "../../lib/skipSegments";
import type { PlayerController } from "../../player/controller";
import { usePlayerStore } from "../../player/usePlayerStore";
import { usePlayhead } from "../Playhead";
import type { PlayerMedia } from "./shared";

/** How long "Watch intro" stays up after the intro was skipped by itself. */
const REWATCH_MS = 8000;

/** The chapters inside a file on this PC. `ready` once it has answered, with some or none. */
function useChapters(path: string | undefined): { chapters: Chapter[]; ready: boolean } {
  const [found, setFound] = useState<{ path: string; list: Chapter[] } | null>(null);
  useEffect(() => {
    if (!path || !isTauri()) return;
    let live = true;
    const done = (list: Chapter[]) => {
      if (live) setFound({ path, list });
    };
    invoke<Chapter[]>("probe_local_chapters", { path }).then(done, () => done([]));
    return () => {
      live = false;
    };
  }, [path]);
  const mine = found && found.path === path ? found : null;
  return { chapters: mine?.list ?? NO_CHAPTERS, ready: !path || !isTauri() || !!mine };
}
const NO_CHAPTERS: Chapter[] = [];

/** Intro and credits: where they are, and skipping them. Also the file's chapters on the seek bar. */
export function useSkip(pc: PlayerController, o: { media?: PlayerMedia; season?: number; episode?: number; auto: boolean }) {
  const { source: cur, duration: dur } = usePlayerStore(pc.store);
  const { media, season, episode, auto } = o;
  const isEmbed = cur?.kind === "embed";
  const { chapters, ready } = useChapters(cur?.localPath);
  // Whole seconds: a live duration that wobbles must not compute (or ask) again.
  const wholeDur = Math.round(dur);
  const fileSkip = useMemo(() => skipFromChapters(chapters, wholeDur > 0 ? wholeDur : undefined), [chapters, wholeDur]);
  const ticks = useMemo(() => chapterTicks(chapters, wholeDur), [chapters, wholeDur]);

  const [fetched, setFetched] = useState<SkipSegments | null>(null);
  const durRef = useRef(dur);
  durRef.current = dur;
  // Asked again once the length is known: AniSkip matches on it, and the first ask comes before that.
  const lengthKnown = Math.round(dur / 10);
  const url = cur?.url;
  const complete = Boolean((cur?.skip?.intro && cur.skip.outro) || (fileSkip.intro && fileSkip.outro));
  const { kind, tmdbId, imdbId, malId } = media ?? {};
  useEffect(() => {
    setFetched(null);
    // A local file asks online only after its own chapters had their say.
    if (!url || isEmbed || complete || !ready || (!tmdbId && !imdbId && !malId)) return;
    const ctl = new AbortController();
    const { req } = pc.session;
    fetchSkipSegments(
      {
        kind,
        tmdbId,
        imdbId,
        // The part of the season this episode is in has its own MAL entry, and counts from 1 again.
        malId: req.media.malId ?? malId,
        malEpisode: req.courEpisode,
        season,
        episode,
        durationSec: durRef.current > 0 ? durRef.current : undefined,
      },
      { signal: ctl.signal },
    )
      .then((res) => {
        if (!ctl.signal.aborted) setFetched(res);
      })
      .catch(() => {});
    return () => ctl.abort();
  }, [pc, url, isEmbed, complete, ready, kind, tmdbId, imdbId, malId, season, episode, lengthKnown]);

  // The source's own ranges, then the file's chapters, then the online lookup.
  const sk = useMemo(() => mergeSkipRanges(cur?.skip, preferFileSkip(fileSkip, fetched)), [cur?.skip, fileSkip, fetched]);
  const intro = sk?.intro;
  const outro = sk?.outro;
  const outroEnd = outro && (Number.isFinite(outro[1]) ? outro[1] : dur > 0 ? dur : Infinity);
  const inIntro = usePlayhead(pc.playhead, (t) => !isEmbed && !!intro && t >= intro[0] && t < intro[1] - 1.5);
  const inOutro = usePlayhead(pc.playhead, (t) => !isEmbed && !!outro && outroEnd != null && t >= outro[0] && t < outroEnd - 1.5);

  const skipActive = useCallback(() => {
    const to = inIntro ? intro?.[1] : inOutro ? outro?.[1] : undefined;
    if (to == null || !pc.video.current) return;
    const end = pc.position().duration;
    const target = end ? Math.min(Math.max(0, end - 0.25), to) : to;
    if (!Number.isFinite(target)) return;
    pc.seek(target);
    pc.notify(inIntro ? "Skipped intro" : "Skipped credits");
  }, [pc, inIntro, inOutro, intro, outro]);

  // By itself once per episode, so going back to watch it (or another server) doesn't skip it again.
  const skipped = useRef(false);
  const [rewatchAt, setRewatchAt] = useState<number | null>(null);
  useEffect(() => {
    if (!auto || !inIntro || !intro || skipped.current) return;
    skipped.current = true;
    skipActive();
    setRewatchAt(intro[0]);
  }, [auto, inIntro, intro, skipActive]);
  useEffect(() => {
    if (rewatchAt == null) return;
    const t = setTimeout(() => setRewatchAt(null), REWATCH_MS);
    return () => clearTimeout(t);
  }, [rewatchAt]);

  return {
    intro,
    outro,
    ticks,
    inIntro,
    inOutro,
    skipActive,
    /** Offered for a moment after an automatic skip. */
    rewatch:
      rewatchAt == null || inIntro || inOutro
        ? undefined
        : () => {
            pc.seek(rewatchAt);
            setRewatchAt(null);
          },
    /** What the scrubber tooltip calls the stretch you're pointing at. */
    partAt: (t: number) =>
      intro && t >= intro[0] && t < intro[1] ? "Intro" : outro && t >= outro[0] && t < outro[1] ? "Credits" : chapterTitleAt(chapters, t),
  };
}
