import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState, type RefObject } from "react";

/**
 * Windows 11 Snap Layouts for the app's own Maximize button. A native target sits over the button
 * (src-tauri/src/snap.rs) and takes its mouse input, so hover and press come back from there.
 * Returns the button's state: "" | "hover" | "press".
 */
export function useSnapLayouts(button: RefObject<HTMLButtonElement>): string {
  const [state, setState] = useState("");
  useEffect(() => {
    const el = button.current;
    if (!el || !isTauri()) return;
    let last = "";
    const place = () => {
      const r = el.getBoundingClientRect();
      // Covered by a drawer or dialog, or hidden: the mouse belongs to whatever is in front.
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const shown = r.width > 0 && !!top && el.contains(top) && !document.fullscreenElement;
      const k = window.devicePixelRatio;
      const rect = shown ? [r.left, r.top, r.width, r.height].map((n) => Math.round(n * k)) : null;
      const key = String(rect);
      if (key === last) return;
      last = key;
      void invoke("place_max_button", { rect }).catch(() => {});
    };
    // The pointer reaches the button across the page, so checking as it comes near is enough to
    // notice anything opened on top of it.
    const onMove = (e: PointerEvent) => {
      if (e.clientY < 140 && e.clientX > window.innerWidth - 340) place();
    };
    const ro = new ResizeObserver(place);
    ro.observe(el);
    ro.observe(document.documentElement);
    window.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("fullscreenchange", place);
    let stop: (() => void) | undefined;
    let gone = false;
    void listen<string>("abx://max-button", (e) => setState(e.payload)).then((fn) => (gone ? fn() : (stop = fn)), () => {});
    place();
    return () => {
      gone = true;
      stop?.();
      ro.disconnect();
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("fullscreenchange", place);
      void invoke("place_max_button", { rect: null }).catch(() => {});
    };
  }, [button]);
  return state;
}
