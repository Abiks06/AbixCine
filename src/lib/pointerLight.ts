import { getSettings } from "./settings";

/**
 * Magnetic micro-pull for primary Play CTAs (.btn.play on Hero / Title Monograph and
 * the paused player's .cc-btn.play) plus pointer-reactive specular catch-light (--gx/--gy)
 * on liquid-glass surfaces and frosted cards, and the tvOS-style card tilt: the hovered poster
 * leans up to TILT_DEG toward the pointer and its specular light follows (--rx/--ry/--mx/--my
 * on that one .art-wrap only, so no other element restyles).
 */
const MAGNETS = ":is(.hero, .tp-top) .btn.play:not(:disabled), .cc-btn.play";
const GLASS = ".topbar-search, .topbar-theme, .topbar-dl, .search-box, .btn.glass, .btn-glass, .top-hit";
const MAGNET_PX = 4;
const TILT = ".card:not(.skeleton)";
const TILT_DEG = 6;


/**
 * Where an element sits before its transforms: the hovered art is already lifting and scaling, so
 * its bounding box is off-centre while that runs. Walk the offset chain up to the (untransformed)
 * card instead; fall back to the bounding box if the chain doesn't reach it.
 */
function layoutRect(el: HTMLElement, host: HTMLElement): DOMRect {
  let x = 0;
  let y = 0;
  let n: HTMLElement | null = el;
  while (n && n !== host) {
    x += n.offsetLeft;
    y += n.offsetTop;
    n = n.offsetParent as HTMLElement | null;
  }
  if (n !== host) return el.getBoundingClientRect();
  const h = host.getBoundingClientRect();
  return new DOMRect(h.left + x, h.top + y, el.offsetWidth, el.offsetHeight);
}

export function installPointerLight() {
  if (typeof window === "undefined" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  let last: PointerEvent | null = null;
  let lastTarget: Element | null = null;
  let frame = 0;
  let mag: HTMLElement | null = null;
  let magRect: DOMRect | null = null;
  let glass: HTMLElement | null = null;
  let glassRect: DOMRect | null = null;
  let lastGx = "";
  let lastGy = "";
  let tilt: HTMLElement | null = null;
  let tiltArt: HTMLElement | null = null;
  let tiltRect: DOMRect | null = null;

  const invalidateRects = () => {
    magRect = null;
    glassRect = null;
    tiltRect = null;
  };

  const untilt = () => {
    if (!tilt) return;
    for (const v of ["--rx", "--ry", "--mx", "--my"]) tiltArt?.style.removeProperty(v);
    tilt.removeAttribute("data-tilting");
    tilt = null;
    tiltArt = null;
    tiltRect = null;
  };

  const unmag = () => {
    if (!mag) return;
    mag.style.removeProperty("--mag-x");
    mag.style.removeProperty("--mag-y");
    mag.classList.remove("mag");
    mag = null;
    magRect = null;
  };

  const unglass = () => {
    if (!glass) return;
    glass.style.removeProperty("--gx");
    glass.style.removeProperty("--gy");
    glass.classList.remove("lit");
    glass = null;
    glassRect = null;
    lastGx = "";
    lastGy = "";
  };

  const apply = () => {
    frame = 0;
    const e = last;
    if (!e || e.pointerType === "touch" || getSettings().reduceMotion) {
      unmag();
      unglass();
      untilt();
      return;
    }
    const target = e.target as Element | null;
    if (target === lastTarget && !mag && !glass && !tilt) return;
    lastTarget = target;
    if (target?.closest?.(".player.idle")) {
      unmag();
      unglass();
      untilt();
      return;
    }

    const c = target?.closest?.<HTMLElement>(TILT) ?? null;
    const cArt = c && c.dataset.previewOpen !== "1" ? c.querySelector<HTMLElement>(".art-wrap") : null;
    if (c !== tilt || !cArt) untilt();
    if (c && cArt) {
      tilt = c;
      tiltArt = cArt;
      tiltRect ??= layoutRect(cArt, c);
      const r = tiltRect;
      if (r.width && r.height) {
        const nx = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
        const ny = Math.max(0, Math.min(1, (e.clientY - r.top) / r.height));
        cArt.style.setProperty("--ry", `${((nx - 0.5) * 2 * TILT_DEG).toFixed(2)}deg`);
        cArt.style.setProperty("--rx", `${((0.5 - ny) * 2 * TILT_DEG * 0.7).toFixed(2)}deg`);
        cArt.style.setProperty("--mx", `${Math.round(nx * 100)}%`);
        cArt.style.setProperty("--my", `${Math.round(ny * 100)}%`);
        if (!c.hasAttribute("data-tilting")) c.setAttribute("data-tilting", "");
      }
    }

    const m = target?.closest?.<HTMLElement>(MAGNETS) ?? null;
    if (m !== mag) unmag();
    if (m) {
      mag = m;
      magRect ??= m.getBoundingClientRect();
      const r = magRect;
      if (r.width && r.height) {
        const dx = (e.clientX - (r.left + r.width / 2)) / (r.width / 2);
        const dy = (e.clientY - (r.top + r.height / 2)) / (r.height / 2);
        m.style.setProperty("--mag-x", `${(Math.max(-1, Math.min(1, dx)) * MAGNET_PX).toFixed(2)}px`);
        m.style.setProperty("--mag-y", `${(Math.max(-1, Math.min(1, dy)) * MAGNET_PX * 0.6).toFixed(2)}px`);
        m.classList.add("mag");
      }
    }

    if (target?.closest?.(".player")) {
      unglass();
      return;
    }

    const g = target?.closest?.<HTMLElement>(GLASS) ?? null;
    if (g !== glass) unglass();
    if (g) {
      glass = g;
      glassRect ??= g.getBoundingClientRect();
      const r = glassRect;
      if (r.width && r.height) {
        const px = `${Math.round(Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100)) / 5) * 5}%`;
        const py = `${Math.round(Math.max(0, Math.min(100, ((e.clientY - r.top) / r.height) * 100)) / 5) * 5}%`;
        if (px !== lastGx) {
          lastGx = px;
          g.style.setProperty("--gx", px);
        }
        if (py !== lastGy) {
          lastGy = py;
          g.style.setProperty("--gy", py);
        }
        if (!g.classList.contains("lit")) g.classList.add("lit");
      }
    }
  };

  window.addEventListener("scroll", invalidateRects, { passive: true, capture: true });
  window.addEventListener("resize", invalidateRects, { passive: true });
  document.addEventListener(
    "pointermove",
    (e) => {
      last = e;
      if (!frame) frame = requestAnimationFrame(apply);
    },
    { passive: true },
  );
  document.documentElement.addEventListener("pointerleave", () => {
    last = null;
    lastTarget = null;
    unmag();
    unglass();
    untilt();
  });
}
