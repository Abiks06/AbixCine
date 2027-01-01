import { useEffect } from "react";
import { RELEASES_URL, dismissUpdate, installUpdate, isDismissed, startUpdateChecks, useUpdate } from "../lib/updater";
import { openExternal } from "./TrailerModal";
import { WhatsNew } from "./WhatsNew";

/**
 * Bottom-right card when a new version is out: what it brings, then a one-click update.
 * Settings makes the same offer under About, where the card would lie over it.
 */
export function UpdateToast({ inSettings = false }: { inSettings?: boolean }) {
  const u = useUpdate();
  useEffect(() => startUpdateChecks(), []);

  if (u.status === "available" && !inSettings && !isDismissed(u.version)) {
    return (
      <div className="update-toast" role="status">
        <div className="ut-h"><i />AbixCine {u.version} is ready</div>
        <WhatsNew notes={u.notes} />
        <div className="ut-acts">
          {u.portable
            ? <button className="btn play sm" onClick={() => openExternal(RELEASES_URL)}>Download the new zip</button>
            : <button className="btn play sm" onClick={installUpdate}>Update and restart</button>}
          <button className="btn glass sm" onClick={dismissUpdate}>Later</button>
        </div>
      </div>
    );
  }
  if (u.status === "downloading" || u.status === "ready") {
    const pct = u.status === "ready" ? 100 : Math.round(u.progress * 100);
    return (
      <div className="update-toast" role="status">
        <div className="ut-h"><i />{u.status === "ready" ? "Installing" : "Downloading"} AbixCine {u.version}</div>
        <div className="ut-bar"><i style={{ width: `${pct}%` }} /></div>
        <p>{u.status === "ready" ? "AbixCine restarts in a moment." : `${pct}%`}</p>
      </div>
    );
  }
  if (u.status === "error" && u.phase === "install") {
    return (
      <div className="update-toast" role="alert">
        <div className="ut-h"><i />The update couldn't be installed</div>
        <p>{u.message ? `The reason: ${u.message}. ` : "Windows may have blocked the installer. "}You can download the setup file and run it yourself.</p>
        <div className="ut-acts">
          <button type="button" className="btn play sm" onClick={() => openExternal(RELEASES_URL)}>Download installer</button>
          <button className="btn glass sm" onClick={dismissUpdate}>Dismiss</button>
        </div>
      </div>
    );
  }
  return null;
}
