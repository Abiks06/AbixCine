import { describe, expect, it } from "vitest";
import { decodeSubtitle } from "./subtitles";

const bytes = (...b: number[]) => new Uint8Array(b).buffer;

describe("subtitle files that aren't Unicode", () => {
  it("are read in the encoding their language uses", () => {
    // "Привет" in windows-1251, "مرحبا" in windows-1256, "źle" in windows-1250.
    expect(decodeSubtitle(bytes(0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2), "ru")).toBe("Привет");
    expect(decodeSubtitle(bytes(0xe3, 0xd1, 0xcd, 0xc8, 0xc7), "ara")).toBe("مرحبا");
    expect(decodeSubtitle(bytes(0x9f, 0x6c, 0x65), "pl")).toBe("źle");
    // "你好" in GBK for Chinese, in Big5 for traditional Chinese.
    expect(decodeSubtitle(bytes(0xc4, 0xe3, 0xba, 0xc3), "zh")).toBe("你好");
    expect(decodeSubtitle(bytes(0xa7, 0x41, 0xa6, 0x6e), "zh-tw")).toBe("你好");
  });

  it("stay Western when the language is unknown, and Unicode always wins", () => {
    expect(decodeSubtitle(bytes(0x63, 0x61, 0x66, 0xe9))).toBe("café");
    expect(decodeSubtitle(new TextEncoder().encode("Привет").buffer as ArrayBuffer, "pl")).toBe("Привет");
  });
});
