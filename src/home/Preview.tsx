import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { useOnlineStatus } from "../lib/online";
import { updateSettings, useSettings } from "../lib/settings";
import { useSafeGraphicsMode } from "../lib/startup";
import { toast } from "../lib/toast";
import { isYouTubeId, isYouTubeOrigin } from "../lib/trailer";
import { calm } from "../stage/calm";

/** Rest on a title this long and its trailer starts. */
const REST_MS = 4200;
/** YouTube shows its title and buttons over the first seconds: the picture covers them. */
const HIDE_MS = 3400;
const FADE_MS = 700;

export function previewUrl(id: string, origin: string) {
  const q = new URLSearchParams({
    autoplay: "1",
    mute: "1",
    controls: "0",
    disablekb: "1",
    start: "12",
    rel: "0",
    playsinline: "1",
    enablejsapi: "1",
    iv_load_policy: "3",
  });
  if (/^https?:\/\/[^/]+$/.test(origin)) q.set("origin", origin);
  return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?${q}`;
}

/** What the player reports: it runs, or it is over (ended, or it can't be shown here). */
export function previewSignal(data: unknown): "playing" | "over" | null {
  let d: { event?: unknown; info?: unknown };
  try {
    d = typeof data === "string" ? JSON.parse(data) : (data as typeof d);
  } catch {
    return null;
  }
  if (!d || typeof d !== "object") return null;
  if (d.event === "onError") return "over";
  const state = d.event === "onStateChange" ? d.info : (d.info as { playerState?: unknown } | null | undefined)?.playerState;
  return state === 1 ? "playing" : state === 0 ? "over" : null;
}

/** Whether previews may play at all here. */
function useAllowed() {
  const wanted = useSettings().previewTrailers !== false;
  const online = useOnlineStatus();
  const safe = useSafeGraphicsMode().active;
  const saving = (navigator as { connection?: { saveData?: boolean } }).connection?.saveData;
  const touch = window.matchMedia?.("(pointer: coarse)").matches;
  return wanted && online && !safe && !saving && !touch && !calm();
}

/** A dialog, a menu or the search is open over the page. */
export const somethingOpen = () => document.querySelector('[aria-modal="true"], .menu-scrim') !== null;

/**
 * Stay on a title for a moment and its trailer plays quietly where the picture was. Sound is one
 * press away, and so is ending it for good.
 */
export function Preview({ id, title }: { id?: string; title: string }) {
  const allowed = useAllowed();
  const [playing, setPlaying] = useState<string>();
  const [seen, setSeen] = useState(false);
  const [loud, setLoud] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);

  const tell = useCallback((func: string) => frame.current?.contentWindow?.postMessage(JSON.stringify({ event: "command", func, args: [] }), "*"), []);
  /** It goes quiet at once and fades; the player is taken down when nothing of it shows. */
  const fading = useRef<ReturnType<typeof setTimeout>>();
  const end = useCallback(() => {
    if (fading.current !== undefined) return; // asked again while it fades: that must not put off the end
    tell("pauseVideo");
    setSeen(false);
    fading.current = setTimeout(() => {
      fading.current = undefined;
      setPlaying(undefined);
    }, FADE_MS);
  }, [tell]);
  useEffect(() => () => {
    clearTimeout(fading.current);
    fading.current = undefined;
  }, []);

  useEffect(() => {
    end();
    if (!allowed || !isYouTubeId(id)) return;
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => (document.hidden || somethingOpen() ? arm() : setPlaying(id)), REST_MS);
    };
    const hidden = () => {
      if (document.hidden) end();
      else arm();
    };
    arm();
    document.addEventListener("visibilitychange", hidden);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [id, allowed, end]);

  useEffect(() => {
    if (!playing) return;
    let reveal: ReturnType<typeof setTimeout> | undefined;
    const heard = (e: MessageEvent) => {
      if (!isYouTubeOrigin(e.origin) || e.source !== frame.current?.contentWindow) return;
      const s = previewSignal(e.data);
      if (s === "over") end();
      else if (s === "playing") reveal ??= setTimeout(() => setSeen(true), HIDE_MS);
    };
    // The search or a dialog opened over it: the trailer stops talking over what they are doing.
    const watch = setInterval(() => somethingOpen() && end(), 500);
    window.addEventListener("message", heard);
    return () => {
      clearTimeout(reveal);
      clearInterval(watch);
      window.removeEventListener("message", heard);
    };
  }, [playing, end]);

  useEffect(() => {
    if (seen) tell(loud ? "unMute" : "mute");
  }, [seen, loud, tell]);

  return (
    <>
      <div className={`nh-film ${seen ? "on" : ""}`} aria-hidden>
        {playing && (
          <iframe
            ref={frame}
            src={previewUrl(playing, window.location.origin)}
            title={`${title}, trailer`}
            tabIndex={-1}
            allow="autoplay; encrypted-media"
            referrerPolicy="strict-origin-when-cross-origin"
            onLoad={(e) => e.currentTarget.contentWindow?.postMessage('{"event":"listening","id":1}', "*")}
          />
        )}
        <div className="nh-film-shade" />
      </div>
      {seen && (
        <div className="nh-film-acts" role="group" aria-label="Trailer">
          <button type="button" className="nh-side" onClick={() => setLoud((x) => !x)} aria-pressed={loud} aria-label="Trailer sound" title={loud ? "Turn sound off" : "Turn sound on"}>
            <Icon name={loud ? "vol" : "mute"} size={20} />
          </button>
          <button
            type="button"
            className="nh-side"
            aria-label="Turn trailers off"
            title="Turn trailers off"
            onClick={() => {
              updateSettings({ previewTrailers: false });
              toast("Trailers won't play here by themselves", { icon: "info", action: { label: "Undo", run: () => updateSettings({ previewTrailers: true }) } });
            }}
          >
            <Icon name="x" size={20} />
          </button>
        </div>
      )}
    </>
  );
}
