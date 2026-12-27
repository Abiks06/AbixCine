import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Lane, SessionSnapshot } from "../sources/session";
import type { StreamCandidate } from "../sources/types";
import { ServerPicker } from "./ServerPicker";

const { retry, askOthers } = vi.hoisted(() => ({ retry: vi.fn(), askOthers: vi.fn() }));
vi.mock("../sources/session", async (original) => ({ ...(await original<typeof import("../sources/session")>()), sessionOf: () => ({ retry, askOthers }) }));

const cand = (id: string, over: Partial<StreamCandidate> = {}): StreamCandidate => ({
  providerId: id,
  providerName: id,
  label: id,
  url: `https://${id}.example/a.m3u8`,
  kind: "hls",
  via: "direct",
  probe: { ok: true, latencyMs: 300, quality: 1080 },
  ...over,
});
const lane = (providerId: string, status: Lane["status"], error?: string): Lane => ({ providerId, name: providerId, category: "external", status, count: 0, error });
const snapOf = (candidates: StreamCandidate[], over: Partial<SessionSnapshot> = {}): SessionSnapshot => ({
  req: { media: { key: "tmdb:movie:1", kind: "movie", title: "Film", overview: "", genres: [] } },
  phase: "racing",
  candidates,
  checking: new Set(),
  verifying: new Set(),
  lanes: candidates.map((c) => lane(c.providerId, "found")),
  ready: candidates.length,
  suspect: 0,
  waiting: 0,
  failed: 0,
  busy: false,
  ...over,
});

let root: Root;
let box: HTMLElement;
const draw = (ui: ReactNode) => act(() => root.render(ui));
const $ = (sel: string) => box.querySelector<HTMLElement>(sel);
const stops = () => [...box.querySelectorAll<HTMLElement>("[data-stop]")].map((b) => b.dataset.stop);
const press = (el: HTMLElement | null) => act(() => el!.click());
const key = (k: string) => act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })));
const button = (text: string) => [...box.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent?.includes(text)) ?? null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(() => {
  act(() => root.unmount());
  box.remove();
  vi.clearAllMocks();
});

const [a, b, c] = [cand("a"), cand("b"), cand("c")];
const none = () => {};

describe("server picker", () => {
  it("plays what is pressed", () => {
    const onPick = vi.fn();
    draw(<ServerPicker snap={snapOf([a, b], { pick: a })} onPick={onPick} />);
    press($(".sv-top .sv-main"));
    press($(".sv-row .sv-main"));
    expect(onPick.mock.calls.map(([x]) => x.providerId)).toEqual(["a", "b"]);
  });

  it("leaves the one that is playing alone, and says that it is", () => {
    const onPick = vi.fn();
    draw(<ServerPicker snap={snapOf([a, b], { pick: a })} playingKey={a.url} onPick={onPick} />);
    expect($(".sv-top")!.textContent).toContain("Playing now");
    press($(".sv-top .sv-main"));
    expect(onPick).not.toHaveBeenCalled();
  });

  it("moves with the arrow keys, Home and End", () => {
    draw(<ServerPicker snap={snapOf([a, b, c], { pick: a })} onPick={none} onLookAgain={none} />);
    $("[data-stop]")!.focus();
    const at = () => (document.activeElement as HTMLElement).dataset.stop;
    key("ArrowDown");
    expect(at()).toBe("b|b");
    key("End");
    expect(at()).toBe("again");
    key("ArrowUp");
    expect(at()).toBe("c|c");
    key("Home");
    key("ArrowUp");
    expect(at()).toBe("a|a");
  });

  it("keeps the keyboard on a server that moves to the top", () => {
    draw(<ServerPicker snap={snapOf([a, b, c], { pick: a })} onPick={none} />);
    act(() => box.querySelectorAll<HTMLElement>("[data-stop]")[1].focus());
    draw(<ServerPicker snap={snapOf([b, a, c], { pick: b })} onPick={none} />);
    expect(stops()).toEqual(["b|b", "a|a", "c|c"]);
    expect((document.activeElement as HTMLElement).dataset.stop).toBe("b|b");
  });

  it("doesn't move the rows when results arrive", () => {
    draw(<ServerPicker snap={snapOf([b, c])} onPick={none} />);
    draw(<ServerPicker snap={snapOf([a, c, b])} onPick={none} />);
    expect(stops()).toEqual(["b|b", "c|c", "a|a"]);
  });

  it("folds away what isn't available, with a count, and asks again on request", () => {
    const snap = snapOf([a], { pick: a, lanes: [lane("a", "found"), lane("down", "error", "HTTP 500"), lane("without", "empty")] });
    draw(<ServerPicker snap={snap} onPick={none} />);
    expect(box.textContent).not.toContain("Has an error on its side");
    press(button("1 not available"));
    expect(box.textContent).toContain("Has an error on its side");
    expect(box.textContent).toContain("without doesn't have this.");
    press(button("Try again"));
    expect(retry).toHaveBeenCalledWith("down");
  });

  it("opens the reasons by itself when nothing works", () => {
    draw(<ServerPicker snap={snapOf([cand("a", { probe: { ok: false, latencyMs: 1, error: "timeout" } })])} onPick={none} />);
    expect(box.textContent).toContain("Didn't answer in time");
  });

  it("doesn't list every server as failed when it is the connection", () => {
    draw(<ServerPicker snap={snapOf([], { offline: true, lanes: [lane("a", "empty", "offline"), lane("b", "empty", "offline")] })} onPick={none} />);
    expect(button("2 not available")!.getAttribute("aria-expanded")).toBe("false");
  });

  it("offers the servers that weren't asked because of a saved file", () => {
    const file = cand("downloads", { kind: "file", url: "asset://film.mp4", localPath: "D:/film.mp4" });
    draw(<ServerPicker snap={snapOf([file], { pick: file, notAsked: new Map([["x", "X"], ["y", "Y"]]) })} onPick={none} />);
    press(button("Ask 2 more servers"));
    expect(askOthers).toHaveBeenCalledTimes(1);
  });

  it("offers one server's other sizes", () => {
    const onPick = vi.fn();
    const small = cand("a", { url: "https://a.example/small.m3u8", probe: { ok: true, latencyMs: 300, quality: 720 } });
    draw(<ServerPicker snap={snapOf([a, small], { pick: a })} onPick={onPick} />);
    press(button("Also 720p"));
    press($(".sv-version"));
    expect(onPick).toHaveBeenCalledWith(small);
  });

  it("reads the state out once it has settled, not on every change", () => {
    vi.useFakeTimers();
    try {
      const searching = (n: number) => snapOf([], { busy: true, lanes: Array.from({ length: n }, (_, i) => lane(`s${i}`, "searching")) });
      draw(<ServerPicker snap={searching(3)} onPick={none} />);
      act(() => void vi.advanceTimersByTime(500));
      draw(<ServerPicker snap={searching(2)} onPick={none} />);
      act(() => void vi.advanceTimersByTime(800));
      expect($("[role=status]")!.textContent).toBe("");
      act(() => void vi.advanceTimersByTime(500));
      expect($("[role=status]")!.textContent).toBe("Asking 2 servers…");
    } finally {
      vi.useRealTimers();
    }
  });
});
