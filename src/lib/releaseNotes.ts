/**
 * What a release says about itself, one thing a line and as plain words: first what it is about, then its points.
 * It is written in Markdown (.github/release-notes.md). Headings, pictures and HTML are left out, and so is everything
 * from the install instructions on: releases up to 3.3.0 have nothing else, so nothing is left of those.
 */
export function noteLines(notes = ""): string[] {
  const out: string[] = [];
  for (const raw of notes.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(-{3,}$|\*\*Install:)/.test(line)) break;
    if (/^(#|!\[|<)/.test(line) || /^\*\*[^*]+\*\*:?$/.test(line)) continue;
    const words = line
      .replace(/^([-*+>]|\d+\.)\s+/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*|__|`|~~)/g, "")
      .trim();
    if (words) out.push(words);
  }
  return out;
}
