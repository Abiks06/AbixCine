import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { waitForReachable } from "../lib/connectivity";
import { useSettings } from "../lib/settings";
import type { PlaybackRequest } from "../lib/types";
import { acquireSession, invalidateSessions, sessionKey, type SessionSnapshot, type SourceSession } from "./session";

const noSub = () => () => {};
const noSnap = (): SessionSnapshot | null => null;

/**
 * The shared source session for a request, started and kept alive while this component is
 * mounted. `want` is how many ready streams to aim for (1 to preview, 3 to play with backups).
 * `ownFirst` when a file on this PC was asked for: servers are only asked if it isn't there.
 * `recheck()` throws the session away and looks again from scratch.
 */
export function useSourceSession(req: PlaybackRequest | null, want = 1, ownFirst = false) {
  const settings = useSettings();
  const [epoch, setEpoch] = useState(0);
  const key = req ? sessionKey(req, settings) : "";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const session: SourceSession | null = useMemo(() => (req ? acquireSession(req) : null), [key, epoch]);

  useEffect(() => {
    if (!session) return;
    session.retain();
    session.start(want, { ownFirst });
    return () => session.release();
  }, [session, want, ownFirst]);

  const snap = useSyncExternalStore(session?.subscribe ?? noSub, session?.getSnapshot ?? noSnap);
  const recheck = useCallback(() => {
    invalidateSessions(true);
    setEpoch((n) => n + 1);
  }, []);

  // Servers asked while the connection was down said nothing about this title. Keep trying the line,
  // and once it's back the session asks them again by itself, without disturbing what plays.
  const hurtByOffline = !!snap?.offline;
  useEffect(() => {
    if (!hurtByOffline) return;
    const ctl = new AbortController();
    void waitForReachable(ctl.signal).then((back) => {
      if (back) session?.backOnline();
    });
    return () => ctl.abort();
  }, [session, hurtByOffline]);
  return { session, snap, recheck };
}
