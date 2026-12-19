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
    let nativeFull = false;
    let gone = false;
    const place = () => {
      if (gone) return;
      const r = el.getBoundingClientRect();
      // Covered by a drawer or dialog, hidden, or in native/HTML fullscreen: the mouse belongs to whatever is in front.
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const shown = r.width > 0 && !!top && el.contains(top) && !document.fullscreenElement && !nativeFull;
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
    // Watch DPR changes when dragging between monitors with different scaling factors.
    let dprQuery: MediaQueryList | null = null;
    const watchDpr = () => {
      dprQuery?.removeEventListener("change", onDpr);
      dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprQuery.addEventListener("change", onDpr);
    };
    const onDpr = () => {
      watchDpr();
      place();
    };
    const ro = new ResizeObserver(place);
    ro.observe(el);
    ro.observe(document.documentElement);
    // Watch body-level modals/scrims (CommandPalette, DownloadFolderModal, etc.) mounting over the button.
    const mo = new MutationObserver(place);
    mo.observe(document.body, { childList: true });
    window.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("fullscreenchange", place);
    watchDpr();
    let stopState: (() => void) | undefined;
    let stopFull: (() => void) | undefined;
    void invoke<boolean>("get_window_fullscreen").then((f) => {
      if (gone) return;
      nativeFull = Boolean(f);
      place();
    }, () => {});
    void listen<string>("abx://max-button", (e) => setState(e.payload)).then((fn) => (gone ? fn() : (stopState = fn)), () => {});
    void listen<boolean>("abx://fullscreen-changed", (e) => {
      nativeFull = Boolean(e.payload);
      place();
    }).then((fn) => (gone ? fn() : (stopFull = fn)), () => {});
    place();
    return () => {
      gone = true;
      stopState?.();
      stopFull?.();
      dprQuery?.removeEventListener("change", onDpr);
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("fullscreenchange", place);
      void invoke("place_max_button", { rect: null }).catch(() => {});
    };
  }, [button]);
  return state;
}
