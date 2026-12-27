import { bufferedTotal, createStartGuard, isStarvedWhilePaused, isStuck, START_CAP_MS } from "../lib/playbackWatch";

const START_TIMEOUT = 20_000;
const STALL_TIMEOUT = 15_000;
const LOCAL_STALL_TIMEOUT = 30_000;
/** A server that was silent before the film ran out has used up its time, all but this. */
const LAST_CHANCE = 3_000;
/** While the viewer has it paused nobody is waiting, so a slow server gets longer. */
const PAUSED_STALL_TIMEOUT = 30_000;
/** Overdue by this much: the computer slept. */
const SLEPT_MS = 5000;

export interface WatchdogHost {
  video(): HTMLVideoElement | null;
  started(): boolean;
  /** Paused on purpose before anything played: nothing is late. */
  held(): boolean;
  /** Playing a file from this PC. */
  local(): boolean;
  /** Finding a torrent's peers, or a new link for an expired one, takes longer than reaching a server. */
  slowStart(): boolean;
  /** Another server is known to work. */
  backupReady(): boolean;
  /** How long the server has left a request unanswered. */
  silentFor(): number;
  /** Which opening of a stream this is. A timer set for an earlier one does nothing. */
  run(): number;
  stuck(why: string, run: number): void;
}

/**
 * A server that passed its checks can still fail to start, or stall for good halfway. This is the
 * one timer that notices, so the player moves on at the same spot instead of spinning forever.
 */
export class Watchdog {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private guard = createStartGuard();
  /** A segment came in since the timer was set. */
  private fed = false;

  constructor(private host: WatchdogHost) {}

  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  arm() {
    this.clear();
    const { host } = this;
    const v = host.video();
    if (!v || host.held()) return;
    const run = host.run();
    if (v.paused && host.started()) return this.armPaused(v, run);
    const wait = host.started() ? (host.local() ? LOCAL_STALL_TIMEOUT : Math.max(LAST_CHANCE, STALL_TIMEOUT - host.silentFor())) : this.guard.left(performance.now());
    const dueAt = Date.now() + wait;
    this.timer = setTimeout(() => {
      if (run !== host.run() || host.held()) return;
      // The stream had no chance to load while the computer slept, so it gets one now.
      if (Date.now() - dueAt > SLEPT_MS) {
        if (!host.started()) this.guard.reset(performance.now(), START_TIMEOUT);
        this.arm();
        return;
      }
      const now = host.video();
      if (now && isStuck({ started: host.started(), paused: now.paused, readyState: now.readyState })) {
        host.stuck(host.started() ? "stalled" : "didn't start", run);
      }
    }, wait);
  }

  /**
   * The server can die while the viewer has the film paused, or has moved it to a spot that isn't
   * loaded. Another one takes over before they press play, and stays paused. Only when one is ready:
   * with nowhere to go there is time to wait for this one.
   */
  private armPaused(v: HTMLVideoElement, run: number) {
    const { host } = this;
    if (host.local() || host.slowStart()) return;
    this.fed = false;
    const had = bufferedTotal(v.buffered);
    const dueAt = Date.now() + PAUSED_STALL_TIMEOUT;
    this.timer = setTimeout(() => {
      const now = host.video();
      if (run !== host.run() || !now || host.held() || !isStarvedWhilePaused(now)) return;
      const slept = Date.now() - dueAt > SLEPT_MS;
      if (slept || this.fed || bufferedTotal(now.buffered) > had || !host.backupReady()) this.arm();
      else host.stuck("stalled", run);
    }, PAUSED_STALL_TIMEOUT);
  }

  /** A stream was just opened: it gets the full start time. */
  restart() {
    this.guard.reset(performance.now(), this.host.slowStart() ? START_CAP_MS : START_TIMEOUT);
    this.arm();
  }

  /** A playlist or a segment came in: the stream is slow, not dead. */
  arrived() {
    this.fed = true;
    if (!this.host.started() && this.timer && this.guard.loaded(performance.now())) this.arm();
  }

  /** `sec` of playable video is buffered in all. */
  buffered(sec: number) {
    if (!this.host.started() && this.timer && this.guard.buffered(performance.now(), sec)) this.arm();
  }
}
