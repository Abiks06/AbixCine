import { useEffect, useRef, useState, type DragEvent, type MouseEvent } from "react";

/** Not a double click on the picture, however it is nested. */
const CONTROLS = "button, a, input, select, textarea, .pbar, .ptop, .pbot, .psheet, .pnext, .pload-card";
const DOUBLE_CLICK_MS = 220;

/**
 * Clicks on the picture: one plays or pauses, two toggle fullscreen. Without a short wait the double
 * click also paused and resumed, which stutters the picture.
 */
export function useStageClicks(o: { isEmbed: boolean; sheetOpen: boolean; closeSheet: () => void; toggle: () => void; toggleFull: () => void }) {
  const { isEmbed, sheetOpen, closeSheet, toggle, toggleFull } = o;
  const timer = useRef<ReturnType<typeof setTimeout>>();
  /** The last click only closed the panel, so the next one (to resume) isn't half of a double click. */
  const consumed = useRef(false);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    onClick: (e: MouseEvent) => {
      // A fresh click sequence starts un-consumed.
      if (e.detail <= 1) consumed.current = false;
      if (sheetOpen) {
        consumed.current = true;
        return closeSheet();
      }
      if (isEmbed) return;
      clearTimeout(timer.current);
      // detail > 1 is the second click of a double click: let onDoubleClick have it.
      if (e.detail <= 1) timer.current = setTimeout(toggle, DOUBLE_CLICK_MS);
    },
    onDoubleClick: (e: MouseEvent) => {
      if (isEmbed || sheetOpen) return;
      if (consumed.current) {
        // Close-panel click + resume click: play/pause instead of flipping fullscreen.
        consumed.current = false;
        clearTimeout(timer.current);
        return toggle();
      }
      if ((e.target as HTMLElement | null)?.closest?.(CONTROLS)) return;
      clearTimeout(timer.current);
      toggleFull();
    },
  };
}

/** Subtitle files dropped anywhere on the player. */
export function useFileDrop(enabled: boolean, onFiles: (files: FileList) => void) {
  const depth = useRef(0);
  const [over, setOver] = useState(false);
  const hasFiles = (e: DragEvent) => enabled && e.dataTransfer?.types?.includes("Files");
  return {
    over: over && enabled,
    handlers: {
      onDragEnter: (e: DragEvent) => {
        if (!hasFiles(e)) return;
        depth.current += 1;
        setOver(true);
      },
      onDragOver: (e: DragEvent) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      },
      onDragLeave: () => {
        if (!enabled) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setOver(false);
      },
      onDrop: (e: DragEvent) => {
        if (!enabled) return;
        depth.current = 0;
        setOver(false);
        if (!e.dataTransfer?.files?.length) return;
        e.preventDefault();
        onFiles(e.dataTransfer.files);
      },
    },
  };
}
