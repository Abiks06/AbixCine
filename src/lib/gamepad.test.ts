import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeOrBack, focusTarget, nearestInDirection, ownArrows, stepFrom } from "./gamepad";

const rect = (left: number, top: number, w = 100, h = 40) =>
  ({ left, top, right: left + w, bottom: top + h, width: w, height: h, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
const el = (name: string) => ({ name }) as unknown as HTMLElement;

describe("stepFrom", () => {
  it("goes round the controls in page order", () => {
    expect(stepFrom(["a", "b", "c"], "b", 1)).toBe("c");
    expect(stepFrom(["a", "b", "c"], "c", 1)).toBe("a");
    expect(stepFrom(["a", "b", "c"], "a", -1)).toBe("c");
    expect(stepFrom(["a", "b", "c"], null, 1)).toBe("a");
    expect(stepFrom([], null, 1)).toBeUndefined();
  });
});

describe("nearestInDirection", () => {
  // A 3×2 grid of cards, 120 px apart.
  const cells = [
    { el: el("a1"), r: rect(0, 0) },
    { el: el("a2"), r: rect(120, 0) },
    { el: el("a3"), r: rect(240, 0) },
    { el: el("b1"), r: rect(0, 100) },
    { el: el("b2"), r: rect(120, 100) },
    { el: el("b3"), r: rect(240, 100) },
  ];
  const from = (i: number) => cells[i].r;
  const others = (i: number) => cells.filter((_, j) => j !== i);
  const name = (x: HTMLElement | null) => (x as unknown as { name: string } | null)?.name;

  it("moves to the neighbour in the pressed direction, not a diagonal one", () => {
    expect(name(nearestInDirection(from(1), "right", others(1)))).toBe("a3");
    expect(name(nearestInDirection(from(1), "left", others(1)))).toBe("a1");
    expect(name(nearestInDirection(from(1), "down", others(1)))).toBe("b2");
    expect(name(nearestInDirection(from(4), "up", others(4)))).toBe("a2");
  });

  it("stays put at an edge", () => {
    expect(nearestInDirection(from(2), "right", others(2))).toBeNull();
    expect(nearestInDirection(from(0), "up", others(0))).toBeNull();
  });
});

describe("focusTarget", () => {
  // Each button says where it is: "left top".
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const [x, y] = (this.dataset.at ?? "0 0").split(" ").map(Number);
      return rect(x, y);
    });
    vi.stubGlobal("innerWidth", 1000);
    vi.stubGlobal("innerHeight", 600);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });
  const page = (html: string, on: string) => {
    document.body.innerHTML = html;
    document.getElementById(on)!.focus();
  };

  it("goes on to a row that lies wholly below the window", () => {
    page('<button id="a" data-at="0 500"></button><button id="b" data-at="0 700"></button><button id="far" data-at="0 5000"></button>', "a");
    expect(focusTarget("down")?.id).toBe("b");
    expect(focusTarget("up")).toBeNull();
  });

  it("prefers what can be seen, and goes sideways only along its own row", () => {
    page('<button id="a" data-at="850 100"></button><button id="next" data-at="1050 100"></button><button id="other" data-at="1050 300"></button><button id="below" data-at="850 400"></button><button id="hidden" data-at="850 650"></button>', "a");
    expect(focusTarget("right")?.id).toBe("next");
    expect(focusTarget("down")?.id).toBe("below");
    document.getElementById("next")!.remove();
    expect(focusTarget("right")).toBeNull();
  });

  it("goes on from a control the page is still scrolling to", () => {
    page('<button id="top" data-at="0 0"></button><button id="a" data-at="0 700"></button><button id="b" data-at="0 800"></button>', "a");
    expect(focusTarget("down")?.id).toBe("b");
  });

  it("stays out of a panel that waits beside the window", () => {
    page('<button id="a" data-at="850 100"></button><aside style="position: fixed" data-at="1100 0"><button id="in" data-at="1150 100"></button></aside>', "a");
    expect(focusTarget("right")).toBeNull();
  });
});

describe("closeOrBack", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("closes an open menu before it leaves the page", () => {
    const back = vi.spyOn(history, "back").mockImplementation(() => {});
    document.body.innerHTML = '<div class="menu-scrim"></div>';
    const scrim = document.querySelector<HTMLElement>(".menu-scrim")!;
    scrim.onclick = () => scrim.remove();
    closeOrBack();
    expect(document.querySelector(".menu-scrim")).toBeNull();
    expect(back).not.toHaveBeenCalled();
    closeOrBack();
    expect(back).toHaveBeenCalledTimes(1);
  });
});

describe("ownArrows", () => {
  afterEach(() => void (document.body.innerHTML = ""));

  it("leaves the D-pad to a page that moves by itself, until something opens over it", () => {
    expect(ownArrows()).toBe(false);
    document.body.innerHTML = "<div data-own-arrows></div>";
    expect(ownArrows()).toBe(true);
    document.body.innerHTML += '<aside aria-modal="true"></aside>';
    expect(ownArrows()).toBe(false);
    // A dialog may move by itself too.
    document.body.innerHTML = '<aside aria-modal="true" data-own-arrows></aside>';
    expect(ownArrows()).toBe(true);
  });
});
