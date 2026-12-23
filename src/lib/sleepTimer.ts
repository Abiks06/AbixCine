/**
 * The timed sleep timer. The Watch page mounts a new player for each episode, and "pause in 45
 * minutes" has to outlast that; it ends when it fires, is turned off, or the viewer leaves the player.
 * (See lib/stillWatching for the same reason to keep it here.)
 */
let endsAt: number | null = null;

export const keepSleepTimer = (at: number | null) => {
  endsAt = at;
};

/** The running timer, for the next episode's player. One that ran out in between still has to fire. */
export const keptSleepTimer = (): number | null => endsAt;
