import { describe, expect, it } from "vitest";
import { noteLines } from "./releaseNotes";

describe("what a release says about itself", () => {
  it("is its first sentence and its points, without their markup", () => {
    const notes = "## What's new\r\n\r\nQuicker to **start**.\r\n\r\n**Better**\r\n- **Search**: see [the list](https://x.test/a), or `Ctrl+K`\r\n1. ~~Old~~ New\r\n\r\n**Fixed:**\r\n* Sound";
    expect(noteLines(notes)).toEqual(["Quicker to start.", "Search: see the list, or Ctrl+K", "Old New", "Sound"]);
  });

  it("is every line when there is no list", () => {
    expect(noteLines("Quicker to start.\nSearch finds more.\n\nSubtitles keep up.")).toEqual(["Quicker to start.", "Search finds more.", "Subtitles keep up."]);
  });

  it("ends where the install instructions begin", () => {
    expect(noteLines("Quicker to start.\n- Search\n\n---\n\n**Install:** download it\n- **Edge:** keep it")).toEqual(["Quicker to start.", "Search"]);
  });

  it("is nothing when nobody wrote any", () => {
    // Releases up to 3.3.0.
    expect(noteLines("**Install:** download **AbixCine_*_x64-setup.exe** below and run it.\n\nOther ways to install:\n- **the msi**")).toEqual([]);
    for (const none of [undefined, "", " \r\n ", "# Only a heading", "<!-- later -->", "---"]) expect(noteLines(none)).toEqual([]);
  });
});
