// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useScrub } from "./useScrub";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mount(dur = 100) {
  const setTime = vi.fn();
  const seekTo = vi.fn();
  const hover = { set: vi.fn() };
  let scrub!: ReturnType<typeof useScrub>;
  function Bar() {
    scrub = useScrub({ video: { current: { currentTime: 7 } as HTMLVideoElement }, dur, hoverStore: hover as never, mediaOffsetRef: { current: 5 }, setTime, seekTo });
    return <div ref={scrub.scrubRef} />;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  act(() => root.render(<Bar />));
  host.firstElementChild!.getBoundingClientRect = () => ({ left: 0, right: 200, top: 0, bottom: 10, width: 200, height: 10 }) as DOMRect;
  const at = (clientX: number, clientY = 5) => ({ clientX, clientY, button: 0, pointerId: 1, currentTarget: { setPointerCapture: () => {} } }) as never;
  return { get scrub() { return scrub; }, setTime, seekTo, hover, at, unmount: () => act(() => root.unmount()) };
}

describe("useScrub", () => {
  let bar: ReturnType<typeof mount>;
  afterEach(() => bar.unmount());

  it("follows the pointer and seeks once, on release", () => {
    bar = mount();
    act(() => bar.scrub.onScrubDown(bar.at(50)));
    expect(bar.scrub.dragging).toBe(true);
    act(() => bar.scrub.onScrubMove(bar.at(100)));
    expect(bar.setTime).toHaveBeenLastCalledWith(50);
    expect(bar.seekTo).not.toHaveBeenCalled();
    act(() => bar.scrub.onScrubUp(bar.at(150)));
    expect(bar.seekTo.mock.calls).toEqual([[75]]);
    expect(bar.scrub.dragging).toBe(false);
  });

  it("goes back to where the video is when the drag is cut off", () => {
    bar = mount();
    act(() => bar.scrub.onScrubDown(bar.at(150)));
    act(() => bar.scrub.onScrubCancel());
    expect(bar.setTime).toHaveBeenLastCalledWith(12);
    expect(bar.seekTo).not.toHaveBeenCalled();
    expect(bar.hover.set).toHaveBeenLastCalledWith(null);
  });

  it("does nothing while the length is unknown", () => {
    bar = mount(0);
    act(() => bar.scrub.onScrubDown(bar.at(50)));
    expect(bar.scrub.dragging).toBe(false);
    expect(bar.setTime).not.toHaveBeenCalled();
  });
});
