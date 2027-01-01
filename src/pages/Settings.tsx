import { invoke, isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLocation } from "react-router-dom";
import { useSlidingIndicator, useSlidingIndicators } from "../lib/useSlidingIndicator";
import { Avatar } from "../components/Avatar";
import { TrackersPanel } from "../components/TrackersPanel";
import { Icon } from "../components/Icon";
import { errorMessage, getApiBase, leaveGuest, updateProfile, useAuth } from "../lib/account";
import { requestSignOut } from "../lib/signOut";
import { checkDebridKey, loadDebridConfig, saveDebridConfig, type DebridProvider } from "../lib/debrid";
import { updateSettings, useSettings } from "../lib/settings";
import { isCircuitOpen } from "../sources/health";
import { scanLibrary } from "../sources/local";
import { httpFetch } from "../sources/native";
import {
  installPlugin,
  requireHttps,
  listPlugins,
  getPluginErrors,
  removePlugin,
  subscribePluginErrors,
  togglePlugin,
  validatePluginFetchUrl,
  validatePluginManifest,
  type ProviderPluginManifest,
} from "../sources/pluginRunner";
import { AppearanceSettings } from "./settings/AppearanceSettings";
import { DiagnosticsSettings } from "./settings/DiagnosticsSettings";
import { OfflineSettings } from "./settings/OfflineSettings";
import { PlaybackSettings } from "./settings/PlaybackSettings";
import { SubtitleSettings } from "./settings/SubtitleSettings";
import { PROVIDERS } from "../sources/registry";
import { ServerTable } from "../components/ServerTable";
import { SettingsSearch } from "../components/SettingsSearch";
import { WhatsNew } from "../components/WhatsNew";
import { settingRow } from "../lib/settingsIndex";
import { invalidateSessions } from "../sources/session";
import {
  addStremioAddon,
  fetchStremioManifest,
  getStremioConfig,
  installPublicHttpStremioPresets,
  normalizeManifestUrl,
  PUBLIC_HTTP_STREMIO_PRESETS,
  type StremioAddonPreset,
  getAddonStats,
  subscribeAddonStats,
  type AddonStat,
  removeStremioAddon,
  toggleStremioAddon,
  updateStremioConfig,
  type StremioAddonConfig,
} from "../sources/stremio";
import { RELEASES_URL, appVersion, checkForUpdates, installUpdate, useUpdate } from "../lib/updater";
import { couldNot } from "../lib/errorText";
import { openExternal } from "../components/TrailerModal";

/** Two tiers: what viewers change, then the plumbing. The page follows the same order. */
const GROUPS = [
  {
    label: "Preferences",
    sections: [
      { id: "account", label: "Account", icon: "user" },
      { id: "appearance", label: "Appearance", icon: "palette" },
      { id: "playback", label: "Playback", icon: "play" },
      { id: "subtitles", label: "Subtitles", icon: "subtitles" },
      { id: "offline", label: "Downloads & offline", icon: "download" },
      { id: "trackers", label: "Trackers", icon: "check" },
    ],
  },
  {
    label: "Advanced",
    sections: [
      { id: "sources", label: "Servers & media", icon: "layers" },
      { id: "extensions", label: "Addons & plugins", icon: "puzzle" },
      { id: "catalog", label: "Catalog", icon: "film" },
      { id: "diagnostics", label: "Diagnostics", icon: "sliders" },
      { id: "about", label: "About", icon: "info" },
    ],
  },
] as const;

export function Settings() {
  const s = useSettings();
  const indicators = useSlidingIndicators(".sub-seg");
  const navInd = useSlidingIndicator<HTMLElement>(":scope > .on, :scope > .set-nav-group > .on");
  // Section nav: highlights whichever panel is nearest the top of the viewport.
  const bodyRef = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<string>("account");
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    const root = bodyRef.current?.closest(".main");
    const panels = [...(bodyRef.current?.querySelectorAll<HTMLElement>(":scope > section[id]") ?? [])];
    if (!root || !panels.length) return;
    let frame = 0;
    const pick = () => {
      frame = 0;
      const top = root.getBoundingClientRect().top + 120;
      let cur = panels[0].id;
      for (const el of panels) if (el.getBoundingClientRect().top <= top) cur = el.id;
      // At the very bottom the last panel can never reach the top line: give it the highlight anyway.
      if (root.scrollTop + root.clientHeight >= root.scrollHeight - 4) cur = panels[panels.length - 1].id;
      setActive((a) => (a === cur ? a : cur));
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(pick);
    };
    pick();
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      root.removeEventListener("scroll", onScroll);
      cancelAnimationFrame(frame);
    };
  }, []);
  const jump = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  const { user, tmdbProxy, online } = useAuth();
  const loc = useLocation();
  const sourcesRef = useRef<HTMLElement>(null);
  const [tmdb, setTmdb] = useState(s.tmdbKey);
  const [jf, setJf] = useState(s.jellyfin);
  const [scan, setScan] = useState<string | null>(null);
  const [jfTest, setJfTest] = useState<string | null>(null);
  const [name, setName] = useState(user?.name ?? "");
  const [profileMsg, setProfileMsg] = useState<string | null>(null);
  const [showExternal, setShowExternal] = useState(s.jellyfin.enabled);
  // Ticks while a circuit is open so the cooldown countdowns re-render.
  const [, setHealthTick] = useState(0);
  const enabledProviders = PROVIDERS.filter((p) => p.isEnabled(s));
  const hasOpenCircuit = enabledProviders.some((p) => isCircuitOpen(p.id));
  useEffect(() => {
    if (!hasOpenCircuit) return;
    const t = window.setInterval(() => setHealthTick((n) => n + 1), 15_000);
    return () => window.clearInterval(t);
  }, [hasOpenCircuit]);
  const upd = useUpdate();
  const [version, setVersion] = useState("");
  const mountedRef = useRef(true);
  const jfCtlRef = useRef<AbortController | null>(null);
  const stremioCtlRef = useRef<AbortController | null>(null);
  const pluginCtlRef = useRef<AbortController | null>(null);

  const [stremioAddons, setStremioAddons] = useState<StremioAddonConfig[]>(() => getStremioConfig().addons);
  const addonStats = useSyncExternalStore(subscribeAddonStats, getAddonStats);
  const [torrentMode, setTorrentMode] = useState<boolean>(() => Boolean(getStremioConfig().torrentMode));
  const [torrentSupported, setTorrentSupported] = useState(false);
  const [stremioUrl, setStremioUrl] = useState("");
  const [stremioBusy, setStremioBusy] = useState(false);
  const [stremioMsg, setStremioMsg] = useState("");

  const [debridProvider, setDebridProvider] = useState<DebridProvider | "none">(() => {
    const cfg = loadDebridConfig();
    return cfg && cfg.enabled !== false ? cfg.provider : "none";
  });
  const [debridKey, setDebridKey] = useState(() => loadDebridConfig()?.apiKey ?? "");
  const [debridMsg, setDebridMsg] = useState("");
  /** The key being checked, so a late answer about an older one says nothing. */
  const debridAsked = useRef("");

  const [plugins, setPlugins] = useState<ProviderPluginManifest[]>(() => listPlugins());
  const pluginErrors = useSyncExternalStore(subscribePluginErrors, getPluginErrors);
  const [pluginUrl, setPluginUrl] = useState("");
  const [pluginPaste, setPluginPaste] = useState("");
  const [pluginBusy, setPluginBusy] = useState(false);
  const [pluginMsg, setPluginMsg] = useState("");

  useEffect(() => {
    mountedRef.current = true;
    void appVersion().then((v) => mountedRef.current && setVersion(v));
    if (isTauri()) {
      void invoke<boolean>("torrent_is_supported")
        .then((ok) => mountedRef.current && setTorrentSupported(Boolean(ok)))
        .catch(() => mountedRef.current && setTorrentSupported(false));
    }
    return () => {
      mountedRef.current = false;
      jfCtlRef.current?.abort();
      stremioCtlRef.current?.abort();
      pluginCtlRef.current?.abort();
    };
  }, []);
  const refreshStremioState = () => {
    const cfg = getStremioConfig();
    setStremioAddons(cfg.addons);
    setTorrentMode(Boolean(cfg.torrentMode));
  };

  const handleAddStremioAddon = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = stremioUrl.trim();
    if (!raw || stremioBusy) return;
    stremioCtlRef.current?.abort();
    const ctl = new AbortController();
    stremioCtlRef.current = ctl;
    setStremioBusy(true);
    setStremioMsg("Fetching addon manifest...");
    try {
      await fetchStremioManifest(raw, ctl.signal);
      const addon = await addStremioAddon(raw, ctl.signal);
      invalidateSessions();
      if (!mountedRef.current || ctl.signal.aborted) return;
      refreshStremioState();
      setStremioUrl("");
      setStremioMsg(`Added ${addon.name} (v${addon.version})`);
    } catch (err) {
      if (!mountedRef.current || ctl.signal.aborted) return;
      setStremioMsg(couldNot("add the addon", err));
    } finally {
      if (mountedRef.current) setStremioBusy(false);
    }
  };

  // Compare normalized URLs: an addon added by hand as ".../manifest.json/" or without the
  // manifest suffix is the same addon as its preset.
  const manifestKey = (url: string) => {
    try {
      return normalizeManifestUrl(url).manifestUrl;
    } catch {
      return url;
    }
  };
  const installedManifestUrls = new Set(stremioAddons.map((a) => manifestKey(a.manifestUrl)));
  const missingPresets = PUBLIC_HTTP_STREMIO_PRESETS.filter((p) => !installedManifestUrls.has(manifestKey(p.manifestUrl)));

  const [presetBusyId, setPresetBusyId] = useState<string | null>(null);
  const handleInstallStremioPresets = async (list: readonly StremioAddonPreset[] = missingPresets) => {
    if (stremioBusy || list.length === 0) return;
    stremioCtlRef.current?.abort();
    const ctl = new AbortController();
    stremioCtlRef.current = ctl;
    setStremioBusy(true);
    setPresetBusyId(list.length === 1 ? list[0].id : "all");
    setStremioMsg(`Loading ${list.length === 1 ? list[0].name : `${list.length} public HTTP addons`}...`);
    try {
      const { installed, failed } = await installPublicHttpStremioPresets(list, ctl.signal);
      if (installed.length) invalidateSessions();
      if (!mountedRef.current || ctl.signal.aborted) return;
      refreshStremioState();
      const names = installed.map((a) => a.name).join(", ");
      const failedNames = failed
        .map((url) => PUBLIC_HTTP_STREMIO_PRESETS.find((p) => p.manifestUrl === url)?.name ?? url)
        .join(", ");
      setStremioMsg(
        installed.length
          ? `Added ${names}${failed.length ? ` · unreachable right now: ${failedNames}` : ""}`
          : `None of the public addons are reachable right now (${failedNames}). Try again later.`,
      );
    } catch (err) {
      if (!mountedRef.current || ctl.signal.aborted) return;
      setStremioMsg(couldNot("add the public addons", err));
    } finally {
      if (mountedRef.current) {
        setStremioBusy(false);
        setPresetBusyId(null);
      }
    }
  };

  const handleToggleStremioAddon = (addon: StremioAddonConfig, enabled: boolean) => {
    toggleStremioAddon(addon.id, enabled);
    invalidateSessions();
    refreshStremioState();
  };

  const handleRemoveStremioAddon = (addon: StremioAddonConfig) => {
    removeStremioAddon(addon.id);
    invalidateSessions();
    refreshStremioState();
    setStremioMsg(`Removed ${addon.name}`);
  };

  const handleTorrentModeToggle = (enabled: boolean) => {
    updateStremioConfig({ torrentMode: enabled });
    invalidateSessions();
    refreshStremioState();
    setStremioMsg(enabled ? "Torrent P2P mode enabled for Stremio addons." : "Torrent P2P mode disabled.");
  };

  const handleSaveDebrid = (e: React.FormEvent) => {
    e.preventDefault();
    debridAsked.current = "";
    if (debridProvider === "none") {
      saveDebridConfig(null);
      invalidateSessions();
      setDebridMsg("Debrid disabled on this device.");
      return;
    }
    const key = debridKey.trim();
    if (!key) {
      setDebridMsg("Enter your Debrid API key first.");
      return;
    }
    saveDebridConfig({ provider: debridProvider, apiKey: key, enabled: true });
    invalidateSessions();
    const asked = `${debridProvider}:${key}`;
    debridAsked.current = asked;
    setDebridMsg("Saved on this device. Checking the key…");
    void checkDebridKey(debridProvider, key).then((answer) => {
      if (!mountedRef.current || debridAsked.current !== asked) return;
      setDebridMsg(
        answer === "ok"
          ? "Saved on this device. The key works."
          : answer === "refused"
            ? "Saved, but the service refused this key. Check that you copied all of it."
            : "Saved on this device. The key couldn't be checked right now.",
      );
    });
  };

  const handleClearDebrid = () => {
    debridAsked.current = "";
    saveDebridConfig(null);
    invalidateSessions();
    setDebridProvider("none");
    setDebridKey("");
    setDebridMsg("Cleared local Debrid credentials.");
  };

  const buildManifestFromInput = (rawText: string, sourceUrl?: string): ProviderPluginManifest => {
    const trimmed = rawText.trim();
    if (trimmed.startsWith("{")) {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const withDefaults: Record<string, unknown> = {
        mediaTypes: ["movie", "tv", "anime"],
        allowedHosts: [],
        enabled: true,
        priority: 30,
        ...parsed,
      };
      if (!withDefaults.script && !withDefaults.scriptUrl && sourceUrl) {
        withDefaults.scriptUrl = sourceUrl;
      }
      return validatePluginManifest(withDefaults);
    }

    const tag = (name: string): string | undefined => {
      const m = trimmed.match(new RegExp(`^\\s*//\\s*@${name}\\s+(.+)$`, "mi"));
      return m?.[1]?.trim() || undefined;
    };
    const slugBase = (tag("id") ?? tag("name") ?? (sourceUrl ? new URL(sourceUrl).hostname.replace(/\./g, "-") : "custom-plugin"))
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48);
    const id = slugBase || `plugin-${Date.now().toString(36)}`;
    const name = tag("name") || id;
    const version = tag("version") || "1.0.0";
    const mediaTypesRaw = (tag("mediaTypes") || "movie,tv,anime")
      .split(/[\s,]+/)
      .map((v) => v.trim().toLowerCase())
      .filter((v): v is "movie" | "tv" | "anime" => v === "movie" || v === "tv" || v === "anime");
    const allowedHosts = (tag("allowedHosts") || "")
      .split(/[\s,]+/)
      .map((v) => v.trim())
      .filter(Boolean);

    const candidate: Record<string, unknown> = {
      id,
      name,
      version,
      description: tag("description"),
      mediaTypes: mediaTypesRaw.length ? mediaTypesRaw : ["movie", "tv", "anime"],
      allowedHosts,
      script: trimmed,
      enabled: true,
      priority: 30,
    };
    return validatePluginManifest(candidate);
  };

  const handleInstallPluginFromUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = pluginUrl.trim();
    if (!raw || pluginBusy) return;
    let safeUrl: string;
    try {
      safeUrl = requireHttps(validatePluginFetchUrl(raw));
    } catch (err) {
      setPluginMsg(couldNot("use that address", err));
      return;
    }
    pluginCtlRef.current?.abort();
    const ctl = new AbortController();
    pluginCtlRef.current = ctl;
    setPluginBusy(true);
    setPluginMsg("Fetching plugin...");
    try {
      const res = await httpFetch(safeUrl);
      if (!mountedRef.current || ctl.signal.aborted) return;
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status} loading plugin`);
      if (res.url) requireHttps(validatePluginFetchUrl(res.url));
      const manifest = buildManifestFromInput(res.body, safeUrl);
      const installed = installPlugin(manifest);
      invalidateSessions();
      if (!mountedRef.current || ctl.signal.aborted) return;
      setPlugins(listPlugins());
      setPluginUrl("");
      setPluginMsg(`Installed ${installed.name} (v${installed.version})`);
    } catch (err) {
      if (!mountedRef.current || ctl.signal.aborted) return;
      setPluginMsg(couldNot("install the plugin", err));
    } finally {
      if (mountedRef.current) setPluginBusy(false);
    }
  };

  const handleInstallPluginFromPaste = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = pluginPaste.trim();
    if (!raw || pluginBusy) return;
    try {
      const manifest = buildManifestFromInput(raw);
      const installed = installPlugin(manifest);
      invalidateSessions();
      setPlugins(listPlugins());
      setPluginPaste("");
      setPluginMsg(`Installed ${installed.name} (v${installed.version})`);
    } catch (err) {
      setPluginMsg(couldNot("install the plugin", err));
    }
  };

  const handleTogglePlugin = (plugin: ProviderPluginManifest, enabled: boolean) => {
    togglePlugin(plugin.id, enabled);
    invalidateSessions();
    setPlugins(listPlugins());
  };

  const handleRemovePlugin = (plugin: ProviderPluginManifest) => {
    removePlugin(plugin.id);
    invalidateSessions();
    setPlugins(listPlugins());
    setPluginMsg(`Removed ${plugin.name}`);
  };

  useEffect(() => {
    const id = loc.hash.replace(/^#/, "");
    if (!id) return;
    // Wait a frame: on first arrival the page hasn't laid out yet.
    const reduce = s.reduceMotion || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const label = (loc.state as { setting?: unknown } | null)?.setting;
    let found: HTMLElement | null = null;
    let timer = 0;
    const raf = requestAnimationFrame(() => {
      found = typeof label === "string" ? settingRow({ section: id, label }) : null;
      if (!found) return document.getElementById(id)?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
      // Found by name (search, Ctrl+K): show the row itself, point it out, and put the keyboard there.
      found.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "center" });
      found.classList.add("setting-found");
      // Never onto a button inside it: a held Enter would press "Clear" or "Disconnect".
      const field = found.querySelector<HTMLElement>("input, select, textarea");
      if (!field && found.tagName !== "BUTTON") found.tabIndex = -1;
      (field ?? found).focus({ preventScroll: true });
      timer = window.setTimeout(() => found?.classList.remove("setting-found"), 2600);
    });
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
      found?.classList.remove("setting-found");
    };
    // Once per navigation: changing Reduce motion on the page must not scroll it.
  }, [loc.key]); // eslint-disable-line react-hooks/exhaustive-deps

  const addFolder = async () => {
    try {
      const dir = await open({ directory: true, multiple: false, title: "Add a media folder" });
      if (!mountedRef.current) return;
      if (typeof dir === "string" && !s.libraryPaths.includes(dir)) {
        const paths = [...s.libraryPaths, dir];
        updateSettings({ libraryPaths: paths });
        rescan(paths);
      }
    } catch (e: unknown) {
      if (mountedRef.current) setScan(couldNot("open the folder picker", e));
    }
  };
  const rescan = async (paths = s.libraryPaths) => {
    setScan("Scanning…");
    try {
      const files = await scanLibrary(paths, true);
      if (mountedRef.current) setScan(`${files.length} video files indexed`);
    } catch (e: unknown) {
      if (mountedRef.current) setScan(couldNot("scan your folders", e));
    }
  };
  const testJellyfin = async () => {
    const snap = jf;
    const base = snap.url.trim().replace(/\/$/, "");
    if (!/^https?:\/\//i.test(base)) {
      setJfTest("Enter an http:// or https:// server address.");
      return;
    }
    jfCtlRef.current?.abort();
    const ctl = new AbortController();
    jfCtlRef.current = ctl;
    setJfTest("Testing…");
    try {
      const r = await fetch(base + "/System/Info", { headers: { "X-Emby-Token": snap.apiKey }, signal: ctl.signal });
      if (!r.ok) throw new Error(r.status === 401 || r.status === 403 ? "it refused the API key" : `it answered with an error (${r.status})`);
      const j = await r.json();
      if (!mountedRef.current || ctl.signal.aborted) return;
      setJfTest(`Connected to ${j.ServerName} (v${j.Version})`);
      const next = { ...snap, url: base, enabled: true };
      updateSettings({ jellyfin: next });
      setJf(next);
    } catch (e: unknown) {
      if (!mountedRef.current || ctl.signal.aborted) return;
      setJfTest(couldNot("connect to Jellyfin", e));
    }
  };

  return (
    <div className="page settings" ref={indicators}>
      <div className="set-head page-head">
        <div>
          <div className="overline">Preferences</div>
          <h1 className="page-title">Your <em>settings</em></h1>
        </div>
      </div>
      <div className="set-side">
      <SettingsSearch onActive={setSearching} />
      <nav className="set-nav" aria-label="Settings sections" ref={navInd} hidden={searching}>
        {GROUPS.map((g) => (
          <div className="set-nav-group" role="group" aria-label={g.label} key={g.label}>
            <span className="set-nav-lbl" aria-hidden>{g.label}</span>
            {g.sections.map((sec) => (
              <button key={sec.id} type="button" className={active === sec.id ? "on" : ""} aria-current={active === sec.id ? "true" : undefined} onClick={() => jump(sec.id)}>
                <Icon name={sec.icon} size={16} /> {sec.label}
              </button>
            ))}
          </div>
        ))}
      </nav>
      </div>
      <div className="set-body" ref={bodyRef}>

      {!user && (
        <section className="panel" id="account">
          <h2>Account</h2>
          <div className="account-row">
            <div className="account-info">
              <strong>Using AbixCine without an account</strong>
              <span className="muted">Progress, My List and settings are saved on this PC only. Sign in to sync them to every device; nothing here is lost.</span>
            </div>
            <button className="btn btn-ion sm" onClick={leaveGuest}><Icon name="user" size={15} /> Sign in or create account</button>
          </div>
        </section>
      )}
      {user && (
        <section className="panel" id="account">
          <h2>Account</h2>
          <div className="account-row">
            <button className="avatar-cycle" title="Change color" onClick={() => updateProfile({ avatarHue: (user.avatarHue + 47) % 360 }).catch((e) => mountedRef.current && setProfileMsg(errorMessage(e)))}>
              <Avatar user={user} size={56} />
            </button>
            <div className="account-info">
              <div className="field-row">
                <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Display name" />
                <button
                  className="btn glass sm"
                  disabled={!name.trim() || name.trim() === user.name}
                  onClick={() => updateProfile({ name: name.trim() }).then(() => mountedRef.current && setProfileMsg("Saved"), (e) => mountedRef.current && setProfileMsg(errorMessage(e)))}
                >
                  Save
                </button>
              </div>
              <span className="muted">{user.email} · {online ? "synced" : "offline, will sync when back"} · {getApiBase().replace(/^https?:\/\//, "")}</span>
              {profileMsg && <span className="muted">{profileMsg}</span>}
            </div>
            <button className="btn glass sm" onClick={() => void requestSignOut()}><Icon name="logout" size={15} /> Sign out</button>
          </div>
        </section>
      )}


      <AppearanceSettings />
      <PlaybackSettings />
      <SubtitleSettings />
      <OfflineSettings />
      <TrackersPanel />

      <section className="panel" id="sources" ref={sourcesRef}>
        <h2>Servers</h2>
        <p className="muted">When you press play, AbixCine asks every server at once and plays the fastest good copy. If a stream drops, it moves to the next server and keeps your place. You can always pick a server yourself from the player.</p>

        <ServerTable />

        <h3 className="settings-sub">Your own media <span className="muted">optional</span></h3>
        <div className="source-block">
          <div className="source-head"><Icon name="folder" /><strong>Media folders on this PC</strong><span className={`badge ${s.libraryPaths.length ? "on" : ""}`}>{s.libraryPaths.length ? `${s.libraryPaths.length} folder${s.libraryPaths.length > 1 ? "s" : ""}` : "Not set up"}</span></div>
          <p className="muted">Names like “Show S01E02 1080p.mp4”, “Anime - 05 [Dub].mkv” or “Movie (2021).mp4” are matched automatically. Files tagged Dub or Dual Audio show up under the Dub toggle.</p>
          {s.libraryPaths.map((p) => (
            <div key={p} className="path-row">
              <code>{p}</code>
              <button className="icon-btn" aria-label="Remove folder" onClick={() => { setScan(null); updateSettings({ libraryPaths: s.libraryPaths.filter((x) => x !== p) }); }}><Icon name="x" size={14} /></button>
            </div>
          ))}
          <div className="field-row">
            <button className="btn btn-ion sm" onClick={addFolder} disabled={!isTauri()}><Icon name="plus" size={15} /> Add folder</button>
            {s.libraryPaths.length > 0 && <button className="btn glass sm" onClick={() => rescan()}>Rescan</button>}
            {scan && <span className="muted">{scan}</span>}
            {!isTauri() && <span className="muted">Folder access works in the desktop app.</span>}
          </div>
        </div>

        <button className="expander" onClick={() => setShowExternal((x) => !x)} aria-expanded={showExternal}>
          <Icon name={showExternal ? "chevL" : "chevR"} size={14} /> External servers <span className="muted">optional, for streaming from another machine</span>
        </button>
        {showExternal && (
          <div className="source-block">
            <div className="source-head"><Icon name="layers" /><strong>Jellyfin server</strong><span className={`badge ${s.jellyfin.enabled ? "on" : ""}`}>{s.jellyfin.enabled ? "On" : "Off"}</span></div>
            <p className="muted">Your own Jellyfin server. Create a key in Dashboard → API Keys. More server types can plug in here later.</p>
            <div className="field-grid">
              <input value={jf.url} onChange={(e) => setJf({ ...jf, url: e.target.value })} aria-label="Jellyfin address" placeholder="http://192.168.1.10:8096" />
              <input type="password" value={jf.apiKey} onChange={(e) => setJf({ ...jf, apiKey: e.target.value })} aria-label="Jellyfin API key" placeholder="API key" />
            </div>
            <div className="field-row">
              <button className="btn glass sm" onClick={testJellyfin} disabled={!jf.url || !jf.apiKey}>Connect</button>
              {s.jellyfin.enabled && <button className="btn glass sm" onClick={() => { updateSettings({ jellyfin: { ...jf, enabled: false } }); setJf({ ...jf, enabled: false }); }}>Disable</button>}
              {jfTest && <span className="muted">{jfTest}</span>}
            </div>
          </div>
        )}

      </section>

      <section className="panel" id="extensions">
        <h2>Addons, Debrid &amp; Plugins</h2>
        <p className="muted">Configure external Stremio addons, Debrid unrestricting, and sandboxed JS providers on this device.</p>

        <div className="source-block">
          <div className="source-head">
            <div>
              <strong>Stremio Addons</strong>
              <p className="muted">Install Stremio HTTP or Debrid-backed addon manifests by URL.</p>
            </div>
            <span className="badge">{stremioAddons.filter((a) => a.enabled).length} active</span>
          </div>

          <form className="field-row" onSubmit={handleAddStremioAddon} style={{ marginTop: 12 }}>
            <input
              type="url"
              value={stremioUrl}
              onChange={(e) => setStremioUrl(e.target.value)}
              aria-label="Addon address" placeholder="https://addon.example/manifest.json"
              disabled={stremioBusy}
            />
            <button type="submit" className="btn glass sm" disabled={stremioBusy || !stremioUrl.trim()}>
              <Icon name="plus" size={14} /> {stremioBusy ? "Adding..." : "Add addon"}
            </button>
          </form>
          <div className="preset-head">
            <div>
              <strong>Public HTTP & subtitle addons</strong>
              <span className="muted">Direct streams & multi-source subtitles, no Debrid key needed.</span>
            </div>
            {missingPresets.length > 1 && (
              <button type="button" className="btn glass sm" onClick={() => void handleInstallStremioPresets()} disabled={stremioBusy}>
                <Icon name="plus" size={14} /> {stremioBusy && presetBusyId === "all" ? "Adding…" : "Add all"}
              </button>
            )}
          </div>
          <div className="preset-grid">
            {PUBLIC_HTTP_STREMIO_PRESETS.map((p) => {
              const added = installedManifestUrls.has(manifestKey(p.manifestUrl));
              const busy = stremioBusy && (presetBusyId === p.id || presetBusyId === "all") && !added;
              return (
                <div key={p.id} className={`preset-card ${added ? "added" : ""}`}>
                  <div className="preset-card-top">
                    <strong>{p.name}</strong>
                    <span className="preset-kinds">
                      {p.types.map((t) => (
                        <span key={t} className="badge dim">{t === "series" ? "Series" : "Films"}</span>
                      ))}
                    </span>
                  </div>
                  <p className="muted">{p.note}</p>
                  {added ? (
                    <span className="preset-added">
                      <Icon name="check" size={13} /> Added
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn glass sm"
                      onClick={() => void handleInstallStremioPresets([p])}
                      disabled={stremioBusy}
                      aria-label={`Add ${p.name}`}
                    >
                      <Icon name="plus" size={13} /> {busy ? "Adding…" : "Add"}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {stremioMsg && <p className="muted" style={{ marginTop: 8 }}>{stremioMsg}</p>}

          {stremioAddons.length > 0 && (
            <div className="source-grid" style={{ marginTop: 12 }}>
              {stremioAddons.map((addon) => (
                <div className="source-tile" key={addon.id}>
                  <label className="setting-line toggle" style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ minWidth: 0 }}>
                      <strong>{addon.name}</strong>
                      <span className="muted">
                        v{addon.version} · {(addon.types ?? []).join(", ") || "streams"}
                      </span>
                      <AddonHealth stat={addonStats[addon.id]} />
                    </div>
                    <input
                      type="checkbox"
                      className="switch"
                      checked={addon.enabled}
                      onChange={(e) => handleToggleStremioAddon(addon, e.target.checked)}
                    />
                  </label>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => handleRemoveStremioAddon(addon)}
                    aria-label={`Remove ${addon.name}`}
                    style={{ marginLeft: 8 }}
                  >
                    <Icon name="x" size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <label className="setting-line toggle" style={{ marginTop: 14 }}>
            <div>
              <strong>Allow P2P torrent streams</strong>
              <span className="muted">
                {torrentSupported
                  ? "Allow Stremio addons to return magnet streams when Debrid or HTTP is unavailable."
                  : "Requires desktop torrent support (unavailable in this runtime)."}
              </span>
            </div>
            <input
              type="checkbox"
              className="switch"
              checked={torrentMode}
              disabled={!torrentSupported && !torrentMode}
              onChange={(e) => handleTorrentModeToggle(e.target.checked)}
            />
          </label>
        </div>

        <div className="source-block">
          <div className="source-head">
            <div>
              <strong>Debrid</strong>
              <p className="muted">Stored locally on this device only — never synced to your account.</p>
            </div>
            <span className="badge">{debridProvider === "none" ? "Off" : debridProvider}</span>
          </div>

          <form className="field-grid" onSubmit={handleSaveDebrid} style={{ marginTop: 12 }}>
            <label className="field">
              <span>Service</span>
              <select
                className="sub-select"
                value={debridProvider}
                onChange={(e) => {
                  const next = e.target.value as DebridProvider | "none";
                  setDebridProvider(next);
                  setDebridMsg("");
                }}
              >
                <option value="none">None (disabled)</option>
                <option value="realdebrid">Real-Debrid</option>
                <option value="torbox">TorBox</option>
                <option value="alldebrid">AllDebrid</option>
              </select>
            </label>
            <label className="field">
              <span>API key</span>
              <input
                type="password"
                value={debridKey}
                onChange={(e) => setDebridKey(e.target.value)}
                placeholder={debridProvider === "none" ? "Select a Debrid service first" : "Paste your Debrid API key"}
                disabled={debridProvider === "none"}
              />
            </label>
            <div className="btn-row">
              <button type="submit" className="btn glass sm">Save Debrid</button>
              <button type="button" className="btn glass sm" onClick={handleClearDebrid}>Clear</button>
            </div>
            {debridMsg && <p className="muted" role="status">{debridMsg}</p>}
          </form>
        </div>

        <div className="source-block">
          <div className="source-head">
            <div>
              <strong>JS Provider Plugins</strong>
              <p className="muted">Install sandboxed JavaScript stream providers from a URL, manifest JSON, or script.</p>
            </div>
            <span className="badge">{plugins.filter((p) => p.enabled).length} active</span>
          </div>

          <form className="field-row" onSubmit={handleInstallPluginFromUrl} style={{ marginTop: 12 }}>
            <input
              type="url"
              value={pluginUrl}
              onChange={(e) => setPluginUrl(e.target.value)}
              aria-label="Plugin address" placeholder="https://example.com/plugin.json or plugin.js"
              disabled={pluginBusy}
            />
            <button type="submit" className="btn glass sm" disabled={pluginBusy || !pluginUrl.trim()}>
              <Icon name="link" size={14} /> {pluginBusy ? "Installing..." : "Install URL"}
            </button>
          </form>

          <form onSubmit={handleInstallPluginFromPaste} style={{ marginTop: 10 }}>
            <textarea
              value={pluginPaste}
              onChange={(e) => setPluginPaste(e.target.value)}
              aria-label="Plugin code" placeholder='Paste JSON manifest or JS script (optional headers: // @id my-plugin, // @name My Plugin)'
              rows={4}
            />
            <div className="btn-row" style={{ marginTop: 8 }}>
              <button type="submit" className="btn glass sm" disabled={pluginBusy || !pluginPaste.trim()}>
                <Icon name="plus" size={14} /> Install pasted plugin
              </button>
            </div>
          </form>
          {pluginMsg && <p className="muted" style={{ marginTop: 8 }}>{pluginMsg}</p>}

          {plugins.length > 0 && (
            <div className="source-grid" style={{ marginTop: 12 }}>
              {plugins.map((plugin) => (
                <div className="source-tile" key={plugin.id}>
                  <label className="setting-line toggle" style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ minWidth: 0 }}>
                      <strong>{plugin.name}</strong>
                      <span className="muted">
                        v{plugin.version} · {plugin.mediaTypes.join(", ")}
                        {" · "}
                        {plugin.allowedHosts?.length ? (
                          <span title={plugin.allowedHosts.join(", ")}>
                            {plugin.allowedHosts.length === 1 ? plugin.allowedHosts[0] : `${plugin.allowedHosts.length} sites`}
                          </span>
                        ) : (
                          // Private and loopback addresses are always blocked; this says the rest is open.
                          <span style={{ color: "var(--warn)" }} title="This plugin declares no @allowedHosts, so it may contact any public website.">
                            any public site
                          </span>
                        )}
                      </span>
                      {pluginErrors[plugin.id] && (
                        <span className="addon-health bad">
                          <i aria-hidden />
                          Last lookup failed ({pluginErrors[plugin.id]})
                        </span>
                      )}
                    </div>
                    <input
                      type="checkbox"
                      className="switch"
                      checked={plugin.enabled}
                      onChange={(e) => handleTogglePlugin(plugin, e.target.checked)}
                    />
                  </label>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => handleRemovePlugin(plugin)}
                    aria-label={`Remove ${plugin.name}`}
                    style={{ marginLeft: 8 }}
                  >
                    <Icon name="x" size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>



      <section className="panel" id="catalog">
        <h2>Catalog</h2>
        <p className="muted">
          {!tmdbProxy ? "Movies and series come from TMDB. " : user ? "Movies and series come through your AbixCine server, no key needed. " : "Sign in and movies and series come through the AbixCine server, no key needed. "}
          Anime comes from AniList. You can use your own TMDB key instead (themoviedb.org → Settings → API).
        </p>
        <label className="field">
          <span>Personal TMDB key (optional)</span>
          <div className="field-row">
            <input type="password" value={tmdb} onChange={(e) => setTmdb(e.target.value)} placeholder="Paste key" />
            <button className="btn glass sm" onClick={() => updateSettings({ tmdbKey: tmdb.trim() })}>Save</button>
          </div>
        </label>
      </section>
      <DiagnosticsSettings />
      <section className="panel" id="about">
        <h2>About</h2>
        <div className="setting-line">
          <div>
            <strong>AbixCine {version}</strong>
            <span className="muted">
              {upd.status === "checking" ? "Checking for updates…"
                : upd.status === "current" ? "You're on the latest version."
                : upd.status === "available" ? `Version ${upd.version} is available.`
                : upd.status === "downloading" ? `Downloading ${upd.version}… ${Math.round(upd.progress * 100)}%`
                : upd.status === "ready" ? (upd.waiting ? "Downloaded. It installs when you leave the player." : "Installing, AbixCine will restart.")
                : upd.status === "error" ? upd.phase === "check" ? `Couldn't check for updates: ${upd.message}` : `The update couldn't be installed${upd.message ? `: ${upd.message}` : ""}.`
                : upd.status === "unsupported" ? "Updates install automatically in the desktop app."
                : "Updates are checked automatically when the app starts."}
            </span>
            {upd.status === "available" && <WhatsNew notes={upd.notes} />}
          </div>
          {upd.status === "available" ? (
            upd.portable
              ? <button className="btn btn-ion sm" onClick={() => openExternal(RELEASES_URL)}>Download the new zip</button>
              : <button className="btn btn-ion sm" onClick={installUpdate}>Update and restart</button>
          ) : (
            <button className="btn glass sm" disabled={upd.status === "unsupported" || upd.status === "checking" || upd.status === "downloading" || upd.status === "ready"} onClick={() => checkForUpdates()}>
              <Icon name="refresh" size={14} /> Check for updates
            </button>
          )}
        </div>
        <p className="muted">Upscaling builds on <a href="https://github.com/GPUOpen-Effects/FidelityFX-FSR" target="_blank" rel="noreferrer">FidelityFX Super Resolution 1</a> by AMD (MIT) and the 2× network of <a href="https://github.com/bloc97/Anime4K" target="_blank" rel="noreferrer">Anime4K</a> by bloc97 (MIT).</p>
      </section>
      </div>
    </div>
  );
}

/** One line of live health for a Stremio addon: how fast it answers and what it returned last. */
function AddonHealth({ stat }: { stat?: AddonStat }) {
  if (!stat || !stat.lookups) return <span className="addon-health">Not used yet</span>;
  const recentFail = stat.failedAt != null && (stat.lastError != null || Date.now() - stat.failedAt < 10 * 60_000);
  const rate = stat.lookups ? Math.round(((stat.lookups - stat.failures) / stat.lookups) * 100) : 0;
  return (
    <span className={`addon-health ${recentFail && stat.lastError ? "bad" : rate >= 80 ? "ok" : "warn"}`}>
      <i aria-hidden />
      {stat.lastError
        ? `Last lookup failed (${stat.lastError})`
        : `${stat.avgMs != null ? `${stat.avgMs} ms` : "–"} · ${stat.lastCount ?? 0} stream${stat.lastCount === 1 ? "" : "s"} last time`}
      {" · "}
      {rate}% answered over {stat.lookups} lookup{stat.lookups === 1 ? "" : "s"}
    </span>
  );
}
