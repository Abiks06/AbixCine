import type { Audio } from "../../lib/settings";
import { AudioToggle } from "../AudioToggle";
import { Icon } from "../Icon";
import { WindowButtons } from "../TitleBar";
import type { PlayerMedia, Sheet, SleepTimer } from "./shared";
import { SleepMinutes } from "./sleep";

/** The server on screen, as the pill in the corner shows it. */
export interface ServerPill {
  name: string;
  /** "Connecting", its answer time, and for a web player its quality. */
  meta: string;
  dot: "live" | "wait" | "busy" | "off" | "";
  ready: number;
  /** There is more than one to choose from. */
  several: boolean;
}

export function TopBar({
  title,
  subtitle,
  media,
  isEmbed,
  isFull,
  sheet,
  keysOpen,
  sleepTimer,
  server,
  hasEpisodes,
  audio,
  onAudio,
  onLeave,
  onInfo,
  onSheet,
  onNextServer,
  onKeys,
  onFullscreen,
}: {
  title: string;
  subtitle?: string;
  media?: PlayerMedia;
  isEmbed: boolean;
  isFull: boolean;
  sheet: Sheet | null;
  keysOpen: boolean;
  sleepTimer: SleepTimer;
  server: ServerPill;
  hasEpisodes: boolean;
  audio?: Audio;
  onAudio?: (a: Audio) => void;
  onLeave: () => void;
  onInfo?: () => void;
  onSheet: (s: Sheet) => void;
  onNextServer: () => void;
  onKeys: () => void;
  onFullscreen: () => void;
}) {
  const name = (
    <>
      {media?.logo ? <img className="plogo" src={media.logo} alt={title} /> : <div className="pt">{title}</div>}
      <div className="ps">{[subtitle, media?.year].filter(Boolean).join(" · ")}</div>
    </>
  );
  return (
    <header
      className="ptop"
      data-tauri-drag-region={isFull ? undefined : true}
      // A double click here is Windows' own maximize, not the picture's fullscreen.
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <button className="pbtn round" onClick={onLeave} aria-label="Back" title="Back (Esc)"><Icon name="back" size={20} /></button>
      {onInfo ? (
        <button type="button" className="ptitle ptitle-btn" onClick={onInfo} title="Title details (I)" aria-label={`Open title details for ${title}`}>{name}</button>
      ) : (
        <div className="ptitle">{name}</div>
      )}
      <div className="ptop-actions">
        {sleepTimer && (
          <button type="button" className="pbtn sleep-pill on" onClick={() => onSheet("picture")} title="Sleep timer active — click to adjust">
            <Icon name="clock" size={14} />
            <span>{sleepTimer.kind === "episode" ? "After ep" : <SleepMinutes endsAt={sleepTimer.endsAt} />}</span>
          </button>
        )}
        {isEmbed && audio && onAudio && <AudioToggle compact value={audio} onChange={onAudio} />}
        <button className={`server-pill ${sheet === "servers" ? "on" : ""}`} onClick={() => onSheet("servers")} title="Servers (S)">
          <span className={`sp-dot ${server.dot}`} />
          <span className="sp-name">{server.name}</span>
          <span className="sp-meta">{server.meta}</span>
          <span className="sp-count" title={`${server.ready} ready server${server.ready === 1 ? "" : "s"}`}>{server.ready}</span>
        </button>
        {server.several && (
          <button className="pbtn icon" onClick={onNextServer} aria-label="Try the next server" title="Not playing? Try the next server">
            <Icon name="refresh" size={17} />
          </button>
        )}
        {hasEpisodes && (
          <button className={`pbtn ${sheet === "episodes" ? "on" : ""}`} onClick={() => onSheet("episodes")} title="Episodes (E)">
            <Icon name="tv" size={17} /><span>Episodes</span>
          </button>
        )}
        {isEmbed ? (
          <>
            <button className={`pbtn icon ${sheet === "picture" ? "on" : ""}`} onClick={() => onSheet("picture")} title="Picture">
              <Icon name="spark" size={17} />
            </button>
            <button className="pbtn icon" onClick={onFullscreen} aria-label="Fullscreen" title="Fullscreen (F)"><Icon name={isFull ? "unfull" : "full"} size={18} /></button>
          </>
        ) : (
          <button className={`pbtn icon ${keysOpen ? "on" : ""}`} onClick={onKeys} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)"><Icon name="keys" size={18} /></button>
        )}
      </div>
      {!isFull && <WindowButtons />}
    </header>
  );
}
