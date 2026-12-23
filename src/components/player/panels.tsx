import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from "react";
import { checkReachable } from "../../lib/connectivity";
import { ENHANCE_MODES, upscalerAvailable } from "../../lib/enhance";
import { fmtTime } from "../../lib/format";
import { friendlyFailure } from "../../lib/playerControls";
import { type Audio, updateSettings } from "../../lib/settings";
import { langBase } from "../../lib/subtitles";
import type { AudioFx } from "../../lib/audioFx";
import type { MediaDetail } from "../../lib/types";
import type { StreamCandidate } from "../../sources/types";
import { Icon } from "../Icon";
import { SHORTCUTS, SLEEP_PRESETS, SPEEDS, VIDEO_FITS, levelLabel, volMeter, type EpisodeNav, type PlayerMedia, type Sheet, type SleepTimer, type VideoFit } from "./shared";
import type { useEnhance } from "./useEnhance";

/**
 * The player's self-contained panels and cards, moved out of Player.tsx so that file holds the
 * playback logic and its frame. Each takes exactly the state and handlers it shows; none owns
 * playback state of its own.
 */

type Enh = ReturnType<typeof useEnhance>;
type Flash = (msg: string, meter?: { v: number; mark?: number }) => void;

/** Every server failed. Stays on screen until one of its ways out is taken. */
export function FailureCard({
  fatal,
  hasOtherServer,
  onRetry,
  onInfo,
  nextServer,
  refreshServerList,
  setSheet,
  goInfo,
}: {
  fatal: { why: string; server?: string };
  hasOtherServer: boolean;
  onRetry?: () => void;
  onInfo?: () => void;
  nextServer: () => void;
  refreshServerList: () => void;
  setSheet: (s: Sheet | null) => void;
  goInfo: () => void;
}) {
  return (
    // Every server failed. The toast this used to be faded after 2.6 s and left a black screen:
    // now the ways out stay on screen until one is taken.
    <div className="perr" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <div className="perr-card" role="alert">
        <span className="perr-ic" aria-hidden><Icon name="info" size={22} /></span>
        <strong className="perr-t">{fatal.server ? `${fatal.server} couldn't play this` : "This stream couldn't play"}</strong>
        <p className="perr-d">{friendlyFailure(fatal.why)} {hasOtherServer ? "Another server may have it." : onRetry ? "Looking again may find a server that has it." : ""}</p>
        <code className="perr-why">{fatal.why}</code>
        <div className="perr-acts">
          {hasOtherServer && (
            <button type="button" className="btn play sm" onClick={nextServer} autoFocus>
              <Icon name="refresh" size={15} /> Try next server
            </button>
          )}
          {onRetry && (
            <button type="button" className={`btn ${hasOtherServer ? "glass" : "play"} sm`} onClick={refreshServerList} autoFocus={!hasOtherServer}>
              <Icon name="search" size={15} /> Look again
            </button>
          )}
          <button type="button" className="btn glass sm" onClick={() => setSheet("servers")}>
            <Icon name="layers" size={15} /> All servers
          </button>
          {onInfo && (
            <button type="button" className="btn glass sm" onClick={goInfo}>
              <Icon name="info" size={15} /> Title details
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** The connection dropped, not the server: nothing was marked failed, and this resumes by itself. */
export function OfflineCard({
  cur,
  resumeAt,
  resumeAfterReconnect,
  flash,
  setSheet,
}: {
  cur?: StreamCandidate;
  resumeAt: MutableRefObject<number>;
  resumeAfterReconnect: () => void;
  flash: Flash;
  setSheet: (s: Sheet | null) => void;
}) {
  return (
    // The connection dropped, not the server. Nothing was marked failed; this resumes by itself.
    <div className="perr" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <div className="perr-card offline" role="status" aria-live="polite">
        <span className="perr-ic" aria-hidden><Icon name="offline" size={22} /></span>
        <strong className="perr-t">You're offline</strong>
        <p className="perr-d">
          {cur?.providerName ? `${cur.providerName} wasn't the problem, so it's still your server. ` : ""}
          Playback picks up{resumeAt.current > 5 ? ` at ${fmtTime(resumeAt.current)}` : ""} as soon as the connection is back.
        </p>
        <span className="perr-wait"><span className="perr-pulse" aria-hidden />Waiting for the network…</span>
        <div className="perr-acts">
          <button
            type="button"
            className="btn play sm"
            autoFocus
            onClick={() => {
              void checkReachable({ fresh: true }).then((ok) => {
                if (ok) resumeAfterReconnect();
                else flash("Still offline");
              });
            }}
          >
            <Icon name="refresh" size={15} /> Try now
          </button>
          <button type="button" className="btn glass sm" onClick={() => setSheet("servers")}>
            <Icon name="layers" size={15} /> All servers
          </button>
        </div>
      </div>
    </div>
  );
}

export function AudioPanel({
  audio,
  onAudio,
  changeAudio,
  audioTracks,
  selectedAudioTrack,
  chooseAudioTrack,
  isEmbed,
  muted,
  vol,
  setVolumeLevel,
  flash,
  audioFx,
  toggleAudioFx,
  cur,
}: {
  audio?: Audio;
  onAudio?: (a: Audio) => void;
  changeAudio: (a: Audio) => void;
  audioTracks: { id: number; label: string; lang: string }[];
  selectedAudioTrack: number;
  chooseAudioTrack: (id: number) => void;
  isEmbed: boolean;
  muted: boolean;
  vol: number;
  setVolumeLevel: (target: number) => number;
  flash: Flash;
  audioFx: AudioFx;
  toggleAudioFx: (k: keyof AudioFx) => void;
  cur?: StreamCandidate;
}) {
  return (
    <div className="ps-section">
      {audio && onAudio && (
        <div className="ps-block">
          <div className="ps-label">Audio</div>
          <div className="audio-cards">
            {(["sub", "dub"] as const).map((a) => (
              <button key={a} className={`audio-card ${audio === a ? "on" : ""}`} onClick={() => audio !== a && changeAudio(a)}>
                <strong>{a === "sub" ? "Japanese" : "English dub"}</strong>
                <small>{a === "sub" ? "Original voices, English subtitles" : "English voice cast"}</small>
              </button>
            ))}
          </div>
        </div>
      )}
      {audioTracks.length > 0 && (
        <div className="ps-block">
          <div className="ps-label">Audio tracks</div>
          <div className="opt-list">
            {audioTracks.map((t) => (
              <button key={t.id} className={`opt ${selectedAudioTrack === t.id ? "on" : ""}`} onClick={() => chooseAudioTrack(t.id)}>
                <span>{t.label}</span>
                <small>{langBase(t.lang) !== "und" ? langBase(t.lang).toUpperCase() : ""}</small>
              </button>
            ))}
          </div>
        </div>
      )}
      {!isEmbed && (
        <>
          <div className="ps-block">
            <div className="ps-label">Volume boost <span className="ps-sub">{muted ? "Muted" : `${Math.round(vol * 100)}%`}</span></div>
            <div className="seg3 wrap">
              {[1, 1.25, 1.5, 2].map((lvl) => (
                <button
                  key={lvl}
                  className={!muted && Math.abs(vol - lvl) < 0.03 ? "on" : ""}
                  onClick={() => {
                    const n = setVolumeLevel(lvl);
                    flash(`Volume ${Math.round(n * 100)}%${n > 1.001 ? " (Boost)" : ""}`, volMeter(n));
                  }}
                >
                  {Math.round(lvl * 100)}%
                </button>
              ))}
            </div>
          </div>
          <div className="ps-block">
            <div className="ps-label">Sound enhancement</div>
            <div className="opt-list">
              <button className={`opt ${audioFx.night ? "on" : ""}`} onClick={() => toggleAudioFx("night")} aria-pressed={audioFx.night}>
                <span>Night mode</span>
                <small>Boosts quiet voices and softens sudden loud peaks</small>
              </button>
              <button className={`opt ${audioFx.dialogue ? "on" : ""}`} onClick={() => toggleAudioFx("dialogue")} aria-pressed={audioFx.dialogue}>
                <span>Dialogue boost</span>
                <small>Lifts vocal clarity above music and background effects</small>
              </button>
            </div>
          </div>
        </>
      )}
      {(isEmbed || (!audio && audioTracks.length === 0)) && (
        <p className="ps-note">
          {isEmbed
            ? "Audio tracks and sound enhancements are controlled inside this stream's player."
            : cur?.kind === "file"
              ? "Audio is selected by the media engine for this file. If it is silent, its audio codec may not be supported."
              : "This stream provides a single audio track."}
        </p>
      )}
    </div>
  );
}

export function PicturePanel({
  isEmbed,
  vivid,
  setVivid,
  enhance,
  pickEnhance,
  profile,
  setProfile,
  strain,
  retryEnhance,
  enhancing,
  enhError,
  enhStats,
  comparing,
  setCompareAt,
  cinemaGlow,
  videoFit,
  setVideoFit,
  flash,
  sleepTimer,
  pickSleepTimer,
  episodes,
  speed,
  setSpeed,
  levels,
  level,
  chooseLevel,
}: Pick<
  Enh,
  | "vivid"
  | "setVivid"
  | "enhance"
  | "pickEnhance"
  | "profile"
  | "setProfile"
  | "strain"
  | "retryEnhance"
  | "enhancing"
  | "enhError"
  | "enhStats"
  | "comparing"
  | "setCompareAt"
> & {
  isEmbed: boolean;
  cinemaGlow: boolean;
  videoFit: VideoFit;
  setVideoFit: Dispatch<SetStateAction<VideoFit>>;
  flash: Flash;
  sleepTimer: SleepTimer;
  pickSleepTimer: (next: SleepTimer) => void;
  episodes?: EpisodeNav;
  speed: number;
  setSpeed: (n: number) => void;
  levels: { height: number; width?: number }[];
  level: number;
  chooseLevel: (i: number) => void;
}) {
  return (
    <div className="ps-section">
      <div className="ps-block">
        <div className="ps-label">{isEmbed ? "Colour" : <>Enhancement <span className="ps-sub">Anime4K</span></>}</div>
        {isEmbed ? (
          <>
            <button className={`opt big ${vivid ? "on" : ""}`} onClick={() => setVivid((x) => !x)}>
              <span>Vivid</span>
              <small>Richer colour and contrast for this server</small>
            </button>
            <p className="ps-note">Anime4K upscaling needs a stream AbixCine decodes itself: your files, Jellyfin or a direct server. This one plays inside its own sealed player.</p>
          </>
        ) : !upscalerAvailable() ? (
          <p className="ps-note">Your graphics driver doesn't expose WebGPU or WebGL2 shaders, which picture enhancement needs. Playing native video.</p>
        ) : (
          <>
            {enhancing === "error" && (
              <div className="ps-note" role="status">
                <strong>Playing native video</strong> — {enhError ?? "GPU enhancement unavailable for this stream."}{" "}
                <button type="button" className="linkish" onClick={retryEnhance}>
                  Try again
                </button>
              </div>
            )}
            {enhancing === "on" && strain && (
              <div className="ps-note" role="status">
                <strong>GPU is behind</strong> — {strain}. Your mode is kept; pick a lighter one or turn on Adapt to GPU
                if playback stutters.
              </div>
            )}
            {enhance !== "off" && (
              <button
                className={`opt ${profile === "adaptive" ? "on" : ""}`}
                aria-pressed={profile === "adaptive"}
                onClick={() => setProfile(profile === "adaptive" ? "locked" : "adaptive")}
              >
                <span>Adapt to GPU</span>
                <small>
                  {profile === "adaptive"
                    ? enhStats?.boosted
                      ? "On · GPU has room: added 2× upscaling. Eases off again if it gets busy"
                      : "On · steps the picture up when your GPU has room and down when it's busy, never past your mode"
                    : "Off · always your chosen mode, upscaled to the screen. Busy GPUs are reported, not overridden"}
                </small>
              </button>
            )}
            {enhancing === "on" && (
              <button className={`opt ${comparing ? "on" : ""}`} onClick={() => setCompareAt((x) => (x == null ? 50 : null))}>
                <span>Before / after</span>
                <small>{comparing ? "Drag the line across the picture · tap again to hide" : "Split the picture: original on the left, Anime4K on the right"}</small>
              </button>
            )}
            <div className="opt-list">
              {ENHANCE_MODES.map((m) => (
                <button key={m.id} className={`opt big ${enhance === m.id ? "on" : ""}`} onClick={() => pickEnhance(m.id)}>
                  <span>{m.name}{m.heavy && <em className="heavy">GPU heavy</em>}</span>
                  <small>
                    {enhance === m.id && enhancing === "starting"
                      ? "Compiling shaders…"
                      : enhance === m.id && enhancing === "error"
                        ? `Fallback to native video (${enhError ?? "unavailable on this stream"})`
                        : enhance === m.id && enhStats
                          ? `${enhStats.mode !== m.id ? `Eased to ${ENHANCE_MODES.find((x) => x.id === enhStats.mode)?.name} · ` : ""}${enhStats.chain} · ${enhStats.gpuMs} ms per frame${enhStats.skipped ? ` · ${enhStats.skipped} frames skipped` : ""}`
                          : m.hint}
                  </small>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      {!isEmbed && (
        <div className="ps-block">
          <div className="ps-label">Room</div>
          <button className={`opt ${cinemaGlow ? "on" : ""}`} onClick={() => updateSettings({ cinemaGlow: !cinemaGlow })} aria-pressed={cinemaGlow}>
            <span>Cinema glow</span>
            <small>The black bars around a widescreen or 4:3 picture take the colour of its edges</small>
          </button>
        </div>
      )}
      {!isEmbed && (
        <div className="ps-block">
          <div className="ps-label">Picture fit <span className="ps-sub">Z</span></div>
          <div className="seg3 wrap">
            {VIDEO_FITS.map((f) => (
              <button
                key={f.id}
                className={videoFit === f.id ? "on" : ""}
                title={f.hint}
                onClick={() => {
                  setVideoFit(f.id);
                  flash(`Picture: ${f.label}`);
                }}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
      )}
      {!isEmbed && (
        <div className="ps-block">
          <div className="ps-label">
            Sleep timer
            {sleepTimer && (
              <span className="ps-sub">
                {sleepTimer.kind === "episode"
                  ? "End of ep"
                  : `${Math.max(1, Math.ceil((sleepTimer.endsAt - Date.now()) / 60_000))}m left`}
              </span>
            )}
          </div>
          <div className="seg3 wrap">
            <button className={!sleepTimer ? "on" : ""} onClick={() => pickSleepTimer(null)}>Off</button>
            {SLEEP_PRESETS.map((mins) => {
              const activePreset =
                sleepTimer?.kind === "at" &&
                Math.abs(Math.ceil((sleepTimer.endsAt - Date.now()) / 60_000) - mins) <= 2;
              return (
                <button
                  key={mins}
                  className={activePreset ? "on" : ""}
                  onClick={() => pickSleepTimer({ kind: "at", endsAt: Date.now() + mins * 60_000 })}
                >
                  {mins}m
                </button>
              );
            })}
            {episodes && (
              <button
                className={sleepTimer?.kind === "episode" ? "on" : ""}
                onClick={() => pickSleepTimer({ kind: "episode" })}
              >
                End of ep
              </button>
            )}
          </div>
        </div>
      )}
      {!isEmbed && (
        <div className="ps-block">
          <div className="ps-label">Speed</div>
          <div className="seg3 wrap">
            {SPEEDS.map((sp) => <button key={sp} className={sp === speed ? "on" : ""} onClick={() => setSpeed(sp)}>{sp}×</button>)}
          </div>
        </div>
      )}
      {levels.length > 1 && (
        <div className="ps-block">
          <div className="ps-label">Quality</div>
          <div className="seg3 wrap">
            <button className={level === -1 ? "on" : ""} onClick={() => chooseLevel(-1)}>Auto</button>
            {levels.map((l, i) => (
              <button key={i} className={level === i ? "on" : ""} onClick={() => chooseLevel(i)}>{levelLabel(l)}</button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function CastPanel({
  media,
  castDetail,
  castLoading,
  onInfo,
  goInfo,
}: {
  media?: PlayerMedia;
  castDetail: MediaDetail | null;
  castLoading: boolean;
  onInfo?: () => void;
  goInfo: () => void;
}) {
  return (
    <div className="ps-section">
      {media?.overview && <p className="ps-note ps-cast-overview">{media.overview}</p>}
      {castLoading && !castDetail ? (
        <div className="ps-cast-list">
          {Array.from({ length: 6 }, (_, i) => <div key={i} className="ep-row skeleton" />)}
        </div>
      ) : (
        <>
          {castDetail?.crew && castDetail.crew.length > 0 && (
            <div className="ps-block">
              <div className="ps-label">Creators &amp; Crew</div>
              <div className="ps-cast-list">
                {castDetail.crew.slice(0, 6).map((c, i) => (
                  <div key={`${c.name}-${c.job}-${i}`} className="ps-cast-item">
                    <span className="ps-cast-av" style={c.photo ? { backgroundImage: `url(${c.photo})` } : undefined}>
                      {!c.photo && c.name[0]}
                    </span>
                    <div className="ps-cast-tx">
                      <strong>{c.name}</strong>
                      <small>{c.job}</small>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {castDetail?.cast && castDetail.cast.length > 0 ? (
            <div className="ps-block">
              <div className="ps-label">Cast</div>
              <div className="ps-cast-list">
                {castDetail.cast.slice(0, 14).map((c, i) => (
                  <div key={`${c.name}-${i}`} className="ps-cast-item">
                    <span className="ps-cast-av" style={c.photo ? { backgroundImage: `url(${c.photo})` } : undefined}>
                      {!c.photo && c.name[0]}
                    </span>
                    <div className="ps-cast-tx">
                      <strong>{c.name}</strong>
                      {(c.character || c.actor) && (
                        <small>{[c.character, c.actor ? `CV ${c.actor}` : null].filter(Boolean).join(" · ")}</small>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            !castLoading && <p className="ps-note">No cast details available for this title.</p>
          )}
        </>
      )}
      {onInfo && (
        <button type="button" className="btn glass sm" onClick={goInfo}>
          <Icon name="info" size={14} /> Open full title page
        </button>
      )}
    </div>
  );
}

export function ShortcutsDialog({ pkeysRef, setKeysOpen }: { pkeysRef: RefObject<HTMLDivElement>; setKeysOpen: (open: boolean) => void }) {
  return (
    <div className="pkeys-scrim" onClick={() => setKeysOpen(false)}>
      <div ref={pkeysRef} className="pkeys" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" tabIndex={-1} onClick={(e) => e.stopPropagation()}>
        {/* Focus moves into the card (it's modal), and lands back on the page when it closes. */}
        <div className="pkeys-h">Keyboard shortcuts <button className="pbtn icon" onClick={() => setKeysOpen(false)} aria-label="Close" autoFocus><Icon name="x" size={16} /></button></div>
        <dl>
          {SHORTCUTS.map(([k, what]) => (
            <div key={k}>
              {/* "C · Shift+C" -> keycaps, with the separators kept ("/" = either, "·" = and) */}
              <dt>{k.split(/\s+([/·])\s+/).map((part, i) => (i % 2 ? <i key={i}>{part}</i> : <kbd key={i}>{part}</kbd>))}</dt>
              <dd>{what}</dd>
            </div>
          ))}
        </dl>
      </div>
    </div>
  );
}
