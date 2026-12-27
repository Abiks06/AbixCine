import { type MouseEvent, useEffect, useMemo, useState } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { DownloadsPopover } from "../components/DownloadsPopover";
import { Icon } from "../components/Icon";
import { LogoMark, Wordmark } from "../components/Logo";
import { AccountMenu, appWindow, BarNotices, NAV, showWindowButtons, useVaultBadge, WindowButtons } from "../components/TitleBar";
import { reachForWall, useSeeAll } from "./seeAll";

/** Out of wherever they are, always in the same corner. Someone who began on this page is led Home. */
export function Back() {
  const { pathname } = useLocation();
  const nav = useNavigate();
  const behind = ((window.history.state as { idx?: number } | null)?.idx ?? 0) > 0;
  const leave = (e: MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.blur(); // the page they return to puts them on the title they left from
    if (behind) nav(-1);
    else nav("/");
  };
  return (
    <button type="button" className="lb-back" aria-label="Back" title="Back" disabled={!behind && pathname === "/"} onClick={leave}>
      <Icon name="back" size={22} />
    </button>
  );
}

/**
 * The top bar of the new look: where to go on the left, everything else on the right. Colours are
 * chosen in Settings, so the button for them isn't up here.
 */
export function TopBar({ onOpenPalette }: { onOpenPalette: () => void }) {
  const { pathname } = useLocation();
  const [open, setOpen] = useState<"menu" | "downloads" | null>(null);
  const vault = useVaultBadge();
  const w = useMemo(appWindow, []);
  const all = useSeeAll();
  // Home's is the wall to look around in; the others are lists to choose from, and say of what.
  const allWords = `${pathname === "/" ? "See all" : "All"} ${all.of}`;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  useEffect(() => setOpen(null), [pathname]);

  return (
    <header
      className={`topbar lb ${all.of || pathname.startsWith("/title/") ? "on-picture" : ""}`}
      data-tauri-drag-region
      onDoubleClick={(e) => (e.target as HTMLElement).hasAttribute("data-tauri-drag-region") && w?.toggleMaximize()}
    >
      <Back />
      <Link to="/" className="lb-mark" viewTransition aria-label="AbixCine home" title="AbixCine">
        <LogoMark size={32} />
        <Wordmark />
      </Link>
      <nav className="lb-nav" aria-label="Sections">
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.to === "/"} aria-label={n.full} title={n.full === n.label ? undefined : n.full} viewTransition>
            {n.label}
            {n.to === "/library" && vault.count > 0 && (
              <span className={`navtab-badge ${vault.warn ? "warn" : ""}`} aria-label={vault.label} title={vault.label}>
                {vault.count > 99 ? "99+" : vault.count}
              </span>
            )}
          </NavLink>
        ))}
      </nav>
      <div className="lb-space" data-tauri-drag-region>
        <BarNotices />
      </div>
      <div className="lb-tools">
        {(all.open || (all.of && pathname !== "/search")) && (
          <button type="button" className="lb-all" onClick={all.open ? all.close : all.show} onPointerEnter={pathname === "/" ? reachForWall : undefined} onFocus={pathname === "/" ? reachForWall : undefined} aria-label={all.open ? `Close all ${all.of}` : allWords} title={all.open ? "Close (Esc)" : allWords}>
            <Icon name={all.open ? "x" : "grid"} size={20} />
            <span>{all.open ? "Close" : pathname === "/" ? "See all" : allWords}</span>
          </button>
        )}
        <DownloadsPopover open={open === "downloads"} onOpenChange={(next) => setOpen(next ? "downloads" : null)} />
        {!pathname.startsWith("/search") && (
          <button type="button" className="lb-icon" onClick={onOpenPalette} aria-label="Search and commands" title="Search (Ctrl+K)">
            <Icon name="search" size={20} />
          </button>
        )}
        <NavLink to="/settings" className="lb-icon" aria-label="Settings" title="Settings" viewTransition>
          <Icon name="gear" size={20} />
        </NavLink>
        <AccountMenu open={open === "menu"} onToggle={() => setOpen((o) => (o === "menu" ? null : "menu"))} onClose={() => setOpen(null)} />
      </div>
      {showWindowButtons() ? <WindowButtons /> : <span className="lb-edge" />}
    </header>
  );
}
