import { useEffect, useRef, useState } from "react";
import type { FromCurtain, ToCurtain } from "./curtain.worker";
import { Wordmark } from "./Logo";

/** The name can be read before the curtain opens. */
const CLOSED_MS = 280;
/** However slow the PC is, nobody waits longer than this for the app. */
const LONGEST_MS = 2500;
/** Sharp enough for something that moves, at any size of window. */
const MAX_WIDTH = 2560;

/**
 * Launch: the app is behind a closed curtain with its name on it. The curtain opens, which is the mark at
 * the size of the window, and is drawn aside. About 1.2 s, once per launch, dismissed by any key or
 * click. The page only shows the closed curtain; curtain.worker.ts opens it.
 */
export function Splash({ skip }: { skip: boolean }) {
  const [step, setStep] = useState<"closed" | "opening" | "gone">(skip ? "gone" : "closed");
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (skip || !box.current) return;
    const began = performance.now();
    let worker: Worker | undefined;
    // Not in the page's markup: a canvas can be handed over only once.
    const canvas = document.createElement("canvas");
    const stop = () => {
      clearTimeout(late);
      window.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("keydown", dismiss);
      worker?.terminate();
      canvas.remove();
    };
    // It stays in the page's tree for as long as the app is open: what it used goes now, not then.
    const dismiss = () => {
      stop();
      setStep("gone");
    };
    const late = setTimeout(dismiss, LONGEST_MS);
    window.addEventListener("pointerdown", dismiss);
    window.addEventListener("keydown", dismiss);
    try {
      const sharp = Math.min(window.devicePixelRatio || 1, MAX_WIDTH / window.innerWidth);
      canvas.width = Math.max(1, Math.round(window.innerWidth * sharp));
      canvas.height = Math.max(1, Math.round(window.innerHeight * sharp));
      const { width, height } = canvas;
      box.current.prepend(canvas);
      worker = new Worker(new URL("./curtain.worker.ts", import.meta.url), { type: "module" });
      const tell = (m: ToCurtain, give: Transferable[] = []) => worker!.postMessage(m, give);
      worker.onerror = dismiss;
      worker.onmessage = ({ data }: MessageEvent<FromCurtain>) => {
        if (data === "gone") return dismiss();
        setStep("opening");
        tell({ openIn: Math.max(0, CLOSED_MS - (performance.now() - began)) });
      };
      const drawn = canvas.transferControlToOffscreen();
      tell({ canvas: drawn, width, height }, [drawn]);
    } catch {
      dismiss();
    }
    return stop;
  }, [skip]);
  if (step === "gone") return null;
  return (
    <div className={`launch ${step}`} ref={box} aria-hidden>
      <Wordmark />
    </div>
  );
}
