/** What a viewer can do something about, in words; never a Windows error code or a program's insides. */
const KNOWN: [RegExp, string][] = [
  [/os error (112|39|28)\b|not enough space|no space left|disk full/i, "there isn't enough free space on that drive"],
  [/os error (3|21|1167)\b|cannot find the path/i, "the folder can't be reached (is its drive connected?)"],
  [/os error 2\b|cannot find the file/i, "the file isn't there any more"],
  [/os error (32|33)\b|being used by another process/i, "the file is open in another program"],
  [/os error (5|19)\b|access is denied|permission denied|write.protected/i, "Windows doesn't allow changes there"],
  [/time[d ]*out/i, "it took too long to answer"],
  [/failed to fetch|networkerror|network error|error sending request|connection (refused|reset|closed)|dns error/i, "the connection failed"],
];
/** Messages meant for programmers. */
const INTERNAL = /typeerror|referenceerror|syntaxerror|undefined|is not a function|panicked|invoke|unexpected (token|end|non-whitespace)|in json|[{}<>]|\bat .+:\d+:\d+/i;
const LONGEST = 200;

/** The reason behind a failure in plain words, or "" when it only means something to a programmer. */
export function plainReason(e: unknown): string {
  const raw = (e instanceof Error ? e.message : typeof e === "string" ? e : "").trim();
  if (!raw) return "";
  const known = KNOWN.find(([re]) => re.test(raw));
  if (known) return known[1];
  if (raw.length > LONGEST || INTERNAL.test(raw)) return "";
  return raw.replace(/^(\w*Error:\s*)+/, "").replace(/\s*\(os error \d+\)/g, "");
}

/** `couldNot("pause the download", e)` → "Couldn't pause the download: the connection failed". */
export function couldNot(what: string, e: unknown): string {
  const why = plainReason(e);
  return why ? `Couldn't ${what}: ${why}` : `Couldn't ${what}. Try again in a moment.`;
}
