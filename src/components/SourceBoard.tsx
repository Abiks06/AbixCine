import type { StreamCandidate } from "../sources/types";

/** Short labels for a stream, for lists with room for a word or two (the download menu). Servers themselves are shown by servers/ServerPicker. */
export { qualityLabel } from "../servers/words";

export const audioLabel = (c: StreamCandidate) =>
  c.audio === "dub" ? "English dub" : c.audio === "sub" ? "Subtitled" : c.audio === "dual" ? "Both languages" : c.audio === "unknown" ? "Audio not known" : null;
