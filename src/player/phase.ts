/**
 * Where playback stands, as one value. It used to be seven booleans set from many places, which
 * could disagree ("waiting" and "ended" and "offline" at once). Whether the picture is paused is
 * kept beside it: a film can be paused while it buffers, and at its end.
 */
export type Phase =
  /** Nothing to wait for: no stream, or one that is paused before its first frame, until play is pressed. */
  | "idle"
  /** Its link is being renewed or its file made ready; there is nothing to load yet. */
  | "resolving"
  /** Opened, no frame yet. */
  | "loading"
  /** Has shown a frame, and has media to go on with. */
  | "playing"
  /** Has shown a frame, and ran out of media. */
  | "buffering"
  /** The stream died and another one is being looked for. */
  | "recovering"
  /** The viewer's own connection dropped: the server is kept, and playback resumes when it is back. */
  | "offline"
  | "ended"
  /** Nothing would play. Stays until the viewer takes one of the ways out. */
  | "fatal";

export type PhaseEvent =
  | "open"
  | "resolve"
  | "resolved"
  /** Ready, but the viewer had it paused: wait for them. */
  | "hold"
  | "play"
  /** The element reports it is playing. */
  | "frame"
  | "starved"
  | "fed"
  | "seek"
  | "end"
  | "die"
  | "disconnect"
  | "giveUp"
  | "clear";

/** Where each event leads. An event a phase doesn't list changes nothing: late events of a dying stream are harmless. */
const TABLE: Record<PhaseEvent, Phase | Partial<Record<Phase, Phase>>> = {
  open: "loading",
  resolve: "resolving",
  resolved: { resolving: "loading" },
  hold: { idle: "idle", resolving: "idle", loading: "idle" },
  play: { idle: "loading", ended: "playing" },
  // Not from "ended" (a web player goes on reporting its last position), and not from "offline"
  // (what is left in the buffer doesn't mean the connection is back).
  frame: { idle: "playing", resolving: "playing", loading: "playing", buffering: "playing", recovering: "playing", fatal: "playing" },
  starved: { playing: "buffering" },
  fed: { buffering: "playing" },
  seek: { ended: "playing" },
  end: { idle: "ended", loading: "ended", playing: "ended", buffering: "ended" },
  die: "recovering",
  disconnect: "offline",
  giveUp: "fatal",
  clear: "idle",
};

export function nextPhase(phase: Phase, event: PhaseEvent): Phase {
  const to = TABLE[event];
  return typeof to === "string" ? to : (to[phase] ?? phase);
}

/** The stream that is open has shown a picture. */
export const hasStarted = (p: Phase) => p === "playing" || p === "buffering" || p === "ended";

/** Someone who wants to watch is waiting for the picture. */
export const isWaiting = (p: Phase) => p === "resolving" || p === "loading" || p === "buffering" || p === "recovering";
