import { invoke, isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { setSafeGraphicsNextLaunch, useSafeGraphicsMode } from "../../lib/startup";
import { couldNot } from "../../lib/errorText";

interface CacheUsage {
  converted: number;
  previews: number;
}

const size = (bytes: number) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`);

/** For when something is wrong: the log, safe graphics, and the caches that are safe to empty. */
export function DiagnosticsSettings() {
  const gpu = useSafeGraphicsMode();
  const [usage, setUsage] = useState<CacheUsage | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const refresh = useCallback(
    () =>
      invoke<CacheUsage>("media_cache_usage").then(
        (u) => mounted.current && setUsage(u),
        () => {},
      ),
    [],
  );
  useEffect(() => {
    mounted.current = true;
    if (isTauri()) void refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);
  const total = usage ? usage.converted + usage.previews : 0;
  const clear = async () => {
    setBusy(true);
    setNote(null);
    try {
      const left = await invoke<number>("clear_media_cache");
      if (mounted.current) {
        setNote(left > 0 ? "Some files are in use. Try again after playback stops." : "Cleared");
      }
    } catch {
      if (mounted.current) setNote("Some files are in use. Try again after playback stops.");
    }
    await refresh();
    if (mounted.current) setBusy(false);
  };
  // What the next launch will use: this one's mode, unless a change is waiting.
  const nextSafe = gpu.resetQueued ? !gpu.active : gpu.active;
  return (
    <section className="panel" id="diagnostics">
      <h2>Diagnostics</h2>
      <label className="setting-line toggle">
        <div>
          <strong>Safe graphics</strong>
          <span className="muted">
            Draws the app without your graphics card. Try it if the window flickers, goes black or won't open.
            {gpu.resetQueued ? " Takes effect the next time AbixCine starts." : ""}
          </span>
        </div>
        <input
          type="checkbox"
          className="switch"
          disabled={!isTauri()}
          checked={nextSafe}
          onChange={(e) => {
            void setSafeGraphicsNextLaunch(e.target.checked).catch((err) => {
              if (mounted.current) setNote(couldNot("change safe graphics mode", err));
            });
          }}
        />
      </label>
      <div className="setting-line">
        <div>
          <strong>Playback cache</strong>
          <span className="muted">
            Converted copies and seek previews of files on this PC{usage ? `: ${size(total)}` : ""}. Converted copies you haven't watched for 30 days are deleted. Both are made again when needed; your files and downloads aren't touched.
          </span>
        </div>
        <div className="field-row">
          {note && <span className="muted" role="status">{note}</span>}
          <button type="button" className="btn btn-glass sm" disabled={!usage || total === 0 || busy} onClick={() => void clear()}>{busy ? "Clearing…" : "Clear"}</button>
        </div>
      </div>
      <div className="setting-line">
        <div>
          <strong>Startup log</strong>
          <span className="muted">What to send with a problem report. Passwords and keys are masked.</span>
        </div>
        <button type="button" className="btn btn-glass sm" disabled={!isTauri()} onClick={() => void invoke("reveal_log").catch(() => setNote("Couldn't open the log folder"))}>Show file</button>
      </div>
    </section>
  );
}
