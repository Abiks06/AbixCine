// @vitest-environment node
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { noteLines } from "../src/lib/releaseNotes";
import { LONGEST, NOTES, releaseBody } from "./release-notes.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("the description of a release", () => {
  it("is published without the line that names the version", () => {
    const body = "Quicker to start.\n\n**Better**\n- Search finds more\n\n---";
    expect(releaseBody("# 4.0.2\n\nQuicker to start.\n\n**Better**\n- Search finds more\n", "4.0.2")).toBe(body);
    // As Windows saves it, with a "v", and with the closing line it used to need.
    expect(releaseBody("\uFEFF# v4.0.2\r\n\r\nQuicker to start.\r\n\r\n**Better**\r\n- Search finds more\r\n\r\n---\r\n", "4.0.2")).toBe(body);
    expect(noteLines(`${body}\n\n**Install:** download it`)).toEqual(["Quicker to start.", "Search finds more"]);
  });

  it.each([
    ["the last release's text", "# 4.0.1\n\nQuicker to start.", "still describes 4.0.1. Write what 4.0.2 brings"],
    ["no version", "Quicker to start.", "doesn't say which version it describes"],
    ["an empty file", "", "doesn't say which version it describes"],
    ["nothing under the version", "# 4.0.2\n\n", "is empty under"],
    ["a list at once", "# 4.0.2\n\n- Quicker to start", "one plain sentence"],
    ["a heading at once", "# 4.0.2\n\n**Better**\n- Quicker to start", "one plain sentence"],
    ["a first line that is too long", `# 4.0.2\n\n${"Quicker ".repeat(30)}`, `Keep it to ${LONGEST}`],
    ["words that fit any update", "# 4.0.2\n\nVarious bug fixes and performance improvements.", "could be about any update"],
    ["a reminder", "# 4.0.2\n\nTODO", "could be about any update"],
  ])("is refused: %s", (_, text, why) => expect(() => releaseBody(text, "4.0.2")).toThrow(why));

  it("is there for the version this code is", () => {
    const { version } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    const text = readFileSync(join(repo, NOTES), "utf8");
    // Written ahead of the next version, the file names that one.
    const named = text.match(/^# v?(\S+)/)[1];
    expect(noteLines(releaseBody(text, named)).length, `for ${version}`).toBeGreaterThan(0);
  });
});

describe("releasing", () => {
  const dir = mkdtempSync(join(tmpdir(), "abx-release-"));
  const versions = ["package.json", "package-lock.json", "src-tauri/Cargo.lock", "src-tauri/Cargo.toml", "src-tauri/tauri.conf.json"];
  const read = (file) => readFileSync(join(dir, file), "utf8");
  const run = (script, args = [], env = {}) =>
    spawnSync(process.execPath, [join(dir, "scripts", script), ...args], { encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "", ...env } });
  beforeEach(() => {
    for (const d of ["scripts", "src-tauri", ".github"]) mkdirSync(join(dir, d), { recursive: true });
    for (const f of [...versions, "scripts/bump-version.mjs", "scripts/release-notes.mjs"]) cpSync(join(repo, f), join(dir, f));
    writeFileSync(join(dir, NOTES), "# 4.0.1\n\nDownloads in the size you pick.\n");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("changes no version until the new one is described", () => {
    const before = versions.map(read);
    const refused = run("bump-version.mjs", ["99.0.0"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("still describes 4.0.1. Write what 99.0.0 brings");
    expect(versions.map(read)).toEqual(before);

    writeFileSync(join(dir, NOTES), "# 99.0.0\n\nQuicker to start.\n");
    expect(run("bump-version.mjs", ["99.0.0"]).status).toBe(0);
    expect(run("bump-version.mjs", ["--check", "99.0.0"]).status).toBe(0);
    expect(run("release-notes.mjs").stdout.trim()).toBe("Quicker to start.\n\n---");
  }, 20_000);

  it("stops the release on GitHub with the reason on its front page", () => {
    writeFileSync(join(dir, NOTES), "# 0.0.1\n\nQuicker to start.\n");
    const stopped = run("release-notes.mjs", [], { GITHUB_ACTIONS: "true" });
    expect(stopped.status).toBe(1);
    expect(stopped.stdout).toBe("");
    expect(stopped.stderr).toMatch(/^::error file=\.github\/release-notes\.md::.*still describes 0\.0\.1/);
  }, 20_000);
});
