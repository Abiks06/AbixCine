import type { KeyboardEvent } from "react";
import { Icon } from "../../components/Icon";
import { updateSettings, useSettings } from "../../lib/settings";
import { resolveTheme, THEMES } from "../../lib/themes";
import { type HowMuch, setHowMuch, setNewLook, useHowMuch, useNewLook } from "../../stage/look";

const HOW: { id: HowMuch; name: string; words: string }[] = [
  { id: "tint", name: "Tint", words: "Dark, with a hint of the film" },
  { id: "glow", name: "Afterglow", words: "The light of the film fills the room" },
  { id: "full", name: "Full colour", words: "The page takes the colour of the film" },
];

/** The new look has no themes: it wears the title they were last on, and this is how much of it. */
function HowMuchColour() {
  const how = useHowMuch();
  // One stop for Tab; the arrows choose, as in any set of radio buttons.
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    const next = (HOW.findIndex((h) => h.id === how) + step + HOW.length) % HOW.length;
    setHowMuch(HOW[next].id);
    e.currentTarget.querySelectorAll("button")[next].focus();
  };
  return (
    <>
      <h2>How much colour</h2>
      <p className="muted" id="how-much">Library, Settings, Details and pop-ups take their colours from the film or show you were last on.</p>
      <div className="how" role="radiogroup" aria-label="How much colour" aria-describedby="how-much" onKeyDown={move}>
        {HOW.map((h) => (
          <button key={h.id} type="button" role="radio" aria-checked={how === h.id} tabIndex={how === h.id ? 0 : -1} onClick={() => setHowMuch(h.id)}>
            <span className={`how-app ${h.id}`} aria-hidden><i /><i /><i /></span>
            <strong>{h.name}{how === h.id && <Icon name="check" size={18} />}</strong>
            <span>{h.words}</span>
          </button>
        ))}
      </div>
    </>
  );
}

/** The old look's: a theme, and the light that follows the artwork. */
function Themes() {
  const s = useSettings();
  return (
    <>
      <h2>Appearance &amp; Theme</h2>
      <p className="muted">Choose a curated screening room palette or let dynamic ambient light calibrate accents from the artwork in focus.</p>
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
          <span className="muted">Sample accent highlights and soft corner glows from the active film or show. Switch off to keep the theme's signature accent locked.</span>
        </div>
        <input
          type="checkbox"
          className="switch"
          checked={s.dynamicLight !== false}
          onChange={(e) => updateSettings({ dynamicLight: e.target.checked })}
        />
      </label>
    </>
  );
}

export function AppearanceSettings() {
  const s = useSettings();
  const look = useNewLook();
  return (
    <section className="panel" id="appearance">
      {look ? <HowMuchColour /> : <Themes />}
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
