//! Download manager & auto-sorted offline media vault.
//!
//! Supports:
//! - Direct progressive HTTP downloads with `Range` pause/resume across restarts.
//! - True Rust HLS segment-by-segment downloads (concurrent segment workers, persistent state,
//!   AES-128 & fMP4 `#EXT-X-MAP`, separate audio renditions) followed by bundled `ffmpeg`
//!   stream-copy remux into `.mp4` / `.mkv`.
//! - Automatic human-friendly subfolder sorting (`Movies/`, `Series/`, `Anime/`) compatible
//!   with AbixCine's `localProvider` parser, bundled sidecar subtitles, and `.abixcine/index.json`
//!   offline metadata storage.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};
use tokio::io::AsyncWriteExt;
use tokio::sync::{Notify, Semaphore};

use crate::stream::{self, Hdrs};

mod naming;
mod release_name;
mod hls;
mod failover;
mod store;
mod folder;
mod media;
mod subtitles;
mod organize;
mod identity;
mod transfer;

use naming::*;
use release_name::*;
use hls::*;
use failover::*;
use store::*;
use folder::*;
use media::*;
use subtitles::*;
use organize::*;
use identity::*;
pub(crate) use hls::normalize_video_resolution;

const MAX_CONCURRENT_JOBS: usize = 2;
const HLS_SEGMENT_CONCURRENCY: usize = 4;
const PROGRESS_EMIT_MS: u128 = 350;
const SEGMENT_MAX_ATTEMPTS: usize = 3;
/// How long a piece of video may take to begin. Once it comes, only a standstill ends it: a 4K piece is
/// 10 to 25 MB, which a slow line shared by four of them can't deliver in any fixed time.
const SEGMENT_WAIT: Duration = if cfg!(test) { Duration::from_millis(400) } else { Duration::from_secs(45) };
const DIRECT_MAX_RECONNECTS: usize = 3;
const DIRECT_MIN_VALID_BYTES: u64 = 65_536;
/// This much new data means the connection works again: earlier drops no longer count.
const FRESH_PROGRESS_BYTES: u64 = 4 * 1024 * 1024;
/// How often one server is tried again after its connection failed while the internet works.
const SAME_SERVER_RETRIES: u32 = 2;
/// A server that ignores byte ranges sends the file from its start: how far to read past.
const MAX_IGNORED_RANGE_SKIP: u64 = 64 * 1024 * 1024;
/// Hosts the app already talks to (as in `connectivity.ts`): any answer proves the internet works.
#[cfg(not(test))]
const REACHABILITY_URLS: &[&str] = &["https://api.themoviedb.org/3/configuration", "https://graphql.anilist.co/"];
#[cfg(test)]
const REACHABILITY_URLS: &[&str] = &[];
/// The shortest pause before something is tried again; every longer one is a multiple of it.
const RETRY_UNIT: Duration = if cfg!(test) { Duration::from_millis(15) } else { Duration::from_secs(1) };
/// Running downloads that only wait for the internet to come back.
static WAITING_FOR_NETWORK: AtomicUsize = AtomicUsize::new(0);
/// The downloads folder is being moved or tidied: files are missing from their old place for a while.
static FOLDER_BUSY: AtomicBool = AtomicBool::new(false);

struct FolderBusy;

impl FolderBusy {
    /// `None` while another move or tidy-up is still going.
    fn begin() -> Option<Self> {
        (!FOLDER_BUSY.swap(true, Ordering::SeqCst)).then_some(Self)
    }
}

impl Drop for FolderBusy {
    fn drop(&mut self) {
        FOLDER_BUSY.store(false, Ordering::SeqCst);
    }
}
const STALL_WINDOW_SECS: f64 = 25.0;
const STALL_MIN_BPS: f64 = 4096.0;
const MAX_SUBTITLE_TRACKS: usize = 8;
const MAX_SUBTITLE_BYTES: usize = 8 * 1024 * 1024;
const MAX_ART_BYTES: usize = 4 * 1024 * 1024;
const EVENT_PROGRESS: &str = "abx://download-progress";

fn default_one_u32() -> u32 {
    1
}

static MANAGER: OnceLock<Arc<DownloadManager>> = OnceLock::new();
/// Stage of a job that stopped only because the app closed (or crashed): it goes on by itself at the
/// next start. A job the viewer paused never gets it, and stays paused.
pub(crate) const RESTART_PAUSE_STAGE: &str = "Paused (app restarted)";
/// Shown while the downloads folder moves. These go on afterwards, like the ones above.
const MOVE_PAUSE_STAGE: &str = "Paused for folder move";
static DL_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn download_client() -> &'static reqwest::Client {
    DL_CLIENT.get_or_init(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
        reqwest::Client::builder()
            .user_agent(stream::UA)
            .pool_max_idle_per_host(16)
            .pool_idle_timeout(Duration::from_secs(90))
            .connect_timeout(Duration::from_secs(15))
            // Keep overall request timeout unbounded so large files finish cleanly; stalled sockets fail fast.
            .read_timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 8 {
                    return attempt.error("too many redirects");
                }
                let verdict = match attempt.previous().first() {
                    Some(first) => stream::redirect_allowed(first, attempt.url()),
                    None => stream::check_target_host(attempt.url()).map_err(|_| "redirect to a blocked address"),
                };
                match verdict {
                    Ok(()) => attempt.follow(),
                    Err(why) => attempt.error(why),
                }
            }))
            .dns_resolver(Arc::new(stream::GuardedResolver))
            .build()
            .expect("download http client")
    })
}

/* ------------------------------------------------------------------ models */

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum DownloadStatus {
    Queued,
    Downloading,
    Remuxing,
    Paused,
    AwaitingQuality,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadSubtitleReq {
    pub lang: String,
    pub label: String,
    pub url: String,
    #[serde(default)]
    pub format: Option<String>,
    #[serde(default)]
    pub headers: Option<Hdrs>,
    #[serde(default)]
    pub is_forced: Option<bool>,
    #[serde(default)]
    pub is_hearing_impaired: Option<bool>,
    #[serde(default)]
    pub content: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFallbackSource {
    pub provider_id: String,
    pub provider_name: String,
    pub url: String,
    pub kind: String,
    #[serde(default)]
    pub headers: Hdrs,
    #[serde(default)]
    pub quality: Option<u32>,
    #[serde(default)]
    pub subtitles: Vec<DownloadSubtitleReq>,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadStartReq {
    pub root: String,
    pub media_key: String,
    pub canonical_key: String,
    pub title: String,
    pub media_kind: String,
    pub is_film: bool,
    #[serde(default)]
    pub year: Option<u32>,
    #[serde(default)]
    pub season: Option<u32>,
    #[serde(default)]
    pub episode: Option<u32>,
    #[serde(default)]
    pub episode_title: Option<String>,
    #[serde(default)]
    pub audio: Option<String>,
    #[serde(default)]
    pub quality: Option<u32>,
    pub provider_id: String,
    pub provider_name: String,
    pub url: String,
    pub kind: String,
    #[serde(default)]
    pub headers: Hdrs,
    #[serde(default)]
    pub preferred_quality: Option<u32>,
    #[serde(default)]
    pub preferred_format: Option<String>,
    #[serde(default)]
    pub quality_policy: Option<String>,
    #[serde(default)]
    pub subtitles: Vec<DownloadSubtitleReq>,
    #[serde(default)]
    pub preferred_sub_langs: Vec<String>,
    #[serde(default)]
    pub fallbacks: Vec<DownloadFallbackSource>,
    #[serde(default)]
    pub replace_existing: bool,
    /// The viewer chose this server themself (see `DownloadJob::picked`).
    #[serde(default)]
    pub picked: bool,
    #[serde(default)]
    pub poster_url: Option<String>,
    #[serde(default)]
    pub backdrop_url: Option<String>,
    #[serde(default)]
    pub logo_url: Option<String>,
    #[serde(default)]
    pub media_snapshot: serde_json::Value,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadJob {
    pub id: String,
    pub root: String,
    pub media_key: String,
    pub canonical_key: String,
    pub title: String,
    pub media_kind: String,
    pub is_film: bool,
    #[serde(default)]
    pub year: Option<u32>,
    #[serde(default)]
    pub season: Option<u32>,
    #[serde(default)]
    pub episode: Option<u32>,
    #[serde(default)]
    pub episode_title: Option<String>,
    #[serde(default)]
    pub audio: Option<String>,
    #[serde(default)]
    pub quality: Option<u32>,
    #[serde(default)]
    pub resolved_quality: Option<u32>,
    #[serde(default)]
    pub quality_verified: bool,
    #[serde(default)]
    pub video_codec: Option<String>,
    #[serde(default)]
    pub container: Option<String>,
    pub provider_id: String,
    pub provider_name: String,
    pub url: String,
    pub kind: String,
    #[serde(default)]
    pub headers: Hdrs,
    #[serde(default)]
    pub preferred_quality: Option<u32>,
    /// The resolution the user asked for. Never changed by fallbacks or an approved lower
    /// quality (`preferred_quality` is the current target and can be); lets the UI show
    /// "requested 1080p · got 720p".
    #[serde(default)]
    pub requested_quality: Option<u32>,
    #[serde(default)]
    pub preferred_format: Option<String>,
    #[serde(default)]
    pub quality_policy: Option<String>,
    #[serde(default)]
    pub allow_below_target: bool,
    #[serde(default)]
    pub available_quality: Option<u32>,
    #[serde(default)]
    pub subtitles: Vec<DownloadSubtitleReq>,
    #[serde(default)]
    pub preferred_sub_langs: Vec<String>,
    /// The viewer chose this server themself: it is never left for another one without asking them.
    #[serde(default)]
    pub picked: bool,
    #[serde(default)]
    pub fallbacks: Vec<DownloadFallbackSource>,
    #[serde(default)]
    pub tried_providers: Vec<String>,
    #[serde(default)]
    pub tried_urls: Vec<String>,
    #[serde(default)]
    pub failover_notes: Vec<String>,
    #[serde(default = "default_one_u32")]
    pub attempt_index: u32,
    #[serde(default = "default_one_u32")]
    pub total_sources: u32,
    #[serde(default)]
    pub poster_url: Option<String>,
    #[serde(default)]
    pub backdrop_url: Option<String>,
    #[serde(default)]
    pub logo_url: Option<String>,
    pub status: DownloadStatus,
    #[serde(default)]
    pub stage: Option<String>,
    pub bytes_downloaded: u64,
    #[serde(default)]
    pub total_bytes: Option<u64>,
    #[serde(default)]
    pub segments_done: Option<u32>,
    #[serde(default)]
    pub segments_total: Option<u32>,
    pub speed_bps: u64,
    #[serde(default)]
    pub eta_sec: Option<u64>,
    pub percent: f64,
    #[serde(default)]
    pub file_path: Option<String>,
    /// The whole video is on disk and only the finishing steps are left (converting, subtitles).
    #[serde(default)]
    pub(crate) finished: Option<FinishedFile>,
    #[serde(default)]
    pub error: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
    #[serde(default)]
    pub media_snapshot: serde_json::Value,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadJobView {
    pub id: String,
    pub root: String,
    pub media_key: String,
    pub canonical_key: String,
    pub title: String,
    pub media_kind: String,
    pub is_film: bool,
    pub year: Option<u32>,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    pub episode_title: Option<String>,
    pub audio: Option<String>,
    pub quality: Option<u32>,
    pub preferred_quality: Option<u32>,
    pub requested_quality: Option<u32>,
    pub preferred_format: Option<String>,
    pub quality_policy: Option<String>,
    pub available_quality: Option<u32>,
    pub resolved_quality: Option<u32>,
    pub quality_verified: bool,
    pub video_codec: Option<String>,
    pub container: Option<String>,
    pub provider_id: String,
    pub provider_name: String,
    pub picked: bool,
    pub url: String,
    pub kind: String,
    pub status: DownloadStatus,
    pub stage: Option<String>,
    pub bytes_downloaded: u64,
    pub total_bytes: Option<u64>,
    pub segments_done: Option<u32>,
    pub segments_total: Option<u32>,
    pub speed_bps: u64,
    pub eta_sec: Option<u64>,
    pub percent: f64,
    pub file_path: Option<String>,
    pub error: Option<String>,
    pub attempt_index: u32,
    pub total_sources: u32,
    pub fallbacks_remaining: usize,
    pub tried_providers: Vec<String>,
    pub failover_notes: Vec<String>,
    pub poster_url: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

impl From<&DownloadJob> for DownloadJobView {
    fn from(j: &DownloadJob) -> Self {
        Self {
            id: j.id.clone(),
            root: j.root.clone(),
            media_key: j.media_key.clone(),
            canonical_key: j.canonical_key.clone(),
            title: j.title.clone(),
            media_kind: j.media_kind.clone(),
            is_film: j.is_film,
            year: j.year,
            season: j.season,
            episode: j.episode,
            episode_title: j.episode_title.clone(),
            audio: j.audio.clone(),
            quality: j.quality,
            preferred_quality: j.preferred_quality,
            requested_quality: j.requested_quality.or(j.preferred_quality),
            poster_url: j.poster_url.clone(),
            preferred_format: j.preferred_format.clone(),
            quality_policy: j.quality_policy.clone(),
            available_quality: j.available_quality,
            resolved_quality: j.resolved_quality,
            quality_verified: j.quality_verified,
            video_codec: j.video_codec.clone(),
            container: j.container.clone(),
            provider_id: j.provider_id.clone(),
            provider_name: j.provider_name.clone(),
            picked: j.picked,
            url: j.url.clone(),
            kind: j.kind.clone(),
            status: j.status,
            stage: j.stage.clone(),
            bytes_downloaded: j.bytes_downloaded,
            total_bytes: j.total_bytes,
            segments_done: j.segments_done,
            segments_total: j.segments_total,
            speed_bps: j.speed_bps,
            eta_sec: j.eta_sec,
            percent: j.percent,
            file_path: j.file_path.clone(),
            error: j.error.clone(),
            attempt_index: j.attempt_index.max(1),
            total_sources: j.total_sources.max(1),
            fallbacks_remaining: j.fallbacks.len(),
            tried_providers: j.tried_providers.clone(),
            failover_notes: j.failover_notes.clone(),
            created_at: j.created_at,
            updated_at: j.updated_at,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadedEntry {
    pub id: String,
    pub media_key: String,
    pub canonical_key: String,
    pub title: String,
    pub media_kind: String,
    pub is_film: bool,
    #[serde(default)]
    pub year: Option<u32>,
    #[serde(default)]
    pub season: Option<u32>,
    #[serde(default)]
    pub episode: Option<u32>,
    #[serde(default)]
    pub episode_title: Option<String>,
    #[serde(default)]
    pub audio: Option<String>,
    #[serde(default)]
    pub quality: Option<u32>,
    #[serde(default)]
    pub quality_verified: bool,
    /// The resolution the user asked for when this file was downloaded (None for older files).
    #[serde(default)]
    pub requested_quality: Option<u32>,
    #[serde(default)]
    pub video_codec: Option<String>,
    #[serde(default)]
    pub container: Option<String>,
    #[serde(default)]
    pub web_ready: bool,
    #[serde(default)]
    pub audio_codec: Option<String>,
    #[serde(default)]
    pub audio_channels: Option<u32>,
    pub provider_id: String,
    pub provider_name: String,
    pub file_path: String,
    pub file_size: u64,
    #[serde(default)]
    pub subtitle_paths: Vec<String>,
    #[serde(default)]
    pub poster_path: Option<String>,
    #[serde(default)]
    pub backdrop_path: Option<String>,
    /// The title's own lettering. Older downloads get it from `download_fill_art`.
    #[serde(default)]
    pub logo_path: Option<String>,
    pub downloaded_at: u64,
    #[serde(default)]
    pub media_snapshot: serde_json::Value,
    /// The file isn't where it was saved: deleted or moved outside the app. The entry stays, so the
    /// viewer can find it, save it again or forget it; it never counts as something to play.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub missing: bool,
}

impl DownloadedEntry {
    /// The title's pictures saved beside the download.
    fn pictures(&self) -> impl Iterator<Item = &String> {
        [&self.poster_path, &self.backdrop_path, &self.logo_path].into_iter().flatten()
    }

    fn pictures_mut(&mut self) -> impl Iterator<Item = &mut String> {
        [&mut self.poster_path, &mut self.backdrop_path, &mut self.logo_path].into_iter().flatten()
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadSnapshot {
    pub root: Option<String>,
    /// The downloads folder itself can't be reached (its drive is unplugged). `None`: not looked at.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_missing: Option<bool>,
    pub jobs: Vec<DownloadJobView>,
    pub items: Vec<DownloadedEntry>,
    /// Something the viewer should know about how the list loaded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MigrateDownloadsResult {
    pub snapshot: DownloadSnapshot,
    pub moved_files: usize,
    pub migrated: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OrganizeVaultResult {
    pub snapshot: DownloadSnapshot,
    pub moved_files: usize,
    pub adopted_files: usize,
    pub total_items: usize,
}

/// See `DownloadJob::finished`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinishedFile {
    path: String,
    /// Subtitle tracks of the stream that are still to be saved next to it.
    #[serde(default)]
    subtitles: Vec<HlsSubtitleRendition>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct HlsWorkState {
    video_playlist_url: String,
    audio_playlist_url: Option<String>,
    video: HlsMediaPlaylist,
    audio: Option<HlsMediaPlaylist>,
    #[serde(default)]
    selected_height: Option<u32>,
    #[serde(default)]
    selected_bandwidth: Option<u64>,
    #[serde(default)]
    available_heights: Vec<u32>,
    #[serde(default)]
    preferred_quality: Option<u32>,
    #[serde(default)]
    subtitles: Vec<HlsSubtitleRendition>,
}

pub(crate) fn friendly_video_codec(raw: &str) -> Option<String> {
    let low = raw.trim().to_ascii_lowercase();
    if low.is_empty() {
        return None;
    }
    let label = if low.contains("h264") || low.contains("avc") {
        "H.264"
    } else if low.contains("hevc") || low.contains("h265") || low.contains("hev1") || low.contains("hvc1") {
        "HEVC"
    } else if low.contains("av1") || low.contains("av01") {
        "AV1"
    } else if low.contains("vp9") {
        "VP9"
    } else if low.contains("mpeg4") {
        "MPEG-4"
    } else {
        let up = raw.trim().to_ascii_uppercase();
        return if up.len() <= 12 { Some(up) } else { None };
    };
    Some(label.to_string())
}

pub(crate) fn is_invalid_video_content_type(ct: Option<&str>) -> bool {
    let Some(raw) = ct else { return false };
    let low = raw.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    low.starts_with("text/")
        || low == "application/xhtml+xml"
        || low == "application/json"
        || low == "application/xml"
        || low == "text/xml"
}

/// A server's word for what it sends means little: some call their video "text/css", or go by ".ts" and
/// call it a language file. Under such a label, only bytes that read as text are not video.
fn is_text_not_media(label: Option<&str>, body: &[u8]) -> bool {
    // A key is 16 bytes, and may well be readable.
    is_invalid_video_content_type(label)
        && body.len() != 16
        && !body[..body.len().min(512)].iter().any(|b| *b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r' | 0x0c))
}

/// A download that waits for the internet doesn't keep the PC awake.
struct WaitingForNetwork<'a>(&'a DownloadManager);

impl<'a> WaitingForNetwork<'a> {
    fn new(mgr: &'a DownloadManager) -> Self {
        WAITING_FOR_NETWORK.fetch_add(1, Ordering::SeqCst);
        mgr.update_keep_awake();
        Self(mgr)
    }
}

impl Drop for WaitingForNetwork<'_> {
    fn drop(&mut self) {
        WAITING_FOR_NETWORK.fetch_sub(1, Ordering::SeqCst);
        self.0.update_keep_awake();
    }
}

fn keep_awake_for(active: usize) {
    crate::keep_awake::set_downloads_running(active > WAITING_FOR_NETWORK.load(Ordering::SeqCst));
}

/// Jobs that were running or waiting when the app stopped.
fn mark_interrupted(jobs: &mut [DownloadJob]) {
    for j in jobs {
        if matches!(
            j.status,
            DownloadStatus::Queued | DownloadStatus::Downloading | DownloadStatus::Remuxing
        ) {
            j.status = DownloadStatus::Paused;
            j.stage = Some(RESTART_PAUSE_STAGE.into());
            j.speed_bps = 0;
            j.eta_sec = None;
        }
    }
}

fn interrupted_by_app(j: &DownloadJob) -> bool {
    j.status == DownloadStatus::Paused
        && j.stage.as_deref().is_some_and(|s| s.starts_with(RESTART_PAUSE_STAGE) || s == MOVE_PAUSE_STAGE)
}

fn upsert_index_entry(items: &mut Vec<DownloadedEntry>, entry: DownloadedEntry) {
    items.retain(|existing| {
        !(existing.canonical_key == entry.canonical_key
            && existing.season == entry.season
            && existing.episode == entry.episode
            && existing.audio == entry.audio)
            && existing.file_path != entry.file_path
    });
    items.insert(0, entry);
}

fn job_matches_scope(j: &DownloadJob, canonical_key: Option<&str>, season: Option<u32>) -> bool {
    if let Some(ck) = canonical_key {
        if j.canonical_key != ck && j.media_key != ck {
            return false;
        }
    }
    if let Some(s) = season {
        if j.is_film || j.season.unwrap_or(1) != s {
            return false;
        }
    }
    true
}

/* ----------------------------------------------------------- job scheduler */

#[derive(Clone, Default)]
struct JobSignals {
    pause: Arc<AtomicBool>,
    cancel: Arc<AtomicBool>,
    replaced: Arc<AtomicBool>,
    resume_requested: Arc<AtomicBool>,
    /// The pause came from the app closing, not from the viewer.
    app_closing: Arc<AtomicBool>,
    notify: Arc<Notify>,
}

impl JobSignals {
    fn signal_pause(&self) {
        self.resume_requested.store(false, Ordering::Relaxed);
        self.pause.store(true, Ordering::Relaxed);
        self.notify.notify_waiters();
    }

    /// Pause because the app is closing. A pause the viewer asked for first stays theirs.
    fn signal_app_closing(&self) {
        if !self.pause.load(Ordering::Relaxed) {
            self.app_closing.store(true, Ordering::Relaxed);
        }
        self.signal_pause();
    }

    fn paused_by_viewer(&self) -> bool {
        self.pause.load(Ordering::Relaxed) && !self.app_closing.load(Ordering::Relaxed)
    }

    /// The stage a job that stops on a pause signal gets.
    fn paused_stage(&self, viewer_stage: &str) -> String {
        if self.app_closing.load(Ordering::Relaxed) {
            RESTART_PAUSE_STAGE.into()
        } else {
            viewer_stage.into()
        }
    }

    fn signal_resume_pending(&self) {
        self.app_closing.store(false, Ordering::Relaxed);
        self.pause.store(false, Ordering::Relaxed);
        self.resume_requested.store(true, Ordering::Relaxed);
    }

    fn signal_cancel(&self) {
        self.resume_requested.store(false, Ordering::Relaxed);
        self.cancel.store(true, Ordering::Relaxed);
        self.notify.notify_waiters();
    }

    fn signal_replace(&self) {
        self.resume_requested.store(false, Ordering::Relaxed);
        self.replaced.store(true, Ordering::Relaxed);
        self.notify.notify_waiters();
    }
}

#[derive(Clone)]
struct PendingSourceSwitch {
    source: DownloadFallbackSource,
    extra_fallbacks: Vec<DownloadFallbackSource>,
    preferred_quality: Option<u32>,
    preferred_format: Option<String>,
    quality_policy: Option<String>,
    /// The viewer asked for this title anew: the size is now the one they picked this time.
    new_request: bool,
    /// See `DownloadJob::picked`.
    picked: bool,
}

#[derive(Default)]
struct ManagerState {
    root: Option<PathBuf>,
    jobs: Vec<DownloadJob>,
    items: Vec<DownloadedEntry>,
    queue: VecDeque<String>,
    active: HashMap<String, JobSignals>,
    pending_replace: HashMap<String, PendingSourceSwitch>,
    /// The folder is being moved: downloads wait in the queue until it is over (see `MoveHold`).
    moving: bool,
    /// The lists changed: `StateGuard` saves them once the lock is released.
    unsaved: bool,
}

/// The state behind its lock. Unlocking saves the lists when [`ManagerState::save_on_unlock`] was
/// called: the copy is taken under the lock, the disk is waited for after it, so a slow drive never
/// holds up the other downloads or the app.
#[derive(Default)]
struct StateLock(Mutex<ManagerState>);

impl StateLock {
    fn lock(&self) -> StateGuard<'_> {
        StateGuard(Some(self.0.lock().unwrap_or_else(|e| e.into_inner())))
    }
}

/// Dropping it returns only when the lists are on disk, so whatever comes after can rely on them.
/// `None` only while it is being dropped.
struct StateGuard<'a>(Option<std::sync::MutexGuard<'a, ManagerState>>);

impl std::ops::Deref for StateGuard<'_> {
    type Target = ManagerState;
    fn deref(&self) -> &ManagerState {
        self.0.as_ref().expect("held until dropped")
    }
}

impl std::ops::DerefMut for StateGuard<'_> {
    fn deref_mut(&mut self) -> &mut ManagerState {
        self.0.as_mut().expect("held until dropped")
    }
}

impl Drop for StateGuard<'_> {
    fn drop(&mut self) {
        let Some(mut g) = self.0.take() else { return };
        if !std::mem::take(&mut g.unsaved) {
            return;
        }
        let Some(root) = g.root.clone() else { return };
        let (jobs, items, order) = (g.jobs.clone(), g.items.clone(), next_store_order());
        drop(g);
        let _ = save_store_copy(&queue_path(&root), &QueueStore { jobs }, order);
        let _ = save_store_copy(&index_path(&root), &IndexStore { items }, order);
    }
}

/// Holds the queue while the folder moves, and starts it again however that ends.
struct MoveHold<'a>(&'a Arc<DownloadManager>);

impl Drop for MoveHold<'_> {
    fn drop(&mut self) {
        self.0.state.lock().moving = false;
        self.0.pump();
    }
}

impl ManagerState {
    /// Save the queue and the index as soon as the lock is released.
    fn save_on_unlock(&mut self) {
        self.unsaved = true;
    }

    fn pause_all_locked(
        &mut self,
        canonical_key: Option<&str>,
        season: Option<u32>,
    ) -> Vec<DownloadJobView> {
        let mut match_ids: HashSet<String> = HashSet::new();
        for j in &self.jobs {
            if matches!(j.status, DownloadStatus::Queued | DownloadStatus::Downloading)
                && job_matches_scope(j, canonical_key, season)
            {
                match_ids.insert(j.id.clone());
            }
        }
        for (id, sig) in &self.active {
            if match_ids.contains(id) {
                sig.signal_pause();
            }
        }
        self.queue.retain(|q| !match_ids.contains(q));
        let ts = now_ms();
        let mut views = Vec::new();
        for j in &mut self.jobs {
            if match_ids.contains(&j.id)
                && matches!(j.status, DownloadStatus::Queued | DownloadStatus::Downloading)
            {
                j.status = DownloadStatus::Paused;
                j.stage = Some("Paused".into());
                j.speed_bps = 0;
                j.eta_sec = None;
                j.updated_at = ts;
                views.push(DownloadJobView::from(&*j));
            }
        }
        self.save_on_unlock();
        views
    }

    fn resume_all_locked(
        &mut self,
        canonical_key: Option<&str>,
        season: Option<u32>,
    ) -> (Vec<DownloadJobView>, bool) {
        let ids: Vec<String> = self
            .jobs
            .iter()
            .filter(|j| {
                matches!(j.status, DownloadStatus::Paused | DownloadStatus::Failed)
                    && job_matches_scope(j, canonical_key, season)
            })
            .map(|j| j.id.clone())
            .collect();
        self.requeue_locked(ids)
    }

    /// Start again the jobs that stopped only because the app did, oldest first (`only`: just these).
    /// The check and the change happen under one lock, so asking twice starts nothing twice.
    fn resume_interrupted_locked(&mut self, only: Option<&[String]>) -> (Vec<DownloadJobView>, bool) {
        let ids: Vec<String> = self
            .jobs
            .iter()
            .rev()
            .filter(|j| interrupted_by_app(j) && only.is_none_or(|ids| ids.contains(&j.id)))
            .map(|j| j.id.clone())
            .collect();
        if ids.is_empty() {
            return (Vec::new(), false);
        }
        self.requeue_locked(ids)
    }

    fn requeue_locked(&mut self, to_queue: Vec<String>) -> (Vec<DownloadJobView>, bool) {
        let ts = now_ms();
        let mut views = Vec::new();
        for id in &to_queue {
            if let Some(j) = self.jobs.iter_mut().find(|j| &j.id == id) {
                j.status = DownloadStatus::Queued;
                j.stage = Some("Queued".into());
                j.error = None;
                j.updated_at = ts;
                views.push(DownloadJobView::from(&*j));
            }
        }
        let mut queued_any = false;
        for id in to_queue {
            if let Some(sig) = self.active.get(&id) {
                sig.signal_resume_pending();
            } else if !self.queue.iter().any(|q| q == &id) {
                self.queue.push_back(id);
                queued_any = true;
            }
        }
        self.save_on_unlock();
        (views, queued_any)
    }

    /// The app is closing or its folder is moving: stop everything, and mark what was still under way
    /// so it goes on afterwards (the app asks for that, see `scheduleInterruptedResume`).
    /// A job the viewer just paused, whose worker hasn't stopped yet, stays paused by the viewer.
    fn pause_for_exit_locked(&mut self) {
        let viewer_paused: HashSet<String> =
            self.active.iter().filter(|(_, sig)| sig.paused_by_viewer()).map(|(id, _)| id.clone()).collect();
        for sig in self.active.values() {
            sig.signal_app_closing();
        }
        self.queue.clear();
        for j in self.jobs.iter_mut().filter(|j| viewer_paused.contains(&j.id)) {
            if matches!(j.status, DownloadStatus::Downloading | DownloadStatus::Remuxing) {
                j.status = DownloadStatus::Paused;
                j.stage = Some("Paused".into());
                j.speed_bps = 0;
                j.eta_sec = None;
            }
        }
        mark_interrupted(&mut self.jobs);
        self.save_on_unlock();
    }

    /// The files are in `new_root` now: point the list there. Works on the jobs as they are, so
    /// whatever was added, resumed or cancelled during the move still counts.
    fn finish_move_locked(&mut self, old_root: &Path, new_root: &Path, items: Vec<DownloadedEntry>, already_there: Vec<DownloadJob>) {
        self.root = Some(new_root.to_path_buf());
        self.items = items;
        for j in &mut self.jobs {
            j.root = new_root.to_string_lossy().into_owned();
            let finished = j.finished.as_mut().map(|f| &mut f.path);
            for p in j.file_path.iter_mut().chain(finished) {
                *p = rewrite_root_prefix(p, old_root, new_root);
            }
        }
        for j in already_there {
            if !self.jobs.iter().any(|known| known.id == j.id) {
                self.jobs.push(j);
            }
        }
        self.save_on_unlock();
    }

    fn cancel_all_locked(
        &mut self,
        canonical_key: Option<&str>,
        season: Option<u32>,
    ) -> (Vec<DownloadJob>, Vec<DownloadJobView>) {
        let mut match_ids: HashSet<String> = HashSet::new();
        for j in &self.jobs {
            if !matches!(j.status, DownloadStatus::Completed | DownloadStatus::Cancelled)
                && job_matches_scope(j, canonical_key, season)
            {
                match_ids.insert(j.id.clone());
            }
        }
        for id in &match_ids {
            self.pending_replace.remove(id);
            if let Some(sig) = self.active.get(id) {
                sig.signal_cancel();
            }
        }
        self.queue.retain(|q| !match_ids.contains(q));

        let active_ids: HashSet<String> = self.active.keys().cloned().collect();
        let ts = now_ms();
        let mut to_clean = Vec::new();
        let mut active_views = Vec::new();
        let mut kept = Vec::with_capacity(self.jobs.len());
        for mut j in self.jobs.drain(..) {
            if !match_ids.contains(&j.id) {
                kept.push(j);
            } else if active_ids.contains(&j.id) {
                j.status = DownloadStatus::Cancelled;
                j.stage = Some("Cancelling…".into());
                j.updated_at = ts;
                active_views.push(DownloadJobView::from(&j));
                kept.push(j);
            } else {
                to_clean.push(j);
            }
        }
        self.jobs = kept;
        self.save_on_unlock();
        (to_clean, active_views)
    }
}

pub(crate) struct DownloadManager {
    state: StateLock,
    app: Mutex<Option<tauri::AppHandle>>,
}

impl DownloadManager {
    fn new() -> Self {
        Self {
            state: StateLock::default(),
            app: Mutex::new(None),
        }
    }

    fn set_app(&self, app: &tauri::AppHandle) {
        if let Ok(mut g) = self.app.lock() {
            *g = Some(app.clone());
        }
    }

    fn snapshot(&self) -> DownloadSnapshot {
        let g = self.state.lock();
        DownloadSnapshot {
            root: g.root.as_ref().map(|p| p.to_string_lossy().into_owned()),
            jobs: g.jobs.iter().map(DownloadJobView::from).collect(),
            items: g.items.clone(),
            notice: None,
            root_missing: None,
        }
    }

    /// Compares the list with the disk. Files deleted or moved outside the app are marked missing, not
    /// forgotten; with the whole folder gone (an unplugged drive) nothing about its files changes.
    fn reconcile_snapshot(&self) -> DownloadSnapshot {
        let mut snap = self.reconcile_with_disk();
        snap.root_missing = snap.root.as_deref().map(|r| !Path::new(r).is_dir());
        snap
    }

    fn reconcile_with_disk(&self) -> DownloadSnapshot {
        // Snapshot paths under lock, then run all filesystem checks & cached read_dir() scans
        // OUTSIDE the global mutex so active downloads and UI commands never stall on disk I/O.
        // (item id, file path, subtitle paths, marked missing)
        type ItemCheck = (String, String, Vec<String>, bool);
        if FOLDER_BUSY.load(Ordering::SeqCst) {
            return self.snapshot();
        }
        let (root_opt, item_checks): (Option<PathBuf>, Vec<ItemCheck>) = {
            let g = self.state.lock();
            let list = g
                .items
                .iter()
                .map(|it| (it.id.clone(), it.file_path.clone(), it.subtitle_paths.clone(), it.missing))
                .collect();
            (g.root.clone(), list)
        };

        let Some(root) = root_opt else {
            return self.snapshot();
        };
        if !root.is_dir() {
            return self.snapshot();
        }

        // Cache directory listings per parent folder so a 24-episode season folder is read_dir()'d
        // ONCE instead of 24-72 times per reconcile.
        let mut dir_cache: HashMap<PathBuf, CachedDirListing> = HashMap::new();
        // Item id -> the path that was looked at, and whether nothing is there now.
        let mut moved_on: HashMap<String, (String, bool)> = HashMap::new();
        let mut sub_updates: HashMap<String, Vec<String>> = HashMap::new();
        let mut any_changed = false;

        for (id, file_path, mut subs, was_missing) in item_checks {
            let p = Path::new(&file_path);
            if p.is_file() {
                let prev_len = subs.len();
                subs.retain(|sp| Path::new(sp).is_file());
                let discovered = discover_sidecars_for_video_cached(p, &mut dir_cache);
                let merged = merge_sidecar_paths(&mut subs, discovered);
                if subs.len() != prev_len || merged {
                    sub_updates.insert(id.clone(), subs);
                    any_changed = true;
                }
                if was_missing {
                    moved_on.insert(id, (file_path, false));
                    any_changed = true;
                }
            } else if !was_missing {
                moved_on.insert(id, (file_path, true));
                any_changed = true;
            }
        }

        if !any_changed {
            return self.snapshot();
        }

        let (discovered_subs, persist_payload, snap) = {
            let mut g = self.state.lock();
            let mut gone: HashSet<String> = HashSet::new();
            for it in g.items.iter_mut() {
                if let Some(new_subs) = sub_updates.remove(&it.id) {
                    it.subtitle_paths = new_subs;
                }
                // Moved or saved again meanwhile: what was seen isn't about this file any more.
                let Some((_, missing)) = moved_on.get(&it.id).filter(|(p, _)| *p == it.file_path) else { continue };
                it.missing = *missing;
                if *missing {
                    gone.insert(it.id.clone());
                    gone.insert(it.file_path.clone());
                }
            }
            if !gone.is_empty() {
                g.jobs.retain(|j| {
                    j.status != DownloadStatus::Completed
                        || !(gone.contains(&j.id) || j.file_path.as_ref().is_some_and(|p| gone.contains(p)))
                });
            }

            let discovered_subs: Vec<String> = g
                .items
                .iter()
                .flat_map(|it| it.subtitle_paths.iter().cloned())
                .collect();
            let persist_payload = g
                .root
                .clone()
                .map(|r| (r, g.jobs.clone(), g.items.clone(), !gone.is_empty(), next_store_order()));
            let snap = DownloadSnapshot {
                root: g.root.as_ref().map(|p| p.to_string_lossy().into_owned()),
                jobs: g.jobs.iter().map(DownloadJobView::from).collect(),
                items: g.items.clone(),
                notice: None,
                root_missing: None,
            };
            (discovered_subs, persist_payload, snap)
        };

        if let Some((r, jobs, items, write_queue, order)) = persist_payload {
            let _ = save_store_copy(&index_path(&r), &IndexStore { items }, order);
            if write_queue {
                let _ = save_store_copy(&queue_path(&r), &QueueStore { jobs }, order);
            }
        }
        if !discovered_subs.is_empty() {
            if let Some(app) = self.app.lock().ok().and_then(|g| g.clone()) {
                let scope = app.asset_protocol_scope();
                for s in &discovered_subs {
                    if Path::new(s).is_file() {
                        let _ = scope.allow_file(Path::new(s));
                    }
                }
            }
        }
        snap
    }

    fn emit_job(&self, job: &DownloadJobView) {
        let handle = self.app.lock().ok().and_then(|g| g.clone());
        if let Some(app) = handle {
            let _ = app.emit(EVENT_PROGRESS, job);
        }
    }

    fn init_root(&self, app: &tauri::AppHandle, dir: &Path) -> Result<DownloadSnapshot, String> {
        self.set_app(app);
        let canonical = crate::register_downloads_root(app, dir)?;
        // Already open (the page reloaded, or the same folder was picked again): what's in memory is
        // newer than the files, and its downloads keep running.
        let already_open = {
            let g = self.state.lock();
            g.root.as_ref() == Some(&canonical)
        };
        if already_open {
            return Ok(self.reconcile_snapshot());
        }
        let _ = std::fs::create_dir_all(meta_dir(&canonical));
        let art = art_dir(&canonical);
        let _ = std::fs::create_dir_all(&art);
        let scope = app.asset_protocol_scope();
        let _ = scope.allow_directory(&art, true);

        // Saving starts once `root` is set below, so a list that can't be read is never written over.
        let (mut q, queue_origin) = load_queue(&canonical)?;
        mark_interrupted(&mut q.jobs);

        let (mut idx, index_origin) = load_index(&canonical)?;
        for it in &mut idx.items {
            it.missing = !Path::new(&it.file_path).is_file();
        }
        let mut idx_changed = normalize_local_vault_entries(&canonical, &mut idx.items) > 0;
        let mut dir_cache: HashMap<PathBuf, CachedDirListing> = HashMap::new();
        for it in idx.items.iter_mut().filter(|it| !it.missing) {
            let prev_len = it.subtitle_paths.len();
            it.subtitle_paths.retain(|sp| Path::new(sp).is_file());
            let discovered = discover_sidecars_for_video_cached(Path::new(&it.file_path), &mut dir_cache);
            let merged = merge_sidecar_paths(&mut it.subtitle_paths, discovered);
            if it.subtitle_paths.len() != prev_len || merged {
                idx_changed = true;
            }
            let _ = scope.allow_file(Path::new(&it.file_path));
            for sp in &it.subtitle_paths {
                let _ = scope.allow_file(Path::new(sp));
            }
            for p in it.pictures().map(Path::new).filter(|p| p.is_file()) {
                let _ = scope.allow_file(p);
            }
        }
        let _ = idx_changed;

        let legacy_to_probe: Vec<(String, PathBuf)> = idx
            .items
            .iter()
            .filter(|it| !it.web_ready && !it.missing)
            .map(|it| (it.id.clone(), PathBuf::from(&it.file_path)))
            .collect();

        let mut g = self.state.lock();
        // If another root was open before, signal active tasks to pause cleanly.
        for sig in g.active.values() {
            sig.signal_pause();
        }
        g.root = Some(canonical);
        g.jobs = q.jobs;
        g.items = idx.items;
        g.queue.clear();
        g.pending_replace.clear();
        g.save_on_unlock();
        let snap = DownloadSnapshot {
            root: g.root.as_ref().map(|p| p.to_string_lossy().into_owned()),
            jobs: g.jobs.iter().map(DownloadJobView::from).collect(),
            items: g.items.clone(),
            notice: store_notice(queue_origin, index_origin),
            root_missing: None,
        };
        drop(g);

        // Lazily backfill web_ready + audio metadata for legacy pre-v1.14.2 vault items so they
        // take the instant playback fast-path without triggering watch-time ffprobe/remux.
        if !legacy_to_probe.is_empty() {
            let app_c = app.clone();
            let mgr_c = manager().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                let probed = tauri::async_runtime::spawn_blocking(move || {
                    let mut updates = Vec::new();
                    for (id, path) in legacy_to_probe {
                        if let Some(m) = probe_downloaded_media(&app_c, &path) {
                            let container = container_from_path(&path);
                            let web_ready = is_media_web_ready(
                                &container,
                                m.video_codec_raw.as_deref(),
                                m.audio_codec.as_deref(),
                                m.audio_channels,
                            );
                            updates.push((id, web_ready, m));
                        }
                        std::thread::sleep(std::time::Duration::from_millis(150));
                    }
                    updates
                })
                .await
                .unwrap_or_default();

                if probed.is_empty() {
                    return;
                }
                let index_write = {
                    let mut g = mgr_c.state.lock();
                    let mut changed = false;
                    for (id, web_ready, m) in probed {
                        if let Some(it) = g.items.iter_mut().find(|x| x.id == id) {
                            if it.audio_codec.is_none() || it.web_ready != web_ready {
                                it.web_ready = web_ready;
                                if it.audio_codec.is_none() {
                                    it.audio_codec = m.audio_codec.or(Some("unknown".into()));
                                }
                                if it.audio_channels.is_none() {
                                    it.audio_channels = m.audio_channels;
                                }
                                if it.video_codec.is_none() {
                                    it.video_codec = m.video_codec;
                                }
                                if it.quality.is_none() {
                                    it.quality = m.quality;
                                    if m.quality.is_some() {
                                        it.quality_verified = true;
                                    }
                                }
                                changed = true;
                            }
                        }
                    }
                    if changed {
                        g.root.clone().map(|r| (r, g.items.clone(), next_store_order()))
                    } else {
                        None
                    }
                };
                if let Some((root, items, order)) = index_write {
                    let _ = tauri::async_runtime::spawn_blocking(move || {
                        let _ = save_store_copy(&index_path(&root), &IndexStore { items }, order);
                    })
                    .await;
                }
            });
        }

        Ok(snap)
    }

    fn apply_source_switch_to_job(job: &mut DownloadJob, sw: PendingSourceSwitch) {
        let prev_url_low = job.url.to_ascii_lowercase();
        if !prev_url_low.is_empty() && !job.tried_urls.iter().any(|u| u.eq_ignore_ascii_case(&prev_url_low)) {
            job.tried_urls.push(prev_url_low);
        }
        let mut deduped = Vec::new();
        let mut seen = HashSet::new();
        seen.insert(sw.source.url.to_ascii_lowercase());
        for fb in sw.extra_fallbacks {
            let key = fb.url.to_ascii_lowercase();
            if seen.insert(key) {
                deduped.push(fb);
            }
        }
        job.provider_id = sw.source.provider_id;
        job.provider_name = sw.source.provider_name.clone();
        job.picked = sw.picked;
        job.url = sw.source.url;
        job.kind = sw.source.kind;
        job.headers = sw.source.headers;
        job.quality = sw.source.quality;
        job.resolved_quality = None;
        job.quality_verified = false;
        job.allow_below_target = false;
        job.available_quality = None;
        job.video_codec = None;
        job.container = None;
        let prev_subs = std::mem::take(&mut job.subtitles);
        job.subtitles = merge_subtitles_for_failover(&prev_subs, sw.source.subtitles);
        if let Some(pq) = sw.preferred_quality {
            job.preferred_quality = Some(pq);
            // Keep the original request: a switch (manual or automatic recovery) changes the
            // source, not what the user asked for.
            if sw.new_request {
                job.requested_quality = Some(pq);
            } else {
                job.requested_quality.get_or_insert(pq);
            }
        }
        if let Some(ref pf) = sw.preferred_format {
            job.preferred_format = Some(normalize_preferred_format(Some(pf)).to_string());
        }
        if let Some(ref qp) = sw.quality_policy {
            job.quality_policy = Some(normalize_quality_policy(Some(qp)).to_string());
        }
        job.fallbacks = deduped;
        job.tried_providers.clear();
        job.failover_notes.clear();
        job.attempt_index = 1;
        job.total_sources = 1 + job.fallbacks.len() as u32;
        job.bytes_downloaded = 0;
        job.total_bytes = None;
        job.segments_done = None;
        job.segments_total = None;
        job.speed_bps = 0;
        job.eta_sec = None;
        job.percent = 0.0;
        job.file_path = None;
        job.finished = None;
        job.error = None;
        job.status = DownloadStatus::Queued;
        job.stage = Some(format!("Switched to {} · Queued", job.provider_name));
    }

    fn enqueue(self: &Arc<Self>, app: &tauri::AppHandle, req: DownloadStartReq) -> Result<DownloadJobView, String> {
        self.set_app(app);
        stream::validate_http_url(&req.url)?;

        let root_path = PathBuf::from(&req.root);
        let canonical_root = crate::register_downloads_root(app, &root_path)?;

        let mut g = self.state.lock();
        if g.root.as_ref() != Some(&canonical_root) {
            drop(g);
            self.init_root(app, &canonical_root)?;
            g = self.state.lock();
        }

        if let Some(pos) = g.jobs.iter().position(|j| {
            j.canonical_key == req.canonical_key
                && j.season == req.season
                && j.episode == req.episode
                && j.audio == req.audio
                && matches!(
                    j.status,
                    DownloadStatus::Queued
                        | DownloadStatus::Downloading
                        | DownloadStatus::Remuxing
                        | DownloadStatus::Paused
                        | DownloadStatus::AwaitingQuality
                        | DownloadStatus::Failed
                )
        }) {
            let existing = &g.jobs[pos];
            let existing_id = existing.id.clone();
            if existing.status == DownloadStatus::Remuxing {
                return Ok(DownloadJobView::from(existing));
            }
            if req.replace_existing {
                drop(g);
                let src = DownloadFallbackSource {
                    provider_id: req.provider_id.clone(),
                    provider_name: req.provider_name.clone(),
                    url: req.url.clone(),
                    kind: req.kind.clone(),
                    headers: req.headers.clone(),
                    quality: req.quality,
                    subtitles: req.subtitles.clone(),
                };
                if let Some(view) = self.switch_source(
                    app,
                    &existing_id,
                    src,
                    req.fallbacks.clone(),
                    req.preferred_quality,
                    req.preferred_format.clone(),
                    req.quality_policy.clone(),
                    true,
                    req.picked,
                )? {
                    return Ok(view);
                }
                g = self.state.lock();
            } else if matches!(existing.status, DownloadStatus::Queued | DownloadStatus::Downloading) {
                return Ok(DownloadJobView::from(existing));
            }
        }

        let id = format!(
            "dl_{}_{:x}",
            now_ms(),
            stable_id_hash(&[
                req.canonical_key.as_bytes(),
                req.url.as_bytes(),
                &req.season.unwrap_or(0).to_le_bytes(),
                &req.episode.unwrap_or(0).to_le_bytes(),
            ])
        );
        let now = now_ms();
        let mut seen = HashSet::new();
        seen.insert(req.url.to_ascii_lowercase());
        let mut fallbacks = Vec::new();
        for fb in req.fallbacks {
            if stream::validate_http_url(&fb.url).is_err() {
                continue;
            }
            if seen.insert(fb.url.to_ascii_lowercase()) {
                fallbacks.push(fb);
            }
        }
        let total_sources = 1 + fallbacks.len() as u32;
        let job = DownloadJob {
            id: id.clone(),
            root: canonical_root.to_string_lossy().into_owned(),
            media_key: req.media_key,
            canonical_key: req.canonical_key,
            title: req.title,
            media_kind: req.media_kind,
            is_film: req.is_film,
            year: req.year,
            season: req.season,
            episode: req.episode,
            episode_title: req.episode_title,
            audio: req.audio,
            quality: req.quality,
            resolved_quality: None,
            quality_verified: false,
            requested_quality: req.preferred_quality,
            video_codec: None,
            container: None,
            provider_id: req.provider_id,
            provider_name: req.provider_name,
            url: req.url,
            kind: req.kind,
            headers: req.headers,
            preferred_quality: req.preferred_quality,
            preferred_format: Some(normalize_preferred_format(req.preferred_format.as_deref()).to_string()),
            quality_policy: Some(normalize_quality_policy(req.quality_policy.as_deref()).to_string()),
            allow_below_target: false,
            available_quality: None,
            subtitles: req.subtitles,
            preferred_sub_langs: req.preferred_sub_langs,
            picked: req.picked,
            fallbacks,
            tried_providers: Vec::new(),
            tried_urls: Vec::new(),
            failover_notes: Vec::new(),
            attempt_index: 1,
            total_sources,
            poster_url: req.poster_url,
            backdrop_url: req.backdrop_url,
            logo_url: req.logo_url,
            status: DownloadStatus::Queued,
            stage: Some("Queued".into()),
            bytes_downloaded: 0,
            total_bytes: None,
            segments_done: None,
            segments_total: None,
            speed_bps: 0,
            eta_sec: None,
            percent: 0.0,
            file_path: None,
            finished: None,
            error: None,
            created_at: now,
            updated_at: now,
            media_snapshot: req.media_snapshot,
        };
        let view = DownloadJobView::from(&job);
        g.jobs.insert(0, job);
        g.queue.push_back(id);
        g.save_on_unlock();
        drop(g);

        self.emit_job(&view);
        self.pump();
        Ok(view)
    }

    /// Save this download as `format` instead. Nothing fetched so far is lost: the file is only made,
    /// or converted, at the end. Too late once that has begun.
    fn set_format(&self, id: &str, format: &str) -> Option<DownloadJobView> {
        let format = normalize_preferred_format(Some(format));
        let open = |j: &DownloadJob| !matches!(j.status, DownloadStatus::Remuxing | DownloadStatus::Completed);
        self.update_job(id, true, |j| {
            if open(j) {
                j.preferred_format = Some(format.to_string());
            }
        });
        self.state.lock().jobs.iter().find(|j| j.id == id).map(DownloadJobView::from)
    }

    /// The format picked for `job`, which may have changed since it began.
    fn wanted_format(&self, job: &DownloadJob) -> &'static str {
        let now = self.state.lock().jobs.iter().find(|j| j.id == job.id).and_then(|j| j.preferred_format.clone());
        normalize_preferred_format(now.as_deref().or(job.preferred_format.as_deref()))
    }

    // Takes the replacement source as the frontend resolved it, field by field.
    #[allow(clippy::too_many_arguments)]
    fn switch_source(
        self: &Arc<Self>,
        app: &tauri::AppHandle,
        id: &str,
        source: DownloadFallbackSource,
        extra_fallbacks: Vec<DownloadFallbackSource>,
        preferred_quality: Option<u32>,
        preferred_format: Option<String>,
        quality_policy: Option<String>,
        new_request: bool,
        picked: bool,
    ) -> Result<Option<DownloadJobView>, String> {
        self.set_app(app);
        stream::validate_http_url(&source.url)?;
        let valid_fallbacks: Vec<DownloadFallbackSource> = extra_fallbacks
            .into_iter()
            .filter(|fb| stream::validate_http_url(&fb.url).is_ok())
            .collect();
        let sw = PendingSourceSwitch {
            source,
            extra_fallbacks: valid_fallbacks,
            preferred_quality,
            preferred_format,
            quality_policy,
            new_request,
            picked,
        };

        let mut cleanup_target: Option<DownloadJob> = None;
        let (view, should_pump) = {
            let mut g = self.state.lock();
            let Some(pos) = g.jobs.iter().position(|j| j.id == id) else {
                return Ok(None);
            };
            if g.jobs[pos].status == DownloadStatus::Remuxing || g.jobs[pos].status == DownloadStatus::Completed {
                return Ok(Some(DownloadJobView::from(&g.jobs[pos])));
            }
            if let Some(sig) = g.active.get(id).cloned() {
                let next_name = sw.source.provider_name.clone();
                g.pending_replace.insert(id.to_string(), sw);
                g.jobs[pos].stage = Some(format!("Switching to {next_name}…"));
                g.jobs[pos].speed_bps = 0;
                g.jobs[pos].eta_sec = None;
                g.jobs[pos].updated_at = now_ms();
                let view = DownloadJobView::from(&g.jobs[pos]);
                sig.signal_replace();
                g.save_on_unlock();
                (Some(view), false)
            } else {
                cleanup_target = Some(g.jobs[pos].clone());
                Self::apply_source_switch_to_job(&mut g.jobs[pos], sw);
                g.jobs[pos].updated_at = now_ms();
                let view = DownloadJobView::from(&g.jobs[pos]);
                if !g.queue.iter().any(|q| q == id) {
                    g.queue.push_back(id.to_string());
                }
                g.save_on_unlock();
                (Some(view), true)
            }
        };

        if let Some(ref old_job) = cleanup_target {
            cleanup_job_artifacts(old_job);
        }
        if let Some(ref v) = view {
            self.emit_job(v);
        }
        if should_pump {
            self.pump();
        }
        Ok(view)
    }

    fn pause(&self, id: &str) -> Result<Option<DownloadJobView>, String> {
        let view = {
            let mut g = self.state.lock();
            if let Some(sig) = g.active.get(id) {
                sig.signal_pause();
            }
            g.queue.retain(|q| q != id);
            let mut out = None;
            if let Some(j) = g.jobs.iter_mut().find(|j| j.id == id) {
                if matches!(j.status, DownloadStatus::Queued | DownloadStatus::Downloading) {
                    j.status = DownloadStatus::Paused;
                    j.stage = Some("Paused".into());
                    j.speed_bps = 0;
                    j.eta_sec = None;
                    j.updated_at = now_ms();
                }
                out = Some(DownloadJobView::from(&*j));
            }
            g.save_on_unlock();
            out
        };
        if let Some(ref v) = view {
            self.emit_job(v);
        }
        Ok(view)
    }

    fn resume(self: &Arc<Self>, app: &tauri::AppHandle, id: &str) -> Result<Option<DownloadJobView>, String> {
        self.set_app(app);
        let (view, should_pump) = {
            let mut g = self.state.lock();
            let mut out = None;
            let mut requeue = false;
            if let Some(j) = g.jobs.iter_mut().find(|j| j.id == id) {
                if matches!(j.status, DownloadStatus::Paused | DownloadStatus::Failed) {
                    j.status = DownloadStatus::Queued;
                    j.stage = Some("Queued".into());
                    j.error = None;
                    j.updated_at = now_ms();
                    requeue = true;
                }
                out = Some(DownloadJobView::from(&*j));
            }
            if requeue {
                if let Some(sig) = g.active.get(id) {
                    sig.signal_resume_pending();
                } else if !g.queue.iter().any(|q| q == id) {
                    g.queue.push_back(id.to_string());
                }
            }
            g.save_on_unlock();
            (out, requeue)
        };
        if let Some(ref v) = view {
            self.emit_job(v);
            if should_pump {
                self.pump();
            }
        }
        Ok(view)
    }

    fn cancel(&self, id: &str) -> Result<(), String> {
        let mut cleanup_target: Option<DownloadJob> = None;
        let view = {
            let mut g = self.state.lock();
            g.pending_replace.remove(id);
            if let Some(sig) = g.active.get(id) {
                sig.signal_cancel();
            }
            g.queue.retain(|q| q != id);
            let mut out = None;
            if let Some(pos) = g.jobs.iter().position(|j| j.id == id) {
                let is_active = g.active.contains_key(id);
                if is_active {
                    let j = &mut g.jobs[pos];
                    j.status = DownloadStatus::Cancelled;
                    j.stage = Some("Cancelling…".into());
                    j.updated_at = now_ms();
                    out = Some(DownloadJobView::from(&*j));
                } else {
                    cleanup_target = Some(g.jobs.remove(pos));
                }
            }
            g.save_on_unlock();
            out
        };
        if let Some(ref job) = cleanup_target {
            cleanup_job_artifacts(job);
        }
        if let Some(ref v) = view {
            self.emit_job(v);
        }
        Ok(())
    }

    /// Forget the jobs that failed (`only`: just these).
    fn clear_failed(&self, only: Option<&[String]>) -> DownloadSnapshot {
        let mut to_clean = Vec::new();
        {
            let mut g = self.state.lock();
            let active_ids: HashSet<String> = g.active.keys().cloned().collect();
            let mut kept = Vec::with_capacity(g.jobs.len());
            for j in g.jobs.drain(..) {
                if j.status == DownloadStatus::Failed && !active_ids.contains(&j.id) && only.is_none_or(|ids| ids.contains(&j.id)) {
                    to_clean.push(j);
                } else {
                    kept.push(j);
                }
            }
            g.jobs = kept;
            g.save_on_unlock();
        }
        for job in &to_clean {
            cleanup_job_artifacts(job);
        }
        self.snapshot()
    }

    fn pause_all(&self, canonical_key: Option<&str>, season: Option<u32>) -> DownloadSnapshot {
        let updated_views = {
            let mut g = self.state.lock();
            g.pause_all_locked(canonical_key, season)
        };
        for v in &updated_views {
            self.emit_job(v);
        }
        self.snapshot()
    }

    fn resume_all(
        self: &Arc<Self>,
        app: &tauri::AppHandle,
        canonical_key: Option<&str>,
        season: Option<u32>,
    ) -> DownloadSnapshot {
        self.set_app(app);
        let (updated_views, should_pump) = {
            let mut g = self.state.lock();
            g.resume_all_locked(canonical_key, season)
        };
        for v in &updated_views {
            self.emit_job(v);
        }
        if should_pump {
            self.pump();
        }
        self.snapshot()
    }

    fn resume_interrupted(self: &Arc<Self>, app: &tauri::AppHandle, only: Option<&[String]>) -> DownloadSnapshot {
        self.set_app(app);
        let (updated_views, should_pump) = {
            let mut g = self.state.lock();
            g.resume_interrupted_locked(only)
        };
        for v in &updated_views {
            self.emit_job(v);
        }
        if should_pump {
            self.pump();
        }
        self.snapshot()
    }

    fn resolve_quality(
        self: &Arc<Self>,
        app: &tauri::AppHandle,
        ids: Vec<String>,
        action: &str,
        new_preferred_quality: Option<u32>,
    ) -> DownloadSnapshot {
        self.set_app(app);
        let id_set: HashSet<String> = ids.into_iter().collect();
        if id_set.is_empty() {
            return self.snapshot();
        }
        let ts = now_ms();
        let act = action.trim().to_ascii_lowercase();
        let (views, to_clean, should_pump) = {
            let mut g = self.state.lock();
            let mut views = Vec::new();
            let mut to_clean = Vec::new();
            let mut pump_needed = false;

            if act == "cancel" {
                for id in &id_set {
                    g.pending_replace.remove(id);
                    if let Some(sig) = g.active.get(id) {
                        sig.signal_cancel();
                    }
                }
                g.queue.retain(|q| !id_set.contains(q));
                let active_ids: HashSet<String> = g.active.keys().cloned().collect();
                let mut kept = Vec::with_capacity(g.jobs.len());
                for mut j in g.jobs.drain(..) {
                    if !id_set.contains(&j.id) {
                        kept.push(j);
                    } else if active_ids.contains(&j.id) {
                        j.status = DownloadStatus::Cancelled;
                        j.stage = Some("Cancelling…".into());
                        j.updated_at = ts;
                        views.push(DownloadJobView::from(&j));
                        kept.push(j);
                    } else {
                        let mut cancelled_view = DownloadJobView::from(&j);
                        cancelled_view.status = DownloadStatus::Cancelled;
                        views.push(cancelled_view);
                        to_clean.push(j);
                    }
                }
                g.jobs = kept;
            } else {
                let mut requeue = Vec::new();
                for j in &mut g.jobs {
                    if id_set.contains(&j.id) && j.status == DownloadStatus::AwaitingQuality {
                        j.allow_below_target = true;
                        if let Some(new_q) = new_preferred_quality.filter(|&q| q > 0) {
                            j.preferred_quality = Some(new_q);
                        } else if let Some(avail) = j.available_quality.filter(|&q| q > 0) {
                            j.preferred_quality = Some(avail);
                        }
                        j.status = DownloadStatus::Queued;
                        j.stage = Some("Queued (approved)…".into());
                        j.error = None;
                        j.updated_at = ts;
                        views.push(DownloadJobView::from(&*j));
                        requeue.push(j.id.clone());
                    }
                }
                // One answer covers the season: episodes of the same season that are still waiting
                // their turn take the accepted quality now, instead of each stopping to ask again
                // (and a season ending up half 4K, half 1080p).
                if let Some(new_q) = new_preferred_quality.filter(|&q| q > 0) {
                    let seasons: HashSet<(String, Option<u32>)> = g
                        .jobs
                        .iter()
                        .filter(|j| id_set.contains(&j.id))
                        .map(|j| (j.canonical_key.clone(), j.season))
                        .collect();
                    let active_ids: HashSet<String> = g.active.keys().cloned().collect();
                    for j in &mut g.jobs {
                        if id_set.contains(&j.id)
                            || active_ids.contains(&j.id)
                            || !seasons.contains(&(j.canonical_key.clone(), j.season))
                        {
                            continue;
                        }
                        // Siblings that already stopped to ask the same question get the same answer.
                        if j.status == DownloadStatus::AwaitingQuality {
                            j.preferred_quality = Some(new_q);
                            j.allow_below_target = true;
                            j.status = DownloadStatus::Queued;
                            j.stage = Some("Queued (approved)…".into());
                            j.error = None;
                            j.updated_at = ts;
                            views.push(DownloadJobView::from(&*j));
                            requeue.push(j.id.clone());
                        } else if matches!(j.status, DownloadStatus::Queued | DownloadStatus::Paused)
                            && j.preferred_quality != Some(new_q)
                        {
                            j.preferred_quality = Some(new_q);
                            j.allow_below_target = true;
                            j.updated_at = ts;
                            views.push(DownloadJobView::from(&*j));
                        }
                    }
                }
                for id in requeue {
                    if !g.queue.iter().any(|q| q == &id) && !g.active.contains_key(&id) {
                        g.queue.push_back(id);
                        pump_needed = true;
                    }
                }
            }

            g.save_on_unlock();
            (views, to_clean, pump_needed)
        };

        for job in &to_clean {
            cleanup_job_artifacts(job);
        }
        for v in &views {
            self.emit_job(v);
        }
        if should_pump {
            self.pump();
        }
        self.snapshot()
    }

    fn cancel_all(&self, canonical_key: Option<&str>, season: Option<u32>) -> DownloadSnapshot {
        let (to_clean, active_views) = {
            let mut g = self.state.lock();
            g.cancel_all_locked(canonical_key, season)
        };
        for job in &to_clean {
            cleanup_job_artifacts(job);
        }
        for v in &active_views {
            self.emit_job(v);
        }
        self.snapshot()
    }

    /// After a move that failed and couldn't be undone completely: list the files where they are now.
    fn follow_stranded_files(&self, old_root: &Path, new_root: &Path) {
        let mut g = self.state.lock();
        let follow = |p: &mut String| {
            if !Path::new(p.as_str()).exists() {
                let now = rewrite_root_prefix(p, old_root, new_root);
                if Path::new(&now).exists() {
                    *p = now;
                }
            }
        };
        for it in &mut g.items {
            follow(&mut it.file_path);
            it.subtitle_paths.iter_mut().for_each(follow);
            it.pictures_mut().for_each(follow);
        }
        g.save_on_unlock();
    }

    fn migrate_root(self: &Arc<Self>, app: &tauri::AppHandle, new_dir: &Path, move_files: bool) -> Result<MigrateDownloadsResult, String> {
        self.set_app(app);
        let Some(_busy) = FolderBusy::begin() else {
            return Err("The downloads folder is still being moved or tidied. Try again in a moment.".into());
        };
        if !move_files {
            let snapshot = self.init_root(app, new_dir)?;
            return Ok(MigrateDownloadsResult {
                snapshot,
                moved_files: 0,
                migrated: false,
            });
        }

        let new_canon = crate::register_downloads_root(app, new_dir)?;
        let old_root_opt = {
            let g = self.state.lock();
            g.root.clone()
        };
        let Some(old_root) = old_root_opt else {
            let snapshot = self.init_root(app, &new_canon)?;
            return Ok(MigrateDownloadsResult {
                snapshot,
                moved_files: 0,
                migrated: false,
            });
        };

        if !validate_migration_target(&old_root, &new_canon)? {
            return Ok(MigrateDownloadsResult {
                snapshot: self.snapshot(),
                moved_files: 0,
                migrated: false,
            });
        }

        // Before anything is paused or moved: a list there that can't be read stops the move.
        let (mut existing_q, queue_origin) = load_queue(&new_canon)?;
        let (existing_idx, index_origin) = load_index(&new_canon)?;

        {
            let mut g = self.state.lock();
            g.moving = true;
            g.pause_for_exit_locked();
        }
        let _hold = MoveHold(self);

        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            let active_empty = {
                let g = self.state.lock();
                g.active.is_empty()
            };
            if active_empty {
                break;
            }
            if Instant::now() >= deadline {
                return Err(
                    "Active downloads are still finishing or remuxing. Pause or stop active transfers first, then try moving again."
                        .into(),
                );
            }
            std::thread::sleep(Duration::from_millis(50));
        }

        let (mut old_items, waiting) = {
            let mut g = self.state.lock();
            let mut waiting = Vec::new();
            for j in g.jobs.iter_mut().filter(|j| interrupted_by_app(j)) {
                j.stage = Some(MOVE_PAUSE_STAGE.into());
                waiting.push(DownloadJobView::from(&*j));
            }
            (g.items.clone(), waiting)
        };
        for v in &waiting {
            self.emit_job(v);
        }

        let _ = std::fs::create_dir_all(meta_dir(&new_canon));
        let new_art = art_dir(&new_canon);
        let _ = std::fs::create_dir_all(&new_art);
        let scope = app.asset_protocol_scope();
        let _ = scope.allow_directory(&new_art, true);

        let mut moved_files = 0usize;
        let mut moved_paths = Vec::new();
        let sources = ["Movies", "Series", "Anime"]
            .map(|sub| (old_root.join(sub), new_canon.join(sub)))
            .into_iter()
            .chain([(art_dir(&old_root), new_art.clone())]);
        for (from, to) in sources {
            match move_path_recursive(&from, &to, &mut moved_paths) {
                Ok(n) => moved_files += n,
                Err(e) => {
                    undo_moves(&moved_paths);
                    self.follow_stranded_files(&old_root, &new_canon);
                    return Err(format!("The folder couldn't be moved, so your downloads stay where they were. {}", shown_error(e)));
                }
            }
        }

        for it in &mut old_items {
            it.file_path = rewrite_root_prefix(&it.file_path, &old_root, &new_canon);
            for sp in &mut it.subtitle_paths {
                *sp = rewrite_root_prefix(sp, &old_root, &new_canon);
            }
            for p in it.pictures_mut() {
                *p = rewrite_root_prefix(p, &old_root, &new_canon);
            }
        }
        let new_canon_str = new_canon.to_string_lossy().into_owned();

        let mut merged_items = existing_idx.items;
        for it in old_items.into_iter().rev() {
            if it.missing || Path::new(&it.file_path).is_file() {
                upsert_index_entry(&mut merged_items, it);
            }
        }
        for it in &mut merged_items {
            it.missing = !Path::new(&it.file_path).is_file();
        }
        for it in merged_items.iter_mut().filter(|it| !it.missing) {
            let discovered = discover_sidecars_for_video(Path::new(&it.file_path));
            merge_sidecar_paths(&mut it.subtitle_paths, discovered);
            let _ = scope.allow_file(Path::new(&it.file_path));
            for sp in &it.subtitle_paths {
                if Path::new(sp).is_file() {
                    let _ = scope.allow_file(Path::new(sp));
                }
            }
            for p in it.pictures().map(Path::new).filter(|p| p.is_file()) {
                let _ = scope.allow_file(p);
            }
        }

        mark_interrupted(&mut existing_q.jobs);
        let snap = {
            let mut g = self.state.lock();
            g.finish_move_locked(&old_root, &new_canon, merged_items, existing_q.jobs);
            DownloadSnapshot {
                root: Some(new_canon_str),
                jobs: g.jobs.iter().map(DownloadJobView::from).collect(),
                items: g.items.clone(),
                notice: store_notice(queue_origin, index_origin),
                root_missing: None,
            }
        };

        for store in [index_path(&old_root), queue_path(&old_root)] {
            remove_store(&store);
        }
        let _ = std::fs::remove_dir(meta_dir(&old_root));

        Ok(MigrateDownloadsResult {
            snapshot: snap,
            moved_files,
            migrated: true,
        })
    }

    /// Removes a download (and, with `delete_file`, its file). The file goes first: when it can't
    /// be deleted (open in a player, say), the entry stays and the error comes back, so the index
    /// never forgets a file that is still on disk.
    fn remove_entry(&self, id: &str, delete_file: bool) -> Result<DownloadSnapshot, String> {
        remove_entry_in(&self.state, id, delete_file)?;
        Ok(self.snapshot())
    }

    fn pump(self: &Arc<Self>) {
        loop {
            let (id, job, sig) = {
                let mut g = self.state.lock();
                if g.moving || g.active.len() >= MAX_CONCURRENT_JOBS {
                    break;
                }
                let Some(next_id) = g.queue.pop_front() else {
                    break;
                };
                if g.active.contains_key(&next_id) {
                    continue;
                }
                let Some(job) = g.jobs.iter().find(|j| j.id == next_id).cloned() else {
                    continue;
                };
                let sig = JobSignals::default();
                g.active.insert(next_id.clone(), sig.clone());
                keep_awake_for(g.active.len());
                (next_id, job, sig)
            };

            let mgr = self.clone();
            tauri::async_runtime::spawn(async move {
                mgr.run_job(job, sig.clone()).await;
                mgr.end_run(&id, &sig);
                mgr.pump();
            });
        }
    }

    /// The worker of `id` is done. What the viewer asked for after it last looked is done now.
    fn end_run(&self, id: &str, sig: &JobSignals) {
        let switched = {
            let mut g = self.state.lock();
            g.active.remove(id);
            keep_awake_for(g.active.len());
            let sw = g.pending_replace.remove(id);
            let stopped = g
                .jobs
                .iter()
                .position(|j| j.id == id && matches!(j.status, DownloadStatus::Failed | DownloadStatus::AwaitingQuality));
            let mut out = None;
            // Another server, chosen between the failure and here: nobody else would take it up.
            if let (Some(sw), Some(pos)) = (sw, stopped) {
                let old = g.jobs[pos].clone();
                Self::apply_source_switch_to_job(&mut g.jobs[pos], sw);
                g.jobs[pos].updated_at = now_ms();
                out = Some((old, DownloadJobView::from(&g.jobs[pos])));
            }
            let again = sig.resume_requested.swap(false, Ordering::Relaxed)
                && g.jobs.iter().any(|j| j.id == id && j.status == DownloadStatus::Queued);
            if (out.is_some() || again) && !g.queue.iter().any(|q| q == id) {
                g.queue.push_back(id.to_string());
            }
            g.save_on_unlock();
            out
        };
        if let Some((old, view)) = switched {
            cleanup_job_artifacts(&old);
            self.emit_job(&view);
        }
    }

    /// Ephemeral high-frequency progress tick: updates in-memory job stats and emits the Tauri
    /// event with ZERO disk writes (avoids 4-8Hz atomic JSON write+rename Windows Defender churn).
    fn update_job_progress(&self, id: &str, f: impl FnOnce(&mut DownloadJob)) {
        let view = {
            let mut g = self.state.lock();
            let mut out = None;
            if let Some(j) = g.jobs.iter_mut().find(|j| j.id == id) {
                f(j);
                j.updated_at = now_ms();
                out = Some(DownloadJobView::from(&*j));
            }
            out
        };
        if let Some(v) = view {
            self.emit_job(&v);
        }
    }

    fn update_job(&self, id: &str, emit: bool, f: impl FnOnce(&mut DownloadJob)) {
        let (view, queue_write) = {
            let mut g = self.state.lock();
            let mut out = None;
            if let Some(j) = g.jobs.iter_mut().find(|j| j.id == id) {
                f(j);
                j.updated_at = now_ms();
                out = Some(DownloadJobView::from(&*j));
            }
            let qw = if emit {
                g.root.clone().map(|r| (r, g.jobs.clone(), next_store_order()))
            } else {
                None
            };
            (out, qw)
        };
        if let Some((root, jobs, order)) = queue_write {
            // Persist only queue.json (items never change during job updates) outside the global mutex.
            let _ = save_store_copy(&queue_path(&root), &QueueStore { jobs }, order);
        }
        if emit {
            if let Some(v) = view {
                self.emit_job(&v);
            }
        }
    }

    fn update_keep_awake(&self) {
        let g = self.state.lock();
        keep_awake_for(g.active.len());
    }

    /// The video of `job` is complete at `path`: from here on a restart only repeats the finishing steps.
    fn note_finished(&self, job: &mut DownloadJob, path: &Path, subtitles: &[HlsSubtitleRendition]) {
        let finished = Some(FinishedFile { path: path.to_string_lossy().into_owned(), subtitles: subtitles.to_vec() });
        if job.finished == finished {
            return;
        }
        job.finished = finished.clone();
        self.update_job(&job.id, true, |j| j.finished = finished);
    }

    /// A download failed with `msg`. Lost internet isn't the server's fault: wait for it with the
    /// data kept, however long it takes. `true`: carry on with the same server.
    async fn ride_out_outage(
        &self,
        job: &DownloadJob,
        msg: &str,
        tries: &mut SameServerTries,
        sig: &JobSignals,
    ) -> Result<bool, JobStop> {
        let reachable = tokio::select! {
            stop = wait_interrupt(sig) => return Err(stop),
            ok = internet_reachable(job) => ok,
        };
        if reachable {
            let bytes = {
                let g = self.state.lock();
                g.jobs.iter().find(|j| j.id == job.id).map_or(0, |j| j.bytes_downloaded)
            };
            // A server that had been sending well and is busy for a moment: going elsewhere would throw
            // away what is saved, up to a whole 4K film.
            // With nothing saved there is nothing to lose: a server that doesn't answer is left at once
            // for another with the same size. Not one the viewer picked: that is never left.
            let worth_it = if bytes == 0 && !job.picked {
                is_connection_error(msg) && !has_equal_untried_fallback(job)
            } else {
                is_connection_error(msg) || is_busy_error(msg)
            };
            if !worth_it || !tries.again(bytes) {
                return Ok(false);
            }
            self.update_job(&job.id, true, |j| {
                j.stage = Some(format!("Connection lost · trying {} again…", j.provider_name));
                j.speed_bps = 0;
                j.eta_sec = None;
            });
            sleep_interruptible(sig, RETRY_UNIT * tries.count * 3).await?;
            return Ok(true);
        }

        self.update_job(&job.id, true, |j| {
            j.stage = Some("Waiting for the internet…".into());
            j.speed_bps = 0;
            j.eta_sec = None;
        });
        let _waiting = WaitingForNetwork::new(self);
        let mut wait = RETRY_UNIT * 3;
        loop {
            sleep_interruptible(sig, wait).await?;
            let back = tokio::select! {
                stop = wait_interrupt(sig) => return Err(stop),
                ok = internet_reachable(job) => ok,
            };
            if back {
                return Ok(true);
            }
            wait = (wait * 2).min(RETRY_UNIT * 20);
        }
    }
}

enum JobStop {
    Paused,
    Cancelled,
    Replaced,
    LowQuality { actual_height: u32, target: u32 },
    Failed(String),
}

fn check_sig(sig: &JobSignals) -> Result<(), JobStop> {
    if sig.replaced.load(Ordering::Relaxed) {
        return Err(JobStop::Replaced);
    }
    if sig.cancel.load(Ordering::Relaxed) {
        return Err(JobStop::Cancelled);
    }
    if sig.pause.load(Ordering::Relaxed) {
        return Err(JobStop::Paused);
    }
    Ok(())
}

async fn wait_interrupt(sig: &JobSignals) -> JobStop {
    loop {
        let notified = sig.notify.notified();
        if let Err(stop) = check_sig(sig) {
            return stop;
        }
        notified.await;
    }
}

async fn sleep_interruptible(sig: &JobSignals, dur: Duration) -> Result<(), JobStop> {
    tokio::select! {
        stop = wait_interrupt(sig) => Err(stop),
        _ = tokio::time::sleep(dur) => Ok(()),
    }
}

fn pct(done: u64, total: Option<u64>) -> f64 {
    match total {
        Some(t) if t > 0 => ((done as f64 / t as f64) * 100.0).clamp(0.0, 99.9),
        _ => 0.0,
    }
}

fn parse_content_range_total(val: Option<&reqwest::header::HeaderValue>) -> Option<u64> {
    let raw = val?.to_str().ok()?;
    let total = raw.rsplit('/').next()?.trim();
    if total == "*" {
        return None;
    }
    total.parse::<u64>().ok()
}

/// Whether the first answer to a download resumed at `offset` shows that its link no longer leads to
/// the file it was started from (`known` bytes long): services often answer an expired link with a
/// short "link expired" clip, which would be glued to the part already saved, or saved as the video.
fn resumed_link_changed(known: u64, offset: u64, code: u16, now: Option<u64>) -> bool {
    match code {
        416 => offset < known,
        206 => now.is_some_and(|n| n != known),
        // No partial answers here, so it starts over: only a much smaller file is suspicious.
        200 => now.is_some_and(|n| n < known / 2),
        _ => false,
    }
}

fn hls_work_dir(folder: &Path, job_id: &str) -> PathBuf {
    folder.join(format!(".abx-dl-{job_id}"))
}

fn start_req_from_job(job: &DownloadJob) -> DownloadStartReq {
    DownloadStartReq {
        root: job.root.clone(),
        media_key: job.media_key.clone(),
        canonical_key: job.canonical_key.clone(),
        title: job.title.clone(),
        media_kind: job.media_kind.clone(),
        is_film: job.is_film,
        year: job.year,
        season: job.season,
        episode: job.episode,
        episode_title: job.episode_title.clone(),
        audio: job.audio.clone(),
        quality: job.quality,
        provider_id: job.provider_id.clone(),
        provider_name: job.provider_name.clone(),
        url: job.url.clone(),
        kind: job.kind.clone(),
        headers: job.headers.clone(),
        preferred_quality: job.preferred_quality,
        preferred_format: job.preferred_format.clone(),
        quality_policy: job.quality_policy.clone(),
        subtitles: job.subtitles.clone(),
        preferred_sub_langs: job.preferred_sub_langs.clone(),
        fallbacks: job.fallbacks.clone(),
        replace_existing: false,
        picked: job.picked,
        poster_url: job.poster_url.clone(),
        backdrop_url: job.backdrop_url.clone(),
        logo_url: job.logo_url.clone(),
        media_snapshot: job.media_snapshot.clone(),
    }
}

fn infer_image_ext(url: &str, content_type: Option<&str>) -> &'static str {
    let ct = content_type.unwrap_or("").to_ascii_lowercase();
    if ct.contains("webp") {
        return "webp";
    }
    if ct.contains("png") {
        return "png";
    }
    if ct.contains("svg") {
        return "svg";
    }
    let clean = url.split(['?', '#']).next().unwrap_or("").to_ascii_lowercase();
    if clean.ends_with(".webp") {
        "webp"
    } else if clean.ends_with(".png") {
        "png"
    } else if clean.ends_with(".svg") {
        "svg"
    } else {
        "jpg"
    }
}

async fn cache_single_artwork(dir: &Path, stem: &str, url_opt: Option<&str>) -> Option<String> {
    let url = url_opt.map(str::trim).filter(|u| !u.is_empty())?;
    for ext in ["jpg", "webp", "png", "svg"] {
        let existing = dir.join(format!("{stem}.{ext}"));
        if tokio::fs::metadata(&existing).await.map(|m| m.len() > 0).unwrap_or(false) {
            return Some(existing.to_string_lossy().into_owned());
        }
    }
    if stream::validate_http_url(url).is_err() {
        return None;
    }
    let res = download_client()
        .get(url)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    let ct = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let ext = infer_image_ext(url, ct.as_deref());
    let bytes = stream::body_up_to(res, MAX_ART_BYTES).await.ok()?;
    if bytes.is_empty() {
        return None;
    }
    tokio::fs::create_dir_all(dir).await.ok()?;
    let final_path = dir.join(format!("{stem}.{ext}"));
    let tmp_path = dir.join(format!(".{stem}.{}.tmp", std::process::id()));
    tokio::fs::write(&tmp_path, &bytes).await.ok()?;
    if tokio::fs::rename(&tmp_path, &final_path).await.is_err() {
        let _ = tokio::fs::remove_file(&tmp_path).await;
        return None;
    }
    Some(final_path.to_string_lossy().into_owned())
}

/// Where a title's pictures were saved. What couldn't be had is left out.
#[derive(Clone, Debug, Default)]
struct SavedArt {
    poster: Option<String>,
    backdrop: Option<String>,
    logo: Option<String>,
}

impl SavedArt {
    /// Gives these files the pictures they don't have. Returns how many files changed.
    fn fill(&self, items: &mut [DownloadedEntry], ids: &[String]) -> usize {
        let mut changed = 0;
        for it in items.iter_mut().filter(|it| ids.contains(&it.id)) {
            let mut new = false;
            for (has, got) in [(&mut it.poster_path, &self.poster), (&mut it.backdrop_path, &self.backdrop), (&mut it.logo_path, &self.logo)] {
                if has.is_none() && got.is_some() {
                    *has = got.clone();
                    new = true;
                }
            }
            changed += usize::from(new);
        }
        changed
    }
}

async fn cache_title_artwork(
    root: &Path,
    canonical_key: &str,
    poster_url: Option<&str>,
    backdrop_url: Option<&str>,
    logo_url: Option<&str>,
) -> SavedArt {
    let dir = art_dir(root);
    let hash = format!("{:016x}", stable_id_hash(&[canonical_key.as_bytes()]));
    let poster_stem = format!("{hash}_poster");
    let backdrop_stem = format!("{hash}_backdrop");
    let logo_stem = format!("{hash}_logo");
    let (poster, backdrop, logo) = tokio::join!(
        cache_single_artwork(&dir, &poster_stem, poster_url),
        cache_single_artwork(&dir, &backdrop_stem, backdrop_url),
        cache_single_artwork(&dir, &logo_stem, logo_url),
    );
    SavedArt { poster, backdrop, logo }
}

pub(crate) fn remove_orphaned_artwork(
    root: &Path,
    remaining_items: &[DownloadedEntry],
    removed: &DownloadedEntry,
) {
    for path_str in removed.pictures() {
        let still_used = remaining_items.iter().any(|it| it.pictures().any(|p| p == path_str));
        if !still_used {
            if let Ok(canon) = ensure_path_inside_root(Path::new(path_str), root) {
                let _ = std::fs::remove_file(canon);
            }
        }
    }
}

fn cleanup_job_artifacts(job: &DownloadJob) {
    let root = PathBuf::from(&job.root);
    let req = start_req_from_job(job);
    for ext in ["mp4", "mkv", "webm", "m4v", "mov"] {
        let (folder, path) = resolve_target_paths(&root, &req, ext);
        if let Some(fname) = path.file_name().and_then(|s| s.to_str()) {
            let _ = std::fs::remove_file(folder.join(format!(".{fname}.abxpart")));
        }
        let _ = std::fs::remove_dir_all(hls_work_dir(&folder, &job.id));
    }
    if let Some((path, ..)) = finished_file(job) {
        let _ = std::fs::remove_file(path);
    }
}

/// The complete video an earlier run left behind for the finishing steps.
fn finished_file(job: &DownloadJob) -> Option<(PathBuf, u64, Vec<HlsSubtitleRendition>)> {
    if job.status == DownloadStatus::Completed {
        return None;
    }
    let finished = job.finished.as_ref()?;
    let path = ensure_path_inside_root(Path::new(&finished.path), Path::new(&job.root)).ok()?;
    let size = path.metadata().ok().filter(|m| m.is_file())?.len();
    (size >= DIRECT_MIN_VALID_BYTES).then(|| (path, size, finished.subtitles.clone()))
}

/// `new` takes the place of `old` in the list, in another file. Files the viewer put in the folder
/// themself are never ours to delete.
fn is_superseded_by(old: &DownloadedEntry, new: &DownloadedEntry) -> bool {
    old.canonical_key == new.canonical_key
        && old.season == new.season
        && old.episode == new.episode
        && old.audio == new.audio
        && old.provider_id != "local-vault"
        && normalize_cmp_path(Path::new(&old.file_path)) != normalize_cmp_path(Path::new(&new.file_path))
}

/// Deletes the older copy of an episode that was just saved again. One that is open right now stays.
fn remove_superseded_files(root: &Path, old: &DownloadedEntry, remaining: &[DownloadedEntry]) {
    let in_use = |p: &str| {
        let key = normalize_cmp_path(Path::new(p));
        remaining.iter().any(|it| {
            normalize_cmp_path(Path::new(&it.file_path)) == key
                || it.subtitle_paths.iter().any(|s| normalize_cmp_path(Path::new(s)) == key)
        })
    };
    if in_use(&old.file_path) {
        return;
    }
    let Ok(path) = ensure_path_inside_root(Path::new(&old.file_path), root) else { return };
    if std::fs::remove_file(path).is_err() {
        return;
    }
    for sub in old.subtitle_paths.iter().filter(|s| !in_use(s)) {
        if let Ok(path) = ensure_path_inside_root(Path::new(sub), root) {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn strip_url_query(url: &str) -> &str {
    url.split(['?', '#']).next().unwrap_or(url)
}

fn should_purge_hls_segments_on_refresh(
    old_state: &HlsWorkState,
    new_seg_count: usize,
    selected_height: Option<u32>,
    new_video_url: &str,
) -> bool {
    old_state.video.segments.len() != new_seg_count
        || old_state.selected_height != selected_height
        || strip_url_query(&old_state.video_playlist_url) != strip_url_query(new_video_url)
}

/// How long a server gets for a playlist, a few kilobytes: as long as the player gives one. Longer
/// for one the viewer picked, where the alternative is to stop and ask them.
fn playlist_wait(job: &DownloadJob) -> Duration {
    Duration::from_secs(if job.picked { 30 } else { 13 })
}

async fn fetch_playlist(url: &str, job: &DownloadJob, sig: &JobSignals) -> Result<String, JobStop> {
    check_sig(sig)?;
    stream::validate_http_url(url).map_err(JobStop::Failed)?;
    let req_fut = stream::apply(download_client().get(url), &job.headers).timeout(playlist_wait(job)).send();
    let res = tokio::select! {
        stop = wait_interrupt(sig) => return Err(stop),
        r = req_fut => r.map_err(|e| JobStop::Failed(format!("Failed to fetch playlist: {}", stream::net_error_text(e))))?,
    };
    if !res.status().is_success() {
        return Err(JobStop::Failed(format!("Playlist HTTP {}", res.status().as_u16())));
    }
    let bytes = tokio::select! {
        stop = wait_interrupt(sig) => return Err(stop),
        b = res.bytes() => b.map_err(|e| JobStop::Failed(format!("Failed reading playlist: {}", stream::net_error_text(e))))?,
    };
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let trimmed = text.trim_start().to_ascii_lowercase();
    if trimmed.starts_with("<!doctype") || trimmed.starts_with("<html") {
        return Err(JobStop::Failed("Server returned an HTML page instead of an HLS playlist".into()));
    }
    Ok(text)
}

async fn download_aux_hls_assets(
    work_dir: &Path,
    prefix: &str,
    pl: &HlsMediaPlaylist,
    headers: &Hdrs,
    sig: &JobSignals,
) -> Result<(HashMap<String, String>, HashMap<String, String>), JobStop> {
    let mut map_files = HashMap::new();
    let mut key_files = HashMap::new();
    let mut map_idx = 0usize;
    let mut key_idx = 0usize;

    for seg in &pl.segments {
        check_sig(sig)?;
        if let (Some(uri), Some(map_key)) = (&seg.map_uri, seg.map_key()) {
            if let std::collections::hash_map::Entry::Vacant(slot) = map_files.entry(map_key) {
                let fname = format!("{prefix}init_{map_idx}.mp4");
                map_idx += 1;
                let dest = work_dir.join(&fname);
                let exists = tokio::fs::metadata(&dest).await.map(|m| m.len() > 0).unwrap_or(false);
                if !exists {
                    download_single_segment(uri, seg.map_range, &dest, headers, sig).await?;
                }
                slot.insert(fname);
            }
        }
        if let Some(ref k) = seg.key {
            if let Some(ref uri) = k.uri {
                if !key_files.contains_key(uri) {
                    let fname = format!("{prefix}key_{key_idx}.key");
                    key_idx += 1;
                    let dest = work_dir.join(&fname);
                    let exists = tokio::fs::metadata(&dest).await.map(|m| m.len() > 0).unwrap_or(false);
                    if !exists {
                        download_single_segment(uri, None, &dest, headers, sig).await?;
                    }
                    key_files.insert(uri.clone(), fname);
                }
            }
        }
    }
    Ok((map_files, key_files))
}

/// The bytes of `chunk` (which starts `at` bytes into the file) that belong to `want` (offset, length).
fn part_of_chunk(chunk: &[u8], at: u64, want: (u64, u64)) -> &[u8] {
    let end = at + chunk.len() as u64;
    let from = want.0.clamp(at, end) - at;
    let to = want.0.saturating_add(want.1).clamp(at, end) - at;
    &chunk[from as usize..to as usize]
}

async fn download_single_segment(
    url: &str,
    byte_range: Option<(u64, u64)>,
    dest: &Path,
    headers: &Hdrs,
    sig: &JobSignals,
) -> Result<u64, JobStop> {
    stream::validate_http_url(url).map_err(JobStop::Failed)?;
    let part = dest.with_extension("part");
    let mut last_err = String::new();

    for attempt in 0..SEGMENT_MAX_ATTEMPTS {
        check_sig(sig)?;
        // Something is streaming: one segment at a time, with a rest after each (pace.rs).
        // Acquired per attempt and dropped before retry sleeps so a slow/failing segment never blocks other workers.
        let lane = tokio::select! {
            stop = wait_interrupt(sig) => return Err(stop),
            lane = crate::pace::lane() => lane,
        };
        while let Some(wait) = crate::pace::wait() {
            sleep_interruptible(sig, wait).await?;
        }

        let mut rb = stream::apply(download_client().get(url), headers);
        if let Some((off, len)) = byte_range {
            rb = rb.header(
                reqwest::header::RANGE,
                format!("bytes={off}-{}", off.saturating_add(len).saturating_sub(1)),
            );
        }

        let send_res = tokio::select! {
            stop = wait_interrupt(sig) => return Err(stop),
            r = tokio::time::timeout(SEGMENT_WAIT, rb.send()) => r,
        };

        match send_res {
            Err(_) => last_err = "Segment request failed: no answer".into(),
            Ok(Ok(mut res)) if res.status().is_success() => {
                // The whole file instead of the part asked for: pick the part out of it.
                let cut_out = byte_range.filter(|_| res.status() != reqwest::StatusCode::PARTIAL_CONTENT);
                if cut_out.is_some_and(|(off, _)| off > MAX_IGNORED_RANGE_SKIP) {
                    return Err(JobStop::Failed("The server can't send parts of a file".into()));
                }
                let mut seen = 0u64;
                let ct = res
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string);

                let mut buf = Vec::new();
                let (mut slow_since, mut slow_bytes) = (Instant::now(), 0usize);
                let mut checked_prefix = false;
                let mut stream_err: Option<String> = None;

                loop {
                    let next_chunk = tokio::select! {
                        stop = wait_interrupt(sig) => {
                            let _ = tokio::fs::remove_file(&part).await;
                            return Err(stop);
                        }
                        c = tokio::time::timeout(Duration::from_secs(20), res.chunk()) => c,
                    };

                    match next_chunk {
                        Ok(Ok(Some(chunk))) => {
                            if !checked_prefix && !chunk.is_empty() {
                                checked_prefix = true;
                                let sniff = String::from_utf8_lossy(&chunk[..chunk.len().min(64)])
                                    .trim_start()
                                    .to_ascii_lowercase();
                                if sniff.starts_with("<!doctype") || sniff.starts_with("<html") {
                                    let _ = tokio::fs::remove_file(&part).await;
                                    return Err(JobStop::Failed(
                                        "Server returned an HTML error page instead of video data".into(),
                                    ));
                                }
                            }
                            crate::pace::charge(chunk.len() as u64);
                            slow_bytes += chunk.len();
                            let slow_for = slow_since.elapsed().as_secs_f64();
                            if slow_for >= STALL_WINDOW_SECS {
                                if (slow_bytes as f64) / slow_for < STALL_MIN_BPS {
                                    stream_err = Some("Segment stalled while downloading".into());
                                    break;
                                }
                                (slow_since, slow_bytes) = (Instant::now(), 0);
                            }
                            match cut_out {
                                None => buf.extend_from_slice(&chunk),
                                Some(want) => {
                                    buf.extend_from_slice(part_of_chunk(&chunk, seen, want));
                                    seen += chunk.len() as u64;
                                    if buf.len() as u64 >= want.1 {
                                        break;
                                    }
                                }
                            }
                        }
                        Ok(Ok(None)) => break,
                        Ok(Err(e)) => {
                            stream_err = Some(format!("Segment read error: {e}"));
                            break;
                        }
                        Err(_) => {
                            stream_err = Some("Segment stalled while downloading".into());
                            break;
                        }
                    }
                }

                if let Some(err) = stream_err {
                    last_err = err;
                } else if cut_out.is_some_and(|(_, len)| (buf.len() as u64) < len) {
                    last_err = "Segment read error: the server stopped early".into();
                } else if is_text_not_media(ct.as_deref(), &buf) {
                    last_err = format!("Server returned {} instead of a media segment", ct.as_deref().unwrap_or("text"));
                } else {
                    check_sig(sig)?;
                    if let Err(e) = tokio::fs::write(&part, &buf).await {
                        return Err(JobStop::Failed(e.to_string()));
                    }
                    if let Err(e) = tokio::fs::rename(&part, dest).await {
                        let _ = tokio::fs::remove_file(&part).await;
                        return Err(JobStop::Failed(e.to_string()));
                    }
                    return Ok(buf.len() as u64);
                }
            }
            Ok(Ok(res)) => {
                let code = res.status().as_u16();
                last_err = format!("Segment HTTP {code}");
                if !stream::is_retryable_status(code) && code != 408 {
                    break;
                }
            }
            Ok(Err(e)) => {
                last_err = format!("Segment request failed: {e}");
            }
        }

        drop(lane);
        if attempt + 1 < SEGMENT_MAX_ATTEMPTS {
            sleep_interruptible(sig, Duration::from_millis(450 * (attempt as u64 + 1))).await?;
        }
    }

    Err(JobStop::Failed(last_err))
}

pub(crate) fn looks_like_html_error(bytes: &[u8]) -> bool {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(1024)]);
    let low = head.trim_start_matches('\u{feff}').trim_start().to_ascii_lowercase();
    low.starts_with("<!doctype html")
        || low.starts_with("<!doctype")
        || low.starts_with("<html")
        || low.starts_with("<head")
        || low.starts_with("<title")
}

pub(crate) fn infer_ext_from_content(bytes: &[u8], fallback_ext: &'static str) -> &'static str {
    let head = String::from_utf8_lossy(&bytes[..bytes.len().min(2048)]);
    let clean = head.trim_start_matches('\u{feff}').trim_start();
    if clean.starts_with("WEBVTT") {
        return "vtt";
    }
    if clean.contains("[Script Info]") || clean.contains("Dialogue:") {
        return if fallback_ext == "ssa" { "ssa" } else { "ass" };
    }
    if clean.lines().any(|l| l.contains("-->") && l.contains(',')) {
        return "srt";
    }
    if clean.contains("-->") {
        return if fallback_ext == "vtt" { "vtt" } else { "srt" };
    }
    fallback_ext
}

fn merge_headers(base: &Hdrs, over: Option<&Hdrs>) -> Hdrs {
    let Some(o) = over else {
        return base.clone();
    };
    Hdrs {
        referer: o.referer.clone().or_else(|| base.referer.clone()),
        origin: o.origin.clone().or_else(|| base.origin.clone()),
        ua: o.ua.clone().or_else(|| base.ua.clone()),
    }
}

fn stable_id_hash(parts: &[&[u8]]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for part in parts {
        for b in part.iter().chain(std::iter::once(&0xffu8)) {
            h ^= u64::from(*b);
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    h
}

/// See `DownloadManager::remove_entry`: works on the state alone, so it can be tested without an app.
fn remove_entry_in(state: &StateLock, id: &str, delete_file: bool) -> Result<(), String> {
    let (target, root_opt) = {
        let g = state.lock();
        let target = g.items.iter().find(|it| it.id == id || it.file_path == id).cloned();
        (target, g.root.clone())
    };

    let mut deleted_video: Option<PathBuf> = None;
    if delete_file {
        if let (Some(entry), Some(root)) = (&target, &root_opt) {
            let p = Path::new(&entry.file_path);
            // Already gone counts as deleted.
            if p.exists() {
                let canon = ensure_path_inside_root(p, root)?;
                match std::fs::remove_file(&canon) {
                    Ok(()) => deleted_video = Some(canon),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(format!("The file couldn't be deleted (is it open somewhere?): {e}")),
                }
            }
            for sub in &entry.subtitle_paths {
                if let Ok(sub_c) = ensure_path_inside_root(Path::new(sub), root) {
                    let _ = std::fs::remove_file(sub_c);
                }
            }
        }
    }

    let remaining_items: Vec<DownloadedEntry>;
    let removed_entry: Option<DownloadedEntry>;
    {
        let mut g = state.lock();
        removed_entry = g
            .items
            .iter()
            .position(|it| it.id == id || it.file_path == id)
            .map(|idx| g.items.remove(idx));
        g.jobs.retain(|j| j.id != id);
        remaining_items = g.items.clone();
        g.save_on_unlock();
    }

    if delete_file {
        if let (Some(entry), Some(root)) = (removed_entry, root_opt) {
            if let Some(canon) = deleted_video {
                // Prune empty season / title folders upward without ever removing `root`.
                let mut cur = canon.parent().map(Path::to_path_buf);
                while let Some(dir) = cur {
                    if dir == root {
                        break;
                    }
                    if std::fs::remove_dir(&dir).is_err() {
                        break;
                    }
                    cur = dir.parent().map(Path::to_path_buf);
                }
            }
            remove_orphaned_artwork(&root, &remaining_items, &entry);
        }
    }

    Ok(())
}

fn manager() -> &'static Arc<DownloadManager> {
    MANAGER.get_or_init(|| Arc::new(DownloadManager::new()))
}

pub(crate) fn pause_all_on_exit() {
    let Some(mgr) = MANAGER.get() else { return };
    mgr.state.lock().pause_for_exit_locked();
}

/* ----------------------------------------------------------- Tauri commands */

#[tauri::command]
pub fn download_default_dir(app: tauri::AppHandle) -> Result<String, String> {
    let base = app
        .path()
        .video_dir()
        .or_else(|_| app.path().download_dir())
        .or_else(|_| app.path().home_dir())
        .map_err(|e| e.to_string())?;
    Ok(base.join("AbixCine Downloads").to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn download_init_root(app: tauri::AppHandle, root: String) -> Result<DownloadSnapshot, String> {
    let dir = PathBuf::from(root);
    tauri::async_runtime::spawn_blocking(move || manager().init_root(&app, &dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn download_migrate_root(
    app: tauri::AppHandle,
    new_root: String,
    move_files: bool,
) -> Result<MigrateDownloadsResult, String> {
    let dir = PathBuf::from(new_root);
    tauri::async_runtime::spawn_blocking(move || manager().migrate_root(&app, &dir, move_files))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn download_start(app: tauri::AppHandle, req: DownloadStartReq) -> Result<DownloadJobView, String> {
    manager().enqueue(&app, req)
}

#[tauri::command]
// The source as the frontend resolved it, field by field.
#[allow(clippy::too_many_arguments)]
pub async fn download_switch_source(
    app: tauri::AppHandle,
    id: String,
    source: DownloadFallbackSource,
    extra_fallbacks: Option<Vec<DownloadFallbackSource>>,
    preferred_quality: Option<u32>,
    preferred_format: Option<String>,
    quality_policy: Option<String>,
    picked: Option<bool>,
) -> Result<Option<DownloadJobView>, String> {
    manager().switch_source(
        &app,
        &id,
        source,
        extra_fallbacks.unwrap_or_default(),
        preferred_quality,
        preferred_format,
        quality_policy,
        false,
        picked.unwrap_or(false),
    )
}

#[tauri::command(async)]
pub fn download_set_format(id: String, format: String) -> Option<DownloadJobView> {
    manager().set_format(&id, &format)
}

#[tauri::command(async)]
pub fn download_clear_failed(ids: Option<Vec<String>>) -> DownloadSnapshot {
    manager().clear_failed(ids.as_deref())
}

#[tauri::command(async)]
pub fn download_pause(id: String) -> Result<Option<DownloadJobView>, String> {
    manager().pause(&id)
}

#[tauri::command(async)]
pub fn download_pause_all(canonical_key: Option<String>, season: Option<u32>) -> DownloadSnapshot {
    manager().pause_all(canonical_key.as_deref(), season)
}

#[tauri::command]
pub async fn download_resume(app: tauri::AppHandle, id: String) -> Result<Option<DownloadJobView>, String> {
    manager().resume(&app, &id)
}

#[tauri::command]
pub async fn download_resume_all(
    app: tauri::AppHandle,
    canonical_key: Option<String>,
    season: Option<u32>,
) -> DownloadSnapshot {
    manager().resume_all(&app, canonical_key.as_deref(), season)
}

/// Start again what closing the app interrupted (`ids`: only these), never what the viewer paused.
#[tauri::command]
pub async fn download_resume_interrupted(app: tauri::AppHandle, ids: Option<Vec<String>>) -> DownloadSnapshot {
    manager().resume_interrupted(&app, ids.as_deref())
}

#[tauri::command(async)]
pub fn download_cancel(id: String) -> Result<(), String> {
    manager().cancel(&id)
}

#[tauri::command(async)]
pub fn download_cancel_all(canonical_key: Option<String>, season: Option<u32>) -> DownloadSnapshot {
    manager().cancel_all(canonical_key.as_deref(), season)
}

#[tauri::command]
pub async fn download_resolve_quality(
    app: tauri::AppHandle,
    ids: Vec<String>,
    action: String,
    new_preferred_quality: Option<u32>,
) -> Result<DownloadSnapshot, String> {
    Ok(manager().resolve_quality(&app, ids, &action, new_preferred_quality))
}

#[tauri::command]
pub async fn download_remove(id: String, delete_file: bool) -> Result<DownloadSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || manager().remove_entry(&id, delete_file))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn download_list() -> DownloadSnapshot {
    tauri::async_runtime::spawn_blocking(move || manager().reconcile_snapshot())
        .await
        .unwrap_or_else(|_| manager().snapshot())
}

#[tauri::command]
/// `move_files: false` only lists files the viewer put in the folder, without touching them.
pub async fn download_organize_vault(app: tauri::AppHandle, move_files: Option<bool>) -> Result<OrganizeVaultResult, String> {
    let ffprobe = crate::ffmpeg_tool(&app, "ffprobe").ok();
    tauri::async_runtime::spawn_blocking(move || {
        let mgr = manager();
        mgr.reconcile_snapshot();
        let Some(_busy) = FolderBusy::begin() else {
            return Err("The downloads folder is still being moved or tidied. Try again in a moment.".into());
        };
        // Looking into every file takes a while: running downloads and the app must not wait for it.
        let (root, mut items, mut jobs) = {
            let g = mgr.state.lock();
            let Some(root) = g.root.clone() else {
                return Err("Choose a Downloads folder in Settings first.".into());
            };
            (root, g.items.clone(), g.jobs.clone())
        };
        let before: HashSet<String> = items.iter().map(|it| it.id.clone()).collect();
        let old_paths: HashMap<String, Option<String>> = jobs.iter().map(|j| (j.id.clone(), j.file_path.clone())).collect();
        let (moved_files, adopted_files) = if move_files.unwrap_or(true) {
            organize_vault_root(&root, &mut items, &mut jobs, ffprobe.as_deref())
        } else {
            (0, adopt_found_files(&root, &mut items, &jobs, ffprobe.as_deref(), true))
        };
        let mut g = mgr.state.lock();
        g.items = merge_tidied(&g.items, &g.jobs, &before, items);
        for tidied in jobs {
            if let Some(j) = g.jobs.iter_mut().find(|j| j.id == tidied.id) {
                if old_paths.get(&j.id) == Some(&j.file_path) {
                    j.file_path = tidied.file_path;
                }
            }
        }
        g.save_on_unlock();
        let scope = app.asset_protocol_scope();
        for it in &g.items {
            let _ = scope.allow_file(Path::new(&it.file_path));
            for sp in &it.subtitle_paths {
                let _ = scope.allow_file(Path::new(sp));
            }
        }
        let total_items = g.items.len();
        let snapshot = DownloadSnapshot {
            root: Some(root.to_string_lossy().into_owned()),
            jobs: g.jobs.iter().map(DownloadJobView::from).collect(),
            items: g.items.clone(),
            notice: None,
            root_missing: None,
        };
        Ok(OrganizeVaultResult {
            snapshot,
            moved_files,
            adopted_files,
            total_items,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Files found in the folder get the title the catalogue knows them by, or (`identity` empty) go back
/// to what their names say.
#[tauri::command]
pub async fn download_set_identity(ids: Vec<String>, identity: Option<TitleIdentity>) -> Result<DownloadSnapshot, String> {
    let mgr = manager();
    let root = mgr.state.lock().root.clone().ok_or("Choose a Downloads folder in Settings first.")?;
    let art = match &identity {
        Some(known) => {
            known.check()?;
            cache_title_artwork(&root, &known.canonical_key, known.poster_url.as_deref(), known.backdrop_url.as_deref(), known.logo_url.as_deref()).await
        }
        None => SavedArt::default(),
    };
    let mut g = mgr.state.lock();
    if g.root.as_ref() != Some(&root) {
        return Err("The downloads folder changed meanwhile. Try again.".into());
    }
    if set_identity(&root, &mut g.items, &ids, identity.as_ref(), art) > 0 {
        g.save_on_unlock();
    }
    drop(g);
    Ok(mgr.snapshot())
}

/// Saves the pictures these files of one title don't have yet: older downloads came without the
/// title's lettering, and one made while the picture server was away may have none at all.
#[tauri::command]
pub async fn download_fill_art(
    ids: Vec<String>,
    poster_url: Option<String>,
    backdrop_url: Option<String>,
    logo_url: Option<String>,
) -> Result<DownloadSnapshot, String> {
    let mgr = manager();
    let (root, key) = {
        let g = mgr.state.lock();
        let root = g.root.clone().ok_or("Choose a Downloads folder in Settings first.")?;
        let first = g.items.iter().find(|it| ids.contains(&it.id)).ok_or("Those downloads are gone.")?;
        (root, first.canonical_key.clone())
    };
    let art = cache_title_artwork(&root, &key, poster_url.as_deref(), backdrop_url.as_deref(), logo_url.as_deref()).await;
    let mut g = mgr.state.lock();
    if g.root.as_ref() != Some(&root) {
        return Err("The downloads folder changed meanwhile. Try again.".into());
    }
    if art.fill(&mut g.items, &ids) > 0 {
        g.save_on_unlock();
    }
    drop(g);
    Ok(mgr.snapshot())
}

/// What to show for `target`, and whether it is a file (shown selected in its folder, never opened).
/// A download whose file is gone shows the nearest folder left; a downloads folder that doesn't exist
/// yet is made.
fn place_to_show(target: &Path, root: Option<&Path>) -> Result<(PathBuf, bool), String> {
    if !target.is_absolute() {
        return Err("Not a usable folder path".into());
    }
    if target.is_file() {
        return Ok((target.to_path_buf(), true));
    }
    if !target.is_dir() {
        if root.is_some_and(|r| target != r && target.starts_with(r)) {
            let left = target.ancestors().skip(1).find(|a| a.is_dir());
            return left.map(|a| (a.to_path_buf(), false)).ok_or_else(|| "The folder is gone".into());
        }
        std::fs::create_dir_all(target).map_err(|e| e.to_string())?;
    }
    Ok((target.to_path_buf(), false))
}

/// Show a download, or the downloads folder, in the file manager. Only shows it: which folder the
/// app downloads to, and may read, is decided elsewhere (`register_downloads_root`).
#[tauri::command]
pub fn download_open_folder(path: String) -> Result<(), String> {
    let (place, is_file) = place_to_show(Path::new(&path), crate::downloads_root().as_deref())?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = std::process::Command::new("explorer.exe");
        // Explorer only understands backslashes, and its own quoting: /select,"C:\a b\c.mkv".
        let shown = place.to_string_lossy().replace('/', "\\");
        if is_file {
            cmd.raw_arg(format!("/select,\"{shown}\""));
        } else {
            cmd.arg(&shown);
        }
        cmd.spawn().map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    let canon = if is_file { place.parent().map(Path::to_path_buf).unwrap_or(place) } else { place };
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&canon)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&canon)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/* ------------------------------------------------------------------- tests */

#[cfg(test)]
mod tests;
