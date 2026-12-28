/**
 * Couch control: a game controller drives the app.
 *
 *   D-pad / left stick  move focus to the nearest control in that direction (spatial navigation);
 *                       in the player, seek and change volume (its arrow-key shortcuts); a page
 *                       with [data-own-arrows] gets the arrow keys and moves by itself
 *   A                   activate          B   close what's open (Escape), else go back
 *   Start               play / pause      LB / RB   previous / next control
 *
 * Polling only runs while a controller is connected, so this costs nothing otherwise.
 */

import { topModal } from "./useModalFocusTrap";

type Dir = "up" | "down" | "left" | "right";

const DEADZONE = 0.5;
const REPEAT_DELAY_MS = 380;
const REPEAT_MS = 110;

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [role="slider"], [role="tab"]';

/** Does any of it lie in the window, or no further than `windows` windows outside it? */
function within(r: DOMRect, windows = 0): boolean {
  const w = window.innerWidth * windows;
  const h = window.innerHeight * windows;
  return r.bottom >= -h && r.right >= -w && r.top <= window.innerHeight + h && r.left <= window.innerWidth + w;
}

function shown(el: HTMLElement, windows = 0): boolean {
  if (el.closest('[inert], [aria-hidden="true"]')) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2 || !within(r, windows)) return false;
  const cs = getComputedStyle(el);
  return cs.visibility !== "hidden" && cs.display !== "none" && cs.opacity !== "0";
}

/** Can scrolling bring it into the window? Not when it is in a panel that waits beside it. */
function reachable(el: HTMLElement): boolean {
  for (let p: HTMLElement | null = el; p; p = p.parentElement) {
    if (getComputedStyle(p).position === "fixed") return within(p.getBoundingClientRect());
  }
  return true;
}

/** Everything focus may move to: inside an open dialog only, else the whole page. */
function controls(): HTMLElement[] {
  const modal = topModal() ?? document.querySelector<HTMLElement>('[aria-modal="true"]');
  return [...(modal ?? document).querySelectorAll<HTMLElement>(FOCUSABLE)];
}

/** Those of them in the window. */
const candidates = () => controls().filter((el) => shown(el));

/** Nearest element in a direction: distance along it, with a penalty for drifting sideways. */
export function nearestInDirection(from: DOMRect, dir: Dir, rects: { el: HTMLElement; r: DOMRect }[]): HTMLElement | null {
  const cx = from.left + from.width / 2;
  const cy = from.top + from.height / 2;
  let best: HTMLElement | null = null;
  let bestScore = Infinity;
  for (const { el, r } of rects) {
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const dx = x - cx;
    const dy = y - cy;
    let along: number;
    let across: number;
    if (dir === "right") [along, across] = [r.left - from.right, dy];
    else if (dir === "left") [along, across] = [from.left - r.right, dy];
    else if (dir === "down") [along, across] = [r.top - from.bottom, dx];
    else [along, across] = [from.top - r.bottom, dx];
    // Must lie in that direction (a little overlap allowed for rows of uneven height).
    if (along < -Math.min(from.width, from.height) / 2) continue;
    const score = Math.max(0, along) + Math.abs(across) * 2.2;
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return best;
}

/**
 * Where that direction leads: to the nearest control in the window, else to what lies just outside it.
 * A row that begins below the edge would never be reached otherwise.
 */
export function focusTarget(dir: Dir): HTMLElement | null {
  const all = controls();
  const here = all.filter((el) => shown(el));
  const active = document.activeElement;
  // Still on its way into the window counts too: the page scrolls after the focus.
  const cur = active instanceof HTMLElement && all.includes(active) && shown(active, 1) ? active : null;
  if (!cur) return here[0] ?? null;
  const from = cur.getBoundingClientRect();
  const measured = (els: HTMLElement[]) => els.filter((el) => el !== cur).map((el) => ({ el, r: el.getBoundingClientRect() }));
  const near = nearestInDirection(from, dir, measured(here));
  if (near) return near;
  const sideways = dir === "left" || dir === "right";
  const seen = new Set(here);
  let rest = measured(all.filter((el) => !seen.has(el) && shown(el, 1)))
    // Sideways only along the same row.
    .filter(({ r }) => !sideways || (r.bottom > from.top && r.top < from.bottom));
  for (;;) {
    const next = nearestInDirection(from, dir, rest);
    if (!next || reachable(next)) return next;
    rest = rest.filter(({ el }) => el !== next);
  }
}

function moveFocus(dir: Dir) {
  const target = focusTarget(dir);
  if (!target) return;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
}

/** The control after (or before) the focused one, in page order: a made-up Tab key moves nothing. */
export function stepFrom<T>(list: readonly T[], current: T | null, by: 1 | -1): T | undefined {
  if (!list.length) return undefined;
  const at = current == null ? -1 : list.indexOf(current);
  if (at < 0) return by > 0 ? list[0] : list[list.length - 1];
  return list[(at + by + list.length) % list.length];
}

function stepFocus(by: 1 | -1) {
  const target = stepFrom(candidates(), document.activeElement as HTMLElement | null, by);
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
}

function key(k: string, opts: KeyboardEventInit & { on?: HTMLElement } = {}) {
  const { on, ...init } = opts;
  const target = on ?? (document.activeElement as HTMLElement | null) ?? document.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
}

/** In the player with nothing focused (or the video): the D-pad is the player's arrow keys. */
function inPlayerSurface(): boolean {
  if (!document.querySelector(".player")) return false;
  if (document.querySelector('.psheet.open, [aria-modal="true"]')) return false;
  const a = document.activeElement;
  return !a || a === document.body || a.tagName === "VIDEO";
}

/** A page or dialog that moves by itself: unless something is open over it, it gets the arrows. */
export function ownArrows(): boolean {
  if (document.querySelector(".menu-scrim")) return false;
  const modal = topModal() ?? document.querySelector('[aria-modal="true"]');
  return modal ? modal.hasAttribute("data-own-arrows") : document.querySelector("[data-own-arrows]") !== null;
}

/** B: close what is open, the thing in front first, else go back. */
export function closeOrBack() {
  const menu = document.querySelector<HTMLElement>(".menu-scrim");
  if (document.querySelector('[aria-modal="true"], .psheet.open')) key("Escape");
  // Not every menu listens for Escape, but each closes when what is behind it is pressed.
  else if (menu) menu.click();
  else if (document.querySelector(".player")) key("Escape");
  else history.back();
}

export function installGamepad(): () => void {
  if (typeof window === "undefined" || typeof navigator === "undefined" || !("getGamepads" in navigator)) return () => {};
  let raf = 0;
  const held = new Map<string, number>(); // control -> next repeat time
  const pressedBefore = new Set<string>();

  const markActive = () => document.documentElement.classList.add("gamepad-active");
  const onMouse = () => document.documentElement.classList.remove("gamepad-active");
  window.addEventListener("mousemove", onMouse, { passive: true });

  const press = (id: string, now: number, repeatable: boolean, act: () => void) => {
    const first = !pressedBefore.has(id);
    pressedBefore.add(id);
    if (first) {
      held.set(id, now + REPEAT_DELAY_MS);
      markActive();
      act();
    } else if (repeatable && now >= (held.get(id) ?? Infinity)) {
      held.set(id, now + REPEAT_MS);
      act();
    }
  };

  const direction = (dir: Dir) => {
    if (inPlayerSurface() || ownArrows()) {
      key({ up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" }[dir]);
      return;
    }
    moveFocus(dir);
  };

  const tick = () => {
    raf = requestAnimationFrame(tick);
    const pads = navigator.getGamepads?.() ?? [];
    const pad = [...pads].find((p): p is Gamepad => !!p && p.connected);
    if (!pad) return;
    const now = performance.now();
    const down = new Set<string>();
    const b = (i: number) => !!pad.buttons[i]?.pressed;
    const ax = (i: number) => pad.axes[i] ?? 0;
    const dirs: [Dir, boolean][] = [
      ["up", b(12) || ax(1) < -DEADZONE],
      ["down", b(13) || ax(1) > DEADZONE],
      ["left", b(14) || ax(0) < -DEADZONE],
      ["right", b(15) || ax(0) > DEADZONE],
    ];
    for (const [dir, on] of dirs) {
      if (!on) continue;
      down.add(dir);
      press(dir, now, true, () => direction(dir));
    }
    if (b(0)) {
      down.add("a");
      press("a", now, false, () => {
        const a = document.activeElement as HTMLElement | null;
        if (a && a !== document.body) a.click();
        else if (inPlayerSurface()) key(" ");
      });
    }
    if (b(1)) {
      down.add("b");
      press("b", now, false, closeOrBack);
    }
    if (b(9)) {
      down.add("start");
      press("start", now, false, () => (document.querySelector(".player") ? key("k", { on: document.body }) : undefined));
    }
    if (b(4)) {
      down.add("lb");
      press("lb", now, true, () => stepFocus(-1));
    }
    if (b(5)) {
      down.add("rb");
      press("rb", now, true, () => stepFocus(1));
    }
    for (const id of [...pressedBefore]) {
      if (!down.has(id)) {
        pressedBefore.delete(id);
        held.delete(id);
      }
    }
  };

  const start = () => {
    if (!raf) raf = requestAnimationFrame(tick);
  };
  const stopIfNone = () => {
    const any = [...(navigator.getGamepads?.() ?? [])].some((p) => p?.connected);
    if (!any && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };
  window.addEventListener("gamepadconnected", start);
  window.addEventListener("gamepaddisconnected", stopIfNone);
  // Already connected before the app loaded (the event fires again on first input anyway).
  if ([...(navigator.getGamepads?.() ?? [])].some((p) => p?.connected)) start();

  return () => {
    cancelAnimationFrame(raf);
    raf = 0;
    window.removeEventListener("gamepadconnected", start);
    window.removeEventListener("gamepaddisconnected", stopIfNone);
    window.removeEventListener("mousemove", onMouse);
  };
}
