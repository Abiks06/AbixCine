import { describe, expect, it } from "vitest";
import { libraryTabFrom } from "./Library";
import { needsServerBoard } from "./Watch";

describe("libraryTabFrom", () => {
  it("honours an explicit tab", () => {
    expect(libraryTabFrom("history", true)).toBe("history");
    expect(libraryTabFrom("offline", true)).toBe("offline");
    expect(libraryTabFrom("downloads", true)).toBe("downloads");
    expect(libraryTabFrom("list", false)).toBe("list");
  });

  it("opens on what is on this PC, and on My List when there is nothing", () => {
    expect(libraryTabFrom(null, true, true)).toBe("offline");
    expect(libraryTabFrom(null, true)).toBe("list");
    expect(libraryTabFrom(null, false)).toBe("offline");
    expect(libraryTabFrom("bogus", true)).toBe("list");
  });
});

describe("needsServerBoard", () => {
  const calm = { boardOpen: false, empty: false, note: false, busy: false, awaiting: false, noServers: false };

  it("stays calm while a lookup is simply running", () => {
    expect(needsServerBoard(calm)).toBe(false);
  });

  it("opens for the viewer, or when something needs a decision", () => {
    for (const k of Object.keys(calm) as (keyof typeof calm)[]) {
      expect(needsServerBoard({ ...calm, [k]: true })).toBe(true);
    }
  });
});
