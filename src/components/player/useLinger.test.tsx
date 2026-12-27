// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLinger as useDetailsLinger } from "../../title/page/opened";
import { useLinger } from "./useLinger";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let shown: unknown;
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a quick menu that closes", () => {
  function Menu({ open }: { open: string | null }) {
    shown = useLinger(open, 150);
    return null;
  }
  const set = (open: string | null) => act(async () => root.render(<Menu open={open} />));

  it("stays to fade out, then is gone", async () => {
    await set(null);
    expect(shown).toBeNull();
    await set("speed");
    expect(shown).toBe("speed");
    await set(null);
    expect(shown).toBe("speed");
    await wait(149);
    expect(shown).toBe("speed");
    await wait(1);
    expect(shown).toBeNull();
  });

  it("gives way at once to another one, which the first one's fade doesn't take along", async () => {
    await set("speed");
    await set(null);
    await wait(100);
    await set("picture");
    expect(shown).toBe("picture");
    await wait(1000);
    expect(shown).toBe("picture");
    await set(null);
    await wait(100);
    expect(shown).toBe("picture");
    await wait(50);
    expect(shown).toBeNull();
  });
});

describe("Details that closes", () => {
  function Details({ open }: { open: boolean }) {
    shown = useDetailsLinger(open);
    return null;
  }
  const set = (open: boolean) => act(async () => root.render(<Details open={open} />));

  it("is seen to leave, and can be opened again while it does", async () => {
    await set(false);
    expect(shown).toBeNull();
    await set(true);
    expect(shown).toBe("open");
    await set(false);
    expect(shown).toBe("leaving");
    await wait(100);
    await set(true);
    await wait(1000);
    expect(shown).toBe("open");
    await set(false);
    await wait(240);
    expect(shown).toBeNull();
  });

  it("goes at once for someone who asked for less movement", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    await set(true);
    await set(false);
    await wait(0);
    expect(shown).toBeNull();
  });
});
