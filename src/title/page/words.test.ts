import { describe, expect, it } from "vitest";
import type { EpisodeRow } from "../season";
import { aboutEpisode, getWords, nameOfEpisode, playWords, stateOfEpisode, whenWords, whyWords } from "./words";

const NOW = new Date(2026, 11, 25, 12);
const at = (day: number, hour = 20) => new Date(2026, 11, day, hour).getTime();
const row = (over: Partial<Omit<EpisodeRow, "ep">> & { ep?: Partial<EpisodeRow["ep"]> } = {}) =>
  ({ aired: true, airs: "Airs Dec 28", note: "What happens.", watched: false, current: false, ribbon: null, minutesLeft: null, part: null, seconds: 0, ...over, ep: { season: 1, number: 3, title: "Low Tide", overview: "What happens.", runtime: 48, ...over.ep } }) as unknown as EpisodeRow;

describe("the words of the new title page", () => {
  it("say what Play does without codes", () => {
    expect(["Play", "Resume", "Play E1", "Play S2 · E3", "Resume S1 · E3", "Play Specials · E2", "Play new E5", "Caught up · Rewatch latest"].map(playWords)).toEqual([
      "Play", "Resume", "Play episode 1", "Play episode 3", "Resume episode 3", "Play special 2", "Play new episode 5", "Watch the latest again",
    ]);
  });

  it("say when something is on, the nearer the plainer", () => {
    expect([at(25), at(26), at(28), at(31) + 5 * 86_400_000].map((t) => whenWords(t, false, NOW))).toEqual([expect.stringMatching(/^today at 20[:.]00$/), "tomorrow", "on Monday", expect.stringMatching(/^on .*(5.*January|January.*5)/)]);
    expect(whenWords(at(25), true, NOW)).toBe("today");
    expect(whenWords(at(25, 9), false, NOW)).toBe("today");
  });

  it("don't show a server's bare number", () => {
    expect(["TMDB 404", "TMDB 503", "The server is busy."].map(whyWords)).toEqual(["The catalog doesn't have it any more.", "The catalog isn't answering right now. Try again in a moment.", "The server is busy."]);
  });

  it("name an episode, or number it while it has no name", () => {
    expect([row(), row({ ep: { title: "Episode 3" } }), row({ ep: { title: "" } })].map(nameOfEpisode)).toEqual(["3. Low Tide", "Episode 3", "Episode 3"]);
  });

  it("say where they are in an episode", () => {
    expect([row(), row({ watched: true }), row({ minutesLeft: 12 }), row({ ribbon: "Caught up", watched: true }), row({ aired: false }), row({ aired: false, airs: "TBA" })].map(stateOfEpisode)).toEqual([
      "48 min", "Watched, 48 min", "12 min left", "You're up to date, 48 min", "Airs Dec 28", "No date yet",
    ]);
  });

  it("don't give the date of an episode that isn't out twice", () => {
    expect(aboutEpisode(row({ aired: false, note: "Dec 28, 2026", ep: { overview: "" } }))).toBe("");
    expect(aboutEpisode(row({ note: "Dec 1, 2026", ep: { overview: "" } }))).toBe("Dec 1, 2026");
  });

  it("count what a season's download will fetch", () => {
    expect([getWords({ missing: 8, whole: true }, 0), getWords({ missing: 6, whole: false }, 0), getWords({ missing: 1, whole: false }, 0), getWords({ missing: 3, whole: false }, 5)]).toEqual(["Download season", "Download 6 episodes", "Download 1 episode", "Download 3 more"]);
  });
});
