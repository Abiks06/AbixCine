import type { SessionSnapshot, SourceSession } from "../sources/session";
import type { StreamCandidate } from "../sources/types";
import { candidateMeetsTargetQuality, rankDownloadOptions } from "./downloadRank";

/**
 * How long servers are looked through while none has the wanted size. Getting to the end of the list
 * takes 16 to 30 s, measured, and the ones with 4K are often the last to answer.
 */
export const SEARCH_LIMIT_MS = 45_000;
/** Servers that keep failing are left out at first. */
const ASK_ALL_AFTER_MS = 2_200;
/** With one server in the wanted size, how long a second gets to turn up as its backup. */
const BACKUP_GRACE_MS = 2_000;

export interface ServerSearchOptions {
  /** Best first. What it leaves out is never chosen. */
  rank?: (candidates: StreamCandidate[]) => StreamCandidate[];
  /** When to settle for what there is, if not after `SEARCH_LIMIT_MS`. */
  limitMs?: number;
  /** Something worth waiting for is still on its way. */
  hold?: (best: StreamCandidate, snap: SessionSnapshot) => boolean;
}

type Session = Pick<SourceSession, "getSnapshot" | "subscribe" | "start" | "checkAll" | "retain" | "release">;

/**
 * Look for a server to download `targetQ` from. Ends as soon as one has it, and otherwise only when
 * every server has answered: the first few to answer are rarely the ones with 4K, and starting from
 * those is how a film that was there in 4K ended up as "1080p?". `done` gives the servers, best
 * first, or null when it was stopped.
 */
export function searchDownloadServers(session: Session, targetQ: number, opts: ServerSearchOptions = {}): { done: Promise<StreamCandidate[] | null>; stop: () => void } {
  const rank = opts.rank ?? ((c: StreamCandidate[]) => rankDownloadOptions(c, targetQ));
  let stop = () => {};
  const done = new Promise<StreamCandidate[] | null>((resolve) => {
    const timers: ReturnType<typeof setTimeout>[] = [];
    let settled = false;
    let askedAll = false;
    let backup = false;
    let unsub = () => {};
    const finish = (stopped: boolean) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      unsub();
      const found = stopped ? null : rank(session.getSnapshot().candidates);
      session.release();
      resolve(found);
    };
    stop = () => finish(true);
    const askAll = () => {
      if (askedAll) return;
      askedAll = true;
      session.checkAll();
    };
    const fits = (c: StreamCandidate) => candidateMeetsTargetQuality(c, targetQ);
    const check = () => {
      if (settled) return;
      const snap = session.getSnapshot();
      const ranked = rank(snap.candidates);
      const good = ranked.filter(fits);
      if (!snap.busy) {
        if (!good.length && !askedAll) {
          askAll();
          if (settled || session.getSnapshot().busy) return;
        }
        return finish(false);
      }
      if (good.length) {
        if (opts.hold?.(ranked[0], snap)) return;
        if (new Set(good.map((c) => c.providerId)).size > 1) return finish(false);
        if (!backup) {
          backup = true;
          timers.push(setTimeout(() => finish(false), BACKUP_GRACE_MS));
        }
      } else if (ranked.length) askAll();
    };

    session.retain();
    session.start(6);
    timers.push(setTimeout(() => !rank(session.getSnapshot().candidates).some(fits) && askAll(), ASK_ALL_AFTER_MS));
    timers.push(setTimeout(() => finish(false), opts.limitMs ?? SEARCH_LIMIT_MS));
    unsub = session.subscribe(check);
    if (settled) unsub();
    else check();
  });
  return { done, stop: () => stop() };
}
