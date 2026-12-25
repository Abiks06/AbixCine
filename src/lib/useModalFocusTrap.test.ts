import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isTopModal, topModal, useModalFocusTrap } from "./useModalFocusTrap";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Dialog({ id }: { id: string }) {
  const box = useRef<HTMLDivElement>(null);
  useModalFocusTrap(true, box);
  return createElement("div", { ref: box, id, tabIndex: -1 }, createElement("button", { id: `${id}-ok` }, "OK"));
}

let root: Root;
let main: HTMLElement;
beforeEach(() => {
  document.body.innerHTML = '<main class="main"><button id="page-button">Open</button><div id="host"></div></main>';
  main = document.querySelector<HTMLElement>(".main")!;
  root = createRoot(document.getElementById("host")!);
  document.getElementById("page-button")!.focus();
});
afterEach(() => act(() => root.unmount()));

const show = (...ids: string[]) => act(() => root.render(ids.map((id) => createElement(Dialog, { id, key: id }))));
const el = (id: string) => document.getElementById(id)!;

describe("two dialogs open at once", () => {
  it("leaves the focus to the one in front", () => {
    show("person");
    show("person", "quick");
    expect(isTopModal(el("quick"))).toBe(true);
    expect(isTopModal(el("person"))).toBe(false);
    expect(topModal()?.id).toBe("quick");
    // Before, the two sent it back and forth here until the stack overflowed.
    el("quick-ok").focus();
    expect(document.activeElement?.id).toBe("quick-ok");
    el("page-button").focus();
    expect(el("quick").contains(document.activeElement)).toBe(true);
  });

  it("keeps the page still until the last one closes, whichever goes first", () => {
    show("person");
    show("person", "quick");
    show("quick");
    expect(main.style.overflow).toBe("hidden");
    show();
    expect(main.style.overflow).toBe("");
    expect(topModal()).toBeNull();
  });
});
