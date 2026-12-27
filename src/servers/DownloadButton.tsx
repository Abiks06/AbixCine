import { isTauri } from "@tauri-apps/api/core";
import { Icon } from "../components/Icon";
import { isDownloadableCandidate } from "../lib/downloadRank";
import { findDownloadedEntries, findDownloadJob, pauseDownload, resumeDownload, useDownloads } from "../lib/downloads";
import type { PlaybackRequest } from "../lib/types";
import type { StreamCandidate } from "../sources/types";

/** Save this stream to this PC; while it is being saved, how far it is, and a press pauses it. */
export function DownloadButton({ req, c, name, onDownload }: { req: PlaybackRequest; c: StreamCandidate; name: string; onDownload: (c: StreamCandidate) => void }) {
  const { jobs, items } = useDownloads();
  if (!isTauri() || !isDownloadableCandidate(c)) return null;
  const job = findDownloadJob(req, c, jobs);
  const running = !!job && (job.status === "queued" || job.status === "downloading" || job.status === "remuxing");
  const paused = job?.status === "paused";
  const failed = job?.status === "failed";
  const saved = !running && !paused && findDownloadedEntries(req, items).some((it) => it.providerId === c.providerId);
  const pct = `${Math.round(job?.percent ?? 0)}%`;
  const label = running
    ? job.status === "remuxing"
      ? "Saving…"
      : `Pause download (${pct})`
    : paused
      ? `Resume download (${pct})`
      : failed
        ? `Try the download from ${name} again`
        : saved
          ? `Saved from ${name}. Download it again`
          : `Download from ${name}`;

  return (
    <button
      type="button"
      className="sv-dl"
      data-dl={running ? "running" : paused ? "paused" : saved ? "saved" : undefined}
      title={label}
      aria-label={label}
      disabled={job?.status === "remuxing"}
      onClick={() => {
        if (running) void pauseDownload(job.id);
        else if (job && (paused || failed)) void resumeDownload(job.id);
        else onDownload(c);
      }}
    >
      {running ? <span>{job.status === "remuxing" ? "…" : pct}</span> : <Icon name={paused ? "play" : saved ? "check" : "download"} size={16} />}
    </button>
  );
}
