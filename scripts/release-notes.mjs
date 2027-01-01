#!/usr/bin/env node
// The description of a release. It is written in .github/release-notes.md and nowhere else: release.yml puts it on
// the release page and in latest.json, and installed copies show it above their Update button.
//   node scripts/release-notes.mjs   print it as it is published, or say what is missing and fail
// bump-version.mjs asks for it too, before it changes any version.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const NOTES = ".github/release-notes.md";
/** About three lines on the update card. */
export const LONGEST = 160;

/** A sentence made of nothing but these says nothing about the release. */
const STOCK = new Set(
  ("a an and for in of on or other our some the this to with your abixcine app update updates updated version release new latest " +
    "bug bugs bugfix bugfixes fix fixes fixed improvement improvements improved performance stability maintenance change changes " +
    "general minor small various several many more better quality under hood behind scenes tbd todo description here").split(" "),
);
const words = (s) => s.toLowerCase().match(/\p{L}+/gu) ?? [];

/** The notes as they are published, without the line that names the version. Throws when they aren't written for `version`. */
export function releaseBody(text, version) {
  const [first, ...rest] = text.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  const named = first.match(/^#\s*v?(\d\S*)\s*$/)?.[1];
  if (named !== version) {
    throw new Error(
      `${NOTES} ${named ? `still describes ${named}` : "doesn't say which version it describes"}. ` +
        `Write what ${version} brings, and make "# ${version}" its first line.`,
    );
  }
  // The line between what is new and how to install is added below.
  const body = rest.join("\n").trim().replace(/\n-{3,}$/, "").trim();
  const about = body.split("\n")[0].trim();
  const where = `The first line under "# ${version}" in ${NOTES}`;
  if (!about) throw new Error(`${NOTES} is empty under "# ${version}". Write one plain sentence that says what the update is for.`);
  if (/^([-*+>]\s|\d+\.\s|#|<|!\[|-{3,}|\*\*[^*]+\*\*:?$)/.test(about)) {
    throw new Error(`${where} has to be one plain sentence that says what the update is for. Lists and headings go below it.`);
  }
  if (about.length > LONGEST) throw new Error(`${where} has ${about.length} characters. Keep it to ${LONGEST}: details go in the list below it.`);
  if (words(about).every((w) => STOCK.has(w))) throw new Error(`${where} ("${about}") could be about any update. Say what this one brings.`);
  return `${body}\n\n---`;
}

export const readNotes = (version) => releaseBody(readFileSync(join(root, NOTES), "utf8"), version);

if (/release-notes(\.mjs)?$/.test(process.argv[1] ?? "")) {
  const { version } = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8"));
  try {
    console.log(readNotes(version));
  } catch (e) {
    // GitHub puts an ::error:: line on the front page of the run.
    console.error(process.env.GITHUB_ACTIONS ? `::error file=${NOTES}::${e.message}` : e.message);
    process.exit(1);
  }
}
