import { useEffect, useState } from "react";
import { Icon } from "../../components/Icon";
import { SubtitleOverlay } from "../../components/SubtitleOverlay";
import { updateSettings, useSettings } from "../../lib/settings";
import { clearSubtitleSearchCache } from "../../lib/subtitleProviders";
import {
  COMMON_SUB_LANGS,
  DEFAULT_SUB_PREF,
  SUB_PREF_EVENT,
  langLabel,
  loadSubPref,
  normalizeSubPref,
  saveSubPref,
  type CueSize,
  type SubAssMode,
  type SubBg,
  type SubEdge,
  type SubFont,
  type SubHIFilter,
  type SubMode,
  type SubPref,
  type SubSignLayout,
  type SubtitleCue,
} from "../../lib/subtitles";

const SUB_COLOR_SWATCHES = [
  { hex: "#ffffff", label: "White" },
  { hex: "#ffe88a", label: "Warm Gold" },
  { hex: "#98f5ff", label: "Cyan" },
  { hex: "#b8ff9e", label: "Mint" },
  { hex: "#e8eefc", label: "Ice Blue" },
] as const;

const PREVIEW_PRIMARY_CUES: SubtitleCue[] = [
  {
    id: "preview-primary",
    start: 0,
    end: 10,
    text: "We'll stay awake until the city lights fade.",
    spans: [
      { text: "We'll stay awake until " },
      { text: "the city lights", italic: true },
      { text: " fade." },
    ],
    align: 2,
  },
];

const PREVIEW_SIGN_CUES: SubtitleCue[] = [
  {
    id: "preview-sign-1",
    start: 0,
    end: 10,
    text: "Bountiful Harvest Tavern",
    spans: [{ text: "Bountiful Harvest Tavern" }],
    align: 8,
    kind: "sign",
    pos: { xPct: 24, yPct: 34 },
  },
  {
    id: "preview-sign-2",
    start: 0,
    end: 10,
    text: "Special: Miso Ramen ¥850",
    spans: [{ text: "Special: Miso Ramen ¥850" }],
    align: 8,
    kind: "sign",
    pos: { xPct: 74, yPct: 38 },
  },
];

const PREVIEW_SECONDARY_CUES: SubtitleCue[] = [
  {
    id: "preview-secondary",
    start: 0,
    end: 10,
    text: "街の灯りが消えるまで、起きていよう。",
    spans: [{ text: "街の灯りが消えるまで、起きていよう。" }],
    align: 2,
  },
];

/** Subtitle languages, online search and looks, with a live preview. */
export function SubtitleSettings() {
  const s = useSettings();
  const [subPref, setSubPref] = useState<SubPref>(() =>
    normalizeSubPref({ ...loadSubPref(), ...(s.subtitlePref ?? {}) }),
  );
  const [previewDual, setPreviewDual] = useState(false);
  const [previewSigns, setPreviewSigns] = useState(true);
  const [subdlKey, setSubdlKey] = useState(s.subdlApiKey ?? "");
  const [subdlMsg, setSubdlMsg] = useState("");
  useEffect(() => {
    const syncSub = () => setSubPref(loadSubPref());
    const onStorage = (e: StorageEvent) => {
      if (!e.key || e.key === "abx.subs.v1") syncSub();
    };
    window.addEventListener(SUB_PREF_EVENT, syncSub);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(SUB_PREF_EVENT, syncSub);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  useEffect(() => {
    if (s.subtitlePref) {
      setSubPref((prev) => normalizeSubPref({ ...prev, ...s.subtitlePref }));
    }
  }, [s.subtitlePref]);
  useEffect(() => {
    setSubdlKey(s.subdlApiKey ?? "");
  }, [s.subdlApiKey]);

  const handleSaveSubdlKey = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = subdlKey.trim();
    updateSettings({ subdlApiKey: trimmed || undefined });
    clearSubtitleSearchCache();
    setSubdlMsg(trimmed ? "SubDL API key saved locally." : "SubDL API key cleared.");
  };

  const patchSubPref = (patch: Partial<SubPref>) => {
    const next = saveSubPref({
      ...subPref,
      ...patch,
      ...(patch.mode !== undefined
        ? { on: patch.mode === "on" ? true : patch.mode === "off" ? false : undefined }
        : {}),
    });
    setSubPref(next);
    updateSettings({ subtitlePref: next });
  };
  const resetSubPref = () => {
    const next = saveSubPref(DEFAULT_SUB_PREF);
    setSubPref(next);
    updateSettings({ subtitlePref: next });
  };

  return (
    <section className="panel" id="subtitles">
      <div className="sub-sheet-head-row" style={{ marginBottom: 6 }}>
        <h2>Subtitles</h2>
        <button className="btn glass sm" onClick={resetSubPref}>
          <Icon name="refresh" size={14} /> Reset to Defaults
        </button>
      </div>
      <p className="muted">Configure default language matching, online subtitle auto-fetch, dual subtitles, and cinema typography across every source.</p>

      <div className="sub-preview-stage" aria-label="Live subtitle preview">
        <div className="sub-preview-bg" aria-hidden />
        <div className="sub-preview-bar">
          <span className="sub-preview-badge">Live Preview</span>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button
              className={`chip ${previewSigns ? "on" : ""}`}
              onClick={() => setPreviewSigns((x) => !x)}
            >
              <Icon name="spark" size={13} /> {previewSigns ? "Signs on" : "Anime signs"}
            </button>
            <button
              className={`chip ${previewDual || !!subPref.secondaryLang ? "on" : ""}`}
              onClick={() => setPreviewDual((x) => !x)}
            >
              <Icon name="dual" size={13} /> {previewDual || subPref.secondaryLang ? "Dual on" : "Preview dual"}
            </button>
          </div>
        </div>
        <SubtitleOverlay
          preview
          cues={previewSigns ? [...PREVIEW_PRIMARY_CUES, ...PREVIEW_SIGN_CUES] : PREVIEW_PRIMARY_CUES}
          secondaryCues={previewDual || subPref.secondaryLang ? PREVIEW_SECONDARY_CUES : undefined}
          subPref={subPref}
          controlsVisible={false}
        />
      </div>

      <div className="setting-line">
        <div>
          <strong>Default mode</strong>
          <span className="muted">Auto turns subtitles on for foreign-language audio and subbed anime.</span>
        </div>
        <div className="sub-seg">
          {(
            [
              { id: "auto", label: "Auto" },
              { id: "on", label: "Always On" },
              { id: "off", label: "Always Off" },
            ] as { id: SubMode; label: string }[]
          ).map((m) => (
            <button key={m.id} className={subPref.mode === m.id ? "on" : ""} onClick={() => patchSubPref({ mode: m.id })}>
              {m.label}
            </button>
          ))}
        </div>
      </div>

      <div className="setting-line">
        <div>
          <strong>Primary language</strong>
          <span className="muted">Preferred track and default online search language.</span>
        </div>
        <select
          className="sub-select"
          aria-label="Primary subtitle language"
          value={subPref.lang}
          onChange={(e) => patchSubPref({ lang: e.target.value })}
        >
          {subPref.lang && !COMMON_SUB_LANGS.some((l) => l.code === subPref.lang) && (
            <option value={subPref.lang}>{langLabel(subPref.lang)}</option>
          )}
          {COMMON_SUB_LANGS.map((l) => (
            <option key={l.code} value={l.code}>{l.label}</option>
          ))}
        </select>
      </div>

      <div className="setting-line">
        <div>
          <strong>Secondary (dual) language</strong>
          <span className="muted">Optional second track displayed at top-center for bilingual viewing.</span>
        </div>
        <select
          className="sub-select"
          aria-label="Secondary subtitle language"
          value={subPref.secondaryLang}
          onChange={(e) => patchSubPref({ secondaryLang: e.target.value })}
        >
          <option value="">Off</option>
          {subPref.secondaryLang && !COMMON_SUB_LANGS.some((l) => l.code === subPref.secondaryLang) && (
            <option value={subPref.secondaryLang}>{langLabel(subPref.secondaryLang)}</option>
          )}
          {COMMON_SUB_LANGS.map((l) => (
            <option key={l.code} value={l.code}>{l.label}</option>
          ))}
        </select>
      </div>

      <div className="setting-line">
        <div>
          <strong>Hearing impaired (SDH)</strong>
          <span className="muted">Preference when picking embedded, sidecar, or online tracks.</span>
        </div>
        <div className="sub-seg">
          {(
            [
              { id: "any", label: "Any" },
              { id: "avoid", label: "Avoid SDH" },
              { id: "prefer", label: "Prefer SDH" },
            ] as { id: SubHIFilter; label: string }[]
          ).map((f) => (
            <button
              key={f.id}
              className={subPref.preferHearingImpaired === f.id ? "on" : ""}
              onClick={() => patchSubPref({ preferHearingImpaired: f.id })}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      <div className="setting-line">
        <div>
          <strong>Anime signs &amp; notes</strong>
          <span className="muted">Keep translated anime signs and item labels in a compact top band so they don&apos;t cover spoken dialogue.</span>
        </div>
        <div className="sub-seg">
          {(
            [
              { id: "separate", label: "Separate" },
              { id: "positioned", label: "On-screen" },
              { id: "hide", label: "Dialogue only" },
            ] as { id: SubSignLayout; label: string }[]
          ).map((opt) => (
            <button
              key={opt.id}
              className={(subPref.signLayout ?? "separate") === opt.id ? "on" : ""}
              onClick={() => patchSubPref({ signLayout: opt.id })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="setting-line">
        <div>
          <strong>ASS / SSA subtitles</strong>
          <span className="muted">Native ASS renders full anime typesetting; Clean layout uses your font, size, and separated sign band.</span>
        </div>
        <div className="sub-seg">
          {(
            [
              { id: "native", label: "Native ASS" },
              { id: "clean", label: "Clean layout" },
            ] as { id: SubAssMode; label: string }[]
          ).map((opt) => (
            <button
              key={opt.id}
              className={(subPref.assMode ?? "native") === opt.id ? "on" : ""}
              onClick={() => patchSubPref({ assMode: opt.id })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <label className="setting-line toggle">
        <div>
          <strong>Auto-fetch online subtitles</strong>
          <span className="muted">Search Wyzie, OpenSubtitles &amp; SubDL automatically when no track matches your primary language.</span>
        </div>
        <input
          type="checkbox"
          className="switch"
          checked={subPref.autoFetchOnline}
          onChange={(e) => patchSubPref({ autoFetchOnline: e.target.checked })}
        />
      </label>

      <form className="field" onSubmit={handleSaveSubdlKey} style={{ marginTop: 14 }}>
        <span>SubDL API key (optional · device-only)</span>
        <div className="field-row">
          <input
            type="password"
            value={subdlKey}
            onChange={(e) => setSubdlKey(e.target.value)}
            aria-label="SubDL API key" placeholder="Paste your SubDL API key"
          />
          <button type="submit" className="btn glass sm">Save</button>
          <button
            type="button"
            className="btn glass sm"
            onClick={() => {
              setSubdlKey("");
              updateSettings({ subdlApiKey: undefined });
              clearSubtitleSearchCache();
              setSubdlMsg("SubDL API key cleared.");
            }}
          >
            Clear
          </button>
        </div>
        {subdlMsg && <span className="muted">{subdlMsg}</span>}
      </form>

      <div className="setting-line">
        <div><strong>Font size</strong></div>
        <div className="sub-seg">
          {(["xs", "s", "m", "l", "xl"] as CueSize[]).map((sz) => (
            <button key={sz} className={subPref.size === sz ? "on" : ""} onClick={() => patchSubPref({ size: sz })}>
              {sz.toUpperCase()}
            </button>
          ))}
        </div>
      </div>

      <div className="setting-line">
        <div><strong>Font family</strong></div>
        <div className="sub-seg">
          {(
            [
              { id: "sans", label: "Sans" },
              { id: "serif", label: "Serif" },
              { id: "mono", label: "Mono" },
              { id: "rounded", label: "Rounded" },
            ] as { id: SubFont; label: string }[]
          ).map((fn) => (
            <button key={fn.id} className={subPref.font === fn.id ? "on" : ""} onClick={() => patchSubPref({ font: fn.id })}>
              {fn.label}
            </button>
          ))}
        </div>
      </div>

      <div className="setting-line">
        <div><strong>Text color</strong></div>
        <div className="sub-swatches" role="radiogroup" aria-label="Subtitle text color">
          {SUB_COLOR_SWATCHES.map((sw) => (
            <button
              key={sw.hex}
              type="button"
              role="radio"
              aria-checked={subPref.color.toLowerCase() === sw.hex}
              aria-label={sw.label}
              title={sw.label}
              className={`sub-swatch ${subPref.color.toLowerCase() === sw.hex ? "on" : ""}`}
              style={{ backgroundColor: sw.hex }}
              onClick={() => patchSubPref({ color: sw.hex })}
            />
          ))}
        </div>
      </div>

      <div className="setting-line">
        <div><strong>Background</strong></div>
        <div className="sub-seg">
          {(
            [
              { id: "glass", label: "Glass" },
              { id: "box", label: "Box" },
              { id: "none", label: "None" },
            ] as { id: SubBg; label: string }[]
          ).map((bg) => (
            <button key={bg.id} className={subPref.bg === bg.id ? "on" : ""} onClick={() => patchSubPref({ bg: bg.id })}>
              {bg.label}
            </button>
          ))}
        </div>
      </div>

      <div className="setting-line">
        <div>
          <strong>Background opacity</strong>
          <span className="muted">Applies to Glass and Box styles.</span>
        </div>
        <div className="sub-range-ctrl">
          <input
            type="range"
            aria-label="Subtitle background opacity"
            min={0}
            max={1}
            step={0.05}
            disabled={subPref.bg === "none"}
            value={subPref.bgOpacity}
            style={{ ["--v" as any]: `${subPref.bgOpacity * 100}%` }}
            onChange={(e) => patchSubPref({ bgOpacity: Number(e.target.value) })}
          />
          <code>{Math.round(subPref.bgOpacity * 100)}%</code>
        </div>
      </div>

      <div className="setting-line">
        <div><strong>Text edge</strong></div>
        <div className="sub-seg">
          {(
            [
              { id: "shadow", label: "Shadow" },
              { id: "outline", label: "Outline" },
              { id: "raised", label: "Raised" },
              { id: "none", label: "None" },
            ] as { id: SubEdge; label: string }[]
          ).map((edge) => (
            <button key={edge.id} className={subPref.edge === edge.id ? "on" : ""} onClick={() => patchSubPref({ edge: edge.id })}>
              {edge.label}
            </button>
          ))}
        </div>
      </div>

      <div className="setting-line">
        <div>
          <strong>Bottom offset</strong>
          <span className="muted">Vertical margin when player controls are hidden.</span>
        </div>
        <div className="sub-range-ctrl">
          <input
            type="range"
            aria-label="Subtitle bottom offset"
            min={2}
            max={45}
            step={1}
            value={subPref.bottomPct}
            style={{ ["--v" as any]: `${((subPref.bottomPct - 2) / 43) * 100}%` }}
            onChange={(e) => patchSubPref({ bottomPct: Number(e.target.value) })}
          />
          <code>{subPref.bottomPct}%</code>
        </div>
      </div>

      <div className="setting-line">
        <div><strong>Line height</strong></div>
        <div className="sub-range-ctrl">
          <input
            type="range"
            aria-label="Subtitle line height"
            min={1}
            max={2.2}
            step={0.05}
            value={subPref.lineHeight}
            style={{ ["--v" as any]: `${((subPref.lineHeight - 1) / 1.2) * 100}%` }}
            onChange={(e) => patchSubPref({ lineHeight: Number(e.target.value) })}
          />
          <code>{subPref.lineHeight.toFixed(2)}</code>
        </div>
      </div>
    </section>
  );
}
