import { useCallback, useState } from "react";
import { Link } from "react-router-dom";
import { encodeKey } from "../lib/catalog";
import { clearDriveMatch, setDriveMatch, useDriveMatches } from "../lib/driveMatch";
import { openDossier, registerMedia } from "../lib/dossier";
import { fmtSize, qualityBadge, useDrive, type DriveTitle } from "../lib/library";
import { previewLight } from "../lib/light";
import { useSettings } from "../lib/settings";
import { Art } from "./Art";
import { Icon } from "./Icon";
import { SectionHead } from "./SectionHead";
import { TitlePicker } from "./TitlePicker";
import { folderLabel } from "./TitleBar";
import { say } from "../stage/look";

const ago = (t?: number) => {
  if (!t) return "";
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
};

export function DriveTile({ t, i = 0, onMatch }: { t: DriveTitle; i?: number; onMatch: (t: DriveTitle) => void }) {
  const name = t.isShow
    ? `${t.title}${t.season ? ` S${t.season}` : ""} (${t.files.length} file${t.files.length > 1 ? "s" : ""})`
    : `${t.title}${t.year ? ` (${t.year})` : ""}`;
  const meta = [t.quality ? `${t.quality}p` : null, t.hdr, fmtSize(t.size), t.dual ? "Dual audio" : t.audio].filter(Boolean).join(" · ");
  const matchedMedia = t.media;
  if (matchedMedia) registerMedia(matchedMedia);

  const body = (
    <>
      <div className="th">
        {t.media ? <Art media={t.media} size="sm" /> : <div className="th-blank"><Icon name="film" size={20} /></div>}
      </div>
      <div className="file-body">
        <div className="t">{name}</div>
        <div className="m">{meta}</div>
        <div className="file-tags">
          <span className={`q ${qualityBadge(t.quality) === "4K" ? "" : "hd"}`}>{qualityBadge(t.quality)}</span>
          <span className="badge">{say("LOCAL", "On this PC")}</span>
        </div>
      </div>
    </>
  );

  return matchedMedia ? (
    <div
      className="file-slot"
      data-media-key={matchedMedia.key}
      onMouseEnter={() => previewLight(matchedMedia)}
      onMouseLeave={() => previewLight(null)}
    >
      <Link
        to={`/title/${encodeKey(matchedMedia.key)}`}
        className="file"
        style={{ ["--i" as any]: Math.min(i, 10) }}
        state={{ seed: matchedMedia }}
        viewTransition
      >
        {body}
      </Link>
      <button
        type="button"
        className="file-pass"
        title={say("Quick screening pass", "Quick view")}
        aria-label={`Quick inspect ${matchedMedia.title}`}
        onClick={() => openDossier(matchedMedia)}
      >
        <Icon name="layers" size={13} />
      </button>
      <button type="button" className="file-pass file-fix" title="Wrong title? Choose another" aria-label={`Choose another title for ${matchedMedia.title}`} onClick={() => onMatch(t)}>
        <Icon name="search" size={13} />
      </button>
    </div>
  ) : (
    <button type="button" className="file file-ask" style={{ ["--i" as any]: Math.min(i, 10) }} onClick={() => onMatch(t)} aria-label={`Choose the title for ${t.title}`}>
      {body}
      <span className="file-ask-cta">Choose title</span>
    </button>
  );
}

/** The viewer's own folders, on the classic Home. The whole list is in Library. */
export function DriveSection({ limit }: { limit: number }) {
  const s = useSettings();
  const drive = useDrive();
  const chosen = useDriveMatches();
  const [asking, setAsking] = useState<DriveTitle | null>(null);
  const closeAsking = useCallback(() => setAsking(null), []);
  const where = s.libraryPaths.length === 1 ? folderLabel(s.libraryPaths[0]) : s.libraryPaths.length ? `${s.libraryPaths.length} folders` : "your drive";

  return (
    <section className="shelf vault-bay" id="drive">
      <SectionHead
        title="Vault:"
        accentWord={where}
        to={drive.titles.length > limit ? "/library?tab=offline" : undefined}
        right={drive.files ? <span className="shelf-note">{drive.files.toLocaleString()} FILES · {ago(drive.at)}</span> : null}
      />
      {s.libraryPaths.length === 0 ? (
        <Link to="/settings#sources" className="drive-empty" viewTransition>
          <span className="drive-empty-ic"><Icon name="folder" size={22} /></span>
          <div>
            <strong>Mount a local media vault</strong>
            <span>Point AbixCine at movies and series stored on this PC. Local files play first with zero latency.</span>
          </div>
          <Icon name="arrowR" size={16} />
        </Link>
      ) : drive.loading && !drive.titles.length ? (
        <div className="drive">{Array.from({ length: limit }, (_, i) => <div key={i} className="file skeleton" />)}</div>
      ) : drive.error || (drive.warning && !drive.titles.length) ? (
        <p className="muted">Couldn't scan: {drive.error ?? drive.warning}</p>
      ) : drive.titles.length === 0 ? (
        <p className="muted drive-note">No video files found in {where} yet. Names like “Movie (2021).mkv” or “Show S01E02.mp4” are picked up on the next scan.</p>
      ) : (
        <div className="drive">{drive.titles.slice(0, limit).map((t, i) => <DriveTile key={t.id} t={t} i={i} onMatch={setAsking} />)}</div>
      )}
      {asking && (
        <TitlePicker
          name={asking.title}
          file={asking.files[0]?.name ?? asking.title}
          path={asking.files[0]?.path}
          count={asking.files.length}
          onPick={(m) => setDriveMatch(asking.id, m)}
          reset={chosen[asking.id] && { label: "Match automatically instead", run: () => clearDriveMatch(asking.id) }}
          onClose={closeAsking}
        />
      )}
    </section>
  );
}
