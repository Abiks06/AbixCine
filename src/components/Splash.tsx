import { useEffect, useState } from "react";
import { newLook } from "../stage/look";
import { MarkGlyph, ScreenMark, Wordmark } from "./Logo";

/**
 * Launch: the projector gate. The lamp warms behind the mark, the play prism ignites, a line of
 * light draws out under the wordmark, then the gate lifts away to the app that mounted behind it.
 * ~1.1 s, once per launch, composited-only animation (base.css), dismissed by any key or click.
 */
const LAUNCH_MS = 1120;
export function Splash({ skip }: { skip: boolean }) {
  const [gone, setGone] = useState(skip);
  useEffect(() => {
    if (skip) return;
    const dismiss = () => setGone(true);
    const t = setTimeout(dismiss, LAUNCH_MS);
    window.addEventListener("pointerdown", dismiss, { once: true });
    window.addEventListener("keydown", dismiss, { once: true });
    return () => {
      clearTimeout(t);
      window.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("keydown", dismiss);
    };
  }, [skip]);
  if (gone) return null;
  return (
    <div className="launch" aria-hidden>
      {newLook() ? <ScreenMark className="launch-screen" /> : <div className="launch-stack">
        <div className="launch-mk">
          <MarkGlyph slotClass="launch-slot" />
        </div>
        <Wordmark className="launch-wm" />
        <span className="launch-gate" />
      </div>}
    </div>
  );
}
