import { AudioToggle } from "../../components/AudioToggle";
import { updateSettings, useSettings } from "../../lib/settings";

/** How films and episodes play. */
export function PlaybackSettings() {
  const s = useSettings();
  return (
    <section className="panel" id="playback">
      <h2>Playback</h2>
      <div className="setting-line">
        <div><strong>Anime audio</strong><span className="muted">Default for every show. You can still flip it per show or mid-episode.</span></div>
        <AudioToggle value={s.animeAudio} onChange={(a) => updateSettings({ animeAudio: a })} />
      </div>
      <div className="setting-line">
        <div><strong>Streaming quality</strong><span className="muted">Target resolution cap when auto-selecting live playback streams.</span></div>
        <div className="tabs">
          {[2160, 1080, 720, 480].map((q) => (
            <button key={q} className={`chip ${s.preferredQuality === q ? "on" : ""}`} onClick={() => updateSettings({ preferredQuality: q })}>{q === 2160 ? "4K" : `${q}p`}</button>
          ))}
        </div>
      </div>
      <label className="setting-line toggle">
        <div><strong>Autoplay next episode</strong></div>
        <input type="checkbox" className="switch" checked={s.autoplayNext} onChange={(e) => updateSettings({ autoplayNext: e.target.checked })} />
      </label>
      <label className="setting-line toggle">
        <div>
          <strong>Skip intros automatically</strong>
          <span className="muted">When an episode's opening is known, jump past it. A Watch intro button brings it back.</span>
        </div>
        <input type="checkbox" className="switch" checked={!!s.autoSkipIntro} onChange={(e) => updateSettings({ autoSkipIntro: e.target.checked })} />
      </label>
      <div className="setting-line">
        <div>
          <strong>TV mode</strong>
          <span className="muted">Everything larger, for a screen across the room. Works with a game controller: D-pad to move, A to select, B to go back.</span>
        </div>
        <div className="tabs">
          {(["off", "auto", "on"] as const).map((m) => (
            <button key={m} className={`chip ${(s.tvMode ?? "off") === m ? "on" : ""}`} onClick={() => updateSettings({ tvMode: m })}>
              {m === "off" ? "Off" : m === "auto" ? "With a controller" : "Always"}
            </button>
          ))}
        </div>
      </div>
      <label className="setting-line toggle">
        <div><strong>Reduce motion</strong><span className="muted">Turns off the intro, page morphs and card tilt.</span></div>
        <input type="checkbox" className="switch" checked={s.reduceMotion} onChange={(e) => updateSettings({ reduceMotion: e.target.checked })} />
      </label>
      <p className="muted kbd-help">Ctrl K or / anywhere: search and commands · Player: Space · ←/→ 5s (Shift 30s) · J/L 10s · 0–9 jump · ↑/↓ or wheel volume · M mute · &lt; &gt; speed · C subtitles (Shift + C cycle) · [ ] subtitle timing (Shift ±0.1s) · S servers · E episodes · F fullscreen · P picture-in-picture · N next · ? all shortcuts · Esc back</p>
    </section>
  );
}
