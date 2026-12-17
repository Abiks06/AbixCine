/**
 * Strip season/cour/part markers so "My Hero Academia Season 3" groups with "My Hero Academia".
 * Pure (no catalog or network imports) so recommendation code and its tests can use it.
 */
export function baseTitle(t: string) {
  return t
    .toLowerCase()
    .replace(/[:\-–]\s*(part|cour)\s*\d+.*$/i, "")
    .replace(/\b(season|cour|part)\s*\d+\b.*$/i, "")
    .replace(/\b\d+(st|nd|rd|th)\s+(season|cour|part)\b.*$/i, "")
    .replace(/\b(final|second|third|fourth|fifth|sixth|seventh)\s+(season|cour|part)\b.*$/i, "")
    .replace(/\s+(ii|iii|iv|v|vi)$/i, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
