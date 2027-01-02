import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { leaveGuest, useAuth } from "../lib/account";
import { requestSignOut } from "../lib/signOut";
import { useDownloadBadgeState } from "../lib/downloads";
import { useOnlineStatus } from "../lib/online";
import { say } from "../stage/look";
import { updateSettings, useSettings, type Settings } from "../lib/settings";
import { useSnapLayouts } from "../lib/snapLayouts";
import { useSafeGraphicsMode } from "../lib/startup";
import { THEMES, resolveTheme } from "../lib/themes";
import { availableSources } from "../sources/embeds";
import { Avatar } from "./Avatar";
import { DownloadsPopover } from "./DownloadsPopover";
import { Icon } from "./Icon";
import { LogoMark, Wordmark } from "./Logo";

/** Last folder name of a path, e.g. "D:\\Media" stays "D:\\Media", "C:\\Users\\me\\Videos" becomes "Videos". */
export const folderLabel = (p: string) => {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts.length <= 2 ? p.replace(/[\\/]+$/, "") : parts[parts.length - 1];
};

export const NAV = [
  { to: "/", code: "01", label: "Home", full: "Home", icon: "home" },
  { to: "/movies", code: "02", label: "Films", full: "Films", icon: "film" },
  { to: "/series", code: "03", label: "Series", full: "Series", icon: "tv" },
  { to: "/anime", code: "04", label: "Anime", full: "Anime", icon: "spark" },
  { to: "/library", code: "05", label: "Library", full: "Library: My List, History, downloads and files on this PC", icon: "bookmark" },
] as const;

const SERVER_COUNT_KEY = "abx.serverCount.v1";

function readCachedServerCount(sig: string): number | null {
  try {
    const raw = JSON.parse(localStorage.getItem(SERVER_COUNT_KEY) || "null") as { sig?: string; count?: number } | null;
    return raw && raw.sig === sig && typeof raw.count === "number" ? raw.count : null;
  } catch {
    return null;
  }
}

/**
 * How many servers will answer a Play press. The registry (every extractor) is a large module the
 * shell shouldn't pull into the startup bundle, so it is counted lazily; until it arrives the
 * embed list gives a close first answer. Settings shows the same number from the same rule.
 */
function useServerCount(s: Settings) {
  const quick = availableSources.filter((x) => !s.disabledSources?.includes(x.id)).length;
  const sig = JSON.stringify([
    s.disabledSources ?? [],
    s.jellyfin?.enabled ?? false,
    Boolean(s.downloadsPath),
    s.libraryPaths.length > 0,
  ]);
  const [exact, setExact] = useState<number | null>(() => readCachedServerCount(sig));
  useEffect(() => {
    const cached = readCachedServerCount(sig);
    if (cached !== null) {
      setExact(cached);
      return;
    }
    let live = true;
    const count = () =>
      import("../sources/registry")
        .then((r) => {
          if (!live) return;
          const n = r.PROVIDERS.filter((p) => p.isEnabled(s)).length;
          setExact(n);
          try {
            localStorage.setItem(SERVER_COUNT_KEY, JSON.stringify({ sig, count: n }));
          } catch {
            /* ignore */
          }
        })
        .catch(() => {});
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const idle = w.requestIdleCallback ? w.requestIdleCallback(() => void count(), { timeout: 5000 }) : undefined;
    const timer = idle === undefined ? window.setTimeout(() => void count(), 3000) : undefined;
    return () => {
      live = false;
      if (idle !== undefined) w.cancelIdleCallback?.(idle);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [sig]); // eslint-disable-line react-hooks/exhaustive-deps
  return exact ?? quick;
}

export const appWindow = () => (isTauri() ? getCurrentWindow() : null);
export const showWindowButtons = () => isTauri() || (import.meta.env.DEV && location.search.includes("preview"));

/** Minimise / maximise / close for the borderless window. Shared by the utility bar and sign-in. */
export function WindowButtons() {
  const w = useMemo(appWindow, []);
  const [maximized, setMaximized] = useState(false);
  const maxRef = useRef<HTMLButtonElement>(null);
  const snap = useSnapLayouts(maxRef);

  useEffect(() => {
    if (!w) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let timer: number | undefined;

    const sync = () => {
      void w
        .isMaximized()
        .then((m) => {
          if (!cancelled) setMaximized(m);
        })
        .catch(() => {});
    };

    sync();
    void w
      .onResized(() => {
        window.clearTimeout(timer);
        timer = window.setTimeout(sync, 60);
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      unlisten?.();
    };
  }, [w]);

  if (!showWindowButtons()) return null;
  return (
    <div className="win">
      <button aria-label="Minimize" onClick={() => w?.minimize()}><Icon name="min" size={14} /></button>
      <button
        ref={maxRef}
        className={snap}
        aria-label={maximized ? "Restore" : "Maximize"}
        title={maximized ? "Restore" : "Maximize"}
        aria-pressed={maximized}
        onClick={() => w?.toggleMaximize()}
      >
        <Icon name="max" size={12} />
      </button>
      <button aria-label="Close" className="close" onClick={() => w?.close()}><Icon name="x" size={14} /></button>
    </div>
  );
}

/**
 * The section switcher: a floating glass pill in the middle of the top bar (Apple TV style).
 * Labels stay visible (recognition over recall); the highlight slides between tabs on the
 * compositor (transform + width via scaleX would distort the radius, so width transitions too).
 */
function TabBar({ vaultCount, vaultWarn, vaultLabel }: { vaultCount: number; vaultWarn: boolean; vaultLabel: string }) {
  const { pathname } = useLocation();
  const ref = useRef<HTMLElement>(null);
  const [ind, setInd] = useState<{ x: number; w: number } | null>(null);
  // The highlight only slides once it has been placed: on launch it appears where it belongs.
  const [live, setLive] = useState(false);
  useEffect(() => {
    if (!ind || live) return;
    let b = 0;
    const a = requestAnimationFrame(() => (b = requestAnimationFrame(() => setLive(true))));
    return () => {
      cancelAnimationFrame(a);
      cancelAnimationFrame(b);
    };
  }, [ind, live]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const on = el.querySelector<HTMLElement>(".navtab.active");
      setInd(on ? { x: on.offsetLeft, w: on.offsetWidth } : null);
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [pathname, vaultCount]);
  return (
    <nav className="navtabs" aria-label="Sections" ref={ref}>
      <span
        className={`navtab-ind ${ind ? "" : "none"} ${live ? "live" : ""}`}
        aria-hidden
        style={ind ? { transform: `translateX(${ind.x}px)`, width: ind.w } : undefined}
      />
      {NAV.map((n) => (
        <NavLink key={n.to} to={n.to} end={n.to === "/"} className="navtab" aria-label={n.full} title={n.full} viewTransition>
          <Icon name={n.icon} size={15} />
          <span className="navtab-lbl">{n.label}</span>
          {n.to === "/library" && vaultCount > 0 && (
            <span className={`navtab-badge ${vaultWarn ? "warn" : ""}`} aria-label={vaultLabel} title={vaultLabel}>
              {vaultCount > 99 ? "99+" : vaultCount}
            </span>
          )}
        </NavLink>
      ))}
    </nav>
  );
}

/** How many downloads the Library badge stands for, and whether they wait for an answer. */
export function useVaultBadge() {
  const { active, awaiting } = useDownloadBadgeState();
  return {
    count: active > 0 ? active : awaiting,
    warn: active === 0 && awaiting > 0,
    label:
      active > 0
        ? `${active} active download${active === 1 ? "" : "s"}`
        : `${awaiting} download${awaiting === 1 ? "" : "s"} waiting for your answer`,
  };
}

/** What the viewer should know about the app right now: offline, safe graphics, no servers. */
export function BarNotices() {
  const s = useSettings();
  const isOnline = useOnlineStatus();
  const safeGpu = useSafeGraphicsMode();
  const online = useServerCount(s);
  const own = s.libraryPaths.length + (s.downloadsPath ? 1 : 0) + (s.jellyfin.enabled ? 1 : 0);
  const ready = isOnline ? online + own > 0 : own > 0;
  return (
    <>
      {!isOnline && (
        <Link
          to="/library?tab=offline"
          className="topbar-offline"
          title={say("No internet connection — local files and Downloads Vault still play", "No internet connection. What is on this PC still plays.")}
          viewTransition
        >
          <i aria-hidden /> <span className="tb-lbl">Offline</span>
        </Link>
      )}
      {safeGpu.active && (
        <button
          type="button"
          className={`topbar-safe-gpu ${safeGpu.resetQueued ? "queued" : ""}`}
          onClick={() => void safeGpu.reset()}
          disabled={safeGpu.resetQueued}
          title={
            safeGpu.resetQueued
              ? "Safe graphics mode will turn off on the next launch"
              : "GPU compositing is off (safe graphics mode). Click to use GPU again from the next launch."
          }
        >
          <i aria-hidden /> <span className="tb-lbl">{safeGpu.resetQueued ? "GPU on next launch" : "Safe graphics · use GPU"}</span>
        </button>
      )}
      {isOnline && !ready && (
        <Link to="/settings#sources" className="topbar-status off" viewTransition title="Every server is switched off">
          <i className="dot" />
          <span className="tb-lbl">Servers off</span>
        </Link>
      )}
    </>
  );
}

/** The account: its menu when signed in, the way to sign in when not. */
export function AccountMenu({ open, onToggle, onClose }: { open: boolean; onToggle: () => void; onClose: () => void }) {
  const nav = useNavigate();
  const { user } = useAuth();
  const go = (to: string) => {
    onClose();
    nav(to, { viewTransition: true });
  };
  return user ? (
    <div className="menu-wrap">
      <button
        className="avatar-btn"
        onClick={onToggle}
        aria-label="Account"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <Avatar user={user} size={28} />
      </button>
      {open && (
        <>
          <div className="menu-scrim" onClick={() => onClose()} />
          <div className="menu" role="menu">
            <div className="menu-head">
              <Avatar user={user} size={38} />
              <div>
                <strong>{user.name}</strong>
                <span>{user.email}</span>
              </div>
            </div>
            <button role="menuitem" onClick={() => go("/library?tab=list")}><Icon name="bookmark" size={16} /> My List</button>
            <button role="menuitem" onClick={() => go("/settings")}><Icon name="gear" size={16} /> Settings</button>
            <button role="menuitem" onClick={() => { onClose(); void requestSignOut(); }}><Icon name="logout" size={16} /> Sign out</button>
          </div>
        </>
      )}
    </div>
  ) : (
    <button className="topbar-icon topbar-signin" onClick={leaveGuest} title="Sign in" aria-label="Sign in">
      <Icon name="user" size={16} />
    </button>
  );
}

/**
 * The shell: one floating glass bar across the top. Brand and status on the left, the section
 * tab bar in the middle, search, downloads, theme, settings, account and the window buttons on
 * the right. Content scrolls underneath; the bar turns to glass once the page has scrolled.
 */
export function TitleBar({ onOpenPalette }: { onOpenPalette: () => void }) {
  const nav = useNavigate();
  // The Search page has its own, bigger box: a second one right above it was noise (Ctrl+K still works).
  const { pathname } = useLocation();
  const onSearchPage = pathname.startsWith("/search");
  const s = useSettings();
  const [activePop, setActivePop] = useState<"menu" | "themes" | "downloads" | null>(null);
  const menu = activePop === "menu";
  const themesOpen = activePop === "themes";
  const downloadsOpen = activePop === "downloads";
  const setMenu = (next: boolean | ((v: boolean) => boolean)) =>
    setActivePop((cur) => {
      const want = typeof next === "function" ? next(cur === "menu") : next;
      return want ? "menu" : cur === "menu" ? null : cur;
    });
  const setThemesOpen = (next: boolean | ((v: boolean) => boolean)) =>
    setActivePop((cur) => {
      const want = typeof next === "function" ? next(cur === "themes") : next;
      return want ? "themes" : cur === "themes" ? null : cur;
    });
  const w = useMemo(appWindow, []);
  const showWin = showWindowButtons();
  const activeTheme = resolveTheme(s.theme);
  const dynamicLight = s.dynamicLight !== false;

  // Back and the keyboard change the page without a press on the bar.
  useEffect(() => setActivePop(null), [pathname]);

  useEffect(() => {
    if (!activePop) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActivePop(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activePop]);

  const go = (to: string) => {
    setActivePop(null);
    nav(to, { viewTransition: true });
  };

  const vault = useVaultBadge();
  return (
    <>
      <header
        className={`topbar ${menu ? "menu-open" : ""}`}
        data-tauri-drag-region
        onDoubleClick={(e) => (e.target as HTMLElement).hasAttribute("data-tauri-drag-region") && w?.toggleMaximize()}
      >
        <div className="topbar-left" data-tauri-drag-region>
          <Link to="/" className="topbar-brand" viewTransition aria-label="AbixCine home" title="AbixCine">
            <LogoMark size={26} />
            <Wordmark />
          </Link>
          <BarNotices />
        </div>

        <TabBar
          vaultCount={vault.count}
          vaultWarn={vault.warn}
          vaultLabel={vault.label}
        />
        <div className="topbar-right" data-tauri-drag-region>
          <DownloadsPopover
            open={downloadsOpen}
            onOpenChange={(next) => setActivePop((cur) => (next ? "downloads" : cur === "downloads" ? null : cur))}
          />
          <div className="theme-studio">
            <button
              type="button"
              className={`topbar-theme ${themesOpen ? "on" : ""}`}
              onClick={() => {
                setThemesOpen((o) => !o);
                setMenu(false);
              }}
              aria-haspopup="dialog"
              aria-expanded={themesOpen}
              aria-label="Theme studio"
              title="Color theme & ambient lighting"
            >
              <i className="tt-dot" aria-hidden />
              <Icon name="palette" size={14} />
            </button>
            {themesOpen && (
              <>
                <div className="menu-scrim" onClick={() => setThemesOpen(false)} />
                <div className="theme-popover" role="dialog" aria-label="Color theme studio">
                  <div className="tp-pop-head">
                    <span>Theme</span>
                    <button type="button" className="link-btn" onClick={() => go("/settings#appearance")}>
                      All options
                    </button>
                  </div>
                  <div className="tp-pop-list">
                    {THEMES.map((t) => {
                      const on = activeTheme === t.id;
                      return (
                        <button
                          key={t.id}
                          type="button"
                          className={`theme-opt ${on ? "on" : ""}`}
                          onClick={() => updateSettings({ theme: t.id })}
                        >
                          <span className="theme-dots" aria-hidden>
                            <i style={{ background: t.swatches[0] }} />
                            <i style={{ background: t.swatches[1] }} />
                            <i style={{ background: t.swatches[2] }} />
                          </span>
                          <span className="theme-copy">
                            <strong>{t.name}</strong>
                            <small>{t.tagline}</small>
                          </span>
                          {on && <Icon name="check" size={14} className="theme-chk" />}
                        </button>
                      );
                    })}
                  </div>
                  <label className="theme-dyn">
                    <span>Dynamic poster accent</span>
                    <input
                      type="checkbox"
                      className="switch"
                      checked={dynamicLight}
                      onChange={(e) => updateSettings({ dynamicLight: e.target.checked })}
                    />
                  </label>
                </div>
              </>
            )}
          </div>
          {!onSearchPage && (
            <button className="topbar-search" onClick={onOpenPalette} aria-label="Search and commands">
              <Icon name="search" size={14} />
              <span>Search or jump…</span>
              <span className="keys"><kbd>Ctrl</kbd><kbd>K</kbd></span>
            </button>
          )}
          <NavLink to="/settings" className="topbar-icon" aria-label="Settings" title="Settings" viewTransition>
            <Icon name="gear" size={16} />
          </NavLink>
          <AccountMenu
            open={menu}
            onToggle={() => {
              setMenu((m) => !m);
              setThemesOpen(false);
            }}
            onClose={() => setMenu(false)}
          />
          {showWin ? <WindowButtons /> : <span style={{ width: 14 }} />}
        </div>
      </header>
    </>
  );
}
