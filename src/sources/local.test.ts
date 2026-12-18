import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => false, invoke: vi.fn() }));

const { isInsideFolder } = await import("./local");

describe("isInsideFolder", () => {
  it("matches the folder and what's inside it, in any case or slash style", () => {
    expect(isInsideFolder("D:\\Media\\Downloads\\Show\\01.mkv", "d:/media/downloads/")).toBe(true);
    expect(isInsideFolder("D:\\Media\\Downloads", "D:\\Media\\Downloads")).toBe(true);
  });

  it("doesn't match a sibling whose name starts the same", () => {
    expect(isInsideFolder("D:\\Media\\Downloads2\\01.mkv", "D:\\Media\\Downloads")).toBe(false);
  });

  it("matches nothing without a folder", () => {
    expect(isInsideFolder("D:\\a.mkv", null)).toBe(false);
    expect(isInsideFolder("D:\\a.mkv", "")).toBe(false);
  });
});
