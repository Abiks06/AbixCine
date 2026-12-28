import { newLook } from "../stage/look";

/**
 * Every setting by name, so Settings search and Ctrl+K can find one without the page being open.
 * `label` is the text shown on the page (settingsIndex.test.ts checks the two match); `words` are
 * other things people call it.
 */
export interface SettingRef {
  /** The panel's id, as in /settings#id. */
  section: string;
  label: string;
  words?: string;
  /** Only on the page in this look. */
  look?: "old" | "new";
}

export const SECTION_NAMES: Record<string, string> = {
  account: "Account",
  appearance: "Appearance",
  playback: "Playback",
  subtitles: "Subtitles",
  offline: "Downloads & offline",
  trackers: "Trackers",
  sources: "Servers & media",
  extensions: "Addons & plugins",
  catalog: "Catalog",
  diagnostics: "Diagnostics",
  about: "About",
};

const inSection = (section: string, rows: [label: string, words?: string, look?: SettingRef["look"]][]): SettingRef[] =>
  rows.map(([label, words, look]) => ({ section, label, ...(words ? { words } : {}), ...(look ? { look } : {}) }));

export const SETTINGS: readonly SettingRef[] = [
  ...inSection("account", [["Account", "sign in out login name profile avatar email sync"]]),
  ...inSection("appearance", [
    ["How much colour", "theme color palette dark light bright night mode tint afterglow full appearance", "new"],
    ["Appearance & Theme", "colour color dark light mode palette", "old"],
    ["Dynamic poster light", "glow ambient accent colour color", "old"],
    ["New look", "redesign old design classic picture preview home"],
    ["Trailer previews", "autoplay video home sound"],
  ]),
  ...inSection("playback", [
    ["Anime audio", "sub dub language japanese english"],
    ["Streaming quality", "resolution 4k 1080p 720p bandwidth data"],
    ["Autoplay next episode", "auto play binge"],
    ["Skip intros automatically", "opening outro credits auto skip"],
    ["TV mode", "bigger larger text size zoom scale controller gamepad"],
    ["Reduce motion", "animation effects accessibility"],
  ]),
  ...inSection("subtitles", [
    ["Default mode", "subtitles captions on off always"],
    ["Primary language", "subtitle captions"],
    ["Secondary (dual) language", "subtitle bilingual two second"],
    ["Hearing impaired (SDH)", "subtitle deaf closed captions cc accessibility"],
    ["Anime signs & notes", "subtitle typesetting translated"],
    ["ASS / SSA subtitles", "styled typesetting"],
    ["Auto-fetch online subtitles", "opensubtitles wyzie subdl download search"],
    ["SubDL API key", "subtitle"],
    ["Font size", "subtitle text bigger larger smaller"],
    ["Font family", "subtitle text typeface"],
    ["Text color", "subtitle colour"],
    ["Background", "subtitle box"],
    ["Background opacity", "subtitle box transparent"],
    ["Text edge", "subtitle outline shadow border"],
    ["Bottom offset", "subtitle position height move"],
    ["Line height", "subtitle spacing"],
  ]),
  ...inSection("offline", [
    ["Downloads folder", "location path move storage disk drive"],
    ["Download quality", "resolution 4k 1080p 720p"],
    ["Download format", "mp4 mkv"],
    ["If that quality isn't available", "download ask fallback lower higher"],
    ["Slow downloads while streaming", "speed bandwidth limit throttle"],
    ["Smart Offline", "automatic auto download next episodes"],
    ["Episodes ahead", "smart offline automatic download"],
    ["Delete watched episodes", "smart offline remove clean space"],
    ["Storage limit", "smart offline disk space size"],
  ]),
  ...inSection("trackers", [
    ["AniList", "tracker scrobble sync anime"],
    ["Trakt", "tracker scrobble sync"],
    ["Simkl", "tracker scrobble sync"],
  ]),
  ...inSection("sources", [
    ["Servers", "providers sources stream reliability turn off"],
    ["Media folders on this PC", "local files library add folder videos drive"],
    ["External servers", "jellyfin nas home server"],
  ]),
  ...inSection("extensions", [
    ["Stremio Addons", "add-ons manifest"],
    ["Public HTTP & subtitle addons", "stremio presets add-ons"],
    ["Allow P2P torrent streams", "torrents peer"],
    ["Debrid", "real-debrid alldebrid premiumize torbox"],
    ["JS Provider Plugins", "script extension"],
  ]),
  ...inSection("catalog", [["Personal TMDB key", "films series movies api"]]),
  ...inSection("diagnostics", [
    ["Safe graphics", "gpu flicker black screen hardware acceleration"],
    ["Playback cache", "clear storage space converted previews"],
    ["Startup log", "problem report crash error"],
  ]),
  ...inSection("about", [["About", "version check for updates"]]),
];

/** The ones on the page as it is now. */
export const settingsHere = () => SETTINGS.filter((ref) => !ref.look || ref.look === (newLook() ? "new" : "old"));

const plain = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Settings matching every word typed, best first: by name, then by other names. */
export function findSettings(q: string, max = 8): SettingRef[] {
  const needle = plain(q);
  if (needle.length < 2) return [];
  const words = needle.split(" ");
  const hits: { ref: SettingRef; rank: number }[] = [];
  for (const ref of settingsHere()) {
    const label = plain(ref.label);
    const all = `${label} ${ref.words ?? ""} ${plain(SECTION_NAMES[ref.section])}`;
    if (!words.every((w) => all.includes(w))) continue;
    hits.push({ ref, rank: label.startsWith(needle) ? 0 : label.includes(needle) ? 1 : words.every((w) => label.includes(w)) ? 2 : 3 });
  }
  return hits.sort((a, b) => a.rank - b.rank).slice(0, max).map((h) => h.ref);
}

/** The row a setting sits in on the open Settings page. */
export function settingRow(ref: SettingRef): HTMLElement | null {
  const panel = document.getElementById(ref.section);
  const want = plain(ref.label);
  const names = [...(panel?.querySelectorAll<HTMLElement>("h2, h3, strong, .field > span, .expander") ?? [])];
  // Exact first: "Background" is also how "Background opacity" starts.
  const name = names.find((el) => plain(el.textContent ?? "") === want) ?? names.find((el) => plain(el.textContent ?? "").startsWith(want));
  return name?.closest<HTMLElement>(".setting-line, .field, .source-block, .expander") ?? name ?? null;
}
