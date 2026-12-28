import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Media } from "../lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const getDetail = vi.fn();
vi.mock("../lib/catalog", async (real) => ({ ...(await real<object>()), getDetail: (k: string) => getDetail(k) }));
vi.mock("../components/Card", () => ({ Card: ({ media }: { media: Media }) => <i data-card={media.key} /> }));
vi.mock("../lib/airing", async (real) => ({ ...(await real<object>()), useAiringRadar: () => ({ airingMap: {}, nowMs: 0 }) }));

const { MyListPanel } = await import("./MyList");
const { createCollection, resetCollectionsForTest, toggleInCollection } = await import("../lib/collections");
const { toggleList } = await import("../lib/watchlist");

const film = (key: string): Media => ({ key, kind: "movie", title: `Film ${key}`, overview: "", genres: [] });
let root: Root;
let go: (to: string) => void;
function Page({ tab }: { tab: "list" | "history" }) {
  go = useNavigate();
  return <MyListPanel tab={tab} />;
}
const draw = (tab: "list" | "history" = "list") => act(async () => root.render(<MemoryRouter initialEntries={["/library"]}><Page tab={tab} /></MemoryRouter>));
const sort = () => document.querySelector<HTMLSelectElement>('[aria-label="Sort by"]')!;
const cards = () => [...document.querySelectorAll<HTMLElement>("[data-card]")].map((c) => c.dataset.card);

beforeEach(() => {
  localStorage.clear();
  resetCollectionsForTest();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("My List", () => {
  it("stays in the chosen order when the address no longer says so", async () => {
    toggleList(film("tmdb:movie:1"), true);
    await draw();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const choose = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    await act(async () => {
      choose.call(sort(), "title");
      sort().dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(sort().value).toBe("title");
    // As the History tab and back do.
    await act(async () => go("/library?tab=list"));
    expect(sort().value).toBe("title");
  });

  it("shows all of a collection, also a season that is part of a longer show", async () => {
    // The page of a later season answers with the whole show's key.
    getDetail.mockImplementation(async (k: string) => film(k === "anilist:2" ? "anilist:1" : k));
    const other = createCollection("Other")!;
    for (let i = 0; i < 24; i++) toggleInCollection(other.id, `tmdb:movie:${100 + i}`);
    const mine = createCollection("Mine")!;
    toggleInCollection(mine.id, "anilist:2");
    toggleInCollection(mine.id, "tmdb:movie:5");
    await draw();
    await act(async () => go(`/library?collection=${mine.id}`));
    await act(async () => void (await new Promise((r) => setTimeout(r, 0))));
    expect(cards().sort()).toEqual(["anilist:2", "tmdb:movie:5"]);
    expect(getDetail).not.toHaveBeenCalledWith("tmdb:movie:100");
  });
});
