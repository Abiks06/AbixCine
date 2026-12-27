import "@fontsource-variable/geist";
import "@fontsource-variable/host-grotesk"; // the name, and the whole of the new look
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/nunito"; // the "Rounded" subtitle font: Windows has none of its own
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles/base.css";
import "./styles/surfaces.css";
import "./styles/browse.css";
import "./styles/player.css";
import "./styles/trailer.css";
import "./styles/servers.css";
import "./styles/library.css";
import "./styles/stage.css";
import "./styles/look-base.css";
import "./styles/look-colour.css";
import "./styles/look.css";
import "./styles/look-title.css";
import "./styles/look-details.css";
import "./styles/look-browse.css";
import "./styles/look-pages.css";
import "./styles/look-popups.css";
import "./styles/modes.css";
import { installPointerLight } from "./lib/pointerLight";
import { installGamepad } from "./lib/gamepad";
import { warmCodecSupport } from "./lib/hevcSupport";
import { isTauri } from "@tauri-apps/api/core";
import { hasLibraryCopyMark, startLibraryCopy } from "./lib/libraryCopy";
import { kick as retryScrobbles } from "./lib/scrobble";
import { getSettings } from "./lib/settings";
import { applyThemeToDom, resolveTheme } from "./lib/themes";
import { markLook, newLook } from "./stage/look";

const initialSettings = getSettings();
applyThemeToDom(resolveTheme(initialSettings.theme), initialSettings.dynamicLight !== false);
// Before anything is drawn, so the app opens in the colours it was closed in.
markLook(newLook(), window.location.hash.slice(1).split("?")[0] || "/");

installPointerLight();
installGamepad();
warmCodecSupport();
// Finishes that couldn't reach a tracker last time (offline) go up now.
setTimeout(retryScrobbles, 8000);

// Dev-only hooks for the native test harness (src-tauri/src/lib.rs, ABX_JS_TEST).
if (import.meta.env.DEV) {
  Promise.all([import("./sources/registry"), import("./sources/native"), import("./sources/anime-direct"), import("hls.js"), import("./lib/enhance")]).then(([r, n, a, h, e]) => {
    (window as any).__abx = { ...r, ...n, animeDirectProvider: a.animeDirectProvider, Hls: h.default, ...e };
  });
}

function mount() {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

// On a wiped profile (no MARK yet), wait briefly for SQLite recovery before interactive render.
if (isTauri() && !hasLibraryCopyMark()) {
  void Promise.race([startLibraryCopy(), new Promise((r) => setTimeout(r, 1500))]).finally(mount);
} else {
  void startLibraryCopy();
  mount();
}
