import { keepSleepTimer } from "./lib/sleepTimer";
import { Component, type ComponentType, type ErrorInfo, lazy, type ReactNode, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createHashRouter, isRouteErrorResponse, Outlet, RouterProvider, useLocation, useNavigationType, useRouteError } from "react-router-dom";
import { CardHoverPreview } from "./components/CardHoverPreview";
import { CommandPalette } from "./components/CommandPalette";
import { DownloadFolderModal } from "./components/DownloadFolderModal";
import { DownloadQualityModal } from "./components/DownloadQualityModal";
import { PersonModal } from "./components/PersonModal";
import { QuickDossier } from "./components/QuickDossier";
import { SignOutDialog } from "./components/SignOutDialog";
import { Splash } from "./components/Splash";
import { TitleBar } from "./components/TitleBar";
import { Toasts } from "./components/Toasts";
import { UpdateToast } from "./components/UpdateToast";
import { bootAccount, useAuth } from "./lib/account";
import { closeDossier, lookupMedia, openDossier } from "./lib/dossier";
import { getDownloadJobs, initDownloads, subscribeDownloads } from "./lib/downloads";
import { installTaskbarProgress } from "./lib/taskbarProgress";
import { installSmartOffline } from "./lib/smartOffline";
import { closeHoverPreviewNow } from "./lib/hoverPreview";
import { useShownPerson } from "./lib/person";
import { syncThemeLight } from "./lib/light";
import { getSettings, useSettings } from "./lib/settings";
import { applyThemeToDom, resolveTheme } from "./lib/themes";
import { getLogPath, installErrorLog, isChunkLoadError, logFrontendError, reloadForFreshChunks, reportAppReady, useSafeGraphicsMode } from "./lib/startup";
import { installTvMode, setTvMode } from "./lib/tvMode";
import { Auth } from "./pages/Auth";
import { Home } from "./pages/Home";
import { decodeKey } from "./lib/catalog";
import { markLook, newLook, useHowMuch, useNewLook } from "./stage/look";
import { titlePlayed } from "./stage/worn";

/**
 * Every screen but Home is its own chunk. The router's `lazy` waits for the chunk before it
 * commits the navigation, so there is no spinner flash and view transitions still morph; and all
 * of them are fetched in the background once the app is idle, so the wait is normally zero.
 */
const pages = {
  browse: () => import("./pages/Browse"),
  title: () => import("./pages/Title"),
  search: () => import("./pages/Search"),
  library: () => import("./pages/Library"),
  list: () => import("./pages/MyList"),
  settings: () => import("./pages/Settings"),
  watch: () => import("./pages/Watch"),
};
/** The new look (src/home, src/stage). Nothing of it loads while it is switched off. */
const look = () => import("./home");
const StageHost = lazy(() => look().then((m) => ({ default: m.StageHost })));
const TopBar = lazy(() => look().then((m) => ({ default: m.TopBar })));
const NewHome = lazy(() => look().then((m) => ({ default: m.NewHome })));
if (newLook()) void look().catch(() => {});

const HomePage = () => (useNewLook() ? <Suspense><NewHome /></Suspense> : <Home />);

/** A page of either look. The new one is there before the page changes, so the picture behind it never goes out. */
const either = <M,>(page: () => Promise<M>, oldOne: (m: M) => ReactNode, newOne: (m: Awaited<ReturnType<typeof look>>) => ComponentType) => async () => {
  const [old, next] = await Promise.all([page(), newLook() ? look() : null]);
  const New = next ? newOne(next) : lazy(() => look().then((m) => ({ default: newOne(m) })));
  return { Component: () => (useNewLook() ? <Suspense><New /></Suspense> : <>{oldOne(old)}</>) };
};

function preloadPages() {
  const order = [pages.title, pages.browse, pages.search, pages.library, pages.list, pages.settings, pages.watch];
  const idle = (fn: () => void) =>
    "requestIdleCallback" in window ? window.requestIdleCallback(fn, { timeout: 4000 }) : setTimeout(fn, 1500);
  const next = () => {
    const load = order.shift();
    if (!load) return;
    void load().catch(() => {}).finally(() => idle(next));
  };
  idle(next);
}

class RouteErrorBoundary extends Component<{ resetKey: string; framed?: boolean; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    logFrontendError(`screen crashed (${this.props.resetKey})`, error, info.componentStack ?? undefined);
    if (isChunkLoadError(error)) reloadForFreshChunks();
  }

  render() {
    // The player hides the title bar: a crash there brings its own window bar.
    if (this.state.error) return <Crash error={this.state.error} framed={this.props.framed} onRetry={() => this.setState({ error: null })} />;
    return this.props.children;
  }
}

/**
 * The window has no native frame: a crash screen that replaced the app's title bar used to leave
 * people unable to move, maximise or close it. This is the minimum bar those need.
 */
function CrashWindowBar() {
  if (!isTauri()) return null;
  const w = getCurrentWindow();
  return (
    <div className="crash-bar" data-tauri-drag-region onDoubleClick={() => void w.toggleMaximize()}>
      <span className="crash-bar-name" data-tauri-drag-region>AbixCine</span>
      <div className="crash-bar-acts">
        <button aria-label="Minimize" onClick={() => void w.minimize()}>&#8211;</button>
        <button aria-label="Maximize" onClick={() => void w.toggleMaximize()}>&#9633;</button>
        <button aria-label="Close" className="close" onClick={() => void w.close()}>&#10005;</button>
      </div>
    </div>
  );
}

/** An error screen stands outside every page, over the player too: it wears the look that is on. */
function useErrorScreenLook(alone: boolean) {
  useLayoutEffect(() => {
    if (!alone) return;
    markLook(newLook(), "/error");
    return () => markLook(newLook(), window.location.hash.slice(1).split("?")[0] || "/");
  }, [alone]);
}

function Crash({ error, onRetry, framed }: { error: unknown; onRetry?: () => void; framed?: boolean }) {
  const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "unexpected error";
  const logPath = getLogPath();
  useErrorScreenLook(!!framed);
  const body = (
    <div className="page empty">
      <h3>This screen hit a snag</h3>
      <p>{msg || "unexpected error"}</p>
      {logPath && <p className="muted crash-log">Details were saved to {logPath}</p>}
      <div className="acts" style={{ justifyContent: "center" }}>
        <button className="btn play sm" onClick={() => (onRetry ? onRetry() : window.location.reload())}>Try again</button>
        <button
          className="btn glass sm"
          onClick={() => {
            window.location.hash = "#/";
            if (!onRetry) window.location.reload();
            else onRetry();
          }}
        >
          Back to Home
        </button>
      </div>
    </div>
  );
  if (!framed) return body;
  return (
    <div className="app crash-shell">
      <CrashWindowBar />
      {body}
    </div>
  );
}

/** A chunk that failed to load (offline mid-session) or a loader that threw. */
function RouteCrash() {
  const error = useRouteError();
  const logged = useRef(false);
  useErrorScreenLook(true);
  useEffect(() => {
    if (logged.current || (isRouteErrorResponse(error) && error.status === 404)) return;
    logged.current = true;
    logFrontendError("app shell crashed", error);
    if (isChunkLoadError(error)) reloadForFreshChunks();
  }, [error]);
  // An address no screen answers to (an old bookmark, a mistyped deep link) isn't a crash.
  if (isRouteErrorResponse(error) && error.status === 404) {
    return (
      <div className="app crash-shell">
        <CrashWindowBar />
        <div className="page empty">
          <h3>Nothing lives at this address</h3>
          <p>The link may be from an older version of AbixCine.</p>
          <div className="acts" style={{ justifyContent: "center" }}>
            <button className="btn play sm" onClick={() => { window.location.hash = "#/"; }}>Back to Home</button>
          </div>
        </div>
      </div>
    );
  }
  // This replaces the whole shell, title bar included: bring a window bar along.
  return <Crash error={error} framed />;
}

installErrorLog();
void bootAccount();
const osReduced = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
const SKIP_SPLASH = getSettings().reduceMotion || osReduced();
const SCROLL_MEMORY = 60;

/** The cast or crew member open over the current page (lib/person.ts). */
function PersonHost() {
  const { person, close } = useShownPerson();
  return <PersonModal person={person} onClose={close} />;
}

function Shell() {
  const loc = useLocation();
  const s = useSettings();
  const isNew = useNewLook();
  const how = useHowMuch();
  const { user, guest } = useAuth();
  const inApp = !!user || !!guest;
  const watching = loc.pathname.startsWith("/watch/");
  // Signed out there is no picture, only the sign-in screen.
  useLayoutEffect(() => markLook(isNew, inApp ? loc.pathname : "/sign-in"), [isNew, how, inApp, loc.pathname]);
  useEffect(() => {
    if (isNew && watching) titlePlayed(decodeKey(loc.pathname.slice("/watch/".length)));
  }, [isNew, watching, loc.pathname]);
  useEffect(() => {
    if (!watching) keepSleepTimer(null);
  }, [watching]);
  const main = useRef<HTMLElement>(null);
  const [palette, setPalette] = useState(false);

  // First render reached: this launch started fine (see src-tauri/src/diagnostics.rs).
  useEffect(() => reportAppReady(), []);
  useEffect(() => {
    void initDownloads();
  }, []);
  // Seasons still being queued when the app closed, and videos put in the downloads folder by hand.
  useEffect(() => {
    if (!isTauri()) return;
    let off: (() => void)[] = [];
    let live = true;
    void Promise.all([import("./lib/batchDownload"), import("./lib/foundFiles")]).then(([queue, files]) => {
      if (live) off = [queue.installSeasonQueue(), files.installFoundFiles()];
    });
    return () => {
      live = false;
      off.forEach((stop) => stop());
    };
  }, []);
  // The download queue's progress on the Windows taskbar button, like Explorer copies.
  useEffect(() => installTaskbarProgress(subscribeDownloads, getDownloadJobs), []);
  // Smart Offline: keep each opted-in show's next episodes downloaded as they're watched.
  useEffect(() => installSmartOffline(), []);

  // Software rendering can't afford live blur: solid surfaces instead of glass (styles/modes.css).
  const safeGpu = useSafeGraphicsMode().active;
  useEffect(() => {
    document.documentElement.classList.toggle("safe-gpu", safeGpu);
  }, [safeGpu]);

  // Reduced motion lives on <html>, where it can reach ::view-transition pseudo-elements too.
  useEffect(() => {
    document.documentElement.classList.toggle("reduce-motion", s.reduceMotion);
  }, [s.reduceMotion]);

  // Apply selected cinema color grade & dynamic lighting rule.
  useEffect(() => {
    applyThemeToDom(resolveTheme(s.theme), s.dynamicLight !== false);
    syncThemeLight();
  }, [s.theme, s.dynamicLight]);

  // TV mode (lib/tvMode): larger everything, on its own or while a controller is connected.
  useEffect(() => {
    installTvMode();
    setTvMode(s.tvMode ?? "off");
  }, [s.tvMode]);

  useEffect(() => {
    if (inApp) preloadPages();
  }, [inApp]);

  // Scroll memory: going Back lands where you were; a new page starts at the top.
  // In a layout effect so the position is set before the view transition snapshots the page.
  const navType = useNavigationType();
  const scrolls = useRef(new Map<string, number>());
  // Which way the page change goes, for the view transition's depth (base.css): a new page comes
  // forward out of the old one, Back recedes. Set in a layout effect, inside the transition's
  // update, so the pseudo-elements read it before they start animating.
  useLayoutEffect(() => {
    document.documentElement.dataset.nav = navType === "POP" ? "back" : "forward";
  }, [loc.key, navType]);
  // The same page under a new address (a person opened over it) is still scrolled where it was.
  const lastPath = useRef(loc.pathname);
  useLayoutEffect(() => {
    if (lastPath.current === loc.pathname && main.current && !scrolls.current.has(loc.key)) scrolls.current.set(loc.key, main.current.scrollTop);
    lastPath.current = loc.pathname;
  }, [loc.key, loc.pathname]);
  useLayoutEffect(() => {
    const el = main.current;
    if (!el) return;
    const want = navType === "POP" ? scrolls.current.get(loc.key) ?? 0 : 0;
    el.scrollTop = want;
    app.current?.toggleAttribute("data-scrolled", want > 24);
    // Keep the scroll handler's record in step, or the bar's glass never comes back on this page.
    scrolledRef.current = want > 24;
    if (!want) return;
    // Rows may still be mounting from the cache: keep trying for a moment until the page is tall
    // enough, but hand control back the instant the viewer scrolls for themselves.
    let tries = 0;
    let raf = 0;
    const stop = () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("wheel", stop);
      el.removeEventListener("pointerdown", stop);
      window.removeEventListener("keydown", stop);
    };
    el.addEventListener("wheel", stop, { passive: true });
    el.addEventListener("pointerdown", stop, { passive: true });
    window.addEventListener("keydown", stop);
    raf = requestAnimationFrame(function again() {
      if (Math.abs(el.scrollTop - want) < 2 || ++tries > 40) return stop();
      el.scrollTop = want;
      raf = requestAnimationFrame(again);
    });
    return stop;
    // Keyed on the path only: the search page rewrites ?q= as you type and must not jump to the top.
  }, [loc.pathname]); // eslint-disable-line react-hooks/exhaustive-deps
  const app = useRef<HTMLDivElement>(null);
  const scrollRaf = useRef(0);
  const scrolledRef = useRef(false);
  useEffect(() => () => cancelAnimationFrame(scrollRaf.current), []);
  const onScroll = () => {
    closeHoverPreviewNow();
    if (scrollRaf.current) return;
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = 0;
      const el = main.current;
      if (!el) return;
      const m = scrolls.current;
      m.delete(loc.key);
      m.set(loc.key, el.scrollTop);
      if (m.size > SCROLL_MEMORY) m.delete(m.keys().next().value as string);
      // Only touch the DOM attribute when crossing the threshold (attribute, not state: no re-render per scroll).
      const scrolled = el.scrollTop > 24;
      if (scrolled !== scrolledRef.current) {
        scrolledRef.current = scrolled;
        app.current?.toggleAttribute("data-scrolled", scrolled);
      }
    });
  };

  // Never strand the window in fullscreen once you leave the player.
  useEffect(() => {
    if (watching) return;
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    if (isTauri()) {
      void invoke<boolean>("get_window_fullscreen")
        .then((full) => (full ? invoke("set_window_fullscreen", { fullscreen: false }) : undefined))
        .catch(() =>
          getCurrentWindow()
            .isFullscreen()
            .then((f) => (f ? getCurrentWindow().setFullscreen(false) : undefined))
            .catch(() => {}),
        );
    }
  }, [watching]);

  useEffect(() => {
    closeDossier();
    closeHoverPreviewNow();
  }, [loc.pathname]);

  useEffect(() => {
    if (!inApp) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => !p);
        return;
      }
      // Route F11 outside the player through our synchronized Win32 fullscreen handler so
      // WebView2 never enters unmanaged native fullscreen that desyncs maximize/restore state.
      if (e.key === "F11" && !e.defaultPrevented && !e.repeat && isTauri() && !location.hash.startsWith("#/watch/")) {
        e.preventDefault();
        void invoke<boolean>("get_window_fullscreen")
          .then((full) => invoke("set_window_fullscreen", { fullscreen: !full }))
          .catch(() => {});
        return;
      }
      // "/" opens search from anywhere you aren't typing (the player has its own keys).
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey && !location.hash.startsWith("#/watch/")) {
        e.preventDefault();
        setPalette(true);
        return;
      }
      if ((e.key === "i" || e.key === "I") && !typing && !e.ctrlKey && !e.metaKey && !e.altKey && !location.hash.startsWith("#/watch/") && !document.querySelector(".palette-scrim")) {
        const key = t?.closest<HTMLElement>("[data-media-key]")?.dataset.mediaKey;
        const hit = key ? lookupMedia(key) : undefined;
        if (hit) {
          e.preventDefault();
          openDossier(hit);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inApp]);

  return (
    <div ref={app} className={`app ${watching ? "is-watching" : ""} ${isNew ? "look" : ""}`}>
      <div className="light" aria-hidden />
      {isNew && inApp && !watching && <Suspense><StageHost /></Suspense>}
      <Splash skip={SKIP_SPLASH} />
      <SignOutDialog />
      {!inApp ? (
        <Auth />
      ) : (
        <>
          {!watching && (isNew ? <Suspense><TopBar onOpenPalette={() => setPalette(true)} /></Suspense> : <TitleBar onOpenPalette={() => setPalette(true)} />)}
          <main ref={main} className="main" onScroll={onScroll}>
            <RouteErrorBoundary resetKey={loc.pathname} framed={watching}>
              <Outlet />
            </RouteErrorBoundary>
          </main>
          <QuickDossier />
          <PersonHost />
          <CardHoverPreview />
          <DownloadFolderModal />
          <DownloadQualityModal />
          <CommandPalette open={palette} onClose={() => setPalette(false)} />
          {!watching && <UpdateToast inSettings={loc.pathname === "/settings"} />}
          <Toasts />
        </>
      )}
    </div>
  );
}

const router = createHashRouter([
  {
    element: <Shell />,
    errorElement: <RouteCrash />,
    // Shown alone while the page the app opens on is still loading its code.
    hydrateFallbackElement: <div className="app" />,
    children: [
      { path: "/", element: <HomePage /> },
      { path: "/movies", lazy: either(pages.browse, (m) => <m.Browse key="movie" kind="movie" />, (m) => m.NewFilms) },
      { path: "/series", lazy: either(pages.browse, (m) => <m.Browse key="tv" kind="tv" />, (m) => m.NewSeries) },
      { path: "/anime", lazy: either(pages.browse, (m) => <m.Anime />, (m) => m.NewAnime) },
      { path: "/list", lazy: () => pages.list().then((m) => ({ Component: m.MyList })) },
      { path: "/library", lazy: () => pages.library().then((m) => ({ Component: m.Library })) },
      { path: "/search", lazy: either(pages.search, (m) => <m.Search />, (m) => m.NewSearch) },
      { path: "/settings", lazy: () => pages.settings().then((m) => ({ Component: m.Settings })) },
      { path: "/title/:key", lazy: either(pages.title, (m) => <m.Title />, (m) => m.NewTitle) },
      { path: "/watch/:key", lazy: () => pages.watch().then((m) => ({ Component: m.Watch })) },
    ],
  },
]);

export default function App() {
  // Page changes stay plain, urgent updates: the scroll and direction effects in Shell must run inside
  // the view transition's update, not whenever React gets round to a low-priority one.
  return <RouterProvider router={router} useTransitions={false} />;
}
