import { isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Icon } from "../../components/Icon";
import { CLEANUP_OPTIONS, smartOfflineStatusLine } from "../../components/SmartOfflinePill";
import {
  clearDownloadsConfig,
  configureDownloadsRoot,
  downloadsInitialized,
  migrateDownloadsFolder,
  normalizePathKey,
  openDownloadsFolder,
  useDownloads,
} from "../../lib/downloads";
import { encodeKey } from "../../lib/catalog";
import { couldNot } from "../../lib/errorText";
import { getDownloadQuality, normalizeDownloadFormat, normalizeDownloadQualityPolicy, updateSettings, useSettings } from "../../lib/settings";
import {
  KEEP_NEXT_OPTIONS,
  clearSmartOfflineRule,
  smartOfflineBytes,
  smartOfflineDefaults,
  useSmartOfflineRules,
  useSmartOfflineStatus,
  type SmartOfflineRule,
} from "../../lib/smartOffline";

const CAPS_GB = [0, 10, 25, 50, 100, 250] as const;

/** Where downloads go, what they look like, and the shows Smart Offline keeps ready. */
export function OfflineSettings() {
  const s = useSettings();
  return (
    <section className="panel" id="offline">
      <h2>Downloads &amp; offline</h2>
      <DownloadsFolder />

      <div className="setting-line">
        <div><strong>Download quality</strong><span className="muted">Target resolution when saving episodes or films offline.</span></div>
        <div className="tabs">
          {[2160, 1080, 720].map((q) => (
            <button key={q} type="button" aria-pressed={getDownloadQuality(s) === q} className={`chip ${getDownloadQuality(s) === q ? "on" : ""}`} onClick={() => updateSettings({ downloadQuality: q })}>
              {q === 2160 ? "4K" : `${q}p`}
            </button>
          ))}
        </div>
      </div>
      <div className="setting-line">
        <div>
          <strong>Download format</strong>
          <span className="muted">MP4 starts playing at once. MKV keeps the subtitles inside the file.</span>
        </div>
        <div className="tabs">
          {([["mp4", "MP4 · Instant play"], ["mkv", "MKV · With soft subs"]] as const).map(([fmt, label]) => {
            const on = normalizeDownloadFormat(s.downloadFormat) === fmt;
            return <button key={fmt} type="button" aria-pressed={on} className={`chip ${on ? "on" : ""}`} onClick={() => updateSettings({ downloadFormat: fmt })}>{label}</button>;
          })}
        </div>
      </div>
      <div className="setting-line">
        <div>
          <strong>If that quality isn't available</strong>
          <span className="muted">What happens when no server has your download quality.</span>
        </div>
        <div className="tabs">
          {([["ask", "Ask me"], ["strict", "Exact quality only"], ["best", "Best available"]] as const).map(([id, label]) => {
            const on = normalizeDownloadQualityPolicy(s.downloadQualityPolicy) === id;
            return <button key={id} type="button" aria-pressed={on} className={`chip ${on ? "on" : ""}`} onClick={() => updateSettings({ downloadQualityPolicy: id })}>{label}</button>;
          })}
        </div>
      </div>
      <label className="setting-line toggle">
        <div>
          <strong>Slow downloads while streaming</strong>
          <span className="muted">When the film's buffer runs low, downloads step aside until it fills again.</span>
        </div>
        <input type="checkbox" className="switch" checked={s.yieldDownloads !== false} onChange={(e) => updateSettings({ yieldDownloads: e.target.checked })} />
      </label>

      <SmartOffline />
    </section>
  );
}

function SmartOffline() {
  const s = useSettings();
  const rules = useSmartOfflineRules();
  const dl = useDownloads();
  const defaults = smartOfflineDefaults(s);
  const used = smartOfflineBytes(rules, dl.items, dl.jobs);
  const cap = s.smartOfflineMaxGb ?? 0;
  return (
    <>
      <h3 className="settings-sub">Smart Offline</h3>
      <p className="muted">Keeps the next episodes of a show on this PC as you watch. Turn it on from a show's page, beside its download button.</p>
      <div className="setting-line">
        <div><strong>Episodes ahead</strong><span className="muted">What a show starts with.</span></div>
        <div className="tabs">
          {KEEP_NEXT_OPTIONS.map((n) => (
            <button key={n} type="button" aria-pressed={defaults.keepNext === n} className={`chip ${defaults.keepNext === n ? "on" : ""}`} onClick={() => updateSettings({ smartOfflineKeepNext: n })}>{n}</button>
          ))}
        </div>
      </div>
      <div className="setting-line">
        <div><strong>Delete watched episodes</strong><span className="muted">Only episodes it downloaded are ever deleted.</span></div>
        <div className="tabs">
          {CLEANUP_OPTIONS.map((c) => (
            <button key={c.id} type="button" title={c.hint} aria-pressed={defaults.cleanup === c.id} className={`chip ${defaults.cleanup === c.id ? "on" : ""}`} onClick={() => updateSettings({ smartOfflineCleanup: c.id })}>{c.label}</button>
          ))}
        </div>
      </div>
      <div className="setting-line">
        <div>
          <strong>Storage limit</strong>
          <span className="muted">For all its shows together. Using {(used / 1024 ** 3).toFixed(1)} GB now.</span>
        </div>
        <div className="tabs">
          {CAPS_GB.map((gb) => (
            <button key={gb} type="button" aria-pressed={cap === gb} className={`chip ${cap === gb ? "on" : ""}`} onClick={() => updateSettings({ smartOfflineMaxGb: gb })}>{gb === 0 ? "None" : `${gb} GB`}</button>
          ))}
        </div>
      </div>
      {rules.length > 0 && (
        <ul className="so-rules">
          {rules.map((r) => <RuleRow key={r.canonicalKey} rule={r} />)}
        </ul>
      )}
    </>
  );
}

function RuleRow({ rule }: { rule: SmartOfflineRule }) {
  const status = useSmartOfflineStatus(rule.canonicalKey);
  return (
    <li>
      <div>
        <Link to={`/title/${encodeKey(rule.mediaKey)}`} viewTransition>{rule.title}</Link>
        <span className="muted">Next {rule.keepNext} · {smartOfflineStatusLine(status, true, rule.cleanup)}</span>
      </div>
      <button type="button" className="btn btn-glass sm" onClick={() => clearSmartOfflineRule(rule.canonicalKey)} aria-label={`Turn off Smart Offline for ${rule.title}`}>Turn off</button>
    </li>
  );
}

function DownloadsFolder() {
  const s = useSettings();
  const dl = useDownloads();
  const [note, setNote] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [moving, setMoving] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const select = async (dir: string) => {
    setNote(null);
    const trimmed = dir.trim();
    if (!trimmed) return;
    if (!s.downloadsPath) {
      const root = await configureDownloadsRoot(trimmed);
      if (mounted.current && root) setNote("Downloads vault ready");
      return;
    }
    if (normalizePathKey(trimmed) === normalizePathKey(s.downloadsPath)) {
      setPending(null);
      if (downloadsInitialized()) {
        setNote("Already using this folder");
        return;
      }
      // Its drive was missing when the app started.
      try {
        const root = await configureDownloadsRoot(trimmed);
        if (mounted.current && root) setNote("Downloads vault ready");
      } catch (e) {
        if (mounted.current) setNote(couldNot("open that folder", e));
      }
      return;
    }
    setPending(trimmed);
  };

  const choose = async () => {
    setNote(null);
    try {
      const dir = await open({
        directory: true,
        multiple: false,
        defaultPath: s.downloadsPath ?? dl.defaultDir ?? undefined,
        title: "Choose or create a Downloads folder",
      });
      if (!mounted.current || typeof dir !== "string" || !dir.trim()) return;
      await select(dir);
    } catch (e: unknown) {
      if (mounted.current) setNote(couldNot("set that folder", e));
    }
  };

  const applyPending = async (moveFiles: boolean) => {
    if (!pending || moving) return;
    setMoving(true);
    setNote(moveFiles ? "Moving downloaded files to new folder…" : "Switching Downloads folder…");
    try {
      const res = await migrateDownloadsFolder(pending, moveFiles);
      if (!mounted.current) return;
      setPending(null);
      if (res.root) {
        if (!moveFiles) setNote("Switched Downloads folder (previous files kept in old location)");
        else if (res.movedFiles > 0) setNote(`Moved ${res.movedFiles} file${res.movedFiles === 1 ? "" : "s"} to the new Downloads folder`);
        else setNote("Switched Downloads folder");
      }
    } catch (e: unknown) {
      if (mounted.current) setNote(couldNot("change the folder", e));
    } finally {
      if (mounted.current) setMoving(false);
    }
  };

  return (
    <div className="source-block">
      <div className="source-head">
        <Icon name="download" />
        <strong>Downloads folder</strong>
        <span className={`badge ${s.downloadsPath ? "on" : ""}`}>
          {dl.items.length > 0 ? `${dl.items.length} saved` : s.downloadsPath ? "Ready" : "Not set up"}
        </span>
      </div>
      <p className="muted">
        Downloads are sorted into <code>Movies/</code>, <code>Series/</code> and <code>Anime/</code>, and play before any server, with or without a connection.
      </p>
      {s.downloadsPath ? (
        <div className="path-row">
          <code>{s.downloadsPath}</code>
          <button
            type="button"
            className="icon-btn"
            aria-label="Disconnect Downloads folder"
            title="Stop using this Downloads folder (files stay on disk)"
            onClick={() => {
              setNote(null);
              clearDownloadsConfig();
            }}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      ) : dl.defaultDir ? (
        <div className="path-row"><code>Default: {dl.defaultDir}</code></div>
      ) : null}
      <div className="field-row">
        <button type="button" className="btn btn-ion sm" onClick={() => void choose()} disabled={!isTauri() || moving}>
          <Icon name="folder" size={15} /> {s.downloadsPath ? "Change folder" : "Choose or create folder"}
        </button>
        {dl.defaultDir && normalizePathKey(dl.defaultDir) !== normalizePathKey(s.downloadsPath) && (
          <button type="button" className="btn btn-glass sm" disabled={!isTauri() || moving} onClick={() => void select(dl.defaultDir!)}>Use default</button>
        )}
        {s.downloadsPath && (
          <button type="button" className="btn btn-glass sm" disabled={moving} onClick={() => void openDownloadsFolder(s.downloadsPath)}>Open folder</button>
        )}
        {note && <span className="muted">{note}</span>}
        {!isTauri() && <span className="muted">Offline downloads work in the desktop app.</span>}
      </div>
      {pending && (
        <div className="dl-migrate-box" role="region" aria-label="Change Downloads folder">
          <div className="dl-migrate-head">
            <strong>Switch Downloads folder</strong>
            <span>Move existing offline titles and queued metadata to the new location?</span>
          </div>
          <code className="dl-migrate-dest">{pending}</code>
          <div className="field-row">
            <button type="button" className="btn btn-ion sm" disabled={moving} onClick={() => void applyPending(true)}>
              <Icon name="download" size={14} /> {moving ? "Moving files…" : "Move files and switch"}
            </button>
            <button type="button" className="btn btn-glass sm" disabled={moving} onClick={() => void applyPending(false)}>Switch without moving</button>
            <button type="button" className="btn btn-glass sm" disabled={moving} onClick={() => setPending(null)}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}
