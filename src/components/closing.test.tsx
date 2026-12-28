import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Media } from "../lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const previewLight = vi.fn();
vi.mock("../lib/light", async (real) => ({ ...(await real<object>()), previewLight: (m: Media | null) => previewLight(m) }));
vi.mock("../lib/catalog", async (real) => ({ ...(await real<object>()), getDetail: async (k: string) => ({ ...dune, cast: [], crew: [], related: [], key: k }) }));
const dune = { key: "tmdb:movie:1", kind: "movie" as const, title: "Dune", overview: "", genres: [], cast: [], crew: [] };

const { CardHoverPreview } = await import("./CardHoverPreview");
const { closeHoverPreviewNow, scheduleHoverPreview } = await import("../lib/hoverPreview");
const { TitleBar } = await import("./TitleBar");

let root: Root;
let go: (to: string) => void;
const Nav = () => {
  go = useNavigate();
  return null;
};
beforeEach(() => {
  previewLight.mockClear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});

describe("what a closed thing leaves behind", () => {
  it("a card's preview gives the light back when it closes under the pointer", async () => {
    await act(async () => root.render(<MemoryRouter><CardHoverPreview /></MemoryRouter>));
    const card = document.body.appendChild(document.createElement("a"));
    card.getBoundingClientRect = () => ({ left: 10, top: 10, width: 100, height: 150 }) as DOMRect;
    await act(async () => {
      scheduleHoverPreview(dune, card);
      await new Promise((r) => setTimeout(r, 1200));
    });
    const preview = document.querySelector(".hover-preview")!;
    // React hears "enter" as the pointer coming over it from outside.
    await act(async () => void preview.dispatchEvent(new PointerEvent("pointerover", { bubbles: true })));
    expect(previewLight).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Dune" }));
    await act(async () => closeHoverPreviewNow());
    expect(document.querySelector(".hover-preview")).toBeNull();
    expect(previewLight).toHaveBeenLastCalledWith(null);
  });

  it("the title bar's menus close when the page changes", async () => {
    await act(async () => root.render(<MemoryRouter><Nav /><TitleBar onOpenPalette={() => {}} /></MemoryRouter>));
    const themes = document.querySelector<HTMLElement>('[aria-label="Theme studio"]') ?? document.querySelector<HTMLElement>('[aria-label="Account"]')!;
    await act(async () => themes.click());
    expect(document.querySelector(".menu-scrim")).not.toBeNull();
    await act(async () => go("/library"));
    expect(document.querySelector(".menu-scrim")).toBeNull();
  });
});
