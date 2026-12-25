import { useEffect, type RefObject } from "react";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])';

/**
 * The dialogs that are open, the one in front last. Only that one minds the focus: two that both
 * pull it back in send it to and fro until the window stops answering.
 */
let layers: HTMLElement[] = [];

/** Put a dialog in front of the others until the returned function is called. */
export function pushModalLayer(el: HTMLElement): () => void {
  layers = [...layers.filter((x) => x !== el), el];
  return () => {
    layers = layers.filter((x) => x !== el);
  };
}

/** Is this dialog the one in front? Keys such as Escape are only its business then. */
export const isTopModal = (el: HTMLElement | null) => !!el && layers[layers.length - 1] === el;

/** The dialog in front, if one is open. */
export const topModal = (): HTMLElement | null => layers[layers.length - 1] ?? null;

let locks = 0;
let unlock = () => {};

/** Hold the page behind still; it moves again when the last dialog lets go, in whatever order they close. */
function lockScroll(): () => void {
  if (locks++ === 0) {
    const scroller = document.querySelector<HTMLElement>(".main") ?? document.body;
    const { overflow, paddingRight } = scroller.style;
    const gap = Math.max(0, scroller.offsetWidth - scroller.clientWidth);
    scroller.style.overflow = "hidden";
    if (gap > 0) scroller.style.paddingRight = `${gap}px`;
    unlock = () => {
      scroller.style.overflow = overflow;
      scroller.style.paddingRight = paddingRight;
    };
  }
  return () => {
    if (--locks === 0) unlock();
  };
}

/**
 * Traps keyboard Tab navigation inside an open modal, locks background page scroll,
 * moves initial focus into the container, and restores opener focus on close.
 */
export function useModalFocusTrap(active: boolean, containerRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (!container) return;

    const opener = document.activeElement as HTMLElement | null;
    const release = lockScroll();
    const leave = pushModalLayer(container);

    const focusables = () =>
      Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );

    if (!container.contains(document.activeElement)) {
      const initial = container.querySelector<HTMLElement>("[autofocus], [data-autofocus]") ?? focusables()[0] ?? container;
      initial.focus({ preventScroll: true });
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab" || !isTopModal(container)) return;
      const items = focusables();
      if (!items.length) {
        e.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }
      const head = items[0];
      const tail = items[items.length - 1];
      const current = document.activeElement;
      if (!container.contains(current)) {
        e.preventDefault();
        head.focus();
      } else if (e.shiftKey && current === head) {
        e.preventDefault();
        tail.focus();
      } else if (!e.shiftKey && current === tail) {
        e.preventDefault();
        head.focus();
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      if (isTopModal(container) && e.target instanceof Node && !container.contains(e.target)) {
        (focusables()[0] ?? container).focus({ preventScroll: true });
      }
    };

    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocusIn);
      // Closed from behind another dialog: the focus is that one's.
      const inFront = isTopModal(container);
      leave();
      release();
      if (inFront) opener?.focus?.({ preventScroll: true });
    };
  }, [active, containerRef]);
}
