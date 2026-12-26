import { updateSettings, useSettings } from "../../lib/settings";
import { resolveTheme, THEMES } from "../../lib/themes";
import { setNewLook, useNewLook } from "../../stage/look";

/** Theme and the light that follows the artwork. */
export function AppearanceSettings() {
  const s = useSettings();
  const look = useNewLook();
  return (
    <section className="panel" id="appearance">
      <h2>Appearance &amp; Theme</h2>
      <p className="muted">{look ? "Colours for Library and Settings. Everywhere else, they come from the picture." : "Choose a curated screening room palette or let dynamic ambient light calibrate accents from the artwork in focus."}</p>
      <div className="theme-grid" role="radiogroup" aria-label="Color theme">
        {THEMES.map((t) => {
          const on = resolveTheme(s.theme) === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="radio"
              aria-checked={on}
              className={`theme-card ${on ? "on" : ""}`}
              onClick={() => updateSettings({ theme: t.id })}
            >
              <div className="tc-swatches" aria-hidden>
                <span style={{ background: t.swatches[0] }} />
                <span style={{ background: t.swatches[1] }} />
                <span style={{ background: t.swatches[2] }} />
                <span style={{ background: t.swatches[3] }} />
              </div>
              <div className="tc-copy">
                <div className="tc-head">
                  <strong>{t.name}</strong>
                  <span className="badge dim">{t.mode === "light" ? "Light" : "Dark"}</span>
                </div>
                <small className="muted">{t.tagline}</small>
              </div>
            </button>
          );
        })}
      </div>
      <label className="setting-line toggle" style={{ marginTop: 14 }}>
        <div>
          <strong>Dynamic poster light</strong>
          <span className="muted">{look ? "Buttons take their colour from the film or show you were last on. Switch off to keep the theme's own." : "Sample accent highlights and soft corner glows from the active film or show. Switch off to keep the theme's signature accent locked."}</span>
        </div>
        <input
          type="checkbox"
          className="switch"
          checked={s.dynamicLight !== false}
          onChange={(e) => updateSettings({ dynamicLight: e.target.checked })}
        />
      </label>
      <label className="setting-line toggle">
        <div>
          <strong>New look (early test)</strong>
          <span className="muted">A new design for every page, with the player as it was. On this PC only.</span>
        </div>
        <input type="checkbox" className="switch" checked={look} onChange={(e) => setNewLook(e.target.checked)} />
      </label>
      <label className="setting-line toggle">
        <div>
          <strong>Trailer previews</strong>
          <span className="muted">With the new look, rest on a title and its trailer plays, without sound. They never play with reduced motion or safe graphics.</span>
        </div>
        <input
          type="checkbox"
          className="switch"
          disabled={!look}
          checked={s.previewTrailers !== false}
          onChange={(e) => updateSettings({ previewTrailers: e.target.checked })}
        />
      </label>
    </section>
  );
}
