/**
 * "Still watching?" — after a few episodes have started on their own with nobody touching the
 * app, the next autoplay waits for a yes. It stops a binge from running all night in an empty room
 * (and burning a metered connection), without nagging anyone who is actually there: any key,
 * click or scroll resets the count.
 *
 * Module state on purpose: the Watch page remounts the player for each episode, and the streak has
 * to survive that, but not an app restart.
 */
export const STILL_WATCHING_AFTER = 3;

let streak = 0;

/** Someone pressed a key, clicked or scrolled: they are here. */
export function noteUserInput() {
  streak = 0;
}

/** An episode ended and the next one is starting by itself. */
export function noteAutoAdvance() {
  streak += 1;
}

/** True when the next autoplay should ask first. */
export function autoplayHeld() {
  return streak >= STILL_WATCHING_AFTER;
}

/** Episodes that started on their own in a row (for the prompt's wording). */
export function autoStreak() {
  return streak;
}
