// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePip } from "./useChrome";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let popped: Element | null;
let pip: ReturnType<typeof usePip>;
let root: Root;
let video: HTMLVideoElement;
const flash = vi.fn();
const exit = vi.fn(async () => {
  const v = popped;
  popped = null;
  v?.dispatchEvent(new Event("leavepictureinpicture"));
});

function Probe({ el, isEmbed = false }: { el: HTMLVideoElement; isEmbed?: boolean }) {
  pip = usePip({ current: el }, isEmbed, flash);
  return null;
}
const show = (el = video, isEmbed = false) => act(async () => root.render(<Probe el={el} isEmbed={isEmbed} />));
const newVideo = () => {
  const v = document.createElement("video");
  v.requestPictureInPicture = vi.fn(async () => {
    popped = v;
    v.dispatchEvent(new Event("enterpictureinpicture"));
    return {} as PictureInPictureWindow;
  });
  return v;
};

beforeEach(async () => {
  popped = null;
  flash.mockClear();
  exit.mockClear();
  Object.defineProperty(document, "pictureInPictureElement", { configurable: true, get: () => popped });
  Object.defineProperty(document, "exitPictureInPicture", { configurable: true, value: exit });
  window.location.hash = "#/watch/film";
  video = newVideo();
  root = createRoot(document.createElement("div"));
  await show();
});
afterEach(async () => {
  await act(async () => root.unmount());
  for (const k of ["pictureInPictureElement", "exitPictureInPicture"]) delete (document as unknown as Record<string, unknown>)[k];
  window.location.hash = "";
});

describe("picture-in-picture", () => {
  it("goes in and out with the button, and follows the small window's own close button", async () => {
    await act(() => pip.togglePip());
    expect(pip.pipOn).toBe(true);
    await act(() => pip.togglePip());
    expect(pip.pipOn).toBe(false);
    await act(() => pip.togglePip());
    // Closed from the small window: nobody pressed the player's button.
    await act(() => exit());
    expect(pip.pipOn).toBe(false);
  });

  it("says so when this stream can't be popped out, and does nothing for a web player", async () => {
    video.requestPictureInPicture = vi.fn(() => Promise.reject(new Error("no")));
    await act(() => pip.togglePip());
    expect(flash).toHaveBeenCalledTimes(1);
    expect(pip.pipOn).toBe(false);
    await show(video, true);
    await act(() => pip.togglePip());
    expect(video.requestPictureInPicture).toHaveBeenCalledTimes(1);
  });

  it("knows that a new video element isn't the one that is popped out", async () => {
    await act(() => pip.togglePip());
    await show(newVideo());
    expect(pip.pipOn).toBe(false);
  });

  it("stays when the next episode opens, and closes when the player is left", async () => {
    await act(() => pip.togglePip());
    await act(async () => root.unmount());
    expect(exit).not.toHaveBeenCalled();
    root = createRoot(document.createElement("div"));
    await show();
    window.location.hash = "#/";
    await act(async () => root.unmount());
    expect(exit).toHaveBeenCalledTimes(1);
  });
});
