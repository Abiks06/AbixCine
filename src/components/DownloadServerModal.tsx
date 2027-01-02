import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import {
  cancelDownload,
  lacksTheSize,
  resumeDownload,
  serverTrouble,
  startsOver,
  switchDownloadToNextServer,
  useServerQuestions,
  type DownloadJob,
} from "../lib/downloads";
import { isTopModal, useModalFocusTrap } from "../lib/useModalFocusTrap";
import { Icon } from "./Icon";

const nameOf = (j: DownloadJob) =>
  j.isFilm || j.episode == null ? j.title : `${j.title} · S${String(j.season ?? 1).padStart(2, "0")}E${String(j.episode).padStart(2, "0")}`;

/** The server the viewer picked has failed: nothing comes from another one until they say so. */
export function DownloadServerModal() {
  const asking = useServerQuestions();
  const [later, setLater] = useState<ReadonlySet<string>>(() => new Set());
  const box = useRef<HTMLDivElement>(null);

  // The Downloads page asks the same on each row, so there the question is already put.
  const { pathname, search } = useLocation();
  const onPage = pathname === "/library" && new URLSearchParams(search).get("tab") === "downloads";
  useEffect(() => {
    setLater((was) => {
      // One that was tried again and failed again is a new question.
      const now = asking.filter((j) => onPage || was.has(j.id)).map((j) => j.id);
      return now.length === was.size && now.every((id) => was.has(id)) ? was : new Set(now);
    });
  }, [asking, onPage]);

  const job = onPage ? undefined : asking.find((j) => !later.has(j.id));
  const id = job?.id;
  useModalFocusTrap(!!job, box);

  useEffect(() => {
    if (!id) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !isTopModal(box.current)) return;
      e.preventDefault();
      e.stopPropagation();
      setLater((was) => new Set(was).add(id));
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [id]);

  if (!job) return null;

  const server = job.providerName;
  const again = !lacksTheSize(job);
  const putOff = () => setLater((was) => new Set(was).add(job.id));

  return (
    <div
      className="dl-modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dl-sm-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) putOff();
      }}
    >
      <div className="dl-modal dl-qmodal glass" ref={box} tabIndex={-1}>
        <div className="dl-modal-head">
          <span className="dl-modal-ic warn" aria-hidden>
            <Icon name="info" size={20} />
          </span>
          <div>
            <p className="overline">{serverTrouble(job)}</p>
            <h2 id="dl-sm-title">{nameOf(job)}</h2>
          </div>
          <button type="button" className="icon-btn" aria-label="Decide later" onClick={putOff}>
            <Icon name="x" size={16} />
          </button>
        </div>

        <p className="dl-modal-copy">
          You picked <strong>{server}</strong> for this download{again ? ", and trying it again didn't help" : ""}. Nothing comes from another server unless
          you choose it here.
          {job.percent >= 1 &&
            (startsOver(job)
              ? " Its link no longer works, so the download begins again either way."
              : ` The ${Math.round(job.percent)}% already saved is kept if you stay with ${server}. Another server begins again.`)}
        </p>

        <div className="dl-qmodal-acts">
          {again && (
            <button type="button" className="btn play sm" onClick={() => void resumeDownload(job.id)}>
              <Icon name="refresh" size={15} /> Try {server} again
            </button>
          )}
          <button type="button" className={`btn ${again ? "glass" : "play"} sm`} onClick={() => void switchDownloadToNextServer(job)}>
            Use another server
          </button>
          <button type="button" className="btn glass sm" onClick={putOff}>
            Decide later
          </button>
          <button type="button" className="chip danger" onClick={() => void cancelDownload(job.id)}>
            <Icon name="x" size={12} /> Cancel download
          </button>
        </div>
      </div>
    </div>
  );
}
