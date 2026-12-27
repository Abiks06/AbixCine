// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Preview } from "./Preview";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../stage/calm", () => ({ calm: () => false }));

let root: Root;
let box: HTMLElement;
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const player = () => box.querySelector("iframe");

beforeEach(() => {
  vi.useFakeTimers();
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

it("takes the trailer's player down while a dialog is open over it", async () => {
  await act(async () => root.render(<Preview id="dQw4w9WgXcQ" title="A film" />));
  await wait(4300);
  expect(player()).not.toBeNull();
  const dialog = document.body.appendChild(document.createElement("div"));
  dialog.setAttribute("aria-modal", "true");
  await wait(1300); // noticed within half a second, faded in 0.7
  expect(player()).toBeNull();
});
