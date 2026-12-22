/**
 * Picture size remembered per show: pick 720p on one episode and the next ones start there too,
 * the way speed (showSpeed.ts), audio and the server already carry over. Films and shows left on
 * Auto store nothing.
 */

const STORE_KEY = "abx.showQuality";
const MAX_SHOWS = 200;

type QualityMap = Record<string, number>;

function read(): QualityMap {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null") as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as QualityMap) : {};
  } catch {
    return {};
  }
}

const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 100 && n <= 4400;

/** The height picked for this show, or undefined for Auto. */
export function loadShowQuality(showKey: string | undefined): number | undefined {
  if (!showKey) return undefined;
  const v = read()[showKey];
  return valid(v) ? v : undefined;
}

/** Remember a picked height for this show; undefined (Auto) forgets it. */
export function saveShowQuality(showKey: string | undefined, height: number | undefined) {
  if (!showKey) return;
  const map = read();
  delete map[showKey]; // re-insert so the most recently used show is last (oldest drop first)
  if (valid(height)) map[showKey] = height;
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length - MAX_SHOWS; i++) delete map[keys[i]];
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(map));
  } catch {
    /* storage full or unavailable: the choice just won't carry over */
  }
}

/**
 * Which of a stream's versions answers a remembered height: the biggest one no taller than it
 * (servers differ: 1080 on one is 1072 or 800 on another, so a little over still counts), or -1
 * when the stream has nothing that small. `worksUpTo`: versions above this were found dead.
 */
export function levelForHeight(levels: readonly { height: number }[], want: number | undefined, worksUpTo = Infinity): number {
  if (!want || levels.length < 2) return -1;
  let best = -1;
  levels.forEach((l, i) => {
    if (!(l.height > 0) || l.height > want * 1.05 || l.height > worksUpTo) return;
    // Same height twice: the later one is the higher bitrate.
    if (best < 0 || l.height >= levels[best].height) best = i;
  });
  return best;
}
