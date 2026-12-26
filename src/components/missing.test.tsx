import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const world = vi.hoisted(() => ({ online: true, person: async (): Promise<unknown> => null }));
vi.mock("../lib/online", () => ({ useOnlineStatus: () => world.online }));
vi.mock("../lib/tmdb", async (real) => ({ ...(await real<object>()), tmdbPerson: () => world.person() }));

const { TitleArt } = await import("./TitleArt");
const { PersonModal } = await import("./PersonModal");

let root: Root;
const draw = (ui: JSX.Element) => act(async () => root.render(<MemoryRouter>{ui}</MemoryRouter>));
const broken = (img: Element) => act(async () => void img.dispatchEvent(new Event("error")));
const words = (sel: string) => document.querySelector(sel)?.textContent ?? "";
const buttons = () => [...document.querySelectorAll(".pm-empty button")].map((b) => b.textContent!.trim());

beforeEach(() => {
  Object.assign(world, { online: true, person: async () => null });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
});

describe("a picture that doesn't load", () => {
  it("leaves a title's name in words, until there is another logo to try", async () => {
    await draw(<TitleArt media={{ title: "Dune", logo: "/a.png" }} />);
    await broken(document.querySelector("img")!);
    expect(document.querySelector("img")).toBeNull();
    expect(words("h1")).toBe("Dune");
    await draw(<TitleArt media={{ title: "Dune", logo: "/b.png" }} />);
    expect(document.querySelector("img")?.getAttribute("src")).toBe("/b.png");
  });

  it("leaves someone's initial in place of their photo", async () => {
    await draw(<PersonModal person={{ id: 1, name: "Denis Villeneuve", photo: "/d.jpg" }} onClose={() => {}} />);
    await broken(document.querySelector(".pm-avatar img")!);
    expect(words(".pm-avatar")).toBe("D");
  });
});

describe("a person whose titles can't be shown", () => {
  it("offline: says so in whole sentences, and offers no search", async () => {
    world.online = false;
    world.person = () => Promise.reject(new Error("no connection"));
    await draw(<PersonModal person={{ id: 1, name: "" }} onClose={() => {}} />);
    expect(words(".pm-empty p")).toMatch(/^You're offline\./);
    expect(buttons()).toEqual([]);
  });

  it("when the catalog doesn't answer: can be tried again", async () => {
    world.person = () => Promise.reject(new Error("503"));
    await draw(<PersonModal person={{ id: 1, name: "" }} onClose={() => {}} />);
    expect(words(".pm-empty p")).toBe("Couldn't load what this person made.");
    world.person = async () => ({ name: "Denis Villeneuve", credits: [] });
    await act(async () => document.querySelector<HTMLButtonElement>(".pm-empty button")!.click());
    expect(words("h2")).toBe("Denis Villeneuve");
    expect(buttons()).toEqual(["Search catalog for Denis Villeneuve"]);
  });
});
