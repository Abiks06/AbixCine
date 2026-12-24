import { createStartGuard, isStuck, START_CAP_MS } from "../lib/playbackWatch";

const START_TIMEOUT = 20_000;
const STALL_TIMEOUT = 15_000;
const LOCAL_STALL_TIMEOUT = 30_000;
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

  constructor(private host: WatchdogHost) {}

  clear() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  arm() {
    this.clear();
    const { host } = this;
    const v = host.video();
    if (!v || host.held() || (v.paused && host.started())) return;
    const run = host.run();
    const wait = host.started() ? (host.local() ? LOCAL_STALL_TIMEOUT : STALL_TIMEOUT) : this.guard.left(performance.now());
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

  /** A stream was just opened: it gets the full start time. */
  restart() {
    this.guard.reset(performance.now(), this.host.slowStart() ? START_CAP_MS : START_TIMEOUT);
    this.arm();
  }

  /** A playlist or a segment came in before the first frame: the stream is slow, not dead. */
  arrived() {
    if (!this.host.started() && this.timer && this.guard.loaded(performance.now())) this.arm();
  }

  /** `sec` of playable video is buffered in all. */
  buffered(sec: number) {
    if (!this.host.started() && this.timer && this.guard.buffered(performance.now(), sec)) this.arm();
  }
}
