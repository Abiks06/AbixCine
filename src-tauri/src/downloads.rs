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

const MAX_CONCURRENT_JOBS: usize = 2;
const HLS_SEGMENT_CONCURRENCY: usize = 4;
const PROGRESS_EMIT_MS: u128 = 350;
const SEGMENT_MAX_ATTEMPTS: usize = 3;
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
/// One write to the queue or index at a time: they share a temporary file and a backup.
/// Holds which copy of each was saved last (see `next_store_order`).
static STORE_SAVED: Mutex<std::collections::BTreeMap<PathBuf, u64>> = Mutex::new(std::collections::BTreeMap::new());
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
    #[serde(default)]
    pub poster_url: Option<String>,
    #[serde(default)]
    pub backdrop_url: Option<String>,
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
            preferred_format: j.preferred_format.clone(),
            quality_policy: j.quality_policy.clone(),
            available_quality: j.available_quality,
            resolved_quality: j.resolved_quality,
            quality_verified: j.quality_verified,
            video_codec: j.video_codec.clone(),
            container: j.container.clone(),
            provider_id: j.provider_id.clone(),
            provider_name: j.provider_name.clone(),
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
    pub downloaded_at: u64,
    #[serde(default)]
    pub media_snapshot: serde_json::Value,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DownloadSnapshot {
    pub root: Option<String>,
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

#[derive(Serialize, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
struct QueueStore {
    jobs: Vec<DownloadJob>,
}

#[derive(Serialize, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
struct IndexStore {
    items: Vec<DownloadedEntry>,
}

/* ----------------------------------------------------------- path & naming */

fn is_reserved_windows_name(stem: &str) -> bool {
    matches!(
        stem.trim_end().to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Longest file or folder name (without extension), in bytes.
const MAX_NAME_BYTES: usize = 110;

fn clip_name(name: &str, max: usize) -> String {
    if name.len() <= max {
        return name.to_string();
    }
    let cut = stream::floor_char_boundary(name, max);
    name[..cut].trim().trim_end_matches(['.', ' ']).to_string()
}

pub(crate) fn sanitize_component(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    let mut last_space = false;
    for ch in raw.chars() {
        // Reserved characters, control characters and runs of whitespace all collapse to one space.
        if ch.is_control() || ch.is_whitespace() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            if !last_space {
                cleaned.push(' ');
                last_space = true;
            }
        } else {
            cleaned.push(ch);
            last_space = false;
        }
    }
    let trimmed = clip_name(cleaned.trim().trim_end_matches(['.', ' ']), MAX_NAME_BYTES);
    if trimmed.is_empty() {
        return "Untitled".into();
    }
    let base_stem = trimmed.split('.').next().unwrap_or("");
    if is_reserved_windows_name(base_stem) {
        return format!("_{trimmed}");
    }
    trimmed
}

fn title_folder_name(title: &str, year: Option<u32>) -> String {
    let safe = sanitize_component(title);
    match year {
        Some(y) if (1900..=2100).contains(&y) => {
            let tag = format!(" ({y})");
            sanitize_component(&format!("{}{tag}", clip_name(&safe, MAX_NAME_BYTES - tag.len())))
        }
        _ => safe,
    }
}

fn audio_tag(audio: Option<&str>) -> Option<&'static str> {
    match audio.map(|a| a.to_ascii_lowercase()).as_deref() {
        Some("sub") => Some("[Sub]"),
        Some("dub") => Some("[Dub]"),
        Some("dual") => Some("[Dual Audio]"),
        _ => None,
    }
}

fn normalize_video_ext(ext: &str) -> &'static str {
    match ext.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
        "mkv" => "mkv",
        "webm" => "webm",
        "m4v" => "m4v",
        "mov" => "mov",
        _ => "mp4",
    }
}

pub(crate) fn normalize_preferred_format(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("mkv" | "matroska") => "mkv",
        _ => "mp4",
    }
}

pub(crate) fn normalize_quality_policy(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("strict") => "strict",
        Some("best") => "best",
        _ => "ask",
    }
}

pub(crate) fn fmt_quality_short(q: u32) -> String {
    if q >= 2160 {
        "4K".to_string()
    } else {
        format!("{q}p")
    }
}

pub(crate) fn container_from_path(path: &Path) -> String {
    normalize_video_ext(path.extension().and_then(|e| e.to_str()).unwrap_or("mp4")).to_string()
}

pub(crate) fn select_ffprobe_video_stream(
    streams: &[(usize, Option<u32>, u64)],
    preferred_quality: Option<u32>,
) -> Option<(usize, Option<u32>)> {
    if streams.is_empty() {
        return None;
    }
    if let Some(cap) = preferred_quality.filter(|&q| q > 0) {
        if let Some(&(idx, h, _)) = streams
            .iter()
            .filter(|(_, h, _)| h.is_some_and(|v| v <= cap))
            .max_by_key(|(_, h, br)| (h.unwrap_or(0), *br))
        {
            return Some((idx, h));
        }
        if let Some(&(idx, h, _)) = streams
            .iter()
            .filter(|(_, h, _)| h.is_some())
            .min_by_key(|(_, h, br)| (h.unwrap_or(u32::MAX), std::cmp::Reverse(*br)))
        {
            return Some((idx, h));
        }
    }
    streams
        .iter()
        .max_by_key(|(_, h, br)| (h.unwrap_or(0), *br))
        .map(|&(idx, h, _)| (idx, h))
}

fn sanitize_header_val(raw: &str) -> String {
    raw.replace(['\r', '\n'], "").trim().to_string()
}

fn build_ffmpeg_header_args(cmd: &mut std::process::Command, headers: &Hdrs) {
    if let Some(ref ua) = headers.ua.as_deref().map(sanitize_header_val).filter(|s| !s.is_empty()) {
        cmd.args(["-user_agent", ua]);
    }
    let mut hdr_lines = String::new();
    if let Some(ref rf) = headers.referer.as_deref().map(sanitize_header_val).filter(|s| !s.is_empty()) {
        hdr_lines.push_str(&format!("Referer: {rf}\r\n"));
    }
    if let Some(ref og) = headers.origin.as_deref().map(sanitize_header_val).filter(|s| !s.is_empty()) {
        hdr_lines.push_str(&format!("Origin: {og}\r\n"));
    }
    if !hdr_lines.is_empty() {
        cmd.args(["-headers", &hdr_lines]);
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedVaultFile {
    pub title: String,
    pub media_kind: String,
    pub is_film: bool,
    pub year: Option<u32>,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    pub audio: Option<String>,
    pub quality: Option<u32>,
}

/// Where an episode number sits in a file or folder name, and what it says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct EpisodeMarker {
    pub season: Option<u32>,
    pub episode: u32,
    /// Byte range of the marker in the original string (always ASCII boundaries).
    pub start: usize,
    pub end: usize,
}

fn read_digits(b: &[u8], i: usize, max: usize) -> (u32, usize) {
    let mut v = 0u32;
    let mut n = 0usize;
    while i + n < b.len() && n < max && b[i + n].is_ascii_digit() {
        v = v * 10 + u32::from(b[i + n] - b'0');
        n += 1;
    }
    // A longer digit run than allowed isn't this pattern ("S2024…").
    if n == max && i + n < b.len() && b[i + n].is_ascii_digit() {
        return (0, 0);
    }
    (v, n)
}

fn boundary_before(b: &[u8], i: usize) -> bool {
    i == 0 || !b[i - 1].is_ascii_alphanumeric()
}

fn boundary_after(b: &[u8], j: usize) -> bool {
    j >= b.len() || !b[j].is_ascii_alphanumeric()
}

fn looks_like_year(v: u32, digits: usize) -> bool {
    digits == 4 && (1900..=2100).contains(&v)
}

/// Find an episode marker. `loose` also accepts markers without a season ("EP09", "E09",
/// "Episode 9") and, with `absolute`, the anime style "Title - 10".
///
/// Explicit season markers: `S01E02`, `S01 E02`, `S01.E02`, `s1e2`, `1x02`, `S02 - 10`.
pub(crate) fn find_episode_marker(text: &str, loose: bool, absolute: bool) -> Option<EpisodeMarker> {
    let up = text.to_ascii_uppercase();
    let b = up.as_bytes();
    let n = b.len();
    let skip_seps = |mut k: usize, max: usize| {
        let start = k;
        while k < n && k - start < max && matches!(b[k], b' ' | b'.' | b'_' | b'-') {
            k += 1;
        }
        k
    };
    // S01E02 / S01 E02 / S01.E02 / S02 - 10
    for i in 0..n {
        if b[i] != b'S' || !boundary_before(b, i) {
            continue;
        }
        let (sv, sd) = read_digits(b, i + 1, 3);
        if sd == 0 {
            continue;
        }
        let after_s = i + 1 + sd;
        let k = skip_seps(after_s, 3);
        if k < n && b[k] == b'E' {
            let (ev, ed) = read_digits(b, k + 1, 4);
            if ed > 0 {
                return Some(EpisodeMarker { season: Some(sv), episode: ev, start: i, end: k + 1 + ed });
            }
        }
        // "S02 - 10": season, a dash, then the episode.
        let mut k = after_s;
        while k < n && b[k] == b' ' {
            k += 1;
        }
        if k < n && b[k] == b'-' {
            let k2 = skip_seps(k + 1, 3);
            let (ev, ed) = read_digits(b, k2, 4);
            if ed > 0 && boundary_after(b, k2 + ed) && !looks_like_year(ev, ed) {
                return Some(EpisodeMarker { season: Some(sv), episode: ev, start: i, end: k2 + ed });
            }
        }
    }
    // 1x02
    for i in 0..n {
        if !b[i].is_ascii_digit() || !boundary_before(b, i) {
            continue;
        }
        let (sv, sd) = read_digits(b, i, 2);
        let j = i + sd;
        if sd > 0 && j < n && b[j] == b'X' {
            let (ev, ed) = read_digits(b, j + 1, 3);
            if ed >= 2 && boundary_after(b, j + 1 + ed) {
                return Some(EpisodeMarker { season: Some(sv), episode: ev, start: i, end: j + 1 + ed });
            }
        }
    }
    if !loose {
        return None;
    }
    // EP09 / E09 / Episode 9
    for i in 0..n {
        if !boundary_before(b, i) {
            continue;
        }
        for pre in [&b"EPISODE"[..], &b"EP"[..], &b"E"[..]] {
            if !b[i..].starts_with(pre) {
                continue;
            }
            let k = skip_seps(i + pre.len(), 2);
            let (ev, ed) = read_digits(b, k, 4);
            if ed > 0 && boundary_after(b, k + ed) && !looks_like_year(ev, ed) {
                return Some(EpisodeMarker { season: None, episode: ev, start: i, end: k + ed });
            }
        }
    }
    // "Title - 10" (anime releases number episodes across the whole show).
    if absolute {
        let mut i = 0;
        while let Some(off) = up[i..].find(" - ") {
            let k = i + off + 3;
            let (ev, ed) = read_digits(b, k, 4);
            if ed > 0 && boundary_after(b, k + ed) && !looks_like_year(ev, ed) {
                return Some(EpisodeMarker { season: None, episode: ev, start: i + off, end: k + ed });
            }
            i = k;
        }
    }
    None
}

/// The show or film name in a release name, cut around its episode marker:
/// "Show - S01E02 - Name [1080p]" → "Show", "S01 E02 - Show [Sub]" → "Show".
fn title_around_marker(src: &str, marker: Option<EpisodeMarker>) -> String {
    let is_sep = |c: char| c == ' ' || c == '-' || c == '.' || c == '_';
    let mut t = match marker {
        Some(m) if !src[..m.start].trim_matches(is_sep).is_empty() => src[..m.start].to_string(),
        Some(m) => src[m.end..].to_string(),
        None => src.to_string(),
    };
    if let Some(idx) = t.find('[') {
        t.truncate(idx);
    }
    // Drop a trailing "(2019)" and anything after a remaining episode title separator.
    let mut out = t.replace(['.', '_'], " ");
    if let Some(open) = out.rfind('(') {
        let inner: String = out[open + 1..].chars().take_while(|c| c.is_ascii_digit()).collect();
        if inner.len() == 4 {
            out.truncate(open);
        }
    }
    out.trim_matches(is_sep).trim().to_string()
}

/// The shared key for every file of one local show (or one local film), so a season found on
/// disk is one Vault card, not one card per file.
pub(crate) fn local_vault_key(media_kind: &str, is_film: bool, title: &str, year: Option<u32>) -> String {
    let mut slug = String::with_capacity(title.len());
    let mut dash = false;
    for ch in title.chars().flat_map(char::to_lowercase) {
        if ch.is_alphanumeric() {
            slug.push(ch);
            dash = false;
        } else if !dash && !slug.is_empty() {
            slug.push('-');
            dash = true;
        }
    }
    let slug = slug.trim_end_matches('-');
    let slug = if slug.is_empty() { "untitled" } else { slug };
    if is_film {
        match year {
            Some(y) => format!("local:movie:{slug}-{y}"),
            None => format!("local:movie:{slug}"),
        }
    } else {
        let lane = if media_kind == "anime" { "anime" } else { "tv" };
        format!("local:{lane}:{slug}")
    }
}

/// Files adopted from disk before episode markers like "S01 E02" or "S02 - 10" were understood
/// became one film per file. Re-read them, and give every local file of a show one shared key.
/// Returns how many entries changed. File moves are left to the next organize pass.
pub(crate) fn normalize_local_vault_entries(root: &Path, items: &mut [DownloadedEntry]) -> usize {
    let mut changed = 0usize;
    for it in items.iter_mut() {
        if it.provider_id != "local-vault" {
            continue;
        }
        if it.episode.is_none() {
            let parsed = parse_vault_filename(&clean_native_path(&it.file_path), root);
            if parsed.episode.is_some() && !parsed.title.is_empty() && parsed.title != "Untitled" {
                it.title = parsed.title;
                it.season = parsed.season.or(Some(1));
                it.episode = parsed.episode;
                it.is_film = false;
                if it.media_kind == "movie" {
                    it.media_kind = if parsed.media_kind == "movie" { "tv".into() } else { parsed.media_kind };
                }
                changed += 1;
            }
        }
        let key = local_vault_key(&it.media_kind, it.is_film, &it.title, it.year);
        if it.canonical_key != key || it.media_key != key {
            it.canonical_key = key.clone();
            it.media_key = key;
            changed += 1;
        }
    }
    changed
}

pub(crate) fn parse_vault_filename(path: &Path, root: &Path) -> ParsedVaultFile {
    let rel = path.strip_prefix(root).unwrap_or(path);
    let comps: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    let bucket_low = comps.first().map(|s| s.to_ascii_lowercase()).unwrap_or_default();
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .trim()
        .to_string();
    let stem_low = stem.to_ascii_lowercase();

    let quality = if stem_low.contains("2160") || stem_low.contains("4k") {
        Some(2160)
    } else if stem_low.contains("1440") {
        Some(1440)
    } else if stem_low.contains("1080") {
        Some(1080)
    } else if stem_low.contains("720") {
        Some(720)
    } else if stem_low.contains("480") {
        Some(480)
    } else if stem_low.contains("360") {
        Some(360)
    } else {
        None
    };

    let audio = if stem_low.contains("[dual audio]") || stem_low.contains("dual-audio") {
        Some("dual".to_string())
    } else if stem_low.contains("[dub]") {
        Some("dub".to_string())
    } else if stem_low.contains("[sub]") {
        Some("sub".to_string())
    } else {
        None
    };

    let in_movies = bucket_low == "movies";
    let anime_hint = bucket_low == "anime" || stem_low.contains("[sub]") || stem_low.contains("[dub]") || stem_low.contains("dual");
    // The file name first; a bare "EP09" or "Title - 10" only counts outside the Movies folder, so a
    // film called "… Episode 1" isn't split into a show.
    let stem_marker = find_episode_marker(&stem, !in_movies, !in_movies && anime_hint);
    let folder_marker = || {
        comps[..comps.len().saturating_sub(1)]
            .iter()
            .find_map(|c| find_episode_marker(c, false, false))
    };
    let marker = stem_marker.or_else(folder_marker);
    let mut season = marker.and_then(|m| m.season);
    let episode = marker.map(|m| m.episode);
    if season.is_none() {
        for c in &comps {
            let low = c.to_ascii_lowercase();
            if let Some(rest) = low.strip_prefix("season ") {
                if let Ok(n) = rest.trim().parse::<u32>() {
                    season = Some(n);
                    break;
                }
            } else if low == "specials" {
                season = Some(0);
                break;
            }
        }
    }

    let is_film = if episode.is_some() || bucket_low == "series" || bucket_low == "anime" {
        false
    } else if in_movies {
        true
    } else {
        season.is_none()
    };

    let media_kind = if bucket_low == "anime" || audio.is_some() {
        "anime".to_string()
    } else if is_film {
        "movie".to_string()
    } else {
        "tv".to_string()
    };

    let mut year: Option<u32> = None;
    for candidate in comps.iter().rev() {
        for part in candidate.split(['(', ')', '.', ' ', '[', ']', '-', '_']) {
            if part.len() == 4 {
                if let Ok(y) = part.parse::<u32>() {
                    if (1900..=2100).contains(&y) {
                        year = Some(y);
                        break;
                    }
                }
            }
        }
        if year.is_some() {
            break;
        }
    }

    // Extract title from folder name when organized under Movies/Series/Anime/<Title (Year)>,
    // otherwise strip SxxExx / [Tags] / (Year) from filename stem.
    let raw_title_src = if comps.len() >= 3 && matches!(bucket_low.as_str(), "movies" | "series" | "anime") {
        comps[1].clone()
    } else {
        stem.clone()
    };
    let src_marker = find_episode_marker(&raw_title_src, !in_movies, !in_movies && anime_hint);
    let mut cleaned_title = title_around_marker(&raw_title_src, src_marker);
    if let Some(y) = year {
        cleaned_title = cleaned_title.replace(&format!("({y})"), "");
    }
    // A name that was only a marker ("EP09"): fall back to the nearest folder that names something.
    if cleaned_title.trim().is_empty() {
        for c in comps[..comps.len().saturating_sub(1)].iter().rev() {
            let low = c.to_ascii_lowercase();
            if matches!(low.as_str(), "movies" | "series" | "anime" | "specials") || low.starts_with("season ") {
                continue;
            }
            let t = title_around_marker(c, find_episode_marker(c, true, false));
            if !t.is_empty() {
                cleaned_title = t;
                break;
            }
        }
    }
    let title = sanitize_component(cleaned_title.trim().trim_end_matches('-').trim());

    ParsedVaultFile {
        title,
        media_kind,
        is_film,
        year,
        season,
        episode,
        audio,
        quality,
    }
}

pub(crate) fn infer_direct_ext(url: &str, content_type: Option<&str>) -> &'static str {
    let path_part = url.split(['?', '#']).next().unwrap_or("");
    if let Some(ext) = path_part.rsplit('.').next() {
        let lower = ext.to_ascii_lowercase();
        if matches!(lower.as_str(), "mp4" | "mkv" | "webm" | "m4v" | "mov") {
            return normalize_video_ext(&lower);
        }
    }
    if let Some(ct) = content_type {
        let lower = ct.to_ascii_lowercase();
        if lower.contains("matroska") {
            return "mkv";
        }
        if lower.contains("webm") {
            return "webm";
        }
        if lower.contains("quicktime") {
            return "mov";
        }
    }
    "mp4"
}

pub(crate) fn resolve_target_paths(root: &Path, req: &DownloadStartReq, ext: &str) -> (PathBuf, PathBuf) {
    let safe_ext = normalize_video_ext(ext);
    let safe_title = sanitize_component(&req.title);
    let show_dir = title_folder_name(&req.title, req.year);
    let q_tag = req.quality.filter(|&q| q >= 240).map(|q| format!("[{q}p]"));

    if req.is_film || req.media_kind == "movie" {
        let folder = root.join("Movies").join(&show_dir);
        let mut tags = String::new();
        if req.media_kind == "anime" {
            if let Some(a) = audio_tag(req.audio.as_deref()) {
                tags.push_str(&format!(" {a}"));
            }
        }
        if let Some(q) = q_tag {
            tags.push_str(&format!(" {q}"));
        }
        // A long title gives way, never the tags: they tell two saved versions apart.
        let stem = sanitize_component(&format!("{}{tags}", clip_name(&show_dir, MAX_NAME_BYTES - tags.len())));
        let file = folder.join(format!("{stem}.{safe_ext}"));
        return (folder, file);
    }

    let root_bucket = if req.media_kind == "anime" { "Anime" } else { "Series" };
    let season_num = req.season.unwrap_or(1);
    let ep_num = req.episode.unwrap_or(1);
    let season_dir = if season_num == 0 {
        "Specials".to_string()
    } else {
        format!("Season {season_num:02}")
    };
    let folder = root.join(root_bucket).join(&show_dir).join(season_dir);

    let marker = format!(" - S{season_num:02}E{ep_num:02}");
    let mut ep_name = String::new();
    if let Some(ep_title) = req.episode_title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let clean_ep = sanitize_component(ep_title);
        let generic = clean_ep.eq_ignore_ascii_case(&format!("Episode {ep_num}"));
        if !generic && clean_ep != "Untitled" {
            let short_ep = if clean_ep.len() > 48 {
                let cut = stream::floor_char_boundary(&clean_ep, 48);
                clean_ep[..cut].trim().to_string()
            } else {
                clean_ep
            };
            if !short_ep.is_empty() {
                ep_name = format!(" - {short_ep}");
            }
        }
    }
    let mut tags = String::new();
    if req.media_kind == "anime" {
        if let Some(a) = audio_tag(req.audio.as_deref()) {
            tags.push_str(&format!(" {a}"));
        }
    }
    if let Some(q) = q_tag {
        tags.push_str(&format!(" {q}"));
    }
    // What is too long gives way in this order: the episode's name, then the title. The number and
    // the tags always stay, or a whole season would share one file name.
    let room = MAX_NAME_BYTES.saturating_sub(marker.len() + tags.len());
    let clipped = clip_name(&ep_name, room.saturating_sub(safe_title.len()));
    // A stub of a name says nothing.
    let ep_name = if clipped != ep_name && clipped.len() < 10 { String::new() } else { clipped };
    let short_title = clip_name(&safe_title, room - ep_name.len());
    let clean_stem = sanitize_component(&format!("{short_title}{marker}{ep_name}{tags}"));
    let file = folder.join(format!("{clean_stem}.{safe_ext}"));
    (folder, file)
}

/* ----------------------------------------------------------- HLS playlists */

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HlsVariant {
    pub uri: String,
    pub bandwidth: u64,
    pub height: Option<u32>,
    pub audio_group: Option<String>,
    #[serde(default)]
    pub subtitles_group: Option<String>,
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

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HlsSubtitleRendition {
    pub group_id: String,
    pub uri: String,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default)]
    pub autoselect: bool,
    #[serde(default)]
    pub forced: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HlsAudioRendition {
    pub group_id: String,
    pub uri: String,
    pub language: Option<String>,
    pub is_default: bool,
    pub autoselect: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HlsKeySpec {
    pub method: String,
    pub uri: Option<String>,
    pub iv: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HlsSegment {
    pub index: usize,
    pub uri: String,
    pub duration: f64,
    pub byte_range: Option<(u64, u64)>,
    pub discontinuity: bool,
    pub key: Option<HlsKeySpec>,
    pub map_uri: Option<String>,
    /// Where the init part sits when it shares its file with the video: (offset, length).
    #[serde(default)]
    pub map_range: Option<(u64, u64)>,
}

impl HlsSegment {
    /// Names one init part: several can sit in the same file.
    fn map_key(&self) -> Option<String> {
        let uri = self.map_uri.as_ref()?;
        Some(match self.map_range {
            Some((off, len)) => format!("{uri}#bytes={off}+{len}"),
            None => uri.clone(),
        })
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HlsMediaPlaylist {
    pub target_duration: u32,
    pub media_sequence: u64,
    pub segments: Vec<HlsSegment>,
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

fn parse_attr_list(raw: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i < len {
        while i < len && matches!(bytes[i], b' ' | b'\t' | b',') {
            i += 1;
        }
        let key_start = i;
        while i < len && bytes[i] != b'=' && bytes[i] != b',' {
            i += 1;
        }
        if i >= len || bytes[i] != b'=' {
            continue;
        }
        let key = raw[key_start..i].trim().to_ascii_uppercase();
        i += 1; // skip '='
        let val = if i < len && bytes[i] == b'"' {
            i += 1;
            let start = i;
            while i < len && bytes[i] != b'"' {
                i += 1;
            }
            let s = raw[start..i].to_string();
            if i < len {
                i += 1;
            }
            s
        } else {
            let start = i;
            while i < len && bytes[i] != b',' {
                i += 1;
            }
            raw[start..i].trim().to_string()
        };
        if !key.is_empty() {
            map.insert(key, val);
        }
    }
    map
}

fn infer_height_from_hint(name_attr: Option<&str>, uri: &str) -> Option<u32> {
    // Strip query string / fragment so CDN tokens (e.g. `?k=v4k9a`) never false-match resolutions.
    let clean_uri = uri.split(['?', '#']).next().unwrap_or(uri);
    let hay = format!("{} {}", name_attr.unwrap_or(""), clean_uri).to_ascii_lowercase();
    let tokens: Vec<&str> = hay
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    // Pass 1: explicit resolution tokens (e.g. "2160p", "4k", "1080p", "720p", "480p", "360p").
    for (needle, h) in [
        ("2160p", 2160),
        ("4k", 2160),
        ("uhd", 2160),
        ("1440p", 1440),
        ("1080p", 1080),
        ("720p", 720),
        ("640p", 640),
        ("576p", 576),
        ("480p", 480),
        ("360p", 360),
    ] {
        if tokens.contains(&needle) {
            return Some(h);
        }
    }
    // Pass 2: bare numeric tokens ("2160", "1080", "720", "480", "360") as whole path/name tokens.
    for (needle, h) in [
        ("2160", 2160),
        ("1440", 1440),
        ("1080", 1080),
        ("720", 720),
        ("480", 480),
        ("360", 360),
    ] {
        if tokens.contains(&needle) {
            return Some(h);
        }
    }
    None
}

fn is_audio_only_stream_inf(attrs: &HashMap<String, String>) -> bool {
    if attrs.contains_key("RESOLUTION") {
        return false;
    }
    let Some(codecs) = attrs.get("CODECS") else {
        return false;
    };
    let parts: Vec<String> = codecs
        .split(',')
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        return false;
    }
    let has_video = parts.iter().any(|c| {
        c.starts_with("avc")
            || c.starts_with("hvc")
            || c.starts_with("hev")
            || c.starts_with("av01")
            || c.starts_with("vp09")
            || c.starts_with("vp8")
            || c.starts_with("vp9")
            || c.starts_with("dvh")
            || c.starts_with("mp4v")
    });
    let has_audio = parts.iter().any(|c| {
        c.starts_with("mp4a")
            || c.starts_with("ac-3")
            || c.starts_with("ec-3")
            || c.starts_with("opus")
            || c.starts_with("flac")
            || c.starts_with("vorbis")
    });
    has_audio && !has_video
}

/// A master playlist's variants, audio renditions and subtitle renditions.
pub(crate) type MasterPlaylist = (Vec<HlsVariant>, Vec<HlsAudioRendition>, Vec<HlsSubtitleRendition>);

pub(crate) fn parse_master_playlist_full(
    text: &str,
    base_url: &str,
) -> Result<MasterPlaylist, String> {
    let base = url::Url::parse(base_url).map_err(|e| format!("Invalid master playlist URL: {e}"))?;
    let mut variants = Vec::new();
    let mut audios = Vec::new();
    let mut subtitles = Vec::new();
    let mut pending_inf: Option<HashMap<String, String>> = None;

    for raw_line in text.lines() {
        let line = raw_line.trim().trim_start_matches('\u{feff}').trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA:") {
            let attrs = parse_attr_list(rest);
            let media_type = attrs.get("TYPE").map(String::as_str);
            if media_type == Some("AUDIO") {
                if let (Some(group_id), Some(uri)) = (attrs.get("GROUP-ID"), attrs.get("URI")) {
                    if !uri.trim().is_empty() {
                        audios.push(HlsAudioRendition {
                            group_id: group_id.clone(),
                            uri: stream::resolve(&base, uri),
                            language: attrs.get("LANGUAGE").cloned(),
                            is_default: attrs.get("DEFAULT").map(String::as_str) == Some("YES"),
                            autoselect: attrs.get("AUTOSELECT").map(String::as_str) == Some("YES"),
                        });
                    }
                }
            } else if media_type == Some("SUBTITLES") {
                if let (Some(group_id), Some(uri)) = (attrs.get("GROUP-ID"), attrs.get("URI")) {
                    if !uri.trim().is_empty() {
                        subtitles.push(HlsSubtitleRendition {
                            group_id: group_id.clone(),
                            uri: stream::resolve(&base, uri),
                            language: attrs.get("LANGUAGE").cloned(),
                            name: attrs.get("NAME").cloned(),
                            is_default: attrs.get("DEFAULT").map(String::as_str) == Some("YES"),
                            autoselect: attrs.get("AUTOSELECT").map(String::as_str) == Some("YES"),
                            forced: attrs.get("FORCED").map(String::as_str) == Some("YES"),
                        });
                    }
                }
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            pending_inf = Some(parse_attr_list(rest));
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if let Some(attrs) = pending_inf.take() {
            if is_audio_only_stream_inf(&attrs) {
                continue;
            }
            let bandwidth = attrs
                .get("BANDWIDTH")
                .or_else(|| attrs.get("AVERAGE-BANDWIDTH"))
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            let height = attrs
                .get("RESOLUTION")
                .and_then(|r| {
                    let mut parts = r.split(['x', 'X']);
                    let w = parts.next().and_then(|s| s.trim().parse::<u32>().ok());
                    let h = parts.next().and_then(|s| s.trim().parse::<u32>().ok());
                    normalize_video_resolution(w, h).or(h)
                })
                .or_else(|| infer_height_from_hint(attrs.get("NAME").map(String::as_str), line));
            let audio_group = attrs.get("AUDIO").cloned();
            let subtitles_group = attrs.get("SUBTITLES").cloned();
            variants.push(HlsVariant {
                uri: stream::resolve(&base, line),
                bandwidth,
                height,
                audio_group,
                subtitles_group,
            });
        }
    }

    Ok((variants, audios, subtitles))
}

#[cfg(test)]
pub(crate) fn parse_master_playlist(text: &str, base_url: &str) -> Result<(Vec<HlsVariant>, Vec<HlsAudioRendition>), String> {
    let (variants, audios, _) = parse_master_playlist_full(text, base_url)?;
    Ok((variants, audios))
}

pub(crate) fn select_hls_variant(variants: &[HlsVariant], preferred_quality: Option<u32>) -> Option<&HlsVariant> {
    if variants.is_empty() {
        return None;
    }
    let pref = preferred_quality.filter(|&q| q > 0);
    if let Some(cap) = pref {
        let within: Vec<&HlsVariant> = variants
            .iter()
            .filter(|v| v.height.is_some_and(|h| h <= cap))
            .collect();
        if let Some(best) = within
            .into_iter()
            .max_by_key(|v| (v.height.unwrap_or(0), v.bandwidth))
        {
            // If `best` is strictly below `cap` (e.g. 480p) while an untagged variant has much
            // higher bandwidth (e.g. untagged 1080p rendition), prefer the untagged higher-bitrate
            // variant rather than locking onto SD.
            let best_h = best.height.unwrap_or(0);
            if best_h < cap {
                if let Some(untagged_hi) = variants
                    .iter()
                    .filter(|v| v.height.is_none() && v.bandwidth > best.bandwidth.saturating_mul(3) / 2)
                    .max_by_key(|v| v.bandwidth)
                {
                    return Some(untagged_hi);
                }
            }
            return Some(best);
        }
        // When all tagged variants exceed the user's cap, pick the closest one above it rather than jumping to 4K.
        if let Some(closest_above) = variants
            .iter()
            .filter(|v| v.height.is_some())
            .min_by_key(|v| (v.height.unwrap_or(u32::MAX), std::cmp::Reverse(v.bandwidth)))
        {
            return Some(closest_above);
        }
        // Bandwidth-only master playlist (no RESOLUTION tags at all): honor lower quality caps
        // using realistic bitrate tiers instead of blindly grabbing max bitrate.
        let bw_cap: Option<u64> = if cap <= 360 {
            Some(900_000)
        } else if cap <= 480 {
            Some(1_600_000)
        } else if cap <= 720 {
            Some(3_800_000)
        } else if cap <= 1080 {
            Some(8_500_000)
        } else {
            None
        };
        if let Some(max_bw) = bw_cap {
            if let Some(best_bw) = variants
                .iter()
                .filter(|v| v.bandwidth > 0 && v.bandwidth <= max_bw)
                .max_by_key(|v| v.bandwidth)
            {
                return Some(best_bw);
            }
            if let Some(lowest_bw) = variants
                .iter()
                .filter(|v| v.bandwidth > 0)
                .min_by_key(|v| v.bandwidth)
            {
                return Some(lowest_bw);
            }
        }
    }
    variants
        .iter()
        .max_by_key(|v| (v.height.unwrap_or(0), v.bandwidth))
}

pub(crate) fn normalize_video_resolution(width: Option<u32>, height: Option<u32>) -> Option<u32> {
    let w = width.unwrap_or(0);
    let h = height.unwrap_or(0);
    // A frame wider than 16:9 whose height is exactly a standard height is that resolution:
    // 2582x1080 or 2560x1080 is 1080p stretched wide, not 1440p. (Scope 1440p is 2560x1072, so
    // the width rule below still catches real wide masters.) Without this, two encodes of the
    // same 1080p episode were labelled 1080p and 1440p, and a season read as mixed.
    if h > 0 && u64::from(w) * 9 > u64::from(h) * 16 {
        for std_h in [2160u32, 1440, 1080, 720, 480] {
            if h.abs_diff(std_h) * 1000 <= std_h * 5 {
                return Some(std_h);
            }
        }
    }
    if w >= 3800 || h >= 2000 {
        return Some(2160);
    }
    if w >= 2500 || h >= 1400 {
        return Some(1440);
    }
    if w >= 1880 || h >= 1040 {
        return Some(1080);
    }
    if w >= 1240 || h >= 700 {
        return Some(720);
    }
    if h >= 560 {
        return Some(h);
    }
    if w >= 820 || h >= 460 {
        return Some(480);
    }
    if h >= 240 {
        return Some(h);
    }
    None
}

fn fallback_is_already_tried(job: &DownloadJob, fb: &DownloadFallbackSource, is_quality_mismatch: bool) -> bool {
    let url_low = fb.url.to_ascii_lowercase();
    if url_low == job.url.to_ascii_lowercase()
        || job.tried_urls.iter().any(|u| u.eq_ignore_ascii_case(&url_low))
    {
        return true;
    }
    // Multi-addon (`stremio`) and different-quality candidates from the same provider are distinct
    // fallbacks; only collapse same-provider same-quality mirrors after transport failures.
    if is_quality_mismatch || fb.provider_id == "stremio" {
        return false;
    }
    if fb.quality.is_some() && job.quality.is_some() && fb.quality != job.quality {
        return false;
    }
    job.tried_providers.iter().any(|p| p == &fb.provider_id)
}

fn has_better_untried_fallback(job: &DownloadJob, actual_h: u32, target: u32) -> bool {
    job.fallbacks.iter().any(|fb| {
        !fallback_is_already_tried(job, fb, true)
            && stream::validate_http_url(&fb.url).is_ok()
            && if actual_h < target {
                fb.quality.is_none_or(|q| q > actual_h)
            } else {
                // Actual overshot target (e.g. 1080p/4K when user wanted 720p/480p): prefer any
                // adaptive stream or any source at/closer to target.
                fb.kind == "hls" || fb.kind == "dash" || fb.quality.is_none_or(|q| q <= target || q < actual_h)
            }
    })
}

fn should_reject_quality_mismatch(job: &DownloadJob, actual_h: u32, target: u32) -> bool {
    if actual_h == target {
        return false;
    }
    let policy = normalize_quality_policy(job.quality_policy.as_deref());
    let has_better = has_better_untried_fallback(job, actual_h, target);
    // Either direction is a substitution. Under "ask" and "strict" a different resolution is
    // never taken silently: better-matching fallbacks are tried first, then the job is held for
    // the user ("ask") or fails ("strict"). Only "best" accepts whatever is closest.
    // (Overshoot used to be accepted under "ask", which mixed 720p and 1080p in one season.)
    policy != "best" || has_better
}

fn is_closer_quality_to_target(candidate_h: u32, current_best_h: u32, target: u32) -> bool {
    let cand_le = candidate_h <= target;
    let best_le = current_best_h <= target;
    match (cand_le, best_le) {
        (true, false) => true,
        (false, true) => false,
        (true, true) => candidate_h > current_best_h,
        (false, false) => candidate_h < current_best_h,
    }
}

fn fallback_from_job(job: &DownloadJob, verified_quality: Option<u32>) -> DownloadFallbackSource {
    DownloadFallbackSource {
        provider_id: job.provider_id.clone(),
        provider_name: job.provider_name.clone(),
        url: job.url.clone(),
        kind: job.kind.clone(),
        headers: job.headers.clone(),
        quality: verified_quality.or(job.resolved_quality).or(job.quality),
        subtitles: job.subtitles.clone(),
    }
}

fn apply_deferred_low_res_fallback(job: &mut DownloadJob, src: DownloadFallbackSource, actual_h: u32) {
    job.provider_id = src.provider_id;
    job.provider_name = src.provider_name;
    job.url = src.url;
    job.kind = src.kind;
    job.headers = src.headers;
    job.quality = Some(actual_h);
    job.resolved_quality = Some(actual_h);
    job.quality_verified = true;
    job.video_codec = None;
    job.subtitles = src.subtitles;
    job.bytes_downloaded = 0;
    job.total_bytes = None;
    job.segments_done = None;
    job.segments_total = None;
    job.speed_bps = 0;
    job.eta_sec = None;
    job.percent = 0.0;
    job.error = None;
    job.file_path = None;
    job.finished = None;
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

/// Windows words its errors in the viewer's language, so the codes count too: 39/112 (and 28
/// elsewhere) disk full, 3/21/1167 the drive is gone, 5/19/32/33 not writable or in use.
fn has_os_error(low: &str, codes: &[u32]) -> bool {
    codes.iter().any(|c| low.contains(&format!("(os error {c})")))
}

fn is_disk_full(low: &str) -> bool {
    low.contains("no space") || low.contains("disk full") || low.contains("not enough space") || has_os_error(low, &[28, 39, 112])
}

fn is_drive_gone(low: &str) -> bool {
    has_os_error(low, &[3, 21, 1167])
}

/// What the viewer reads for a download that failed.
fn shown_error(msg: String) -> String {
    let low = msg.to_ascii_lowercase();
    if is_disk_full(&low) {
        "Disk full: free some space on the downloads drive, then retry".into()
    } else if is_drive_gone(&low) {
        "The downloads folder can't be reached: check that its drive is connected, then retry".into()
    } else {
        msg
    }
}

/// The connection failed, as opposed to a server that answered and refused.
fn is_connection_error(msg: &str) -> bool {
    [
        "Download request failed",
        "Server connection timed out",
        "Stream interrupted",
        "Transfer stalled (no data",
        "The server stopped early",
        "Segment request failed",
        "Segment read error",
        "Segment stalled",
        "Failed to fetch playlist",
        "Failed reading playlist",
    ]
    .iter()
    .any(|p| msg.starts_with(p))
}

/// Whether anything out there answers: the app's own services, or a server of this download (the
/// first two are blocked in some countries).
async fn internet_reachable(job: &DownloadJob) -> bool {
    let own = std::iter::once(&job.url).chain(job.fallbacks.iter().map(|f| &f.url)).take(3).cloned();
    let mut probes = tokio::task::JoinSet::new();
    for url in REACHABILITY_URLS.iter().map(|u| u.to_string()).chain(own) {
        probes.spawn(async move {
            if stream::validate_http_url(&url).is_err() {
                return false;
            }
            download_client().head(&url).timeout(Duration::from_secs(5)).send().await.is_ok()
        });
    }
    while let Some(res) = probes.join_next().await {
        if res.unwrap_or(false) {
            return true;
        }
    }
    false
}

/// How often this server has been tried again since data last arrived.
#[derive(Default)]
struct SameServerTries {
    count: u32,
    most_bytes: u64,
}

impl SameServerTries {
    /// Whether to go on with the same server, `bytes` into the download.
    fn again(&mut self, bytes: u64) -> bool {
        if bytes >= self.most_bytes.saturating_add(FRESH_PROGRESS_BYTES) {
            self.count = 0;
        }
        self.most_bytes = self.most_bytes.max(bytes);
        self.count += 1;
        self.count <= SAME_SERVER_RETRIES
    }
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

pub(crate) fn is_local_fatal_error(msg: &str) -> bool {
    let low = msg.to_ascii_lowercase();
    is_disk_full(&low)
        || is_drive_gone(&low)
        || has_os_error(&low, &[5, 19, 32, 33])
        || low.contains("permission denied")
        || low.contains("access is denied")
        || low.contains("read-only")
        || low.contains("outside the downloads folder")
        || low.contains("disk write error")
        || low.contains("could not finalize file")
}

fn norm_sub_lang_key(lang: &str) -> String {
    let base = lang
        .trim()
        .split(['-', '_'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    canon_lang_code(&base).to_string()
}

fn canon_lang_code(code: &str) -> &str {
    match code {
        "eng" | "english" => "en",
        "jpn" | "jp" | "japanese" => "ja",
        "spa" | "esp" | "spanish" => "es",
        "fra" | "fre" | "french" => "fr",
        "deu" | "ger" | "german" => "de",
        "por" | "portuguese" => "pt",
        "ita" | "italian" => "it",
        "ara" | "arabic" => "ar",
        "kor" | "korean" => "ko",
        "zho" | "chi" | "zh" | "chinese" => "zh",
        "rus" | "russian" => "ru",
        "hin" | "hindi" => "hi",
        "tur" | "turkish" => "tr",
        "pol" | "polish" => "pl",
        "nld" | "dut" | "dutch" => "nl",
        "ind" | "indonesian" => "id",
        "vie" | "vietnamese" => "vi",
        "tha" | "thai" => "th",
        other => other,
    }
}

pub(crate) fn merge_subtitles_for_failover(
    prev: &[DownloadSubtitleReq],
    next: Vec<DownloadSubtitleReq>,
) -> Vec<DownloadSubtitleReq> {
    if next.is_empty() {
        return prev.iter().take(MAX_SUBTITLE_TRACKS).cloned().collect();
    }
    let mut out = Vec::with_capacity(MAX_SUBTITLE_TRACKS);
    let mut seen_urls = HashSet::new();
    let mut seen_lang_forced = HashSet::new();

    for sub in next {
        if out.len() >= MAX_SUBTITLE_TRACKS {
            return out;
        }
        let url_key = sub.url.to_ascii_lowercase();
        if !url_key.is_empty() && !seen_urls.insert(url_key) {
            continue;
        }
        let lk = (norm_sub_lang_key(&sub.lang), sub.is_forced.unwrap_or(false));
        if !lk.0.is_empty() && lk.0 != "und" {
            seen_lang_forced.insert(lk);
        }
        out.push(sub);
    }

    for sub in prev {
        if out.len() >= MAX_SUBTITLE_TRACKS {
            break;
        }
        let has_inline = sub.content.as_deref().is_some_and(|c| !c.trim().is_empty());
        let lk = (norm_sub_lang_key(&sub.lang), sub.is_forced.unwrap_or(false));
        let lang_needed = !lk.0.is_empty() && lk.0 != "und" && !seen_lang_forced.contains(&lk);
        if !has_inline && !lang_needed {
            continue;
        }
        let url_key = sub.url.to_ascii_lowercase();
        if !url_key.is_empty() && !seen_urls.insert(url_key) {
            continue;
        }
        if !lk.0.is_empty() && lk.0 != "und" {
            seen_lang_forced.insert(lk);
        }
        out.push(sub.clone());
    }
    out
}

pub(crate) fn advance_job_to_next_fallback(
    job: &mut DownloadJob,
    failed_reason: &str,
) -> Option<(String, String)> {
    let prev_name = job.provider_name.clone();
    let prev_id = job.provider_id.clone();
    let prev_url_low = job.url.to_ascii_lowercase();
    if !job.tried_urls.iter().any(|u| u.eq_ignore_ascii_case(&prev_url_low)) {
        job.tried_urls.push(prev_url_low);
    }
    let is_quality_mismatch = failed_reason.contains("available (want ");
    if !is_quality_mismatch && !job.tried_providers.iter().any(|p| p == &prev_id) {
        job.tried_providers.push(prev_id);
    }
    let clean_reason = failed_reason.trim();
    if !clean_reason.is_empty() {
        let clipped = if clean_reason.len() > 80 {
            let cut = stream::floor_char_boundary(clean_reason, 80);
            format!("{}…", &clean_reason[..cut])
        } else {
            clean_reason.to_string()
        };
        job.failover_notes.push(format!("{prev_name}: {clipped}"));
    }

    while !job.fallbacks.is_empty() {
        let next = job.fallbacks.remove(0);
        if fallback_is_already_tried(job, &next, is_quality_mismatch) {
            continue;
        }
        if stream::validate_http_url(&next.url).is_err() {
            continue;
        }
        job.provider_id = next.provider_id;
        job.provider_name = next.provider_name.clone();
        job.url = next.url;
        job.kind = next.kind;
        job.headers = next.headers;
        job.quality = next.quality;
        job.resolved_quality = None;
        job.quality_verified = false;
        job.video_codec = None;
        let prev_subs = std::mem::take(&mut job.subtitles);
        job.subtitles = merge_subtitles_for_failover(&prev_subs, next.subtitles);
        job.bytes_downloaded = 0;
        job.total_bytes = None;
        job.segments_done = None;
        job.segments_total = None;
        job.speed_bps = 0;
        job.eta_sec = None;
        job.percent = 0.0;
        job.error = None;
        job.file_path = None;
        job.finished = None;
        job.attempt_index = job.attempt_index.saturating_add(1);
        return Some((prev_name, next.provider_name));
    }
    None
}

fn select_audio_rendition<'a>(
    audios: &'a [HlsAudioRendition],
    group_id: Option<&str>,
    preferred_audio: Option<&str>,
) -> Option<&'a HlsAudioRendition> {
    let g = group_id?;
    let pool: Vec<&HlsAudioRendition> = audios.iter().filter(|a| a.group_id == g).collect();
    if pool.is_empty() {
        return None;
    }
    if let Some(want) = preferred_audio {
        let want_langs = if want.eq_ignore_ascii_case("dub") {
            ["en", "eng", "english"].as_slice()
        } else {
            ["ja", "jp", "jpn", "japanese"].as_slice()
        };
        if let Some(found) = pool.iter().copied().find(|a| {
            a.language
                .as_deref()
                .is_some_and(|l| want_langs.iter().any(|w| l.eq_ignore_ascii_case(w)))
        }) {
            return Some(found);
        }
    }
    pool.iter()
        .copied()
        .find(|a| a.is_default)
        .or_else(|| pool.iter().copied().find(|a| a.autoselect))
        .or_else(|| pool.first().copied())
}

fn parse_byte_range(raw: &str, prev_end: u64) -> Option<(u64, u64)> {
    let mut parts = raw.trim().splitn(2, '@');
    let len = parts.next()?.trim().parse::<u64>().ok()?;
    if len == 0 {
        return None;
    }
    let offset = match parts.next() {
        Some(off) => off.trim().parse::<u64>().ok()?,
        None => prev_end,
    };
    Some((offset, len))
}

pub(crate) fn parse_media_playlist(text: &str, base_url: &str) -> Result<HlsMediaPlaylist, String> {
    let base = url::Url::parse(base_url).map_err(|e| format!("Invalid playlist URL: {e}"))?;
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    if !trimmed.starts_with("#EXTM3U") {
        return Err("Upstream did not return a valid HLS playlist".into());
    }

    let mut target_duration = 6u32;
    let mut media_sequence = 0u64;
    let mut current_key: Option<HlsKeySpec> = None;
    let mut current_map: Option<String> = None;
    let mut current_map_range: Option<(u64, u64)> = None;
    let mut pending_dur: Option<f64> = None;
    let mut pending_range: Option<(u64, u64)> = None;
    let mut prev_range_end = 0u64;
    let mut discontinuity = false;
    let mut segments = Vec::new();

    for raw_line in trimmed.lines() {
        let line = raw_line.trim().trim_start_matches('\u{feff}').trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-TARGETDURATION:") {
            if let Ok(d) = rest.trim().parse::<f64>() {
                target_duration = d.ceil().max(1.0) as u32;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            if let Ok(seq) = rest.trim().parse::<u64>() {
                media_sequence = seq;
            }
            continue;
        }
        if line.starts_with("#EXT-X-SESSION-KEY:") || line.starts_with("#EXT-X-KEY:") {
            let rest = line.split_once(':').map(|(_, r)| r).unwrap_or("");
            let attrs = parse_attr_list(rest);
            let method = attrs
                .get("METHOD")
                .map(|m| m.trim().to_ascii_uppercase())
                .unwrap_or_default();
            let keyformat = attrs
                .get("KEYFORMAT")
                .map(|k| k.to_ascii_lowercase())
                .unwrap_or_default();
            let key_uri = attrs.get("URI").map(String::as_str).unwrap_or("");

            if method.starts_with("SAMPLE-AES")
                || keyformat.contains("widevine")
                || keyformat.contains("playready")
                || key_uri.to_ascii_lowercase().starts_with("skd:")
            {
                return Err("DRM-protected stream cannot be downloaded".into());
            }

            if line.starts_with("#EXT-X-KEY:") {
                if method == "NONE" || method.is_empty() {
                    current_key = None;
                } else if method == "AES-128" {
                    let resolved = if key_uri.is_empty() {
                        None
                    } else {
                        Some(stream::resolve(&base, key_uri))
                    };
                    current_key = Some(HlsKeySpec {
                        method,
                        uri: resolved,
                        iv: attrs.get("IV").cloned(),
                    });
                } else {
                    return Err(format!("Unsupported HLS encryption method: {method}"));
                }
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MAP:") {
            let attrs = parse_attr_list(rest);
            if let Some(uri) = attrs.get("URI") {
                current_map = Some(stream::resolve(&base, uri));
                current_map_range = attrs.get("BYTERANGE").and_then(|r| parse_byte_range(r, 0));
            }
            continue;
        }
        if line == "#EXT-X-DISCONTINUITY" {
            discontinuity = true;
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            let dur_str = rest.split(',').next().unwrap_or("0").trim();
            pending_dur = dur_str.parse::<f64>().ok().filter(|d| d.is_finite() && *d >= 0.0);
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            if let Some((off, len)) = parse_byte_range(rest, prev_range_end) {
                pending_range = Some((off, len));
                prev_range_end = off.saturating_add(len);
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }

        if let Some(dur) = pending_dur.take() {
            let idx = segments.len();
            segments.push(HlsSegment {
                index: idx,
                uri: stream::resolve(&base, line),
                duration: dur,
                byte_range: pending_range.take(),
                discontinuity,
                key: current_key.clone(),
                map_uri: current_map.clone(),
                map_range: current_map_range,
            });
            discontinuity = false;
        }
    }

    if segments.is_empty() {
        return Err("HLS playlist contains no playable segments".into());
    }

    Ok(HlsMediaPlaylist {
        target_duration,
        media_sequence,
        segments,
    })
}

pub(crate) fn segment_ext(uri: &str) -> &'static str {
    let path = uri.split(['?', '#']).next().unwrap_or("").to_ascii_lowercase();
    if path.ends_with(".m4s") {
        "m4s"
    } else if path.ends_with(".mp4") {
        "mp4"
    } else if path.ends_with(".aac") {
        "aac"
    } else {
        "ts"
    }
}

pub(crate) fn build_local_m3u8(
    playlist: &HlsMediaPlaylist,
    prefix: &str,
    map_files: &HashMap<String, String>,
    key_files: &HashMap<String, String>,
) -> String {
    let mut out = String::with_capacity(playlist.segments.len() * 64 + 128);
    out.push_str("#EXTM3U\n");
    out.push_str("#EXT-X-VERSION:6\n");
    out.push_str(&format!("#EXT-X-TARGETDURATION:{}\n", playlist.target_duration.max(1)));
    out.push_str(&format!("#EXT-X-MEDIA-SEQUENCE:{}\n", playlist.media_sequence));

    // The outer `None` is "nothing said yet": after a break the key has to be stated again, even "no key".
    let mut active_key: Option<Option<(Option<String>, Option<String>)>> = Some(None);
    let mut active_map: Option<String> = None;

    for seg in &playlist.segments {
        if seg.discontinuity {
            out.push_str("#EXT-X-DISCONTINUITY\n");
            active_key = None;
            active_map = None;
        }

        let desired_key = seg.key.as_ref().map(|k| {
            let local_uri = k
                .uri
                .as_ref()
                .and_then(|u| key_files.get(u))
                .cloned();
            (local_uri, k.iv.clone())
        });
        if active_key.as_ref() != Some(&desired_key) {
            match &desired_key {
                None => out.push_str("#EXT-X-KEY:METHOD=NONE\n"),
                Some((Some(uri), iv)) => {
                    if let Some(iv_val) = iv {
                        out.push_str(&format!("#EXT-X-KEY:METHOD=AES-128,URI=\"{uri}\",IV={iv_val}\n"));
                    } else {
                        out.push_str(&format!("#EXT-X-KEY:METHOD=AES-128,URI=\"{uri}\"\n"));
                    }
                }
                Some((None, _)) => out.push_str("#EXT-X-KEY:METHOD=NONE\n"),
            }
            active_key = Some(desired_key);
        }

        let desired_map = seg.map_key().and_then(|k| map_files.get(&k)).cloned();
        if desired_map != active_map {
            if let Some(ref map_file) = desired_map {
                out.push_str(&format!("#EXT-X-MAP:URI=\"{map_file}\"\n"));
            }
            active_map = desired_map;
        }

        out.push_str(&format!("#EXTINF:{:.6},\n", seg.duration));
        let ext = segment_ext(&seg.uri);
        out.push_str(&format!("{prefix}_{:06}.{ext}\n", seg.index));
    }
    out.push_str("#EXT-X-ENDLIST\n");
    out
}

/* ----------------------------------------------------------- store helpers */

fn meta_dir(root: &Path) -> PathBuf {
    root.join(".abixcine")
}

fn art_dir(root: &Path) -> PathBuf {
    meta_dir(root).join("art")
}

fn queue_path(root: &Path) -> PathBuf {
    meta_dir(root).join("queue.json")
}

fn index_path(root: &Path) -> PathBuf {
    meta_dir(root).join("index.json")
}

/// Writes `bytes` beside `path` and flushes it to disk, so the rename that follows can never leave a
/// file whose contents were still in memory when the power went.
fn write_beside(path: &Path, bytes: &[u8]) -> Result<PathBuf, String> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    let written = std::fs::File::create(&tmp).and_then(|mut f| {
        f.write_all(bytes)?;
        f.sync_all()
    });
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(tmp)
}

fn write_json_atomic<T: Serialize>(path: &Path, val: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec(val).map_err(|e| e.to_string())?;
    let tmp = write_beside(path, &bytes)?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

/// `index.json` -> `index.bak.json`
fn store_backup_path(path: &Path) -> PathBuf {
    path.with_extension("bak.json")
}

/// Numbers the copies of the lists in the order they were taken. Take the number under the same lock
/// as the copy.
fn next_store_order() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::SeqCst)
}

/// Saves the queue or the index as it is now.
fn save_store<T: Serialize>(path: &Path, val: &T) -> Result<(), String> {
    save_store_copy(path, val, next_store_order())
}

/// Saves a copy of the queue or the index that was taken earlier (`order`, from
/// [`next_store_order`]), keeping the version it replaces as the backup. Does nothing if a newer
/// copy was saved meanwhile, or if the file already holds the same: most changes touch only one of
/// the two lists, and every write waits for the disk.
fn save_store_copy<T: Serialize>(path: &Path, val: &T, order: u64) -> Result<(), String> {
    let bytes = serde_json::to_vec(val).map_err(|e| e.to_string())?;
    let mut saved = STORE_SAVED.lock().unwrap_or_else(|e| e.into_inner());
    if saved.get(path).is_some_and(|&newest| newest > order) {
        return Ok(());
    }
    if std::fs::read(path).is_ok_and(|current| current == bytes) {
        saved.insert(path.to_path_buf(), order);
        return Ok(());
    }
    let tmp = write_beside(path, &bytes)?;
    let backup = store_backup_path(path);
    // If the app stops between the two renames, loading finds the backup.
    let rotated = std::fs::rename(path, &backup).is_ok();
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        if rotated {
            let _ = std::fs::rename(&backup, path);
        }
        e.to_string()
    })?;
    saved.insert(path.to_path_buf(), order);
    Ok(())
}

#[derive(Debug)]
enum StoreRead<T> {
    Ok(T),
    Missing,
    /// Read fine, but it isn't what we wrote.
    Damaged(String),
    /// There, but Windows won't let us read it (in use, no access, disk error). It may be fine.
    Unreadable(String),
}

fn read_store<T: serde::de::DeserializeOwned>(path: &Path) -> StoreRead<T> {
    let mut last = String::new();
    // A virus scanner or sync client can hold a file for a moment.
    for attempt in 0..4 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(100));
        }
        match std::fs::read(path) {
            Ok(bytes) => {
                return match serde_json::from_slice(&bytes) {
                    Ok(v) => StoreRead::Ok(v),
                    Err(e) => StoreRead::Damaged(e.to_string()),
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return StoreRead::Missing,
            Err(e) => last = e.to_string(),
        }
    }
    StoreRead::Unreadable(last)
}

/// Moves a file we can't use out of the way, to `index.damaged-<time>.json`, so nothing overwrites it.
fn set_store_aside(path: &Path) -> Result<(), String> {
    let mut aside = path.with_extension(format!("damaged-{}.json", now_ms()));
    let mut n = 1;
    while aside.exists() {
        aside = path.with_extension(format!("damaged-{}-{n}.json", now_ms()));
        n += 1;
    }
    std::fs::rename(path, &aside).map_err(|e| e.to_string())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StoreOrigin {
    /// The file itself, or a first run with nothing saved yet.
    Current,
    Backup,
    /// Damaged with no usable backup: starting empty, with the damaged file kept.
    Lost,
}

/// Loads the queue or the index. An `Err` means there is a file we couldn't read or move aside:
/// nothing was changed, and the caller must not save over it.
fn load_store<T: serde::de::DeserializeOwned + Default>(path: &Path) -> Result<(T, StoreOrigin), String> {
    let busy = |p: &Path, why: &str| {
        format!("The download list can't be read right now ({}: {why}). Nothing was changed.", p.display())
    };
    let backup_path = store_backup_path(path);
    let main = match read_store::<T>(path) {
        StoreRead::Ok(v) => return Ok((v, StoreOrigin::Current)),
        other => other,
    };
    let backup = read_store::<T>(&backup_path);
    match &main {
        StoreRead::Damaged(why) => crate::diagnostics::log(format!("damaged download list {}: {why}", path.display())),
        StoreRead::Unreadable(why) => {
            crate::diagnostics::log(format!("unreadable download list {}: {why}", path.display()))
        }
        _ => {}
    }
    match (main, backup) {
        (StoreRead::Missing, StoreRead::Missing) => Ok((T::default(), StoreOrigin::Current)),
        (StoreRead::Missing, StoreRead::Ok(v)) => Ok((v, StoreOrigin::Backup)),
        (_, StoreRead::Ok(v)) => {
            set_store_aside(path).map_err(|e| busy(path, &e))?;
            Ok((v, StoreOrigin::Backup))
        }
        // It may be fine once whatever holds it lets go, and there is nothing else to go on.
        (StoreRead::Unreadable(why), _) => Err(busy(path, &why)),
        (_, StoreRead::Unreadable(why)) => Err(busy(&backup_path, &why)),
        (main, backup) => {
            for (read, p) in [(&main, path), (&backup, backup_path.as_path())] {
                if matches!(read, StoreRead::Damaged(_)) {
                    set_store_aside(p).map_err(|e| busy(p, &e))?;
                }
            }
            Ok((T::default(), StoreOrigin::Lost))
        }
    }
}

fn load_queue(root: &Path) -> Result<(QueueStore, StoreOrigin), String> {
    load_store(&queue_path(root))
}

fn load_index(root: &Path) -> Result<(IndexStore, StoreOrigin), String> {
    load_store(&index_path(root))
}

/// What to tell the viewer when a list didn't load normally.
fn store_notice(queue: StoreOrigin, index: StoreOrigin) -> Option<String> {
    let text = match (index, queue) {
        (StoreOrigin::Lost, _) => {
            "The list of your downloads was damaged and couldn't be restored. The videos are still in the folder: use “Tidy folders” in Downloads to add them back."
        }
        (StoreOrigin::Backup, _) => {
            "The list of your downloads was damaged, so its last good copy was restored. If a recent video is missing, use “Tidy folders” in Downloads to add it back."
        }
        (_, StoreOrigin::Lost) => {
            "The list of unfinished downloads was damaged and couldn't be restored. Start those downloads again."
        }
        _ => return None,
    };
    Some(text.into())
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

fn normalize_cmp_path(p: &Path) -> String {
    let clean = crate::strip_verbatim_prefix(p.to_path_buf());
    let mut s = clean.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        s = s.replace('/', r"\");
        while s.len() > 3 && s.ends_with('\\') {
            s.pop();
        }
        s.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        while s.len() > 1 && s.ends_with('/') {
            s.pop();
        }
        s
    }
}

fn is_same_or_subpath(child: &str, parent: &str) -> bool {
    if child == parent {
        return true;
    }
    let Some(rest) = child.strip_prefix(parent) else {
        return false;
    };
    parent.ends_with('/') || parent.ends_with('\\') || rest.starts_with('/') || rest.starts_with('\\')
}

/// Validates migrating `old_root` -> `new_root`.
/// Returns `Ok(false)` when both resolve to the same directory (no-op),
/// `Ok(true)` when safe to migrate, or an error if one path nests inside the other.
fn validate_migration_target(old_root: &Path, new_root: &Path) -> Result<bool, String> {
    let old_n = normalize_cmp_path(old_root);
    let new_n = normalize_cmp_path(new_root);
    if old_n == new_n {
        return Ok(false);
    }
    if is_same_or_subpath(&new_n, &old_n) {
        return Err("Destination folder cannot be inside the current Downloads folder.".into());
    }
    if is_same_or_subpath(&old_n, &new_n) {
        return Err("Current Downloads folder cannot be inside the destination folder.".into());
    }
    Ok(true)
}

fn clean_native_path(raw: &str) -> PathBuf {
    let stripped = crate::strip_verbatim_prefix(PathBuf::from(raw));
    #[cfg(windows)]
    {
        PathBuf::from(stripped.to_string_lossy().replace('/', r"\"))
    }
    #[cfg(not(windows))]
    {
        stripped
    }
}

fn rewrite_root_prefix(raw: &str, old_root: &Path, new_root: &Path) -> String {
    let raw_clean = clean_native_path(raw);
    let old_clean = clean_native_path(&old_root.to_string_lossy());
    let new_clean = clean_native_path(&new_root.to_string_lossy());

    let raw_comps: Vec<String> = raw_clean
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    let old_comps: Vec<String> = old_clean
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();

    if old_comps.is_empty() || raw_comps.len() < old_comps.len() {
        return raw.to_string();
    }

    let prefix_matches = raw_comps.iter().take(old_comps.len()).zip(&old_comps).all(|(a, b)| {
        #[cfg(windows)]
        {
            a.eq_ignore_ascii_case(b)
        }
        #[cfg(not(windows))]
        {
            a == b
        }
    });

    if !prefix_matches {
        return raw.to_string();
    }

    let mut out = new_clean;
    for part in raw_comps.into_iter().skip(old_comps.len()) {
        out.push(part);
    }
    out.to_string_lossy().into_owned()
}

fn count_files_in_dir(dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0usize;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            total += count_files_in_dir(&p);
        } else if p.is_file() {
            total += 1;
        }
    }
    total
}

fn move_single_file(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Failed creating folder {}: {e}", parent.display()))?;
    }
    if !dst.exists() && std::fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    let expected_len = src
        .metadata()
        .map_err(|e| format!("Failed reading {}: {e}", src.display()))?
        .len();
    let tmp = dst.with_extension(format!("abxmove.{}", std::process::id()));
    let copied = std::fs::copy(src, &tmp).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Failed copying {} to {}: {e}", src.display(), dst.display())
    })?;
    if copied != expected_len {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!(
            "Incomplete file copy for {} ({copied} of {expected_len} bytes)",
            src.display()
        ));
    }
    if dst.exists() {
        std::fs::remove_file(dst).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("Failed replacing {}: {e}", dst.display())
        })?;
    }
    std::fs::rename(&tmp, dst).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Failed finalizing {}: {e}", dst.display())
    })?;
    std::fs::remove_file(src).map_err(|e| {
        format!(
            "Copied {} but could not remove old file: {e}",
            src.display()
        )
    })?;
    Ok(())
}

/// `moved` gets every (from, to) that changed places, so a move that fails halfway can be undone.
fn move_path_recursive(src: &Path, dst: &Path, moved_paths: &mut Vec<(PathBuf, PathBuf)>) -> Result<usize, String> {
    if !src.exists() {
        return Ok(0);
    }
    if src.is_file() {
        move_single_file(src, dst)?;
        moved_paths.push((src.to_path_buf(), dst.to_path_buf()));
        return Ok(1);
    }
    if !dst.exists() {
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let approx_count = count_files_in_dir(src);
        if std::fs::rename(src, dst).is_ok() {
            moved_paths.push((src.to_path_buf(), dst.to_path_buf()));
            return Ok(approx_count);
        }
    }
    std::fs::create_dir_all(dst).map_err(|e| format!("Failed creating {}: {e}", dst.display()))?;
    let mut moved = 0usize;
    let entries = std::fs::read_dir(src).map_err(|e| format!("Failed reading {}: {e}", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let child_src = entry.path();
        let child_dst = dst.join(entry.file_name());
        if child_src.is_dir() {
            moved += move_path_recursive(&child_src, &child_dst, moved_paths)?;
        } else if child_src.is_file() {
            move_single_file(&child_src, &child_dst)?;
            moved_paths.push((child_src, child_dst));
            moved += 1;
        }
    }
    let _ = std::fs::remove_dir(src);
    Ok(moved)
}

/// Puts back what an unfinished folder move already moved. What can't go back stays where it is.
fn undo_moves(moved_paths: &[(PathBuf, PathBuf)]) {
    for (from, to) in moved_paths.iter().rev() {
        if let Err(e) = move_path_recursive(to, from, &mut Vec::new()) {
            crate::diagnostics::log(format!("downloads: a file stayed in the new folder: {e}"));
        }
    }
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

fn ensure_path_inside_root(target: &Path, root: &Path) -> Result<PathBuf, String> {
    let canon_root = crate::strip_verbatim_prefix(std::fs::canonicalize(root).map_err(|e| e.to_string())?);
    let canon_target = crate::strip_verbatim_prefix(std::fs::canonicalize(target).map_err(|e| e.to_string())?);
    if !canon_target.starts_with(&canon_root) {
        return Err("Refusing to access file outside the Downloads folder".into());
    }
    Ok(canon_target)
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
}

/// Holds the queue while the folder moves, and starts it again however that ends.
struct MoveHold<'a>(&'a Arc<DownloadManager>);

impl Drop for MoveHold<'_> {
    fn drop(&mut self) {
        self.0.state.lock().unwrap_or_else(|e| e.into_inner()).moving = false;
        self.0.pump();
    }
}

impl ManagerState {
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
        DownloadManager::persist_locked(self);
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
        DownloadManager::persist_locked(self);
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
        DownloadManager::persist_locked(self);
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
        DownloadManager::persist_locked(self);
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
        DownloadManager::persist_locked(self);
        (to_clean, active_views)
    }

    /// Prunes entries whose media files were externally deleted (e.g., via File Explorer).
    /// Skips pruning when the entire Downloads root directory is offline/unplugged.
    #[cfg(test)]
    fn reconcile_missing_files_locked(&mut self) -> (Vec<DownloadedEntry>, Option<PathBuf>, bool) {
        let Some(root) = self.root.clone() else {
            return (Vec::new(), None, false);
        };
        if !root.is_dir() {
            return (Vec::new(), None, false);
        }

        let mut kept = Vec::with_capacity(self.items.len());
        let mut removed = Vec::new();
        let mut changed = false;

        for mut it in self.items.drain(..) {
            if Path::new(&it.file_path).is_file() {
                let prev_subs = it.subtitle_paths.len();
                it.subtitle_paths.retain(|sp| Path::new(sp).is_file());
                let discovered = discover_sidecars_for_video(Path::new(&it.file_path));
                let merged = merge_sidecar_paths(&mut it.subtitle_paths, discovered);
                if it.subtitle_paths.len() != prev_subs || merged {
                    changed = true;
                }
                kept.push(it);
            } else {
                removed.push(it);
                changed = true;
            }
        }
        self.items = kept;

        if !removed.is_empty() {
            let removed_ids: HashSet<&str> = removed.iter().map(|r| r.id.as_str()).collect();
            let removed_paths: HashSet<&str> = removed.iter().map(|r| r.file_path.as_str()).collect();
            self.jobs.retain(|j| {
                if j.status != DownloadStatus::Completed {
                    return true;
                }
                !removed_ids.contains(j.id.as_str())
                    && !j.file_path.as_deref().is_some_and(|p| removed_paths.contains(p))
            });
        }

        if changed {
            DownloadManager::persist_locked(self);
        }
        (removed, Some(root), changed)
    }
}

pub(crate) struct DownloadManager {
    state: Mutex<ManagerState>,
    app: Mutex<Option<tauri::AppHandle>>,
}

impl DownloadManager {
    fn new() -> Self {
        Self {
            state: Mutex::new(ManagerState::default()),
            app: Mutex::new(None),
        }
    }

    fn set_app(&self, app: &tauri::AppHandle) {
        if let Ok(mut g) = self.app.lock() {
            *g = Some(app.clone());
        }
    }

    fn snapshot(&self) -> DownloadSnapshot {
        let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        DownloadSnapshot {
            root: g.root.as_ref().map(|p| p.to_string_lossy().into_owned()),
            jobs: g.jobs.iter().map(DownloadJobView::from).collect(),
            items: g.items.clone(),
            notice: None,
        }
    }

    fn reconcile_snapshot(&self) -> DownloadSnapshot {
        // Snapshot paths under lock, then run all filesystem checks & cached read_dir() scans
        // OUTSIDE the global mutex so active downloads and UI commands never stall on disk I/O.
        // (item id, file path, subtitle paths)
        type ItemCheck = (String, String, Vec<String>);
        if FOLDER_BUSY.load(Ordering::SeqCst) {
            return self.snapshot();
        }
        let (root_opt, item_checks): (Option<PathBuf>, Vec<ItemCheck>) = {
            let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let list = g
                .items
                .iter()
                .map(|it| (it.id.clone(), it.file_path.clone(), it.subtitle_paths.clone()))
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
        // Item id -> the path that was missing.
        let mut missing_ids: HashMap<String, String> = HashMap::new();
        let mut sub_updates: HashMap<String, Vec<String>> = HashMap::new();
        let mut any_changed = false;

        for (id, file_path, mut subs) in item_checks {
            let p = Path::new(&file_path);
            if p.is_file() {
                let prev_len = subs.len();
                subs.retain(|sp| Path::new(sp).is_file());
                let discovered = discover_sidecars_for_video_cached(p, &mut dir_cache);
                let merged = merge_sidecar_paths(&mut subs, discovered);
                if subs.len() != prev_len || merged {
                    sub_updates.insert(id, subs);
                    any_changed = true;
                }
            } else {
                missing_ids.insert(id, file_path);
                any_changed = true;
            }
        }

        if !any_changed {
            return self.snapshot();
        }

        let (removed, remaining, discovered_subs, persist_payload, snap) = {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let mut kept = Vec::with_capacity(g.items.len());
            let mut removed = Vec::new();
            for mut it in g.items.drain(..) {
                // Moved or saved again meanwhile: not missing after all.
                if missing_ids.get(&it.id).is_some_and(|p| *p == it.file_path) {
                    removed.push(it);
                } else {
                    if let Some(new_subs) = sub_updates.remove(&it.id) {
                        it.subtitle_paths = new_subs;
                    }
                    kept.push(it);
                }
            }
            g.items = kept;

            if !removed.is_empty() {
                let rem_ids: HashSet<&str> = removed.iter().map(|r| r.id.as_str()).collect();
                let rem_paths: HashSet<&str> = removed.iter().map(|r| r.file_path.as_str()).collect();
                g.jobs.retain(|j| {
                    if j.status != DownloadStatus::Completed {
                        return true;
                    }
                    !rem_ids.contains(j.id.as_str())
                        && !j.file_path.as_deref().is_some_and(|p| rem_paths.contains(p))
                });
            }

            let remaining = if removed.is_empty() { Vec::new() } else { g.items.clone() };
            let discovered_subs: Vec<String> = g
                .items
                .iter()
                .flat_map(|it| it.subtitle_paths.iter().cloned())
                .collect();
            let persist_payload = g
                .root
                .clone()
                .map(|r| (r, g.jobs.clone(), g.items.clone(), !removed.is_empty(), next_store_order()));
            let snap = DownloadSnapshot {
                root: g.root.as_ref().map(|p| p.to_string_lossy().into_owned()),
                jobs: g.jobs.iter().map(DownloadJobView::from).collect(),
                items: g.items.clone(),
                notice: None,
            };
            (removed, remaining, discovered_subs, persist_payload, snap)
        };

        if let Some((r, jobs, items, write_queue, order)) = persist_payload {
            let _ = save_store_copy(&index_path(&r), &IndexStore { items }, order);
            if write_queue {
                let _ = save_store_copy(&queue_path(&r), &QueueStore { jobs }, order);
            }
        }
        for entry in &removed {
            remove_orphaned_artwork(&root, &remaining, entry);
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

    fn persist_locked(g: &ManagerState) {
        let Some(root) = g.root.as_ref() else { return };
        let _ = save_store(&queue_path(root), &QueueStore { jobs: g.jobs.clone() });
        let _ = save_store(&index_path(root), &IndexStore { items: g.items.clone() });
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
            let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
        idx.items.retain(|it| Path::new(&it.file_path).is_file());
        let mut idx_changed = normalize_local_vault_entries(&canonical, &mut idx.items) > 0;
        let mut dir_cache: HashMap<PathBuf, CachedDirListing> = HashMap::new();
        for it in &mut idx.items {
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
            if let Some(ref p) = it.poster_path {
                if Path::new(p).is_file() {
                    let _ = scope.allow_file(Path::new(p));
                }
            }
            if let Some(ref b) = it.backdrop_path {
                if Path::new(b).is_file() {
                    let _ = scope.allow_file(Path::new(b));
                }
            }
        }
        let _ = idx_changed;

        let legacy_to_probe: Vec<(String, PathBuf)> = idx
            .items
            .iter()
            .filter(|it| !it.web_ready)
            .map(|it| (it.id.clone(), PathBuf::from(&it.file_path)))
            .collect();

        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        // If another root was open before, signal active tasks to pause cleanly.
        for sig in g.active.values() {
            sig.signal_pause();
        }
        g.root = Some(canonical);
        g.jobs = q.jobs;
        g.items = idx.items;
        g.queue.clear();
        g.pending_replace.clear();
        Self::persist_locked(&g);
        let snap = DownloadSnapshot {
            root: g.root.as_ref().map(|p| p.to_string_lossy().into_owned()),
            jobs: g.jobs.iter().map(DownloadJobView::from).collect(),
            items: g.items.clone(),
            notice: store_notice(queue_origin, index_origin),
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
                    let mut g = mgr_c.state.lock().unwrap_or_else(|e| e.into_inner());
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
            job.requested_quality.get_or_insert(pq);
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

        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if g.root.as_ref() != Some(&canonical_root) {
            drop(g);
            self.init_root(app, &canonical_root)?;
            g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
                )? {
                    return Ok(view);
                }
                g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
            fallbacks,
            tried_providers: Vec::new(),
            tried_urls: Vec::new(),
            failover_notes: Vec::new(),
            attempt_index: 1,
            total_sources,
            poster_url: req.poster_url,
            backdrop_url: req.backdrop_url,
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
        Self::persist_locked(&g);
        drop(g);

        self.emit_job(&view);
        self.pump();
        Ok(view)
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
        };

        let mut cleanup_target: Option<DownloadJob> = None;
        let (view, should_pump) = {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
                Self::persist_locked(&g);
                (Some(view), false)
            } else {
                cleanup_target = Some(g.jobs[pos].clone());
                Self::apply_source_switch_to_job(&mut g.jobs[pos], sw);
                g.jobs[pos].updated_at = now_ms();
                let view = DownloadJobView::from(&g.jobs[pos]);
                if !g.queue.iter().any(|q| q == id) {
                    g.queue.push_back(id.to_string());
                }
                Self::persist_locked(&g);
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
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
            Self::persist_locked(&g);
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
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
            Self::persist_locked(&g);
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
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
            Self::persist_locked(&g);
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

    fn clear_failed(&self) -> DownloadSnapshot {
        let mut to_clean = Vec::new();
        {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let active_ids: HashSet<String> = g.active.keys().cloned().collect();
            let mut kept = Vec::with_capacity(g.jobs.len());
            for j in g.jobs.drain(..) {
                if j.status == DownloadStatus::Failed && !active_ids.contains(&j.id) {
                    to_clean.push(j);
                } else {
                    kept.push(j);
                }
            }
            g.jobs = kept;
            Self::persist_locked(&g);
        }
        for job in &to_clean {
            cleanup_job_artifacts(job);
        }
        self.snapshot()
    }

    fn pause_all(&self, canonical_key: Option<&str>, season: Option<u32>) -> DownloadSnapshot {
        let updated_views = {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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

            Self::persist_locked(&g);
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
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
            it.poster_path.iter_mut().for_each(follow);
            it.backdrop_path.iter_mut().for_each(follow);
        }
        Self::persist_locked(&g);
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
            let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
            g.moving = true;
            g.pause_for_exit_locked();
        }
        let _hold = MoveHold(self);

        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            let active_empty = {
                let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
            if let Some(ref mut p) = it.poster_path {
                *p = rewrite_root_prefix(p, &old_root, &new_canon);
            }
            if let Some(ref mut b) = it.backdrop_path {
                *b = rewrite_root_prefix(b, &old_root, &new_canon);
            }
        }
        let new_canon_str = new_canon.to_string_lossy().into_owned();

        let mut merged_items = existing_idx.items;
        for it in old_items.into_iter().rev() {
            if Path::new(&it.file_path).is_file() {
                upsert_index_entry(&mut merged_items, it);
            }
        }
        merged_items.retain(|it| Path::new(&it.file_path).is_file());
        for it in &mut merged_items {
            let discovered = discover_sidecars_for_video(Path::new(&it.file_path));
            merge_sidecar_paths(&mut it.subtitle_paths, discovered);
            let _ = scope.allow_file(Path::new(&it.file_path));
            for sp in &it.subtitle_paths {
                if Path::new(sp).is_file() {
                    let _ = scope.allow_file(Path::new(sp));
                }
            }
            if let Some(ref p) = it.poster_path {
                if Path::new(p).is_file() {
                    let _ = scope.allow_file(Path::new(p));
                }
            }
            if let Some(ref b) = it.backdrop_path {
                if Path::new(b).is_file() {
                    let _ = scope.allow_file(Path::new(b));
                }
            }
        }

        mark_interrupted(&mut existing_q.jobs);
        let snap = {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
            g.finish_move_locked(&old_root, &new_canon, merged_items, existing_q.jobs);
            DownloadSnapshot {
                root: Some(new_canon_str),
                jobs: g.jobs.iter().map(DownloadJobView::from).collect(),
                items: g.items.clone(),
                notice: store_notice(queue_origin, index_origin),
            }
        };

        for store in [index_path(&old_root), queue_path(&old_root)] {
            let _ = std::fs::remove_file(store_backup_path(&store));
            let _ = std::fs::remove_file(store);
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
                let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
                {
                    let mut g = mgr.state.lock().unwrap_or_else(|e| e.into_inner());
                    g.active.remove(&id);
                    keep_awake_for(g.active.len());
                    if sig.resume_requested.swap(false, Ordering::Relaxed) {
                        if let Some(j) = g.jobs.iter().find(|j| j.id == id) {
                            if j.status == DownloadStatus::Queued && !g.queue.iter().any(|q| q == &id) {
                                g.queue.push_back(id.clone());
                            }
                        }
                    }
                    Self::persist_locked(&g);
                }
                mgr.pump();
            });
        }
    }

    /// Ephemeral high-frequency progress tick: updates in-memory job stats and emits the Tauri
    /// event with ZERO disk writes (avoids 4-8Hz atomic JSON write+rename Windows Defender churn).
    fn update_job_progress(&self, id: &str, f: impl FnOnce(&mut DownloadJob)) {
        let view = {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
        let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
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
                let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                g.jobs.iter().find(|j| j.id == job.id).map_or(0, |j| j.bytes_downloaded)
            };
            if !is_connection_error(msg) || !tries.again(bytes) {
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

    async fn run_job(&self, mut job: DownloadJob, sig: JobSignals) {
        let root = PathBuf::from(&job.root);
        let mut best_low_res: Option<(u32, DownloadFallbackSource)> = None;
        let mut allow_below_target = job.allow_below_target;
        let mut tries = SameServerTries::default();
        loop {
            self.update_job(&job.id, true, |j| {
                j.status = DownloadStatus::Downloading;
                j.stage = Some(if j.attempt_index > 1 {
                    format!("Trying {} ({}/{})…", j.provider_name, j.attempt_index, j.total_sources)
                } else if j.kind == "hls" {
                    "Fetching playlist…".to_string()
                } else {
                    "Connecting…".to_string()
                });
                j.error = None;
            });

            let fetched = if let Some(saved) = finished_file(&job) {
                Ok(saved)
            } else if job.kind == "hls" {
                self.run_hls_job(&mut job, &root, &sig, allow_below_target).await
            } else if job.kind == "dash" {
                self.run_dash_job(&mut job, &root, &sig, allow_below_target).await
            } else {
                self.run_direct_job(&mut job, &root, &sig, allow_below_target)
                    .await
                    .map(|(path, size)| (path, size, Vec::new()))
            };
            let outcome = match fetched {
                Ok((path, size, subs)) => {
                    self.note_finished(&mut job, &path, &subs);
                    if matches!(job.kind.as_str(), "hls" | "dash") {
                        Ok((path, size, subs))
                    } else {
                        match self.maybe_remux_direct_to_preferred_format(&job, &path, size, &sig).await {
                            Ok((conv_path, conv_size)) => {
                                self.note_finished(&mut job, &conv_path, &subs);
                                Ok((conv_path, conv_size, subs))
                            }
                            Err(stop) => Err(stop),
                        }
                    }
                }
                Err(stop) => Err(stop),
            };
            let outcome = match outcome {
                Err(JobStop::Failed(msg)) if !is_local_fatal_error(&msg) => {
                    match self.ride_out_outage(&job, &msg, &mut tries, &sig).await {
                        Ok(true) => {
                            // The part already saved counts, with the size it was started with.
                            let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                            if let Some(j) = g.jobs.iter().find(|j| j.id == job.id) {
                                job = j.clone();
                            }
                            continue;
                        }
                        Ok(false) => {
                            tries = SameServerTries::default();
                            Err(JobStop::Failed(msg))
                        }
                        Err(stop) => Err(stop),
                    }
                }
                other => other,
            };

            // Post-download quality gate: if remote ffprobe failed or an encrypted/untagged stream
            // bypassed pre-checks and turned out to violate the chosen quality, reject and fail over
            // before accepting the wrong resolution into the vault.
            let outcome = match outcome {
                Ok((final_path, final_size, hls_subs)) => {
                    let app_opt = self.app.lock().ok().and_then(|g| g.clone());
                    let probed = if let Some(ref app) = app_opt {
                        let app_c = app.clone();
                        let p_c = final_path.clone();
                        tauri::async_runtime::spawn_blocking(move || probe_downloaded_media(&app_c, &p_c))
                            .await
                            .ok()
                            .flatten()
                    } else {
                        None
                    };
                    let probed_m = probed.unwrap_or_default();
                    // A page, a "link expired" clip cut short, a broken file: nothing a player could open.
                    let not_video = if probed_m.quality.is_none() && probed_m.video_codec_raw.is_none() {
                        match app_opt.as_ref().and_then(|app| crate::ffmpeg_tool(app, "ffprobe").ok()) {
                            Some(ffprobe) => {
                                let p_c = final_path.clone();
                                tauri::async_runtime::spawn_blocking(move || has_no_video(&ffprobe, &p_c))
                                    .await
                                    .unwrap_or(false)
                            }
                            None => false,
                        }
                    } else {
                        false
                    };
                    let post_reject = if !allow_below_target {
                        if let (Some(target), Some(actual_h)) = (
                            job.preferred_quality.filter(|&q| q > 0),
                            probed_m.quality.filter(|&q| q > 0),
                        ) {
                            if should_reject_quality_mismatch(&job, actual_h, target) {
                                Some((actual_h, target))
                            } else {
                                None
                            }
                        } else {
                            None
                        }
                    } else {
                        None
                    };
                    if not_video {
                        let _ = tokio::fs::remove_file(&final_path).await;
                        Err(JobStop::Failed("The server sent a file that isn't a playable video".into()))
                    } else if let Some((actual_height, target)) = post_reject {
                        let _ = tokio::fs::remove_file(&final_path).await;
                        Err(JobStop::LowQuality { actual_height, target })
                    } else {
                        Ok((final_path, final_size, hls_subs, probed_m, app_opt))
                    }
                }
                Err(stop) => Err(stop),
            };

            match outcome {
                Ok((final_path, mut final_size, hls_subs, probed_m, app_opt)) => {
                    let resolved_q = probed_m.quality.or(job.resolved_quality).or(job.quality);
                    let q_verified = probed_m.quality.is_some() || job.quality_verified;
                    let v_codec = probed_m.video_codec.clone().or(job.video_codec.clone());
                    let final_container = container_from_path(&final_path);
                    let mut audio_codec = probed_m.audio_codec.clone();
                    let mut audio_channels = probed_m.audio_channels;
                    let mut web_ready = is_media_web_ready(
                        &final_container,
                        probed_m.video_codec_raw.as_deref(),
                        audio_codec.as_deref(),
                        audio_channels,
                    );

                    // If an MP4 or MKV has incompatible audio (e.g. AC3/EAC3/DTS/TrueHD) while its
                    // video codec is already web-ready, normalize its audio tracks to stereo AAC
                    // during download (preserving all tracks & MKV soft subs) so local playback starts
                    // immediately without watch-time audio conversion.
                    let mut post_stop: Option<JobStop> = None;
                    let can_make_web_ready = is_media_web_ready(
                        &final_container,
                        probed_m.video_codec_raw.as_deref(),
                        Some("aac"),
                        Some(2),
                    );
                    if (final_container == "mp4" || final_container == "mkv")
                        && !web_ready
                        && can_make_web_ready
                        && probed_m.audio_stream_count >= 1
                    {
                        let audio_needs_fix = audio_codec.as_deref().is_some_and(|c| {
                            !matches!(
                                c.to_ascii_lowercase().as_str(),
                                "aac" | "mp3" | "opus" | "flac" | "vorbis"
                            )
                        });
                        if audio_needs_fix {
                            if let Some(ref app) = app_opt {
                                if let Ok(ffmpeg) = crate::ffmpeg_tool(app, "ffmpeg") {
                                    self.update_job(&job.id, true, |j| {
                                        j.status = DownloadStatus::Remuxing;
                                        j.stage = Some("Optimizing audio for instant playback…".into());
                                        j.percent = 97.0;
                                    });
                                    let p_c = final_path.clone();
                                    let container_c = final_container.clone();
                                    let ch = audio_channels.map(u64::from);
                                    let cancel_c = sig.cancel.clone();
                                    let replaced_c = sig.replaced.clone();
                                    let pause_c = sig.pause.clone();
                                    match tauri::async_runtime::spawn_blocking(move || {
                                        normalize_media_audio_to_aac(
                                            &ffmpeg,
                                            &p_c,
                                            &container_c,
                                            ch,
                                            &cancel_c,
                                            &replaced_c,
                                            &pause_c,
                                        )
                                    })
                                    .await
                                    {
                                        Ok(Ok(Some(new_size))) => {
                                            final_size = new_size;
                                            audio_codec = Some("aac".into());
                                            audio_channels = Some(2);
                                            web_ready = is_media_web_ready(
                                                &final_container,
                                                probed_m.video_codec_raw.as_deref(),
                                                audio_codec.as_deref(),
                                                audio_channels,
                                            );
                                        }
                                        Ok(Err(stop @ (JobStop::Cancelled | JobStop::Replaced | JobStop::Paused))) => {
                                            post_stop = Some(stop);
                                        }
                                        _ => {}
                                    }
                                }
                            }
                        }
                    }

                    if let Some(stop) = post_stop {
                        if !matches!(stop, JobStop::Paused) {
                            let _ = std::fs::remove_file(&final_path);
                        }
                        match stop {
                            JobStop::Paused => {
                                if !sig.resume_requested.load(Ordering::Relaxed) {
                                    self.update_job(&job.id, true, |j| {
                                        j.status = DownloadStatus::Paused;
                                        j.stage = Some(sig.paused_stage("Paused (awaiting finish)"));
                                        j.speed_bps = 0;
                                        j.eta_sec = None;
                                    });
                                }
                            }
                            JobStop::Replaced => {
                                cleanup_job_artifacts(&job);
                                let view = {
                                    let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                                    let sw = g.pending_replace.remove(&job.id);
                                    let mut out = None;
                                    if let Some(sw) = sw {
                                        if let Some(j) = g.jobs.iter_mut().find(|j| j.id == job.id) {
                                            Self::apply_source_switch_to_job(j, sw);
                                            j.updated_at = now_ms();
                                            out = Some(DownloadJobView::from(&*j));
                                        }
                                        if !g.queue.iter().any(|q| q == &job.id) {
                                            g.queue.push_back(job.id.clone());
                                        }
                                    }
                                    Self::persist_locked(&g);
                                    out
                                };
                                if let Some(v) = view {
                                    self.emit_job(&v);
                                }
                            }
                            JobStop::Cancelled => {
                                cleanup_job_artifacts(&job);
                                let view = {
                                    let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                                    g.pending_replace.remove(&job.id);
                                    let mut out = None;
                                    if let Some(pos) = g.jobs.iter().position(|j| j.id == job.id) {
                                        let mut removed = g.jobs.remove(pos);
                                        removed.status = DownloadStatus::Cancelled;
                                        removed.stage = Some("Cancelled".into());
                                        out = Some(DownloadJobView::from(&removed));
                                    }
                                    Self::persist_locked(&g);
                                    out
                                };
                                if let Some(v) = view {
                                    self.emit_job(&v);
                                }
                            }
                            _ => {}
                        }
                        break;
                    }

                    let (mut subtitle_paths, (poster_path, backdrop_path)) = tokio::join!(
                        download_sidecar_subtitles(
                            &final_path,
                            &job.subtitles,
                            &hls_subs,
                            &job.headers,
                            &job.preferred_sub_langs,
                        ),
                        cache_title_artwork(
                            &root,
                            &job.canonical_key,
                            job.poster_url.as_deref(),
                            job.backdrop_url.as_deref(),
                        )
                    );
                    merge_sidecar_paths(&mut subtitle_paths, discover_sidecars_for_video(&final_path));
                    let mut mux_stop: Option<JobStop> = None;
                    if final_container == "mkv" && !subtitle_paths.is_empty() {
                        if let Some(ref app) = app_opt {
                            if let Ok(ffmpeg) = crate::ffmpeg_tool(app, "ffmpeg") {
                                self.update_job(&job.id, true, |j| {
                                    j.status = DownloadStatus::Remuxing;
                                    j.stage = Some("Embedding soft subtitles into MKV…".into());
                                    j.percent = 98.0;
                                });
                                let p_c = final_path.clone();
                                let subs_c = subtitle_paths.clone();
                                let cancel_c = sig.cancel.clone();
                                let replaced_c = sig.replaced.clone();
                                let pause_c = sig.pause.clone();
                                match tauri::async_runtime::spawn_blocking(move || {
                                    mux_subtitles_into_mkv(&ffmpeg, &p_c, &subs_c, &cancel_c, &replaced_c, &pause_c)
                                })
                                .await
                                {
                                    Ok(Ok(Some(new_size))) => {
                                        final_size = new_size;
                                    }
                                    Ok(Err(stop @ (JobStop::Cancelled | JobStop::Replaced | JobStop::Paused))) => {
                                        mux_stop = Some(stop);
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    if let Some(stop) = mux_stop {
                        if matches!(stop, JobStop::Paused) {
                            if !sig.resume_requested.load(Ordering::Relaxed) {
                                self.update_job(&job.id, true, |j| {
                                    j.status = DownloadStatus::Paused;
                                    j.stage = Some(sig.paused_stage("Paused (awaiting subtitle mux)"));
                                    j.speed_bps = 0;
                                    j.eta_sec = None;
                                });
                            }
                            break;
                        }
                        let _ = std::fs::remove_file(&final_path);
                        for s in &subtitle_paths {
                            let _ = std::fs::remove_file(s);
                        }
                        cleanup_job_artifacts(&job);
                        match stop {
                            JobStop::Replaced => {
                                let view = {
                                    let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                                    let sw = g.pending_replace.remove(&job.id);
                                    let mut out = None;
                                    if let Some(sw) = sw {
                                        if let Some(j) = g.jobs.iter_mut().find(|j| j.id == job.id) {
                                            Self::apply_source_switch_to_job(j, sw);
                                            j.updated_at = now_ms();
                                            out = Some(DownloadJobView::from(&*j));
                                        }
                                        if !g.queue.iter().any(|q| q == &job.id) {
                                            g.queue.push_back(job.id.clone());
                                        }
                                    }
                                    Self::persist_locked(&g);
                                    out
                                };
                                if let Some(v) = view {
                                    self.emit_job(&v);
                                }
                            }
                            JobStop::Cancelled => {
                                let view = {
                                    let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                                    g.pending_replace.remove(&job.id);
                                    let mut out = None;
                                    if let Some(pos) = g.jobs.iter().position(|j| j.id == job.id) {
                                        let mut removed = g.jobs.remove(pos);
                                        removed.status = DownloadStatus::Cancelled;
                                        removed.stage = Some("Cancelled".into());
                                        out = Some(DownloadJobView::from(&removed));
                                    }
                                    Self::persist_locked(&g);
                                    out
                                };
                                if let Some(v) = view {
                                    self.emit_job(&v);
                                }
                            }
                            JobStop::Paused
                                if !sig.resume_requested.load(Ordering::Relaxed) => {
                                    self.update_job(&job.id, true, |j| {
                                        j.status = DownloadStatus::Paused;
                                        j.stage = Some(sig.paused_stage("Paused"));
                                        j.speed_bps = 0;
                                        j.eta_sec = None;
                                    });
                                }
                            _ => {}
                        }
                        break;
                    }
                    if let Some(ref app) = app_opt {
                        let scope = app.asset_protocol_scope();
                        let _ = scope.allow_file(&final_path);
                        for s in &subtitle_paths {
                            let _ = scope.allow_file(Path::new(s));
                        }
                        if let Some(ref p) = poster_path {
                            let _ = scope.allow_file(Path::new(p));
                        }
                        if let Some(ref b) = backdrop_path {
                            let _ = scope.allow_file(Path::new(b));
                        }
                    }
                    let final_str = final_path.to_string_lossy().into_owned();
                    let entry = DownloadedEntry {
                        id: job.id.clone(),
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
                        quality: resolved_q,
                        quality_verified: q_verified,
                        requested_quality: job.requested_quality.or(job.preferred_quality),
                        video_codec: v_codec.clone(),
                        container: Some(final_container.clone()),
                        web_ready,
                        audio_codec,
                        audio_channels,
                        provider_id: job.provider_id.clone(),
                        provider_name: job.provider_name.clone(),
                        file_path: final_str.clone(),
                        file_size: final_size,
                        subtitle_paths,
                        poster_path,
                        backdrop_path,
                        downloaded_at: now_ms(),
                        media_snapshot: job.media_snapshot.clone(),
                    };
                    let mut superseded = Vec::new();
                    let mut remaining = Vec::new();
                    let view = {
                        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        superseded.extend(g.items.iter().filter(|it| is_superseded_by(it, &entry)).cloned());
                        upsert_index_entry(&mut g.items, entry);
                        let mut out = None;
                        if let Some(j) = g.jobs.iter_mut().find(|j| j.id == job.id) {
                            j.status = DownloadStatus::Completed;
                            j.stage = Some("Saved offline".into());
                            j.finished = None;
                            j.file_path = Some(final_str);
                            j.bytes_downloaded = final_size;
                            j.total_bytes = Some(final_size);
                            j.quality = resolved_q;
                            j.resolved_quality = resolved_q;
                            j.quality_verified = q_verified;
                            j.video_codec = v_codec;
                            j.container = Some(final_container);
                            j.speed_bps = 0;
                            j.eta_sec = Some(0);
                            j.percent = 100.0;
                            j.error = None;
                            j.updated_at = now_ms();
                            out = Some(DownloadJobView::from(&*j));
                        }
                        Self::persist_locked(&g);
                        if !superseded.is_empty() {
                            remaining = g.items.clone();
                        }
                        out
                    };
                    if let Some(v) = view {
                        self.emit_job(&v);
                    }
                    for old in &superseded {
                        remove_superseded_files(&root, old, &remaining);
                    }
                    break;
                }
                Err(JobStop::Paused) => {
                    if !sig.resume_requested.load(Ordering::Relaxed) {
                        self.update_job(&job.id, true, |j| {
                            j.status = DownloadStatus::Paused;
                            j.stage = Some(sig.paused_stage("Paused"));
                            j.speed_bps = 0;
                            j.eta_sec = None;
                        });
                    }
                    break;
                }
                Err(JobStop::Replaced) => {
                    cleanup_job_artifacts(&job);
                    let view = {
                        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        let sw = g.pending_replace.remove(&job.id);
                        let mut out = None;
                        if let Some(sw) = sw {
                            if let Some(j) = g.jobs.iter_mut().find(|j| j.id == job.id) {
                                Self::apply_source_switch_to_job(j, sw);
                                j.updated_at = now_ms();
                                out = Some(DownloadJobView::from(&*j));
                            }
                            if !g.queue.iter().any(|q| q == &job.id) {
                                g.queue.push_back(job.id.clone());
                            }
                        }
                        Self::persist_locked(&g);
                        out
                    };
                    if let Some(v) = view {
                        self.emit_job(&v);
                    }
                    break;
                }
                Err(JobStop::Cancelled) => {
                    cleanup_job_artifacts(&job);
                    let view = {
                        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        g.pending_replace.remove(&job.id);
                        let mut out = None;
                        if let Some(pos) = g.jobs.iter().position(|j| j.id == job.id) {
                            let mut removed = g.jobs.remove(pos);
                            removed.status = DownloadStatus::Cancelled;
                            removed.stage = Some("Cancelled".into());
                            out = Some(DownloadJobView::from(&removed));
                        }
                        Self::persist_locked(&g);
                        out
                    };
                    if let Some(v) = view {
                        self.emit_job(&v);
                    }
                    break;
                }
                Err(JobStop::LowQuality { actual_height, target }) => {
                    let candidate_fb = fallback_from_job(&job, Some(actual_height));
                    if best_low_res
                        .as_ref()
                        .is_none_or(|(best_h, _)| is_closer_quality_to_target(actual_height, *best_h, target))
                    {
                        best_low_res = Some((actual_height, candidate_fb));
                    }
                    let reason = format!("only {actual_height}p available (want {target}p)");
                    let (next_job_opt, view_opt) = {
                        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        let mut next_j = None;
                        let mut next_v = None;
                        if let Some(j) = g.jobs.iter_mut().find(|j| j.id == job.id) {
                            if let Some((old_name, new_name)) = advance_job_to_next_fallback(j, &reason) {
                                j.status = DownloadStatus::Downloading;
                                j.stage = Some(format!(
                                    "{old_name} was {actual_height}p — checking {new_name} for {target}p…"
                                ));
                                j.updated_at = now_ms();
                                next_v = Some(DownloadJobView::from(&*j));
                                next_j = Some(j.clone());
                            }
                        }
                        if next_j.is_some() {
                            Self::persist_locked(&g);
                        }
                        (next_j, next_v)
                    };
                    cleanup_job_artifacts(&job);
                    if let Some(next_job) = next_job_opt {
                        if let Some(v) = view_opt {
                            self.emit_job(&v);
                        }
                        job = next_job;
                        continue;
                    }
                    let policy = normalize_quality_policy(job.quality_policy.as_deref());
                    let fallback_pick = best_low_res.take().or_else(|| {
                        Some((actual_height, fallback_from_job(&job, Some(actual_height))))
                    });
                    if let Some((best_h, best_src)) = fallback_pick {
                        if policy == "strict" {
                            cleanup_job_artifacts(&job);
                            let err_msg = format!(
                                "Exact {} unavailable (best found: {})",
                                fmt_quality_short(target),
                                fmt_quality_short(best_h)
                            );
                            self.update_job(&job.id, true, |j| {
                                j.available_quality = Some(best_h);
                                j.allow_below_target = false;
                                j.status = DownloadStatus::Failed;
                                j.stage = Some("Exact quality unavailable".into());
                                j.speed_bps = 0;
                                j.eta_sec = None;
                                j.error = Some(err_msg);
                            });
                            break;
                        }
                        let hold_for_user = policy == "ask";
                        let view = {
                            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                            let mut out = None;
                            if let Some(j) = g.jobs.iter_mut().find(|j| j.id == job.id) {
                                apply_deferred_low_res_fallback(j, best_src, best_h);
                                j.available_quality = Some(best_h);
                                j.updated_at = now_ms();
                                if hold_for_user {
                                    j.allow_below_target = false;
                                    j.status = DownloadStatus::AwaitingQuality;
                                    j.stage = Some(format!(
                                        "No {} found · Best: {} ({})",
                                        fmt_quality_short(target),
                                        fmt_quality_short(best_h),
                                        j.provider_name
                                    ));
                                } else {
                                    j.allow_below_target = true;
                                    j.status = DownloadStatus::Downloading;
                                    j.stage = Some(format!(
                                        "Using best available ({} · {})…",
                                        j.provider_name,
                                        fmt_quality_short(best_h)
                                    ));
                                }
                                out = Some((j.clone(), DownloadJobView::from(&*j)));
                            }
                            Self::persist_locked(&g);
                            out
                        };
                        if let Some((restored, v)) = view {
                            self.emit_job(&v);
                            if hold_for_user {
                                break;
                            }
                            job = restored;
                            allow_below_target = true;
                            continue;
                        }
                    }
                    allow_below_target = true;
                    continue;
                }
                Err(JobStop::Failed(msg)) => {
                    if !is_local_fatal_error(&msg) {
                        let (next_job_opt, view_opt) = {
                            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                            let mut next_j = None;
                            let mut next_v = None;
                            if let Some(j) = g.jobs.iter_mut().find(|j| j.id == job.id) {
                                if let Some((old_name, new_name)) = advance_job_to_next_fallback(j, &msg) {
                                    j.status = DownloadStatus::Downloading;
                                    j.stage = Some(format!("Switching to {new_name} ({old_name} failed)…"));
                                    j.updated_at = now_ms();
                                    next_v = Some(DownloadJobView::from(&*j));
                                    next_j = Some(j.clone());
                                }
                            }
                            if next_j.is_some() {
                                Self::persist_locked(&g);
                            }
                            (next_j, next_v)
                        };
                        if let Some(next_job) = next_job_opt {
                            cleanup_job_artifacts(&job);
                            if let Some(v) = view_opt {
                                self.emit_job(&v);
                            }
                            job = next_job;
                            continue;
                        }
                        if let Some((best_h, best_src)) = best_low_res.take() {
                            cleanup_job_artifacts(&job);
                            let policy = normalize_quality_policy(job.quality_policy.as_deref());
                            let target_q = job.preferred_quality.unwrap_or(1080);
                            if policy == "strict" {
                                let err_msg = format!(
                                    "Exact {} unavailable (best found: {})",
                                    fmt_quality_short(target_q),
                                    fmt_quality_short(best_h)
                                );
                                self.update_job(&job.id, true, |j| {
                                    j.available_quality = Some(best_h);
                                    j.allow_below_target = false;
                                    j.status = DownloadStatus::Failed;
                                    j.stage = Some("Exact quality unavailable".into());
                                    j.speed_bps = 0;
                                    j.eta_sec = None;
                                    j.error = Some(err_msg);
                                });
                                break;
                            }
                            let hold_for_user = policy == "ask";
                            let view = {
                                let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                                let mut out = None;
                                if let Some(j) = g.jobs.iter_mut().find(|j| j.id == job.id) {
                                    apply_deferred_low_res_fallback(j, best_src, best_h);
                                    j.available_quality = Some(best_h);
                                    j.updated_at = now_ms();
                                    if hold_for_user {
                                        j.allow_below_target = false;
                                        j.status = DownloadStatus::AwaitingQuality;
                                        j.stage = Some(format!(
                                            "No {} found · Best: {} ({})",
                                            fmt_quality_short(target_q),
                                            fmt_quality_short(best_h),
                                            j.provider_name
                                        ));
                                    } else {
                                        j.allow_below_target = true;
                                        j.status = DownloadStatus::Downloading;
                                        j.stage = Some(format!(
                                            "Using best available ({} · {})…",
                                            j.provider_name,
                                            fmt_quality_short(best_h)
                                        ));
                                    }
                                    out = Some((j.clone(), DownloadJobView::from(&*j)));
                                }
                                Self::persist_locked(&g);
                                out
                            };
                            if let Some((restored, v)) = view {
                                self.emit_job(&v);
                                if hold_for_user {
                                    break;
                                }
                                job = restored;
                                allow_below_target = true;
                                continue;
                            }
                        }
                    }
                    self.update_job(&job.id, true, |j| {
                        j.status = DownloadStatus::Failed;
                        j.stage = Some("Failed".into());
                        j.speed_bps = 0;
                        j.eta_sec = None;
                        j.error = Some(shown_error(msg));
                    });
                    break;
                }
            }
        }
    }

    async fn run_direct_job(
        &self,
        job: &mut DownloadJob,
        root: &Path,
        sig: &JobSignals,
        allow_below_target: bool,
    ) -> Result<(PathBuf, u64), JobStop> {
        if !allow_below_target {
            if let Some(target) = job.preferred_quality.filter(|&q| q > 0) {
                let mut known_h = if job.quality_verified {
                    job.quality.filter(|&q| q > 0)
                } else {
                    None
                };
                if known_h.is_none() {
                    if let Some(app) = self.app.lock().ok().and_then(|g| g.clone()) {
                        if let Ok(ffprobe) = crate::ffmpeg_tool(&app, "ffprobe") {
                            let url_c = job.url.clone();
                            let hdrs_c = job.headers.clone();
                            let cancel_c = sig.cancel.clone();
                            let replaced_c = sig.replaced.clone();
                            let pause_c = sig.pause.clone();
                            known_h = tauri::async_runtime::spawn_blocking(move || {
                                probe_remote_video_height(&ffprobe, &url_c, &hdrs_c, &cancel_c, &replaced_c, &pause_c)
                            })
                            .await
                            .unwrap_or(Ok(None))?;
                        }
                    }
                }
                if let Some(actual_h) = known_h {
                    job.quality = Some(actual_h);
                    job.resolved_quality = Some(actual_h);
                    job.quality_verified = true;
                    if should_reject_quality_mismatch(job, actual_h, target) {
                        return Err(JobStop::LowQuality {
                            actual_height: actual_h,
                            target,
                        });
                    }
                    self.update_job(&job.id, true, |j| {
                        j.quality = Some(actual_h);
                        j.resolved_quality = Some(actual_h);
                        j.quality_verified = true;
                    });
                }
            }
        }

        let req_meta = start_req_from_job(job);
        let init_ext = infer_direct_ext(&job.url, None);
        let (folder, mut final_path) = resolve_target_paths(root, &req_meta, init_ext);
        tokio::fs::create_dir_all(&folder)
            .await
            .map_err(|e| JobStop::Failed(e.to_string()))?;

        let file_name = final_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("video.mp4")
            .to_string();
        let mut part_path = folder.join(format!(".{file_name}.abxpart"));
        // The link has no extension, but an earlier run learned from the server what the file is.
        if init_ext == "mp4" && !part_path.is_file() {
            for ext in ["mkv", "webm", "mov"] {
                let (_, other_final) = resolve_target_paths(root, &req_meta, ext);
                let other_part = other_final
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(|name| folder.join(format!(".{name}.abxpart")));
                if let Some(other_part) = other_part.filter(|p| p.is_file()) {
                    final_path = other_final;
                    part_path = other_part;
                    break;
                }
            }
        }

        let mut downloaded = tokio::fs::metadata(&part_path)
            .await
            .map(|m| m.len())
            .unwrap_or(0);
        let mut total_bytes: Option<u64> = None;
        // The file's size as last seen, while the first answer to a resumed download is still due.
        let mut resumed_total = job.total_bytes.filter(|_| downloaded > 0);
        let mut reconnects = 0usize;
        let mut most_bytes = downloaded;
        let mut last_emit = Instant::now();
        let mut win_start = Instant::now();
        let mut win_bytes = 0u64;
        let mut ewma_bps = 0f64;

        loop {
            check_sig(sig)?;
            // Every answer to a reconnect is checked against the size seen before: a link that expires
            // halfway often leads to a short clip from then on.
            if downloaded > 0 && resumed_total.is_none() {
                resumed_total = total_bytes;
            }
            // All of it is here already: the app closed, or the line broke, right after the last byte.
            if downloaded > 0 && resumed_total == Some(downloaded) {
                break;
            }
            let attempt_offset = downloaded;
            let mut rb = stream::apply(download_client().get(&job.url), &job.headers);
            if attempt_offset > 0 {
                rb = rb.header(reqwest::header::RANGE, format!("bytes={attempt_offset}-"));
            }

            let res = match tokio::select! {
                stop = wait_interrupt(sig) => return Err(stop),
                resp = tokio::time::timeout(Duration::from_secs(20), rb.send()) => resp,
            } {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => {
                    let msg = format!("Download request failed: {e}");
                    if reconnects < DIRECT_MAX_RECONNECTS {
                        reconnects += 1;
                        let delay_s = 1u64 << (reconnects - 1);
                        self.update_job(&job.id, true, |j| {
                            j.stage = Some(format!("Reconnecting ({reconnects}/{DIRECT_MAX_RECONNECTS})…"));
                            j.speed_bps = 0;
                        });
                        sleep_interruptible(sig, RETRY_UNIT * delay_s as u32).await?;
                        continue;
                    }
                    return Err(JobStop::Failed(msg));
                }
                Err(_) => {
                    if reconnects < DIRECT_MAX_RECONNECTS {
                        reconnects += 1;
                        let delay_s = 1u64 << (reconnects - 1);
                        self.update_job(&job.id, true, |j| {
                            j.stage = Some(format!("Connection timed out · retry {reconnects}/{DIRECT_MAX_RECONNECTS}…"));
                            j.speed_bps = 0;
                        });
                        sleep_interruptible(sig, RETRY_UNIT * delay_s as u32).await?;
                        continue;
                    }
                    return Err(JobStop::Failed("Server connection timed out".into()));
                }
            };

            let code = res.status().as_u16();
            if let Some(known) = resumed_total {
                let now = match code {
                    206 => parse_content_range_total(res.headers().get(reqwest::header::CONTENT_RANGE)),
                    _ => res.content_length(),
                };
                if resumed_link_changed(known, attempt_offset, code, now) {
                    let _ = tokio::fs::remove_file(&part_path).await;
                    // Retrying by hand starts over instead of tripping on the same check.
                    self.update_job(&job.id, true, |j| {
                        j.bytes_downloaded = 0;
                        j.total_bytes = None;
                        j.percent = 0.0;
                    });
                    return Err(JobStop::Failed("The saved link has expired: the server now sends a different file".into()));
                }
                if res.status().is_success() {
                    resumed_total = None;
                }
            }
            if code == 416 && attempt_offset > 0 {
                downloaded = 0;
                let _ = tokio::fs::remove_file(&part_path).await;
                continue;
            }
            if !res.status().is_success() {
                let msg = match code {
                    401 | 403 | 410 => format!("Server returned HTTP {code}: the link has expired or was refused"),
                    _ => format!("Server returned HTTP {code}"),
                };
                let hard_fail = matches!(code, 401 | 403 | 404 | 410 | 451);
                if !hard_fail && (stream::is_retryable_status(code) || code == 408) && reconnects < DIRECT_MAX_RECONNECTS {
                    reconnects += 1;
                    let delay_s = 1u64 << (reconnects - 1);
                    self.update_job(&job.id, true, |j| {
                        j.stage = Some(format!("Server HTTP {code} · retry {reconnects}/{DIRECT_MAX_RECONNECTS}…"));
                        j.speed_bps = 0;
                    });
                    sleep_interruptible(sig, RETRY_UNIT * delay_s as u32).await?;
                    continue;
                }
                return Err(JobStop::Failed(msg));
            }

            let ct = res
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            if is_invalid_video_content_type(ct.as_deref()) {
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(JobStop::Failed("Server returned a webpage instead of video".into()));
            }

            // Update extension if Content-Type revealed MKV/WebM on a tokenised URL without file extension.
            if init_ext == "mp4" && downloaded == 0 {
                let detected = infer_direct_ext(&job.url, ct.as_deref());
                if detected != init_ext {
                    let (_, updated_final) = resolve_target_paths(root, &req_meta, detected);
                    let updated_name = updated_final
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("video.mkv");
                    let updated_part = folder.join(format!(".{updated_name}.abxpart"));
                    final_path = updated_final;
                    part_path = updated_part;
                }
            }

            let is_partial = res.status() == reqwest::StatusCode::PARTIAL_CONTENT;
            let start_offset = if is_partial { attempt_offset } else { 0 };
            total_bytes = if is_partial {
                parse_content_range_total(res.headers().get(reqwest::header::CONTENT_RANGE))
                    .or_else(|| res.content_length().map(|len| start_offset + len))
            } else {
                res.content_length().or(total_bytes)
            };

            let mut file = if is_partial && start_offset > 0 {
                tokio::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&part_path)
                    .await
                    .map_err(|e| JobStop::Failed(e.to_string()))?
            } else {
                downloaded = 0;
                tokio::fs::File::create(&part_path)
                    .await
                    .map_err(|e| JobStop::Failed(e.to_string()))?
            };

            self.update_job(&job.id, true, |j| {
                j.stage = Some("Downloading file…".into());
                j.bytes_downloaded = downloaded;
                j.total_bytes = total_bytes;
                j.percent = pct(downloaded, total_bytes);
            });

            let mut res = res;
            let transfer_started = Instant::now();
            let mut stall_anchor = Instant::now();
            let mut stall_bytes = 0u64;
            let mut interrupted_by_net: Option<String> = None;
            let mut finished_eof = false;

            loop {
                // Something is streaming: hold off reading. A pause or cancel ends the wait at once
                // and is handled just below.
                while let Some(wait) = crate::pace::wait() {
                    let _ = sleep_interruptible(sig, wait).await;
                    stall_anchor = Instant::now();
                    stall_bytes = 0;
                }
                let next_chunk = tokio::select! {
                    stop = wait_interrupt(sig) => {
                        match stop {
                            JobStop::Paused => {
                                let _ = file.flush().await;
                                let _ = file.sync_data().await;
                                return Err(JobStop::Paused);
                            }
                            other => {
                                drop(file);
                                let _ = tokio::fs::remove_file(&part_path).await;
                                return Err(other);
                            }
                        }
                    }
                    c = tokio::time::timeout(Duration::from_secs(20), res.chunk()) => c,
                };

                match next_chunk {
                    Ok(Ok(Some(chunk))) => {
                        file.write_all(&chunk)
                            .await
                            .map_err(|e| JobStop::Failed(format!("Disk write error: {e}")))?;

                        let n = chunk.len() as u64;
                        crate::pace::charge(n);
                        downloaded += n;
                        win_bytes += n;
                        stall_bytes += n;

                        let win_elapsed = win_start.elapsed().as_secs_f64();
                        if win_elapsed >= 0.45 {
                            let inst = (win_bytes as f64) / win_elapsed;
                            ewma_bps = if ewma_bps <= 0.0 {
                                inst
                            } else {
                                ewma_bps * 0.6 + inst * 0.4
                            };
                            win_start = Instant::now();
                            win_bytes = 0;
                        }

                        let stall_elapsed = stall_anchor.elapsed().as_secs_f64();
                        if stall_elapsed >= STALL_WINDOW_SECS {
                            let avg_stall_bps = (stall_bytes as f64) / stall_elapsed;
                            if transfer_started.elapsed().as_secs_f64() > 8.0 && avg_stall_bps < STALL_MIN_BPS {
                                return Err(JobStop::Failed("Transfer stalled below minimum speed".into()));
                            }
                            stall_anchor = Instant::now();
                            stall_bytes = 0;
                        }

                        if last_emit.elapsed().as_millis() >= PROGRESS_EMIT_MS {
                            last_emit = Instant::now();
                            let bps = ewma_bps.round() as u64;
                            let eta = total_bytes
                                .filter(|&tot| tot > downloaded && bps > 0)
                                .map(|tot| (tot - downloaded) / bps);
                            self.update_job_progress(&job.id, |j| {
                                j.bytes_downloaded = downloaded;
                                j.total_bytes = total_bytes;
                                j.speed_bps = bps;
                                j.eta_sec = eta;
                                j.percent = pct(downloaded, total_bytes);
                            });
                        }
                    }
                    Ok(Ok(None)) => {
                        finished_eof = true;
                        break;
                    }
                    Ok(Err(e)) => {
                        interrupted_by_net = Some(format!("Stream interrupted: {e}"));
                        break;
                    }
                    Err(_) => {
                        interrupted_by_net = Some("Transfer stalled (no data for 20s)".into());
                        break;
                    }
                }
            }

            file.flush()
                .await
                .map_err(|e| JobStop::Failed(e.to_string()))?;
            file.sync_data()
                .await
                .map_err(|e| JobStop::Failed(e.to_string()))?;
            drop(file);

            if finished_eof {
                match total_bytes {
                    Some(total) if downloaded < total => {
                        interrupted_by_net = Some(format!("The server stopped early ({downloaded} of {total} bytes)"));
                    }
                    _ => break,
                }
            }
            if downloaded >= most_bytes.saturating_add(FRESH_PROGRESS_BYTES) {
                reconnects = 0;
            }
            most_bytes = most_bytes.max(downloaded);
            if let Some(net_err) = interrupted_by_net {
                if reconnects < DIRECT_MAX_RECONNECTS && total_bytes != Some(downloaded) {
                    reconnects += 1;
                    let delay_s = 1u64 << (reconnects - 1);
                    self.update_job(&job.id, true, |j| {
                        j.stage = Some(format!("Reconnecting ({reconnects}/{DIRECT_MAX_RECONNECTS})…"));
                        j.bytes_downloaded = downloaded;
                        j.speed_bps = 0;
                    });
                    sleep_interruptible(sig, RETRY_UNIT * delay_s as u32).await?;
                    continue;
                }
                return Err(JobStop::Failed(net_err));
            }
        }

        check_sig(sig)?;

        if downloaded < DIRECT_MIN_VALID_BYTES {
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(JobStop::Failed("Downloaded file too small to be video".into()));
        }

        tokio::fs::rename(&part_path, &final_path)
            .await
            .map_err(|e| JobStop::Failed(format!("Could not finalize file: {e}")))?;

        let final_size = tokio::fs::metadata(&final_path)
            .await
            .map(|m| m.len())
            .unwrap_or(downloaded);
        Ok((final_path, final_size))
    }

    async fn maybe_remux_direct_to_preferred_format(
        &self,
        job: &DownloadJob,
        dl_path: &Path,
        dl_size: u64,
        sig: &JobSignals,
    ) -> Result<(PathBuf, u64), JobStop> {
        let target_fmt = normalize_preferred_format(job.preferred_format.as_deref());
        let cur_ext = container_from_path(dl_path);
        if cur_ext == target_fmt {
            return Ok((dl_path.to_path_buf(), dl_size));
        }
        let Some(app) = self.app.lock().ok().and_then(|g| g.clone()) else {
            let _ = tokio::fs::remove_file(dl_path).await;
            return Err(JobStop::Failed(format!(
                "Cannot convert downloaded {} file to selected {} format (app unavailable).",
                cur_ext.to_ascii_uppercase(),
                target_fmt.to_ascii_uppercase()
            )));
        };
        let Ok(ffmpeg) = crate::ffmpeg_tool(&app, "ffmpeg") else {
            let _ = tokio::fs::remove_file(dl_path).await;
            return Err(JobStop::Failed(format!(
                "FFmpeg is required to save this stream as {} (source was {}).",
                target_fmt.to_ascii_uppercase(),
                cur_ext.to_ascii_uppercase()
            )));
        };

        self.update_job(&job.id, true, |j| {
            j.status = DownloadStatus::Remuxing;
            j.stage = Some(format!("Converting to {}…", target_fmt.to_ascii_uppercase()));
            j.speed_bps = 0;
            j.percent = 95.0;
        });

        let dst_path = dl_path.with_extension(target_fmt);
        let src_c = dl_path.to_path_buf();
        let dst_c = dst_path.clone();
        let fmt_s = target_fmt.to_string();
        let cancel_c = sig.cancel.clone();
        let replaced_c = sig.replaced.clone();
        let pause_c = sig.pause.clone();

        let converted = tauri::async_runtime::spawn_blocking(move || {
            remux_direct_file(&ffmpeg, &src_c, &dst_c, &fmt_s, &cancel_c, &replaced_c, &pause_c)
        })
        .await
        .map_err(|e| JobStop::Failed(e.to_string()))??;

        if converted {
            let final_size = tokio::fs::metadata(&dst_path)
                .await
                .map(|m| m.len())
                .unwrap_or(dl_size);
            Ok((dst_path, final_size))
        } else {
            let _ = tokio::fs::remove_file(dl_path).await;
            Err(JobStop::Failed(format!(
                "Failed converting {} stream to selected {} format.",
                cur_ext.to_ascii_uppercase(),
                target_fmt.to_ascii_uppercase()
            )))
        }
    }

    async fn run_dash_job(
        &self,
        job: &mut DownloadJob,
        root: &Path,
        sig: &JobSignals,
        allow_below_target: bool,
    ) -> Result<(PathBuf, u64, Vec<HlsSubtitleRendition>), JobStop> {
        let target_fmt = normalize_preferred_format(job.preferred_format.as_deref());
        let app = self
            .app
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .ok_or_else(|| JobStop::Failed("App handle unavailable for DASH download".into()))?;
        let ffprobe = crate::ffmpeg_tool(&app, "ffprobe").map_err(JobStop::Failed)?;
        let ffmpeg = crate::ffmpeg_tool(&app, "ffmpeg").map_err(JobStop::Failed)?;

        self.update_job(&job.id, true, |j| {
            j.status = DownloadStatus::Downloading;
            j.stage = Some("Inspecting DASH streams…".into());
        });

        let url_c = job.url.clone();
        let hdrs_c = job.headers.clone();
        let (videos, audio_idx, duration_sec) =
            tauri::async_runtime::spawn_blocking(move || probe_dash_streams(&ffprobe, &url_c, &hdrs_c))
                .await
                .map_err(|e| JobStop::Failed(e.to_string()))?
                .map_err(JobStop::Failed)?;

        let pref_q = job.preferred_quality.or(job.quality);
        let (video_idx, picked_h) = select_ffprobe_video_stream(&videos, pref_q)
            .ok_or_else(|| JobStop::Failed("No playable video stream found in DASH manifest".into()))?;

        if !allow_below_target {
            if let (Some(target), Some(actual_h)) = (job.preferred_quality.filter(|&q| q > 0), picked_h) {
                if should_reject_quality_mismatch(job, actual_h, target) {
                    return Err(JobStop::LowQuality {
                        actual_height: actual_h,
                        target,
                    });
                }
            }
        }

        if let Some(h) = picked_h {
            job.resolved_quality = Some(h);
            job.quality = Some(h);
            job.quality_verified = true;
            self.update_job(&job.id, true, |j| {
                j.resolved_quality = Some(h);
                j.quality = Some(h);
                j.quality_verified = true;
                j.stage = Some(format!(
                    "Downloading DASH {h}p → {}…",
                    target_fmt.to_ascii_uppercase()
                ));
            });
        } else {
            self.update_job(&job.id, true, |j| {
                j.stage = Some(format!("Downloading DASH → {}…", target_fmt.to_ascii_uppercase()));
            });
        }

        let req_meta = start_req_from_job(job);
        let (folder, final_path) = resolve_target_paths(root, &req_meta, target_fmt);
        tokio::fs::create_dir_all(&folder)
            .await
            .map_err(|e| JobStop::Failed(e.to_string()))?;

        let tmp_path = final_path.with_extension(format!("abxdash.{target_fmt}"));
        let url_dl = job.url.clone();
        let hdrs_dl = job.headers.clone();
        let fmt_s = target_fmt.to_string();
        let tmp_c = tmp_path.clone();
        let cancel_c = sig.cancel.clone();
        let replaced_c = sig.replaced.clone();
        let pause_c = sig.pause.clone();
        let app_for_cb = manager().clone();
        let job_id_c = job.id.clone();

        tauri::async_runtime::spawn_blocking(move || {
            let mut last_tick = Instant::now();
            run_dash_ffmpeg(
                &ffmpeg,
                &url_dl,
                &hdrs_dl,
                video_idx,
                audio_idx,
                &fmt_s,
                &tmp_c,
                duration_sec,
                &cancel_c,
                &replaced_c,
                &pause_c,
                |bytes, pct| {
                    if last_tick.elapsed() >= Duration::from_millis(350) {
                        last_tick = Instant::now();
                        app_for_cb.update_job_progress(&job_id_c, |j| {
                            j.bytes_downloaded = bytes;
                            if pct > 0.0 {
                                j.percent = pct;
                            }
                        });
                    }
                },
            )
        })
        .await
        .map_err(|e| JobStop::Failed(e.to_string()))??;

        let _ = tokio::fs::remove_file(&final_path).await;
        tokio::fs::rename(&tmp_path, &final_path)
            .await
            .map_err(|e| JobStop::Failed(format!("Could not finalize DASH file: {e}")))?;
        let final_size = tokio::fs::metadata(&final_path).await.map(|m| m.len()).unwrap_or(0);
        Ok((final_path, final_size, Vec::new()))
    }

    async fn run_hls_job(
        &self,
        job: &mut DownloadJob,
        root: &Path,
        sig: &JobSignals,
        allow_below_target: bool,
    ) -> Result<(PathBuf, u64, Vec<HlsSubtitleRendition>), JobStop> {
        let init_meta = start_req_from_job(job);
        let (folder, _) = resolve_target_paths(root, &init_meta, "mp4");
        tokio::fs::create_dir_all(&folder)
            .await
            .map_err(|e| JobStop::Failed(e.to_string()))?;

        let work_dir = hls_work_dir(&folder, &job.id);
        tokio::fs::create_dir_all(&work_dir)
            .await
            .map_err(|e| JobStop::Failed(e.to_string()))?;

        let state_path = work_dir.join("state.json");
        let mut work_state = if let Ok(bytes) = tokio::fs::read(&state_path).await {
            match serde_json::from_slice::<HlsWorkState>(&bytes) {
                Ok(s) if s.preferred_quality == job.preferred_quality => s,
                Ok(_) => self.fetch_and_save_hls_state(job, &state_path, sig, true).await?,
                Err(_) => self.fetch_and_save_hls_state(job, &state_path, sig, false).await?,
            }
        } else {
            self.fetch_and_save_hls_state(job, &state_path, sig, false).await?
        };

        // If the master playlist's best variant is strictly below the requested resolution and
        // untried backup servers remain, defer this server and check backups before downloading segments.
        if !allow_below_target {
            if let (Some(target), Some(actual_h)) = (
                job.preferred_quality.filter(|&q| q > 0),
                work_state.selected_height,
            ) {
                if should_reject_quality_mismatch(job, actual_h, target) {
                    return Err(JobStop::LowQuality {
                        actual_height: actual_h,
                        target,
                    });
                }
            }
        }

        let resolved_h = work_state.selected_height.or(job.resolved_quality).or(job.quality);
        if resolved_h.is_some() {
            job.resolved_quality = resolved_h;
            job.quality = resolved_h;
            job.quality_verified = work_state.selected_height.is_some();
        }
        let available_heights = work_state.available_heights.clone();
        self.update_job(&job.id, true, |j| {
            j.resolved_quality = resolved_h;
            if let Some(q) = resolved_h {
                j.quality = Some(q);
            }
            j.quality_verified = work_state.selected_height.is_some();
            let q_tag = resolved_h.map(|q| if q >= 2160 { "4K".to_string() } else { format!("{q}p") });
            let avail_note = if available_heights.len() > 1 {
                format!(" · {}/{} variants", q_tag.as_deref().unwrap_or("best"), available_heights.len())
            } else {
                q_tag.map(|q| format!(" · {q}")).unwrap_or_default()
            };
            j.stage = Some(format!("Preparing segments{avail_note}…"));
        });

        // For single-bitrate or untagged HLS playlists without master RESOLUTION tags, probe
        // segment 0 early (including fMP4 init-map + seg0) so we know the real resolution right away
        // and can switch servers if it does not match the user's chosen quality.
        if work_state.selected_height.is_none()
            && !work_state.video.segments.is_empty()
            && work_state.video.segments[0].key.is_none()
        {
            let seg0 = &work_state.video.segments[0];
            let seg0_path = work_dir.join(format!("vseg_{:06}.{}", seg0.index, segment_ext(&seg0.uri)));
            if !seg0_path.is_file() {
                let _ = download_single_segment(&seg0.uri, seg0.byte_range, &seg0_path, &job.headers, sig).await;
            }
            let mut probe_target = seg0_path.clone();
            let mut temp_fmp4_probe: Option<PathBuf> = None;
            if seg0_path.is_file() {
                if let Some(ref map_uri) = seg0.map_uri {
                    let map_path = work_dir.join("vmap_probe.mp4");
                    if download_single_segment(map_uri, seg0.map_range, &map_path, &job.headers, sig)
                        .await
                        .is_ok()
                        && map_path.is_file()
                    {
                        let joined = work_dir.join("vprobe_fmp4.mp4");
                        if let (Ok(mut mb), Ok(sb)) = (tokio::fs::read(&map_path).await, tokio::fs::read(&seg0_path).await) {
                            mb.extend_from_slice(&sb);
                            if tokio::fs::write(&joined, &mb).await.is_ok() {
                                probe_target = joined.clone();
                                temp_fmp4_probe = Some(joined);
                            }
                        }
                        let _ = tokio::fs::remove_file(&map_path).await;
                    }
                }
            }
            if probe_target.is_file() {
                let app_opt = self.app.lock().ok().and_then(|g| g.clone());
                if let Some(app_c) = app_opt {
                    let p_c = probe_target.clone();
                    let probed_res = tauri::async_runtime::spawn_blocking(move || probe_downloaded_video(&app_c, &p_c)).await;
                    if let Some(tmp) = temp_fmp4_probe {
                        let _ = tokio::fs::remove_file(&tmp).await;
                    }
                    if let Ok(Some((Some(probed_h), probed_codec))) = probed_res {
                        job.resolved_quality = Some(probed_h);
                        job.quality = Some(probed_h);
                        job.quality_verified = true;
                        if probed_codec.is_some() {
                            job.video_codec = probed_codec.clone();
                        }
                        work_state.selected_height = Some(probed_h);
                        let _ = write_json_atomic(&state_path, &work_state);
                        self.update_job(&job.id, true, |j| {
                            j.resolved_quality = Some(probed_h);
                            j.quality = Some(probed_h);
                            j.quality_verified = true;
                            if let Some(ref vc) = probed_codec {
                                j.video_codec = Some(vc.clone());
                            }
                        });
                        if !allow_below_target {
                            if let Some(target) = job.preferred_quality.filter(|&q| q > 0) {
                                if should_reject_quality_mismatch(job, probed_h, target) {
                                    return Err(JobStop::LowQuality {
                                        actual_height: probed_h,
                                        target,
                                    });
                                }
                            }
                        }
                    }
                } else if let Some(tmp) = temp_fmp4_probe {
                    let _ = tokio::fs::remove_file(&tmp).await;
                }
            }
        }

        let final_meta = start_req_from_job(job);
        let (_, mp4_path) = resolve_target_paths(root, &final_meta, "mp4");
        let mkv_path = resolve_target_paths(root, &final_meta, "mkv").1;

        check_sig(sig)?;

        let mut refresh_count: u8 = 0;
        let mut last_refresh: Option<Instant> = None;
        let total_bytes_done = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let (video_maps, video_keys, audio_maps, audio_keys, total_segs) = loop {
            let (v_maps, v_keys) = download_aux_hls_assets(
                &work_dir,
                "v",
                &work_state.video,
                &job.headers,
                sig,
            )
            .await?;
            let (a_maps, a_keys) = if let Some(ref ap) = work_state.audio {
                download_aux_hls_assets(&work_dir, "a", ap, &job.headers, sig).await?
            } else {
                (HashMap::new(), HashMap::new())
            };

            let mut tasks: Vec<(&HlsSegment, PathBuf)> = Vec::with_capacity(
                work_state.video.segments.len() + work_state.audio.as_ref().map(|a| a.segments.len()).unwrap_or(0),
            );
            for seg in &work_state.video.segments {
                let ext = segment_ext(&seg.uri);
                tasks.push((seg, work_dir.join(format!("vseg_{:06}.{ext}", seg.index))));
            }
            if let Some(ref ap) = work_state.audio {
                for seg in &ap.segments {
                    let ext = segment_ext(&seg.uri);
                    tasks.push((seg, work_dir.join(format!("aseg_{:06}.{ext}", seg.index))));
                }
            }

            let total_segs = tasks.len() as u32;
            let done_count = Arc::new(std::sync::atomic::AtomicU32::new(0));
            total_bytes_done.store(0, Ordering::Relaxed);
            let mut pending_indices = Vec::new();
            for (i, (_, path)) in tasks.iter().enumerate() {
                if let Ok(m) = tokio::fs::metadata(path).await {
                    if m.len() > 0 {
                        done_count.fetch_add(1, Ordering::Relaxed);
                        total_bytes_done.fetch_add(m.len(), Ordering::Relaxed);
                        continue;
                    }
                }
                pending_indices.push(i);
            }

            let initial_done = done_count.load(Ordering::Relaxed);
            let initial_bytes = total_bytes_done.load(Ordering::Relaxed);
            self.update_job(&job.id, true, |j| {
                j.stage = Some(format!("Downloading segments ({initial_done}/{total_segs})…"));
                j.segments_done = Some(initial_done);
                j.segments_total = Some(total_segs);
                j.bytes_downloaded = initial_bytes;
                j.percent = if total_segs > 0 {
                    (initial_done as f64 / total_segs as f64) * 95.0
                } else {
                    0.0
                };
            });

            let sem = Arc::new(Semaphore::new(HLS_SEGMENT_CONCURRENCY));
            let started_at = Instant::now();
            let baseline_bytes = initial_bytes;
            let last_emit = Arc::new(Mutex::new(Instant::now()));

            let mut join_set = tokio::task::JoinSet::new();
            for idx in pending_indices {
                let (seg, seg_path) = (tasks[idx].0.clone(), tasks[idx].1.clone());
                let sem_c = sem.clone();
                let headers_c = job.headers.clone();
                let sig_c = sig.clone();
                let done_c = done_count.clone();
                let bytes_c = total_bytes_done.clone();

                join_set.spawn(async move {
                    let _permit = tokio::select! {
                        stop = wait_interrupt(&sig_c) => return Err(stop),
                        p = sem_c.acquire_owned() => p.map_err(|_| JobStop::Failed("Download pool closed".into()))?,
                    };
                    check_sig(&sig_c)?;
                    let seg_bytes = download_single_segment(
                        &seg.uri,
                        seg.byte_range,
                        &seg_path,
                        &headers_c,
                        &sig_c,
                    )
                    .await?;
                    done_c.fetch_add(1, Ordering::Relaxed);
                    bytes_c.fetch_add(seg_bytes, Ordering::Relaxed);
                    Ok(())
                });
            }

            let mut first_err: Option<JobStop> = None;
            while let Some(res) = join_set.join_next().await {
                match res {
                    Ok(Ok(())) => {
                        let should_emit = {
                            let mut lg = last_emit.lock().unwrap_or_else(|e| e.into_inner());
                            if lg.elapsed().as_millis() >= PROGRESS_EMIT_MS {
                                *lg = Instant::now();
                                true
                            } else {
                                false
                            }
                        };
                        if should_emit {
                            let done = done_count.load(Ordering::Relaxed);
                            let bytes = total_bytes_done.load(Ordering::Relaxed);
                            let elapsed = started_at.elapsed().as_secs_f64().max(0.25);
                            let delta_bytes = bytes.saturating_sub(baseline_bytes);
                            let bps = ((delta_bytes as f64) / elapsed).round() as u64;
                            let est_total = if done > 0 && bytes > 0 {
                                Some((bytes as u128 * total_segs as u128 / done as u128) as u64)
                            } else {
                                None
                            };
                            let eta = est_total
                                .filter(|&tot| tot > bytes && bps > 0)
                                .map(|tot| (tot - bytes) / bps);
                            self.update_job_progress(&job.id, |j| {
                                j.stage = Some(format!("Downloading segments ({done}/{total_segs})…"));
                                j.segments_done = Some(done);
                                j.segments_total = Some(total_segs);
                                j.bytes_downloaded = bytes;
                                j.total_bytes = est_total;
                                j.speed_bps = bps;
                                j.eta_sec = eta;
                                j.percent = if total_segs > 0 {
                                    (done as f64 / total_segs as f64) * 95.0
                                } else {
                                    0.0
                                };
                            });
                        }
                    }
                    Ok(Err(stop)) => {
                        if first_err.is_none() {
                            first_err = Some(stop);
                            join_set.abort_all();
                        }
                    }
                    Err(join_err) if !join_err.is_cancelled() => {
                        if first_err.is_none() {
                            first_err = Some(JobStop::Failed(join_err.to_string()));
                            join_set.abort_all();
                        }
                    }
                    Err(_) => {}
                }
            }

            if let Some(stop) = first_err {
                if let JobStop::Failed(ref msg) = stop {
                    let token_expired = msg.contains("HTTP 401")
                        || msg.contains("HTTP 403")
                        || msg.contains("HTTP 404")
                        || msg.contains("HTTP 410");
                    if refresh_count < 3
                        && last_refresh.is_none_or(|t| t.elapsed() >= Duration::from_secs(10))
                        && token_expired
                    {
                        refresh_count += 1;
                        last_refresh = Some(Instant::now());
                        self.update_job(&job.id, true, |j| {
                            j.stage = Some("Refreshing expired stream links…".into());
                            j.speed_bps = 0;
                        });
                        work_state = self.fetch_and_save_hls_state(job, &state_path, sig, true).await?;
                        continue;
                    }
                }
                return Err(stop);
            }

            break (v_maps, v_keys, a_maps, a_keys, total_segs);
        };

        check_sig(sig)?;

        // Write local playlists inside work_dir using strictly relative file names.
        let local_v = work_dir.join("local.m3u8");
        let v_text = build_local_m3u8(&work_state.video, "vseg", &video_maps, &video_keys);
        tokio::fs::write(&local_v, v_text.as_bytes())
            .await
            .map_err(|e| JobStop::Failed(e.to_string()))?;

        let has_audio = if let Some(ref ap) = work_state.audio {
            let local_a = work_dir.join("local_audio.m3u8");
            let a_text = build_local_m3u8(ap, "aseg", &audio_maps, &audio_keys);
            tokio::fs::write(&local_a, a_text.as_bytes())
                .await
                .map_err(|e| JobStop::Failed(e.to_string()))?;
            true
        } else {
            false
        };

        let seg_bytes = total_bytes_done.load(Ordering::Relaxed);
        self.update_job(&job.id, true, |j| {
            j.status = DownloadStatus::Remuxing;
            j.stage = Some("Remuxing container…".into());
            j.segments_done = Some(total_segs);
            j.segments_total = Some(total_segs);
            j.bytes_downloaded = seg_bytes;
            j.speed_bps = 0;
            j.eta_sec = None;
            j.percent = 96.0;
        });

        let app = self
            .app
            .lock()
            .ok()
            .and_then(|g| g.clone())
            .ok_or_else(|| JobStop::Failed("App handle unavailable for remux".into()))?;
        let ffmpeg = crate::ffmpeg_tool(&app, "ffmpeg").map_err(JobStop::Failed)?;

        let work_dir_c = work_dir.clone();
        let mp4_path_c = mp4_path.clone();
        let mkv_path_c = mkv_path.clone();
        let pref_fmt = normalize_preferred_format(job.preferred_format.as_deref()).to_string();
        let cancel_c = sig.cancel.clone();
        let replaced_c = sig.replaced.clone();
        let pause_c = sig.pause.clone();
        let final_out = tauri::async_runtime::spawn_blocking(move || {
            remux_local_hls(
                &ffmpeg,
                &work_dir_c,
                has_audio,
                &mp4_path_c,
                &mkv_path_c,
                &pref_fmt,
                &cancel_c,
                &replaced_c,
                &pause_c,
            )
        })
        .await
        .map_err(|e| JobStop::Failed(e.to_string()))??;

        let _ = tokio::fs::remove_dir_all(&work_dir).await;
        let final_size = tokio::fs::metadata(&final_out)
            .await
            .map(|m| m.len())
            .unwrap_or(seg_bytes);
        Ok((final_out, final_size, work_state.subtitles))
    }

    async fn fetch_and_save_hls_state(
        &self,
        job: &DownloadJob,
        state_path: &Path,
        sig: &JobSignals,
        force_refresh: bool,
    ) -> Result<HlsWorkState, JobStop> {
        let master_or_media = fetch_text_with_headers(&job.url, &job.headers, sig).await?;

        let (
            video_url,
            audio_url,
            video_text,
            selected_height,
            selected_bandwidth,
            available_heights,
            matched_subs,
        ) = if master_or_media.contains("#EXT-X-STREAM-INF") {
            let (variants, audios, all_subs) =
                parse_master_playlist_full(&master_or_media, &job.url).map_err(JobStop::Failed)?;
            let mut heights: Vec<u32> = variants.iter().filter_map(|v| v.height).collect();
            heights.sort_unstable();
            heights.dedup();
            let picked = select_hls_variant(&variants, job.preferred_quality.or(job.quality))
                .ok_or_else(|| JobStop::Failed("No playable HLS variants found".into()))?;
            let audio_rend = select_audio_rendition(
                &audios,
                picked.audio_group.as_deref(),
                job.audio.as_deref(),
            );
            let matched_subs: Vec<HlsSubtitleRendition> = if let Some(ref sg) = picked.subtitles_group {
                let filtered: Vec<_> = all_subs.iter().filter(|s| &s.group_id == sg).cloned().collect();
                if filtered.is_empty() {
                    all_subs
                } else {
                    filtered
                }
            } else {
                all_subs
            };
            let v_txt = fetch_text_with_headers(&picked.uri, &job.headers, sig).await?;
            (
                picked.uri.clone(),
                audio_rend.map(|a| a.uri.clone()),
                v_txt,
                picked.height,
                Some(picked.bandwidth),
                heights,
                matched_subs,
            )
        } else {
            // Single-bitrate media playlist (no #EXT-X-STREAM-INF): leave selected_height = None
            // so segment-0 ffprobe verifies the true resolution instead of trusting unverified metadata.
            (
                job.url.clone(),
                None,
                master_or_media,
                None,
                None,
                Vec::new(),
                Vec::new(),
            )
        };

        let video = parse_media_playlist(&video_text, &video_url).map_err(JobStop::Failed)?;
        let audio = if let Some(ref au) = audio_url {
            let a_txt = fetch_text_with_headers(au, &job.headers, sig).await?;
            Some(parse_media_playlist(&a_txt, au).map_err(JobStop::Failed)?)
        } else {
            None
        };

        if force_refresh {
            if let Ok(old_bytes) = tokio::fs::read(state_path).await {
                if let Ok(old_state) = serde_json::from_slice::<HlsWorkState>(&old_bytes) {
                    if should_purge_hls_segments_on_refresh(&old_state, video.segments.len(), selected_height, &video_url) {
                        if let Some(work_dir) = state_path.parent() {
                            if let Ok(mut entries) = tokio::fs::read_dir(work_dir).await {
                                while let Ok(Some(ent)) = entries.next_entry().await {
                                    let name = ent.file_name().to_string_lossy().into_owned();
                                    // The init and key files belong to the old version of the video too.
                                    if ["vseg_", "aseg_", "vinit_", "ainit_", "vkey_", "akey_"].iter().any(|p| name.starts_with(p)) {
                                        let _ = tokio::fs::remove_file(ent.path()).await;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        let state = HlsWorkState {
            video_playlist_url: video_url,
            audio_playlist_url: audio_url,
            video,
            audio,
            selected_height,
            selected_bandwidth,
            available_heights,
            preferred_quality: job.preferred_quality,
            subtitles: matched_subs,
        };
        write_json_atomic(state_path, &state).map_err(JobStop::Failed)?;
        Ok(state)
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
        poster_url: job.poster_url.clone(),
        backdrop_url: job.backdrop_url.clone(),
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
    let clean = url.split(['?', '#']).next().unwrap_or("").to_ascii_lowercase();
    if clean.ends_with(".webp") {
        "webp"
    } else if clean.ends_with(".png") {
        "png"
    } else {
        "jpg"
    }
}

async fn cache_single_artwork(dir: &Path, stem: &str, url_opt: Option<&str>) -> Option<String> {
    let url = url_opt.map(str::trim).filter(|u| !u.is_empty())?;
    for ext in ["jpg", "webp", "png"] {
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
    let bytes = res.bytes().await.ok()?;
    if bytes.is_empty() || bytes.len() > MAX_ART_BYTES {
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

async fn cache_title_artwork(
    root: &Path,
    canonical_key: &str,
    poster_url: Option<&str>,
    backdrop_url: Option<&str>,
) -> (Option<String>, Option<String>) {
    let dir = art_dir(root);
    let hash = format!("{:016x}", stable_id_hash(&[canonical_key.as_bytes()]));
    let poster_stem = format!("{hash}_poster");
    let backdrop_stem = format!("{hash}_backdrop");
    tokio::join!(
        cache_single_artwork(&dir, &poster_stem, poster_url),
        cache_single_artwork(&dir, &backdrop_stem, backdrop_url),
    )
}

pub(crate) fn remove_orphaned_artwork(
    root: &Path,
    remaining_items: &[DownloadedEntry],
    removed: &DownloadedEntry,
) {
    for path_opt in [&removed.poster_path, &removed.backdrop_path] {
        let Some(ref path_str) = path_opt else { continue };
        let still_used = remaining_items.iter().any(|it| {
            it.poster_path.as_deref() == Some(path_str.as_str())
                || it.backdrop_path.as_deref() == Some(path_str.as_str())
        });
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

/// ffprobe looked at the file and found no picture in it. Not being able to look counts as fine.
fn has_no_video(ffprobe: &Path, path: &Path) -> bool {
    let mut cmd = crate::background_command(ffprobe);
    cmd.args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0"]).arg(path);
    match crate::run_background_output(&mut cmd) {
        Ok(out) if out.status.success() => String::from_utf8_lossy(&out.stdout).trim().is_empty(),
        // Its own complaint about the file, as opposed to not starting at all or being stopped.
        // A file it couldn't open (a virus scanner still has it, say) is not one without a picture.
        Ok(out) => {
            let locked = String::from_utf8_lossy(&out.stderr).contains("Permission denied") || std::fs::File::open(path).is_err();
            out.status.code() == Some(1) && !out.stderr.is_empty() && !locked
        }
        Err(_) => false,
    }
}

#[derive(Clone, Debug, Default)]
struct ProbedMedia {
    quality: Option<u32>,
    video_codec_raw: Option<String>,
    video_codec: Option<String>,
    audio_codec: Option<String>,
    audio_channels: Option<u32>,
    audio_stream_count: usize,
}

fn is_media_web_ready(
    container: &str,
    video_codec_raw: Option<&str>,
    audio_codec: Option<&str>,
    _audio_channels: Option<u32>,
) -> bool {
    let vc_ok = match video_codec_raw.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
        Some("h264" | "avc1" | "hevc" | "h265" | "vp8" | "vp9" | "av1") => true,
        Some(_) | None => false,
    };
    if !vc_ok {
        return false;
    }
    let ac = audio_codec.map(|a| a.trim().to_ascii_lowercase());
    match container.trim().to_ascii_lowercase().as_str() {
        "mp4" | "m4v" | "mov" => matches!(ac.as_deref(), None | Some("aac" | "mp3" | "opus" | "flac")),
        "mkv" => matches!(ac.as_deref(), None | Some("aac" | "mp3" | "opus" | "vorbis" | "flac")),
        "webm" => matches!(ac.as_deref(), None | Some("opus" | "vorbis")),
        _ => false,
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

fn spawn_bounded_stderr_drain(stderr: Option<std::process::ChildStderr>) -> Option<std::thread::JoinHandle<String>> {
    use std::io::Read;
    const MAX_STDERR_BYTES: usize = 64 * 1024;
    stderr.map(|mut se| {
        std::thread::spawn(move || {
            let mut ring: Vec<u8> = Vec::new();
            let mut buf = [0u8; 4096];
            while let Ok(n) = se.read(&mut buf) {
                if n == 0 {
                    break;
                }
                ring.extend_from_slice(&buf[..n]);
                if ring.len() > MAX_STDERR_BYTES * 2 {
                    let keep_from = ring.len().saturating_sub(MAX_STDERR_BYTES);
                    ring.drain(..keep_from);
                }
            }
            if ring.len() > MAX_STDERR_BYTES {
                let keep_from = ring.len().saturating_sub(MAX_STDERR_BYTES);
                ring.drain(..keep_from);
            }
            String::from_utf8_lossy(&ring).into_owned()
        })
    })
}

fn probe_remote_video_height(
    ffprobe: &Path,
    url: &str,
    headers: &Hdrs,
    cancel_flag: &AtomicBool,
    replaced_flag: &AtomicBool,
    pause_flag: &AtomicBool,
) -> Result<Option<u32>, JobStop> {
    use std::io::Read;
    use std::process::Stdio;

    if replaced_flag.load(Ordering::Relaxed) {
        return Err(JobStop::Replaced);
    }
    if cancel_flag.load(Ordering::Relaxed) {
        return Err(JobStop::Cancelled);
    }
    if pause_flag.load(Ordering::Relaxed) {
        return Err(JobStop::Paused);
    }
    if stream::validate_http_url(url).is_err() {
        return Ok(None);
    }
    let mut cmd = crate::background_command(ffprobe);
    build_ffmpeg_header_args(&mut cmd, headers);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .args([
            "-v",
            "error",
            "-analyzeduration",
            "2000000",
            "-probesize",
            "2000000",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height",
            "-of",
            "json",
        ])
        .arg(url);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return Ok(None),
    };
    let stdout_handle = child.stdout.take().map(|mut so| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = so.read_to_end(&mut buf);
            buf
        })
    });
    let started = Instant::now();
    let status = loop {
        if replaced_flag.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(JobStop::Replaced);
        }
        if cancel_flag.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(JobStop::Cancelled);
        }
        if pause_flag.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(JobStop::Paused);
        }
        if started.elapsed() > Duration::from_secs(10) {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(None);
        }
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => std::thread::sleep(Duration::from_millis(80)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Ok(None);
            }
        }
    };
    if !status.success() {
        return Ok(None);
    }
    let Some(bytes) = stdout_handle.and_then(|h| h.join().ok()) else {
        return Ok(None);
    };
    let Ok(val) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return Ok(None);
    };
    let Some(s0) = val.get("streams").and_then(|v| v.as_array()).and_then(|a| a.first()) else {
        return Ok(None);
    };
    let w = s0.get("width").and_then(|v| v.as_u64()).map(|n| n as u32);
    let h = s0.get("height").and_then(|v| v.as_u64()).map(|n| n as u32);
    Ok(normalize_video_resolution(w, h).or(h))
}

fn probe_downloaded_video(app: &tauri::AppHandle, path: &Path) -> Option<(Option<u32>, Option<String>)> {
    let ffprobe = crate::ffmpeg_tool(app, "ffprobe").ok()?;
    probe_video_with_ffprobe(&ffprobe, path)
}

fn probe_downloaded_media(app: &tauri::AppHandle, path: &Path) -> Option<ProbedMedia> {
    let ffprobe = crate::ffmpeg_tool(app, "ffprobe").ok()?;
    probe_media_with_ffprobe(&ffprobe, path)
}

fn probe_video_with_ffprobe(ffprobe: &Path, path: &Path) -> Option<(Option<u32>, Option<String>)> {
    let m = probe_media_with_ffprobe(ffprobe, path)?;
    if m.quality.is_none() && m.video_codec.is_none() {
        return None;
    }
    Some((m.quality, m.video_codec))
}

fn probe_media_with_ffprobe(ffprobe: &Path, path: &Path) -> Option<ProbedMedia> {
    let mut cmd = crate::background_command(ffprobe);
    cmd.args([
        "-v",
        "error",
        "-show_entries",
        "stream=index,codec_type,codec_name,width,height,channels:stream_disposition=attached_pic",
        "-of",
        "json",
    ])
    .arg(path);
    let out = crate::run_background_output(&mut cmd).ok()?;
    if !out.status.success() {
        return None;
    }
    let val: serde_json::Value = serde_json::from_slice(&out.stdout).ok()?;
    let streams = val.get("streams")?.as_array()?;
    let video_stream = streams
        .iter()
        .find(|s| {
            s.get("codec_type").and_then(|v| v.as_str()) == Some("video")
                && s.get("disposition")
                    .and_then(|d| d.get("attached_pic"))
                    .and_then(|v| v.as_u64())
                    != Some(1)
        })
        .or_else(|| streams.iter().find(|s| s.get("codec_type").and_then(|v| v.as_str()) == Some("video")));
    let audio_streams: Vec<&serde_json::Value> = streams
        .iter()
        .filter(|s| s.get("codec_type").and_then(|v| v.as_str()) == Some("audio"))
        .collect();

    let (quality, video_codec_raw, video_codec) = if let Some(vs) = video_stream {
        let w = vs.get("width").and_then(|v| v.as_u64()).map(|n| n as u32);
        let h = vs.get("height").and_then(|v| v.as_u64()).map(|n| n as u32);
        let raw = vs.get("codec_name").and_then(|v| v.as_str()).map(|s| s.to_ascii_lowercase());
        let friendly = raw.as_deref().and_then(friendly_video_codec);
        (normalize_video_resolution(w, h), raw, friendly)
    } else {
        (None, None, None)
    };
    let (audio_codec, audio_channels) = if let Some(as0) = audio_streams.first() {
        let ac = as0.get("codec_name").and_then(|v| v.as_str()).map(|s| s.to_ascii_lowercase());
        let ch = as0.get("channels").and_then(|v| v.as_u64()).map(|n| n as u32);
        (ac, ch)
    } else {
        (None, None)
    };
    if quality.is_none() && video_codec_raw.is_none() && audio_codec.is_none() {
        return None;
    }
    Some(ProbedMedia {
        quality,
        video_codec_raw,
        video_codec,
        audio_codec,
        audio_channels,
        audio_stream_count: audio_streams.len(),
    })
}

fn normalize_media_audio_to_aac(
    ffmpeg: &Path,
    path: &Path,
    container: &str,
    channels: Option<u64>,
    cancel_flag: &AtomicBool,
    replaced_flag: &AtomicBool,
    pause_flag: &AtomicBool,
) -> Result<Option<u64>, JobStop> {
    use std::process::Stdio;

    let is_mkv = container.eq_ignore_ascii_case("mkv");
    let tmp = path.with_extension(if is_mkv { "abxaudio.mkv" } else { "abxaudio.mp4" });
    let _ = std::fs::remove_file(&tmp);
    let mut cmd = crate::background_command(ffmpeg);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i"])
        .arg(path);
    if is_mkv {
        cmd.args(["-map", "0:V:0", "-map", "0:a", "-map", "0:s?", "-dn", "-c:v", "copy", "-c:s", "copy"]);
    } else {
        cmd.args(["-map", "0:V:0", "-map", "0:a", "-sn", "-dn", "-c:v", "copy"]);
    }
    if channels.unwrap_or(2) > 2 {
        cmd.args([
            "-af",
            "pan=stereo|FL=0.5*FL+0.707*FC+0.35*BL+0.35*SL+0.35*LFE|FR=0.5*FR+0.707*FC+0.35*BR+0.35*SR+0.35*LFE",
        ]);
    }
    if is_mkv {
        cmd.args(["-c:a", "aac", "-ac", "2", "-b:a", "256k", "-map_metadata", "0", "-f", "matroska"]);
    } else {
        cmd.args([
            "-c:a",
            "aac",
            "-ac",
            "2",
            "-b:a",
            "256k",
            "-map_metadata",
            "0",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
        ]);
    }
    cmd.arg(&tmp);
    let child = cmd
        .spawn()
        .map_err(|e| JobStop::Failed(format!("Failed starting audio optimization: {e}")))?;
    match wait_ffmpeg_child(
        child,
        &tmp,
        cancel_flag,
        replaced_flag,
        Some(pause_flag),
    ) {
        Ok(()) => {
            let new_size = tmp.metadata().map(|m| m.len()).ok();
            // `rename` replaces the original, so a failure here leaves it playable.
            if std::fs::rename(&tmp, path).is_err() {
                let _ = std::fs::remove_file(&tmp);
                return Ok(None);
            }
            Ok(new_size)
        }
        Err(stop @ (JobStop::Cancelled | JobStop::Replaced | JobStop::Paused | JobStop::LowQuality { .. })) => {
            Err(stop)
        }
        Err(JobStop::Failed(_)) => {
            let _ = std::fs::remove_file(&tmp);
            Ok(None)
        }
    }
}

async fn fetch_text_with_headers(url: &str, headers: &Hdrs, sig: &JobSignals) -> Result<String, JobStop> {
    check_sig(sig)?;
    stream::validate_http_url(url).map_err(JobStop::Failed)?;
    let req_fut = stream::apply(download_client().get(url), headers)
        .timeout(Duration::from_secs(20))
        .send();
    let res = tokio::select! {
        stop = wait_interrupt(sig) => return Err(stop),
        r = req_fut => r.map_err(|e| JobStop::Failed(format!("Failed to fetch playlist: {e}")))?,
    };
    if !res.status().is_success() {
        return Err(JobStop::Failed(format!("Playlist HTTP {}", res.status().as_u16())));
    }
    let bytes = tokio::select! {
        stop = wait_interrupt(sig) => return Err(stop),
        b = res.bytes() => b.map_err(|e| JobStop::Failed(format!("Failed reading playlist: {e}")))?,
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
            if !map_files.contains_key(&map_key) {
                let fname = format!("{prefix}init_{map_idx}.mp4");
                map_idx += 1;
                let dest = work_dir.join(&fname);
                let exists = tokio::fs::metadata(&dest).await.map(|m| m.len() > 0).unwrap_or(false);
                if !exists {
                    download_single_segment(uri, seg.map_range, &dest, headers, sig).await?;
                }
                map_files.insert(map_key, fname);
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

        let mut rb = stream::apply(download_client().get(url), headers).timeout(Duration::from_secs(45));
        if let Some((off, len)) = byte_range {
            rb = rb.header(
                reqwest::header::RANGE,
                format!("bytes={off}-{}", off.saturating_add(len).saturating_sub(1)),
            );
        }

        let send_res = tokio::select! {
            stop = wait_interrupt(sig) => return Err(stop),
            r = rb.send() => r,
        };

        match send_res {
            Ok(mut res) if res.status().is_success() => {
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
                if is_invalid_video_content_type(ct.as_deref()) {
                    let ct_desc = ct.unwrap_or_else(|| "text".into());
                    return Err(JobStop::Failed(format!(
                        "Server returned {ct_desc} instead of a media segment"
                    )));
                }

                let mut buf = Vec::new();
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
            Ok(res) => {
                let code = res.status().as_u16();
                last_err = format!("Segment HTTP {code}");
                if !stream::is_retryable_status(code) && code != 408 {
                    break;
                }
            }
            Err(e) => {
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

/// How long FFmpeg may do nothing at all before it counts as stuck. There is no limit on the
/// whole step: moving the index of a 40 GB file to its front takes many minutes, during which
/// FFmpeg reports no progress but keeps reading and writing.
const FFMPEG_STALL: Duration = Duration::from_secs(120);
/// Traffic below this doesn't count as work (the `-progress` lines are written while stuck too).
const FFMPEG_STALL_MIN_BYTES: u64 = 1024 * 1024;

/// Bytes the process has read and written so far.
fn process_io_bytes(child: &std::process::Child) -> Option<u64> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Threading::{GetProcessIoCounters, IO_COUNTERS};
        let mut io = IO_COUNTERS::default();
        unsafe { GetProcessIoCounters(HANDLE(child.as_raw_handle()), &mut io) }.ok()?;
        Some(io.ReadTransferCount.saturating_add(io.WriteTransferCount))
    }
    #[cfg(not(windows))]
    {
        let _ = child;
        None
    }
}

struct StallWatch {
    bytes: u64,
    since: Instant,
}

impl StallWatch {
    fn new() -> Self {
        Self { bytes: 0, since: Instant::now() }
    }

    /// `bytes` is a running total of the work done. True once it has stood still for `FFMPEG_STALL`.
    fn stalled_at(&mut self, bytes: u64, now: Instant) -> bool {
        if bytes >= self.bytes.saturating_add(FFMPEG_STALL_MIN_BYTES) {
            self.bytes = bytes;
            self.since = now;
        }
        now.saturating_duration_since(self.since) > FFMPEG_STALL
    }

    fn stalled(&mut self, child: &std::process::Child, out_path: &Path) -> bool {
        let bytes = process_io_bytes(child).unwrap_or_else(|| out_path.metadata().map(|m| m.len()).unwrap_or(0));
        self.stalled_at(bytes, Instant::now())
    }

    /// It is being held back on purpose: that isn't standing still.
    fn held(&mut self) {
        self.since = Instant::now();
    }
}

/// The first picture stream of `input` is HEVC. Unreadable counts as no.
fn source_is_hevc(ffmpeg: &Path, work_dir: Option<&Path>, input: &Path) -> bool {
    let ffprobe = ffmpeg.with_file_name(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
    let mut cmd = crate::background_command(&ffprobe);
    if let Some(dir) = work_dir {
        cmd.current_dir(dir).args(["-allowed_extensions", "ALL", "-protocol_whitelist", "file,crypto"]);
    }
    cmd.args(["-v", "error", "-select_streams", "V:0", "-show_entries", "stream=codec_name", "-of", "csv=p=0"])
        .arg(input);
    crate::run_background_output(&mut cmd)
        .is_ok_and(|out| String::from_utf8_lossy(&out.stdout).lines().any(|l| l.trim().trim_end_matches(',') == "hevc"))
}

fn wait_ffmpeg_child(
    mut child: std::process::Child,
    out_path: &Path,
    cancel_flag: &AtomicBool,
    replaced_flag: &AtomicBool,
    pause_flag: Option<&AtomicBool>,
) -> Result<(), JobStop> {
    // Left running, it would go on writing to a file the next start of the app picks up again.
    let _guard = crate::ActivePidGuard::new(child.id());
    crate::remote_media::end_with_app(&child);
    let stderr_handle = spawn_bounded_stderr_drain(child.stderr.take());
    let mut watch = StallWatch::new();
    let status = loop {
        if replaced_flag.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(h) = stderr_handle {
                let _ = h.join();
            }
            let _ = std::fs::remove_file(out_path);
            return Err(JobStop::Replaced);
        }
        if cancel_flag.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(h) = stderr_handle {
                let _ = h.join();
            }
            let _ = std::fs::remove_file(out_path);
            return Err(JobStop::Cancelled);
        }
        if pause_flag.is_some_and(|p| p.load(Ordering::Relaxed)) {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(h) = stderr_handle {
                let _ = h.join();
            }
            let _ = std::fs::remove_file(out_path);
            return Err(JobStop::Paused);
        }
        if watch.stalled(&child, out_path) {
            let _ = child.kill();
            let _ = child.wait();
            if let Some(h) = stderr_handle {
                let _ = h.join();
            }
            let _ = std::fs::remove_file(out_path);
            return Err(JobStop::Failed("FFmpeg stopped responding".into()));
        }
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => std::thread::sleep(Duration::from_millis(120)),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(h) = stderr_handle {
                    let _ = h.join();
                }
                let _ = std::fs::remove_file(out_path);
                return Err(JobStop::Failed(format!("FFmpeg process wait error: {e}")));
            }
        }
    };

    let stderr_buf = stderr_handle.and_then(|h| h.join().ok()).unwrap_or_default();
    if status.success() && out_path.metadata().map(|m| m.len() > 0).unwrap_or(false) {
        return Ok(());
    }
    let _ = std::fs::remove_file(out_path);
    Err(JobStop::Failed(stderr_buf.trim().to_string()))
}

// Internal worker: the arguments are the job's resolved inputs, passed straight through.
#[allow(clippy::too_many_arguments)]
fn remux_local_hls(
    ffmpeg: &Path,
    work_dir: &Path,
    has_audio: bool,
    mp4_path: &Path,
    mkv_path: &Path,
    preferred_format: &str,
    cancel_flag: &AtomicBool,
    replaced_flag: &AtomicBool,
    pause_flag: &AtomicBool,
) -> Result<PathBuf, JobStop> {
    if replaced_flag.load(Ordering::Relaxed) {
        return Err(JobStop::Replaced);
    }
    if cancel_flag.load(Ordering::Relaxed) {
        return Err(JobStop::Cancelled);
    }

    let tmp_mp4 = mp4_path.with_extension("abxremux.mp4");
    let tmp_mkv = mkv_path.with_extension("abxremux.mkv");
    let _ = std::fs::remove_file(&tmp_mp4);
    let _ = std::fs::remove_file(&tmp_mkv);

    // Apple's players and some TVs only accept HEVC in MP4 under this tag.
    let tag_hvc1 = normalize_preferred_format(Some(preferred_format)) != "mkv"
        && source_is_hevc(ffmpeg, Some(work_dir), Path::new("local.m3u8"));

    let run_pass = |use_bsf: bool, transcode_audio: bool, format: &str, out_path: &Path| -> Result<(), JobStop> {
        use std::process::Stdio;

        let mut cmd = crate::background_command(ffmpeg);
        cmd.current_dir(work_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-fflags", "+genpts"])
            .args(["-allowed_extensions", "ALL", "-protocol_whitelist", "file,crypto"])
            .args(["-i", "local.m3u8"]);
        if has_audio {
            cmd.args(["-allowed_extensions", "ALL", "-protocol_whitelist", "file,crypto"])
                .args(["-i", "local_audio.m3u8", "-map", "0:v:0", "-map", "1:a:0", "-sn", "-dn"]);
        } else {
            cmd.args(["-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn"]);
        }
        if transcode_audio {
            cmd.args(["-c:v", "copy", "-c:a", "aac", "-ac", "2", "-b:a", "256k"]);
        } else {
            cmd.args(["-c", "copy"]);
        }
        if use_bsf && !transcode_audio {
            cmd.args(["-bsf:a", "aac_adtstoasc"]);
        }
        if tag_hvc1 {
            cmd.args(["-tag:v", "hvc1"]);
        }
        if format == "mp4" {
            cmd.args(["-movflags", "+faststart", "-f", "mp4"]);
        } else {
            cmd.args(["-f", "matroska"]);
        }
        cmd.arg(out_path);

        let child = cmd
            .spawn()
            .map_err(|e| JobStop::Failed(format!("Failed to start FFmpeg remux: {e}")))?;
        wait_ffmpeg_child(child, out_path, cancel_flag, replaced_flag, Some(pause_flag))
    };

    let target = normalize_preferred_format(Some(preferred_format));
    let mut last_err = String::new();
    let (ff_fmt, dest_path, passes): (&str, &Path, [(bool, bool); 3]) = if target == "mkv" {
        ("matroska", mkv_path, [(false, false), (true, false), (false, true)])
    } else {
        ("mp4", mp4_path, [(true, false), (false, false), (false, true)])
    };
    let tmp_out = if target == "mkv" { &tmp_mkv } else { &tmp_mp4 };

    for (use_bsf, transcode_audio) in passes {
        match run_pass(use_bsf, transcode_audio, ff_fmt, tmp_out) {
            Ok(()) => {
                std::fs::rename(tmp_out, dest_path).map_err(|e| JobStop::Failed(e.to_string()))?;
                return Ok(dest_path.to_path_buf());
            }
            Err(stop @ (JobStop::Cancelled | JobStop::Replaced | JobStop::Paused | JobStop::LowQuality { .. })) => {
                return Err(stop);
            }
            Err(JobStop::Failed(e)) => {
                last_err = e;
            }
        }
    }

    Err(JobStop::Failed(format!(
        "FFmpeg {} remux failed: {last_err}",
        target.to_ascii_uppercase()
    )))
}

fn remux_direct_file(
    ffmpeg: &Path,
    src_path: &Path,
    dst_path: &Path,
    target_fmt: &str,
    cancel_flag: &AtomicBool,
    replaced_flag: &AtomicBool,
    pause_flag: &AtomicBool,
) -> Result<bool, JobStop> {
    use std::process::Stdio;
    let tmp = dst_path.with_extension(format!("abxconv.{target_fmt}"));
    let _ = std::fs::remove_file(&tmp);
    let tag_hvc1 = target_fmt == "mp4" && source_is_hevc(ffmpeg, None, src_path);

    let pass = |transcode_audio: bool| -> Result<(), JobStop> {
        let mut cmd = crate::background_command(ffmpeg);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-fflags", "+genpts"])
            .arg("-i")
            .arg(src_path)
            .args(["-map", "0:V:0", "-map", "0:a?", "-sn", "-dn"]);
        if transcode_audio {
            cmd.args(["-c:v", "copy", "-c:a", "aac", "-ac", "2", "-b:a", "256k"]);
        } else {
            cmd.args(["-c", "copy"]);
        }
        if tag_hvc1 {
            cmd.args(["-tag:v", "hvc1"]);
        }
        if target_fmt == "mp4" {
            cmd.args(["-movflags", "+faststart", "-f", "mp4"]);
        } else {
            cmd.args(["-f", "matroska"]);
        }
        cmd.arg(&tmp);
        let child = cmd
            .spawn()
            .map_err(|e| JobStop::Failed(format!("Failed starting FFmpeg container conversion: {e}")))?;
        wait_ffmpeg_child(child, &tmp, cancel_flag, replaced_flag, Some(pause_flag))
    };

    let ok = match pass(false) {
        Ok(()) => true,
        Err(stop @ (JobStop::Cancelled | JobStop::Replaced | JobStop::Paused | JobStop::LowQuality { .. })) => {
            return Err(stop);
        }
        // The disk is full, say: the downloaded file stays, for a retry.
        Err(JobStop::Failed(e)) if is_local_fatal_error(&e) => return Err(JobStop::Failed(e)),
        Err(JobStop::Failed(_)) => match pass(true) {
            Ok(()) => true,
            Err(stop @ (JobStop::Cancelled | JobStop::Replaced | JobStop::Paused | JobStop::LowQuality { .. })) => {
                return Err(stop);
            }
            Err(JobStop::Failed(e)) if is_local_fatal_error(&e) => return Err(JobStop::Failed(e)),
            Err(JobStop::Failed(_)) => false,
        },
    };

    if !ok {
        let _ = std::fs::remove_file(&tmp);
        return Ok(false);
    }
    if dst_path != src_path {
        let _ = std::fs::remove_file(dst_path);
    }
    std::fs::rename(&tmp, dst_path).map_err(|e| JobStop::Failed(e.to_string()))?;
    if dst_path != src_path {
        let _ = std::fs::remove_file(src_path);
    }
    Ok(true)
}

fn mux_subtitles_into_mkv(
    ffmpeg: &Path,
    mkv_path: &Path,
    subtitle_paths: &[String],
    cancel_flag: &AtomicBool,
    replaced_flag: &AtomicBool,
    pause_flag: &AtomicBool,
) -> Result<Option<u64>, JobStop> {
    use std::process::Stdio;

    let valid_subs: Vec<(&Path, String)> = subtitle_paths
        .iter()
        .take(MAX_SUBTITLE_TRACKS)
        .filter_map(|p| {
            let path = Path::new(p);
            if !path.is_file() {
                return None;
            }
            let ext = path.extension()?.to_str()?.to_ascii_lowercase();
            if !matches!(ext.as_str(), "srt" | "vtt" | "ass" | "ssa") {
                return None;
            }
            Some((path, ext))
        })
        .collect();
    if valid_subs.is_empty() || !mkv_path.is_file() {
        return Ok(None);
    }

    let tmp_mkv = mkv_path.with_extension("abxsub.mkv");
    let _ = std::fs::remove_file(&tmp_mkv);

    let mut cmd = crate::background_command(ffmpeg);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"])
        .arg("-i")
        .arg(mkv_path);
    for (sub_p, _) in &valid_subs {
        cmd.arg("-i").arg(sub_p);
    }
    cmd.args(["-map", "0:v", "-map", "0:a?"]);
    for (idx, _) in valid_subs.iter().enumerate() {
        cmd.args(["-map", &format!("{}:0", idx + 1)]);
    }
    cmd.args(["-c:v", "copy", "-c:a", "copy"]);
    for (idx, (sub_p, ext)) in valid_subs.iter().enumerate() {
        let s_codec = if ext == "vtt" { "srt" } else { "copy" };
        cmd.args([&format!("-c:s:{idx}"), s_codec]);
        // Extract language token from `<stem>.<lang>[.forced].<ext>` when present.
        let fname = sub_p.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        let mut parts = fname.rsplit('.');
        let tok1 = parts.next().unwrap_or("");
        let lang_tok = if tok1.eq_ignore_ascii_case("forced") || tok1.chars().all(|c| c.is_ascii_digit()) {
            parts.next().unwrap_or(tok1)
        } else {
            tok1
        };
        let norm = norm_sub_lang_key(lang_tok);
        if !norm.is_empty() && norm.len() <= 3 && norm.chars().all(|c| c.is_ascii_alphabetic()) {
            cmd.args([&format!("-metadata:s:s:{idx}"), &format!("language={norm}")]);
        }
    }
    cmd.args(["-f", "matroska"]).arg(&tmp_mkv);

    let child = cmd
        .spawn()
        .map_err(|e| JobStop::Failed(format!("Failed starting subtitle MKV mux: {e}")))?;
    match wait_ffmpeg_child(child, &tmp_mkv, cancel_flag, replaced_flag, Some(pause_flag)) {
        Ok(()) => {
            if tmp_mkv.metadata().map(|m| m.len() >= 1024).unwrap_or(false) {
                if std::fs::rename(&tmp_mkv, mkv_path).is_ok() {
                    return Ok(mkv_path.metadata().ok().map(|m| m.len()));
                }
            }
            let _ = std::fs::remove_file(&tmp_mkv);
            Ok(None)
        }
        Err(stop @ (JobStop::Cancelled | JobStop::Replaced | JobStop::Paused)) => Err(stop),
        Err(JobStop::Failed(_)) | Err(JobStop::LowQuality { .. }) => {
            let _ = std::fs::remove_file(&tmp_mkv);
            Ok(None)
        }
    }
}

/// Each video stream as (stream index, height, bitrate), the audio stream index, and the duration in seconds.
type DashProbe = (Vec<(usize, Option<u32>, u64)>, Option<usize>, Option<f64>);

fn probe_dash_streams(
    ffprobe: &Path,
    url: &str,
    headers: &Hdrs,
) -> Result<DashProbe, String> {
    let mut cmd = crate::background_command(ffprobe);
    build_ffmpeg_header_args(&mut cmd, headers);
    cmd.args([
        "-v",
        "error",
        "-show_entries",
        "stream=index,codec_type,width,height,bit_rate:stream_tags=variant_bitrate:format=duration",
        "-of",
        "json",
        url,
    ]);
    let out = crate::run_background_output(&mut cmd).map_err(|e| format!("Failed starting ffprobe: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        if err.to_ascii_lowercase().contains("encrypt") || err.to_ascii_lowercase().contains("drm") {
            return Err("DRM-protected DASH streams cannot be downloaded offline".into());
        }
        return Err(format!("Could not inspect DASH manifest: {}", err.trim()));
    }
    let val: serde_json::Value =
        serde_json::from_slice(&out.stdout).map_err(|e| format!("Invalid ffprobe JSON: {e}"))?;
    let duration_sec = val
        .get("format")
        .and_then(|f| f.get("duration"))
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d > 0.0);

    let mut videos = Vec::new();
    let mut audio_idx = None;
    if let Some(arr) = val.get("streams").and_then(|s| s.as_array()) {
        for st in arr {
            let idx = st.get("index").and_then(|v| v.as_u64()).map(|n| n as usize).unwrap_or(0);
            let kind = st.get("codec_type").and_then(|v| v.as_str()).unwrap_or("");
            if kind == "video" {
                let w = st.get("width").and_then(|v| v.as_u64()).map(|n| n as u32);
                let h = st.get("height").and_then(|v| v.as_u64()).map(|n| n as u32);
                let br = st
                    .get("bit_rate")
                    .and_then(|v| v.as_str())
                    .and_then(|s| s.parse::<u64>().ok())
                    .or_else(|| {
                        st.get("tags")
                            .and_then(|t| t.get("variant_bitrate"))
                            .and_then(|v| v.as_str())
                            .and_then(|s| s.parse::<u64>().ok())
                    })
                    .unwrap_or(0);
                videos.push((idx, normalize_video_resolution(w, h).or(h), br));
            } else if kind == "audio" && audio_idx.is_none() {
                audio_idx = Some(idx);
            }
        }
    }
    Ok((videos, audio_idx, duration_sec))
}

// Internal worker: the arguments are the job's resolved inputs, passed straight through.
#[allow(clippy::too_many_arguments)]
fn run_dash_ffmpeg(
    ffmpeg: &Path,
    url: &str,
    headers: &Hdrs,
    video_idx: usize,
    audio_idx: Option<usize>,
    target_fmt: &str,
    tmp_path: &Path,
    duration_sec: Option<f64>,
    cancel_flag: &AtomicBool,
    replaced_flag: &AtomicBool,
    pause_flag: &AtomicBool,
    mut on_progress: impl FnMut(u64, f64),
) -> Result<(), JobStop> {
    use std::io::{BufRead, BufReader};
    use std::process::Stdio;

    let pass = |transcode_audio: bool, format: &str, out_p: &Path, cb: &mut dyn FnMut(u64, f64)| -> Result<(), JobStop> {
        let _ = std::fs::remove_file(out_p);
        let mut cmd = crate::background_command(ffmpeg);
        build_ffmpeg_header_args(&mut cmd, headers);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", url])
            .args(["-map", &format!("0:{video_idx}")]);
        if let Some(aidx) = audio_idx {
            cmd.args(["-map", &format!("0:{aidx}?")]);
        } else {
            cmd.args(["-map", "0:a:0?"]);
        }
        if transcode_audio {
            cmd.args(["-c:v", "copy", "-c:a", "aac", "-ac", "2", "-b:a", "256k"]);
        } else {
            cmd.args(["-c", "copy"]);
        }
        cmd.args(["-sn", "-dn"]);
        if format == "mp4" {
            cmd.args(["-movflags", "+faststart", "-f", "mp4"]);
        } else {
            cmd.args(["-f", "matroska"]);
        }
        cmd.args(["-progress", "pipe:1"]).arg(out_p);

        let mut child = cmd
            .spawn()
            .map_err(|e| JobStop::Failed(format!("Failed starting DASH FFmpeg download: {e}")))?;
        let _guard = crate::ActivePidGuard::new(child.id());
        crate::remote_media::end_with_app(&child);
        let stderr_handle = spawn_bounded_stderr_drain(child.stderr.take());
        let stdout = child.stdout.take();
        let mut watch = StallWatch::new();
        let mut pace = crate::pace::ProcessPace::new();
        let (tx, rx) = std::sync::mpsc::channel::<(Option<u64>, Option<f64>)>();
        if let Some(out) = stdout {
            std::thread::spawn(move || {
                let reader = BufReader::new(out);
                let mut bytes = None;
                let mut out_ms = None;
                for line in reader.lines().map_while(Result::ok) {
                    if let Some(val) = line.strip_prefix("total_size=") {
                        bytes = val.trim().parse::<u64>().ok();
                    } else if let Some(val) = line.strip_prefix("out_time_us=") {
                        if let Ok(us) = val.trim().parse::<u64>() {
                            out_ms = Some((us as f64) / 1_000_000.0);
                        }
                    } else if line.starts_with("progress=") {
                        let _ = tx.send((bytes, out_ms));
                    }
                }
            });
        }

        let status = loop {
            if replaced_flag.load(Ordering::Relaxed) {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(h) = stderr_handle {
                    let _ = h.join();
                }
                let _ = std::fs::remove_file(out_p);
                return Err(JobStop::Replaced);
            }
            if cancel_flag.load(Ordering::Relaxed) {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(h) = stderr_handle {
                    let _ = h.join();
                }
                let _ = std::fs::remove_file(out_p);
                return Err(JobStop::Cancelled);
            }
            if pause_flag.load(Ordering::Relaxed) {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(h) = stderr_handle {
                    let _ = h.join();
                }
                let _ = std::fs::remove_file(out_p);
                return Err(JobStop::Paused);
            }
            while let Ok((b_opt, sec_opt)) = rx.try_recv() {
                let b = b_opt.unwrap_or_else(|| out_p.metadata().map(|m| m.len()).unwrap_or(0));
                let pct = match (sec_opt, duration_sec) {
                    (Some(s), Some(tot)) if tot > 0.0 => (s / tot * 95.0).clamp(1.0, 95.0),
                    _ => 0.0,
                };
                cb(b, pct);
            }
            // Streams are copied as they are, so the file grows by what was downloaded.
            if pace.tick(&child, out_p.metadata().map(|m| m.len()).unwrap_or(0)) {
                watch.held();
            }
            if watch.stalled(&child, out_p) {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(h) = stderr_handle {
                    let _ = h.join();
                }
                let _ = std::fs::remove_file(out_p);
                return Err(JobStop::Failed("DASH download stalled".into()));
            }
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) => std::thread::sleep(Duration::from_millis(100)),
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(h) = stderr_handle {
                        let _ = h.join();
                    }
                    let _ = std::fs::remove_file(out_p);
                    return Err(JobStop::Failed(format!("DASH FFmpeg wait error: {e}")));
                }
            }
        };

        let stderr_buf = stderr_handle.and_then(|h| h.join().ok()).unwrap_or_default();
        if status.success() && out_p.metadata().map(|m| m.len() >= DIRECT_MIN_VALID_BYTES).unwrap_or(false) {
            return Ok(());
        }
        let _ = std::fs::remove_file(out_p);
        Err(JobStop::Failed(stderr_buf.trim().to_string()))
    };

    let ff_fmt = if normalize_preferred_format(Some(target_fmt)) == "mkv" {
        "matroska"
    } else {
        "mp4"
    };
    match pass(false, ff_fmt, tmp_path, &mut on_progress) {
        Ok(()) => Ok(()),
        Err(stop @ (JobStop::Cancelled | JobStop::Replaced | JobStop::Paused | JobStop::LowQuality { .. })) => Err(stop),
        Err(JobStop::Failed(_)) => pass(true, ff_fmt, tmp_path, &mut on_progress),
    }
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

pub(crate) fn stitch_vtt_segments(segments: &[String]) -> String {
    let mut out = String::from("WEBVTT\n\n");
    let mut prev_block = String::new();

    for seg in segments {
        let normalized = seg
            .trim_start_matches('\u{feff}')
            .replace("\r\n", "\n")
            .replace('\r', "\n");

        let mut body_lines = Vec::new();
        let mut in_header = true;
        for line in normalized.lines() {
            let t = line.trim();
            if in_header {
                if t.is_empty() {
                    continue;
                }
                if t.contains("-->") || t.chars().all(|c| c.is_ascii_digit()) {
                    in_header = false;
                    body_lines.push(line);
                    continue;
                }
                if t.starts_with("WEBVTT")
                    || t.starts_with("X-TIMESTAMP-MAP")
                    || t.starts_with("Kind:")
                    || t.starts_with("Language:")
                    || t.starts_with("Region:")
                    || t.starts_with("NOTE")
                {
                    continue;
                }
                in_header = false;
            }
            body_lines.push(line);
        }

        let body = body_lines.join("\n");
        for raw_block in body.split("\n\n") {
            let block = raw_block.trim();
            if block.is_empty()
                || block.starts_with("WEBVTT")
                || block.starts_with("X-TIMESTAMP-MAP")
                || block.starts_with("STYLE")
                || block.starts_with("NOTE")
            {
                continue;
            }
            if block == prev_block {
                continue;
            }
            prev_block = block.to_string();
            out.push_str(block);
            out.push_str("\n\n");
        }
    }

    out
}

async fn download_hls_subtitle_rendition(uri: &str, headers: &Hdrs) -> Option<Vec<u8>> {
    if stream::validate_http_url(uri).is_err() {
        return None;
    }
    let res = stream::apply(download_client().get(uri), headers)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    let bytes = res.bytes().await.ok()?;
    if bytes.is_empty() || bytes.len() > MAX_SUBTITLE_BYTES || looks_like_html_error(&bytes) {
        return None;
    }
    let text = String::from_utf8_lossy(&bytes);
    let trimmed = text.trim_start_matches('\u{feff}').trim_start();
    if !trimmed.starts_with("#EXTM3U") && !trimmed.contains("#EXTINF:") {
        return Some(bytes.to_vec());
    }

    let playlist = parse_media_playlist(&text, uri).ok()?;
    let seg_count = playlist.segments.len().min(3600);
    if seg_count == 0 {
        return None;
    }

    let sem = Arc::new(Semaphore::new(6));
    let mut handles = Vec::with_capacity(seg_count);
    for (idx, seg) in playlist.segments.into_iter().take(seg_count).enumerate() {
        let sem_c = Arc::clone(&sem);
        let hdrs_c = headers.clone();
        handles.push(tauri::async_runtime::spawn(async move {
            let _permit = sem_c.acquire_owned().await.ok()?;
            if stream::validate_http_url(&seg.uri).is_err() {
                return None;
            }
            let r = stream::apply(download_client().get(&seg.uri), &hdrs_c)
                .timeout(Duration::from_secs(12))
                .send()
                .await
                .ok()?;
            if !r.status().is_success() {
                return None;
            }
            let b = r.bytes().await.ok()?;
            if b.is_empty() || b.len() > 2 * 1024 * 1024 || looks_like_html_error(&b) {
                return None;
            }
            Some((idx, String::from_utf8_lossy(&b).into_owned()))
        }));
    }

    let mut collected = Vec::new();
    for h in handles {
        if let Ok(Some((idx, txt))) = h.await {
            collected.push((idx, txt));
        }
    }
    if collected.is_empty() {
        return None;
    }
    collected.sort_by_key(|(idx, _)| *idx);
    let seg_strings: Vec<String> = collected.into_iter().map(|(_, t)| t).collect();
    let stitched = stitch_vtt_segments(&seg_strings);
    if !stitched.contains("-->") || stitched.len() > MAX_SUBTITLE_BYTES {
        return None;
    }
    Some(stitched.into_bytes())
}

struct CachedDirListing {
    single_video_in_dir: bool,
    sub_files: Vec<PathBuf>,
    subfolders: Vec<Vec<PathBuf>>,
}

fn read_dir_listing_cached<'a>(
    parent: &Path,
    cache: &'a mut HashMap<PathBuf, CachedDirListing>,
) -> &'a CachedDirListing {
    cache.entry(parent.to_path_buf()).or_insert_with(|| {
        let is_sub_file = |p: &Path| -> bool {
            p.extension()
                .and_then(|e| e.to_str())
                .map(|e| matches!(e.to_ascii_lowercase().as_str(), "vtt" | "srt" | "ass" | "ssa"))
                .unwrap_or(false)
        };
        let is_video_file = |p: &Path| -> bool {
            p.extension()
                .and_then(|e| e.to_str())
                .map(|e| {
                    matches!(
                        e.to_ascii_lowercase().as_str(),
                        "mp4" | "mkv" | "webm" | "m4v" | "mov" | "avi" | "ts"
                    )
                })
                .unwrap_or(false)
        };
        let mut sub_files = Vec::new();
        let mut vid_count = 0usize;
        if let Ok(entries) = std::fs::read_dir(parent) {
            for ent in entries.flatten() {
                let p = ent.path();
                if p.is_file() {
                    if is_video_file(&p) {
                        vid_count += 1;
                    }
                    if is_sub_file(&p) {
                        sub_files.push(p);
                    }
                }
            }
        }
        sub_files.sort();
        let mut subfolders = Vec::new();
        for sub_dir_name in ["Subs", "Subtitles", "subs", "subtitles"] {
            let sub_dir = parent.join(sub_dir_name);
            if let Ok(entries) = std::fs::read_dir(&sub_dir) {
                let mut spaths = Vec::new();
                for ent in entries.flatten() {
                    let p = ent.path();
                    if p.is_file() && is_sub_file(&p) {
                        spaths.push(p);
                    }
                }
                spaths.sort();
                if !spaths.is_empty() {
                    subfolders.push(spaths);
                }
            }
        }
        CachedDirListing {
            single_video_in_dir: vid_count <= 1,
            sub_files,
            subfolders,
        }
    })
}

fn discover_sidecars_for_video_cached(
    video_path: &Path,
    cache: &mut HashMap<PathBuf, CachedDirListing>,
) -> Vec<String> {
    let mut found = Vec::new();
    let Some(parent) = video_path.parent() else {
        return found;
    };
    let stem = video_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if stem.is_empty() {
        return found;
    }
    let matches_stem = |p: &Path| -> bool {
        let Some(sub_stem) = p
            .file_stem()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
        else {
            return false;
        };
        if sub_stem == stem {
            return true;
        }
        if let Some(rest) = sub_stem.strip_prefix(&stem) {
            return rest.starts_with(['.', '_', '-', ' ']);
        }
        false
    };
    let listing = read_dir_listing_cached(parent, cache);
    let mut seen = HashSet::new();
    for p in &listing.sub_files {
        if matches_stem(p) {
            let s = p.to_string_lossy().into_owned();
            if seen.insert(s.to_ascii_lowercase()) {
                found.push(s);
            }
        }
    }
    for spaths in &listing.subfolders {
        for p in spaths {
            if matches_stem(p) || listing.single_video_in_dir {
                let s = p.to_string_lossy().into_owned();
                if seen.insert(s.to_ascii_lowercase()) {
                    found.push(s);
                }
            }
        }
    }
    found
}

pub(crate) fn discover_sidecars_for_video(video_path: &Path) -> Vec<String> {
    let mut found = Vec::new();
    let Some(parent) = video_path.parent() else {
        return found;
    };
    let stem = video_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if stem.is_empty() {
        return found;
    }
    let is_sub_file = |p: &Path| -> bool {
        p.extension()
            .and_then(|e| e.to_str())
            .map(|e| matches!(e.to_ascii_lowercase().as_str(), "vtt" | "srt" | "ass" | "ssa"))
            .unwrap_or(false)
    };
    let is_video_file = |p: &Path| -> bool {
        p.extension()
            .and_then(|e| e.to_str())
            .map(|e| {
                matches!(
                    e.to_ascii_lowercase().as_str(),
                    "mp4" | "mkv" | "webm" | "m4v" | "mov" | "avi" | "ts"
                )
            })
            .unwrap_or(false)
    };
    let matches_stem = |p: &Path| -> bool {
        let Some(sub_stem) = p
            .file_stem()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
        else {
            return false;
        };
        if sub_stem == stem {
            return true;
        }
        if let Some(rest) = sub_stem.strip_prefix(&stem) {
            return rest.starts_with(['.', '_', '-', ' ']);
        }
        false
    };

    let mut seen = HashSet::new();
    let mut single_video_in_dir = false;

    if let Ok(entries) = std::fs::read_dir(parent) {
        let mut paths = Vec::new();
        let mut vid_count = 0usize;
        for ent in entries.flatten() {
            let p = ent.path();
            if p.is_file() {
                if is_video_file(&p) {
                    vid_count += 1;
                }
                if is_sub_file(&p) {
                    paths.push(p);
                }
            }
        }
        single_video_in_dir = vid_count <= 1;
        paths.sort();
        for p in paths {
            if matches_stem(&p) {
                let s = p.to_string_lossy().into_owned();
                if seen.insert(s.to_ascii_lowercase()) {
                    found.push(s);
                }
            }
        }
    }

    for sub_dir_name in ["Subs", "Subtitles"] {
        let sub_dir = parent.join(sub_dir_name);
        if !sub_dir.is_dir() {
            continue;
        }
        if let Ok(entries) = std::fs::read_dir(&sub_dir) {
            let mut paths: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_file() && is_sub_file(p))
                .collect();
            paths.sort();
            for p in paths {
                if single_video_in_dir || matches_stem(&p) {
                    let s = p.to_string_lossy().into_owned();
                    if seen.insert(s.to_ascii_lowercase()) {
                        found.push(s);
                    }
                }
            }
        }
    }

    found
}

fn merge_sidecar_paths(existing: &mut Vec<String>, extra: Vec<String>) -> bool {
    let mut seen: HashSet<String> = existing.iter().map(|s| s.to_ascii_lowercase()).collect();
    let mut changed = false;
    for p in extra {
        if seen.insert(p.to_ascii_lowercase()) {
            existing.push(p);
            changed = true;
        }
    }
    changed
}

async fn download_sidecar_subtitles(
    video_path: &Path,
    subs: &[DownloadSubtitleReq],
    hls_subs: &[HlsSubtitleRendition],
    default_headers: &Hdrs,
    preferred_langs: &[String],
) -> Vec<String> {
    let mut saved = Vec::new();
    let Some(parent) = video_path.parent() else {
        return saved;
    };
    let stem = video_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("video");
    let mut used_names = HashSet::new();
    let mut saved_lang_forced = HashSet::new();

    for sub in subs.iter().take(MAX_SUBTITLE_TRACKS) {
        let fallback_ext = match sub.format.as_deref().map(|f| f.to_ascii_lowercase()).as_deref() {
            Some("srt") => "srt",
            Some("ass") => "ass",
            Some("ssa") => "ssa",
            Some("vtt") => "vtt",
            _ => {
                let p = sub.url.split(['?', '#']).next().unwrap_or("").to_ascii_lowercase();
                if p.ends_with(".srt") {
                    "srt"
                } else if p.ends_with(".ass") {
                    "ass"
                } else if p.ends_with(".ssa") {
                    "ssa"
                } else {
                    "vtt"
                }
            }
        };

        let payload_bytes: Option<Vec<u8>> = if let Some(ref content) = sub.content {
            let trimmed = content.trim();
            if !trimmed.is_empty() {
                let b = trimmed.as_bytes();
                if b.len() <= MAX_SUBTITLE_BYTES && !looks_like_html_error(b) {
                    Some(b.to_vec())
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            let url_lower = sub.url.to_ascii_lowercase();
            if (!url_lower.starts_with("http://") && !url_lower.starts_with("https://"))
                || stream::validate_http_url(&sub.url).is_err()
            {
                None
            } else {
                let hdrs = merge_headers(default_headers, sub.headers.as_ref());
                match stream::apply(download_client().get(&sub.url), &hdrs)
                    .timeout(Duration::from_secs(15))
                    .send()
                    .await
                {
                    Ok(res) if res.status().is_success() => match res.bytes().await {
                        Ok(bytes)
                            if !bytes.is_empty()
                                && bytes.len() <= MAX_SUBTITLE_BYTES
                                && !looks_like_html_error(&bytes) =>
                        {
                            Some(bytes.to_vec())
                        }
                        _ => None,
                    },
                    _ => None,
                }
            }
        };

        let Some(bytes) = payload_bytes else {
            continue;
        };

        let ext = infer_ext_from_content(&bytes, fallback_ext);
        let raw_lang = sanitize_component(if sub.lang.trim().is_empty() { "und" } else { &sub.lang })
            .to_ascii_lowercase();
        let lang_norm = norm_sub_lang_key(&raw_lang);
        let lang_tag = if lang_norm.is_empty() { raw_lang } else { lang_norm.clone() };
        let forced = sub.is_forced == Some(true);
        let mut suffix = format!(".{lang_tag}");
        if forced {
            suffix.push_str(".forced");
        }
        if sub.is_hearing_impaired == Some(true) {
            suffix.push_str(".sdh");
        }
        let mut candidate_name = format!("{stem}{suffix}.{ext}");
        let mut n = 2usize;
        while !used_names.insert(candidate_name.clone()) {
            candidate_name = format!("{stem}{suffix}.{n}.{ext}");
            n += 1;
        }
        let out_path = parent.join(&candidate_name);
        if tokio::fs::write(&out_path, &bytes).await.is_ok() {
            saved.push(out_path.to_string_lossy().into_owned());
            if !lang_norm.is_empty() && lang_norm != "und" {
                saved_lang_forced.insert((lang_norm, forced));
            }
        }
    }

    if saved.len() < MAX_SUBTITLE_TRACKS && !hls_subs.is_empty() {
        let mut ranked: Vec<&HlsSubtitleRendition> = hls_subs.iter().collect();
        let pref_norm: Vec<String> = preferred_langs
            .iter()
            .map(|l| norm_sub_lang_key(l))
            .filter(|l| !l.is_empty() && l != "und")
            .collect();
        ranked.sort_by_key(|h| {
            let l_key = h
                .language
                .as_deref()
                .or(h.name.as_deref())
                .map(norm_sub_lang_key)
                .unwrap_or_default();
            let pref_rank = pref_norm
                .iter()
                .position(|p| p == &l_key)
                .unwrap_or(if l_key == "en" { 500 } else { 999 });
            (pref_rank, h.forced, !(h.is_default || h.autoselect))
        });

        for h in ranked {
            if saved.len() >= MAX_SUBTITLE_TRACKS {
                break;
            }
            let raw_l = h
                .language
                .as_deref()
                .or(h.name.as_deref())
                .unwrap_or("und");
            let lang_norm = norm_sub_lang_key(raw_l);
            if !lang_norm.is_empty()
                && lang_norm != "und"
                && saved_lang_forced.contains(&(lang_norm.clone(), h.forced))
            {
                continue;
            }
            let Some(bytes) = download_hls_subtitle_rendition(&h.uri, default_headers).await else {
                continue;
            };
            let ext = infer_ext_from_content(&bytes, "vtt");
            let lang_tag = if !lang_norm.is_empty() {
                lang_norm.clone()
            } else {
                sanitize_component(raw_l).to_ascii_lowercase()
            };
            let mut suffix = format!(".{lang_tag}");
            if h.forced {
                suffix.push_str(".forced");
            }
            let mut candidate_name = format!("{stem}{suffix}.{ext}");
            let mut n = 2usize;
            while !used_names.insert(candidate_name.clone()) {
                candidate_name = format!("{stem}{suffix}.{n}.{ext}");
                n += 1;
            }
            let out_path = parent.join(&candidate_name);
            if tokio::fs::write(&out_path, &bytes).await.is_ok() {
                saved.push(out_path.to_string_lossy().into_owned());
                if !lang_norm.is_empty() && lang_norm != "und" {
                    saved_lang_forced.insert((lang_norm, h.forced));
                }
            }
        }
    }

    saved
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
fn remove_entry_in(state: &Mutex<ManagerState>, id: &str, delete_file: bool) -> Result<(), String> {
    let (target, root_opt) = {
        let g = state.lock().unwrap_or_else(|e| e.into_inner());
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
        let mut g = state.lock().unwrap_or_else(|e| e.into_inner());
        removed_entry = g
            .items
            .iter()
            .position(|it| it.id == id || it.file_path == id)
            .map(|idx| g.items.remove(idx));
        g.jobs.retain(|j| j.id != id);
        remaining_items = g.items.clone();
        DownloadManager::persist_locked(&g);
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
    mgr.state.lock().unwrap_or_else(|e| e.into_inner()).pause_for_exit_locked();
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
pub async fn download_switch_source(
    app: tauri::AppHandle,
    id: String,
    source: DownloadFallbackSource,
    extra_fallbacks: Option<Vec<DownloadFallbackSource>>,
    preferred_quality: Option<u32>,
    preferred_format: Option<String>,
    quality_policy: Option<String>,
) -> Result<Option<DownloadJobView>, String> {
    manager().switch_source(
        &app,
        &id,
        source,
        extra_fallbacks.unwrap_or_default(),
        preferred_quality,
        preferred_format,
        quality_policy,
    )
}

#[tauri::command(async)]
pub fn download_clear_failed() -> DownloadSnapshot {
    manager().clear_failed()
}

#[tauri::command]
pub fn download_pause(id: String) -> Result<Option<DownloadJobView>, String> {
    manager().pause(&id)
}

#[tauri::command]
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

fn is_vault_video_path(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let low = name.to_ascii_lowercase();
    if low.starts_with('.') || low.contains(".abx") {
        return false;
    }
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| matches!(e.to_ascii_lowercase().as_str(), "mp4" | "mkv" | "webm" | "m4v" | "mov" | "avi"))
        .unwrap_or(false)
}

fn collect_vault_videos(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for ent in entries.flatten() {
        let p = ent.path();
        let name = ent.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name.eq_ignore_ascii_case("subs") {
            continue;
        }
        if p.is_dir() {
            collect_vault_videos(&p, depth + 1, out);
        } else if p.is_file() && is_vault_video_path(&p) {
            out.push(p);
        }
    }
}

fn entry_req_for_organize(entry: &DownloadedEntry) -> DownloadStartReq {
    DownloadStartReq {
        root: String::new(),
        media_key: entry.media_key.clone(),
        canonical_key: entry.canonical_key.clone(),
        title: entry.title.clone(),
        media_kind: entry.media_kind.clone(),
        is_film: entry.is_film,
        year: entry.year,
        season: entry.season,
        episode: entry.episode,
        episode_title: entry.episode_title.clone(),
        audio: entry.audio.clone(),
        quality: entry.quality,
        provider_id: entry.provider_id.clone(),
        provider_name: entry.provider_name.clone(),
        url: String::new(),
        kind: "direct".into(),
        headers: Hdrs::default(),
        preferred_quality: entry.quality,
        preferred_format: entry.container.clone(),
        quality_policy: None,
        subtitles: Vec::new(),
        preferred_sub_langs: Vec::new(),
        fallbacks: Vec::new(),
        replace_existing: false,
        poster_url: None,
        backdrop_url: None,
        media_snapshot: serde_json::json!({}),
    }
}

fn prune_empty_vault_dirs(dir: &Path, root: &Path) {
    let mut cur = dir.parent().map(Path::to_path_buf);
    while let Some(d) = cur {
        let norm_d = normalize_cmp_path(&d);
        let norm_r = normalize_cmp_path(root);
        if norm_d == norm_r || !is_same_or_subpath(&norm_d, &norm_r) {
            break;
        }
        if matches!(
            d.file_name().and_then(|n| n.to_str()).unwrap_or("").to_ascii_lowercase().as_str(),
            "movies" | "series" | "anime" | ".abixcine"
        ) {
            break;
        }
        if std::fs::remove_dir(&d).is_err() {
            break;
        }
        cur = d.parent().map(Path::to_path_buf);
    }
}

/// Files of a download that isn't in the list yet: they are not strays to be adopted.
fn unlisted_job_paths(job: &DownloadJob) -> Vec<String> {
    if job.status == DownloadStatus::Completed {
        return Vec::new();
    }
    [job.file_path.as_deref(), job.finished.as_ref().map(|f| f.path.as_str())]
        .into_iter()
        .flatten()
        .map(|p| normalize_cmp_path(Path::new(p)))
        .collect()
}

/// Brings a tidied copy of the list back into the live one, which downloads and the viewer may
/// have changed since the copy (`before`: its ids) was taken.
fn merge_tidied(live: &[DownloadedEntry], jobs: &[DownloadJob], before: &HashSet<String>, tidied: Vec<DownloadedEntry>) -> Vec<DownloadedEntry> {
    let live_ids: HashSet<&str> = live.iter().map(|it| it.id.as_str()).collect();
    let new_since: Vec<DownloadedEntry> = live.iter().filter(|it| !before.contains(&it.id)).cloned().collect();
    let mut taken: HashSet<String> = jobs.iter().flat_map(unlisted_job_paths).collect();
    taken.extend(new_since.iter().map(|it| normalize_cmp_path(Path::new(&it.file_path))));
    let kept = tidied.into_iter().filter(|it| {
        if before.contains(&it.id) {
            live_ids.contains(it.id.as_str())
        } else {
            !taken.contains(&normalize_cmp_path(Path::new(&it.file_path)))
        }
    });
    let mut out = new_since;
    out.extend(kept);
    out
}

pub(crate) fn organize_vault_root(
    root: &Path,
    items: &mut Vec<DownloadedEntry>,
    jobs: &mut [DownloadJob],
    ffprobe: Option<&Path>,
) -> (usize, usize) {
    let mut indexed_paths: HashSet<String> = items
        .iter()
        .map(|it| normalize_cmp_path(Path::new(&it.file_path)))
        .collect();
    let active_paths: HashSet<String> = jobs
        .iter()
        .flat_map(unlisted_job_paths)
        .collect();

    normalize_local_vault_entries(root, items);

    let mut found_videos = Vec::new();
    collect_vault_videos(root, 0, &mut found_videos);

    let mut adopted_files = 0usize;
    let now = now_ms();
    for video_path in found_videos {
        let norm_v = normalize_cmp_path(&video_path);
        if indexed_paths.contains(&norm_v) || active_paths.contains(&norm_v) {
            continue;
        }
        let parsed = parse_vault_filename(&video_path, root);
        let probed = ffprobe
            .and_then(|fp| probe_media_with_ffprobe(fp, &video_path))
            .unwrap_or_default();
        let final_q = probed.quality.or(parsed.quality);
        let q_verified = probed.quality.is_some();
        let file_size = video_path.metadata().map(|m| m.len()).unwrap_or(0);
        let subtitle_paths = discover_sidecars_for_video(&video_path);
        let container = container_from_path(&video_path);
        let web_ready = is_media_web_ready(
            &container,
            probed.video_codec_raw.as_deref(),
            probed.audio_codec.as_deref(),
            probed.audio_channels,
        );
        let fp_str = clean_native_path(&video_path.to_string_lossy()).to_string_lossy().into_owned();
        let adopted_id = format!(
            "adopted_{:016x}",
            stable_id_hash(&[fp_str.as_bytes(), parsed.title.as_bytes()])
        );
        let canonical_key = local_vault_key(&parsed.media_kind, parsed.is_film, &parsed.title, parsed.year);
        items.push(DownloadedEntry {
            id: adopted_id,
            media_key: canonical_key.clone(),
            canonical_key,
            title: parsed.title,
            media_kind: parsed.media_kind,
            is_film: parsed.is_film,
            year: parsed.year,
            season: parsed.season,
            episode: parsed.episode,
            episode_title: None,
            audio: parsed.audio,
            quality: final_q,
            quality_verified: q_verified,
            requested_quality: None,
            video_codec: probed.video_codec,
            container: Some(container),
            web_ready,
            audio_codec: probed.audio_codec,
            audio_channels: probed.audio_channels,
            provider_id: "local-vault".into(),
            provider_name: "Local Vault".into(),
            file_path: fp_str,
            file_size,
            subtitle_paths,
            poster_path: None,
            backdrop_path: None,
            downloaded_at: now,
            media_snapshot: serde_json::json!({}),
        });
        indexed_paths.insert(norm_v);
        adopted_files += 1;
    }

    let mut moved_files = 0usize;
    let mut path_updates: Vec<(String, String)> = Vec::new();
    for it in items.iter_mut() {
        let cur_path = clean_native_path(&it.file_path);
        if !cur_path.is_file() {
            continue;
        }
        let ext = container_from_path(&cur_path);
        it.container = Some(ext.clone());
        let meta = entry_req_for_organize(it);
        let (_target_dir, target_path) = resolve_target_paths(root, &meta, &ext);
        let cur_norm = normalize_cmp_path(&cur_path);
        let dst_norm = normalize_cmp_path(&target_path);
        if cur_norm == dst_norm || target_path.exists() {
            continue;
        }
        let old_stem = cur_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let new_stem = target_path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();

        if move_single_file(&cur_path, &target_path).is_ok() {
            moved_files += 1;
            let old_str = it.file_path.clone();
            let new_str = target_path.to_string_lossy().into_owned();
            it.file_path = new_str.clone();
            path_updates.push((old_str, new_str));

            let mut updated_subs = Vec::with_capacity(it.subtitle_paths.len());
            for sp in &it.subtitle_paths {
                let sp_path = clean_native_path(sp);
                if !sp_path.is_file() {
                    continue;
                }
                let sp_stem = sp_path
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("");
                let sp_ext = sp_path
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("srt");
                if sp_path.parent() == cur_path.parent()
                    && !old_stem.is_empty()
                    && sp_stem.to_ascii_lowercase().starts_with(&old_stem)
                {
                    let suffix = &sp_stem[old_stem.len()..];
                    let dst_sub = target_path
                        .parent()
                        .unwrap_or(root)
                        .join(format!("{new_stem}{suffix}.{sp_ext}"));
                    if !dst_sub.exists() && move_single_file(&sp_path, &dst_sub).is_ok() {
                        moved_files += 1;
                        updated_subs.push(dst_sub.to_string_lossy().into_owned());
                        continue;
                    }
                }
                updated_subs.push(sp.clone());
            }
            merge_sidecar_paths(&mut updated_subs, discover_sidecars_for_video(&target_path));
            it.subtitle_paths = updated_subs;
            prune_empty_vault_dirs(&cur_path, root);
        }
    }

    for (old_fp, new_fp) in &path_updates {
        for j in jobs.iter_mut() {
            if j.file_path.as_deref() == Some(old_fp.as_str()) {
                j.file_path = Some(new_fp.clone());
            }
        }
    }

    (moved_files, adopted_files)
}

#[tauri::command]
pub async fn download_organize_vault(app: tauri::AppHandle) -> Result<OrganizeVaultResult, String> {
    let ffprobe = crate::ffmpeg_tool(&app, "ffprobe").ok();
    tauri::async_runtime::spawn_blocking(move || {
        let mgr = manager();
        mgr.reconcile_snapshot();
        let Some(_busy) = FolderBusy::begin() else {
            return Err("The downloads folder is still being moved or tidied. Try again in a moment.".into());
        };
        // Looking into every file takes a while: running downloads and the app must not wait for it.
        let (root, mut items, mut jobs) = {
            let g = mgr.state.lock().unwrap_or_else(|e| e.into_inner());
            let Some(root) = g.root.clone() else {
                return Err("Choose a Downloads folder in Settings first.".into());
            };
            (root, g.items.clone(), g.jobs.clone())
        };
        let before: HashSet<String> = items.iter().map(|it| it.id.clone()).collect();
        let old_paths: HashMap<String, Option<String>> = jobs.iter().map(|j| (j.id.clone(), j.file_path.clone())).collect();
        let (moved_files, adopted_files) =
            organize_vault_root(&root, &mut items, &mut jobs, ffprobe.as_deref());
        let mut g = mgr.state.lock().unwrap_or_else(|e| e.into_inner());
        g.items = merge_tidied(&g.items, &g.jobs, &before, items);
        for tidied in jobs {
            if let Some(j) = g.jobs.iter_mut().find(|j| j.id == tidied.id) {
                if old_paths.get(&j.id) == Some(&j.file_path) {
                    j.file_path = tidied.file_path;
                }
            }
        }
        DownloadManager::persist_locked(&g);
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

#[tauri::command]
pub fn download_open_folder(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let target = PathBuf::from(path);
    std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    let canon = crate::register_downloads_root(&app, &target)?;
    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(&canon)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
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
mod tests {
    use super::*;

    fn sample_req(kind: &str, is_film: bool) -> DownloadStartReq {
        DownloadStartReq {
            root: "D:/Vault".into(),
            media_key: "tmdb:tv:95396".into(),
            canonical_key: "tmdb:tv:95396".into(),
            title: "Severance: Part / One?".into(),
            media_kind: kind.into(),
            is_film,
            year: Some(2022),
            season: Some(1),
            episode: Some(2),
            episode_title: Some("Half Loop".into()),
            audio: Some("sub".into()),
            quality: Some(1080),
            provider_id: "vidlink-direct".into(),
            provider_name: "VidLink".into(),
            url: "https://cdn.example/master.m3u8".into(),
            kind: "hls".into(),
            headers: Hdrs::default(),
            preferred_quality: Some(1080),
            preferred_format: Some("mp4".into()),
            quality_policy: None,
            subtitles: Vec::new(),
            preferred_sub_langs: Vec::new(),
            fallbacks: Vec::new(),
            replace_existing: false,
            poster_url: None,
            backdrop_url: None,
            media_snapshot: serde_json::json!({}),
        }
    }

    #[test]
    fn sanitizes_forbidden_and_reserved_filenames() {
        assert_eq!(sanitize_component("Dune: Part Two / <4K>?"), "Dune Part Two 4K");
        assert_eq!(sanitize_component("...   "), "Untitled");
        assert_eq!(sanitize_component("CON"), "_CON");
        assert_eq!(sanitize_component("nul.mp4"), "_nul.mp4");
        assert_eq!(sanitize_component("Title."), "Title");
        assert!(sanitize_component(&"é".repeat(80)).len() <= 110);
    }

    #[test]
    fn resolves_sorted_subfolders_for_movies_series_and_anime() {
        let root = Path::new("C:/AbixDownloads");

        let movie = DownloadStartReq {
            title: "Dune: Part Two".into(),
            year: Some(2024),
            season: None,
            episode: None,
            episode_title: None,
            ..sample_req("movie", true)
        };
        let (m_dir, m_file) = resolve_target_paths(root, &movie, "mp4");
        assert_eq!(m_dir, root.join("Movies").join("Dune Part Two (2024)"));
        assert_eq!(m_file, m_dir.join("Dune Part Two (2024) [1080p].mp4"));

        let series = sample_req("tv", false);
        let (s_dir, s_file) = resolve_target_paths(root, &series, "mp4");
        assert_eq!(
            s_dir,
            root.join("Series").join("Severance Part One (2022)").join("Season 01")
        );
        assert_eq!(s_file, s_dir.join("Severance Part One - S01E02 - Half Loop [1080p].mp4"));

        let anime = DownloadStartReq {
            title: "Frieren".into(),
            year: Some(2023),
            season: Some(1),
            episode: Some(5),
            episode_title: Some("Episode 5".into()),
            audio: Some("dub".into()),
            quality: Some(720),
            ..sample_req("anime", false)
        };
        let (a_dir, a_file) = resolve_target_paths(root, &anime, "mkv");
        assert_eq!(a_dir, root.join("Anime").join("Frieren (2023)").join("Season 01"));
        assert_eq!(a_file, a_dir.join("Frieren - S01E05 [Dub] [720p].mkv"));
    }

    #[test]
    fn parses_master_playlist_and_picks_preferred_quality_and_audio() {
        let master = r#"#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="jpn",DEFAULT=YES,URI="audio_jpn.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="eng",AUTOSELECT=YES,URI="audio_eng.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,AUDIO="aud"
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,AUDIO="aud"
1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=9500000,RESOLUTION=3840x2160,AUDIO="aud"
2160p/index.m3u8
"#;
        let (variants, audios) =
            parse_master_playlist(master, "https://cdn.example/show/master.m3u8").unwrap();
        assert_eq!(variants.len(), 3);
        assert_eq!(audios.len(), 2);

        let v1080 = select_hls_variant(&variants, Some(1080)).unwrap();
        assert_eq!(v1080.height, Some(1080));
        assert_eq!(v1080.uri, "https://cdn.example/show/1080p/index.m3u8");

        let dub = select_audio_rendition(&audios, v1080.audio_group.as_deref(), Some("dub")).unwrap();
        assert_eq!(dub.uri, "https://cdn.example/show/audio_eng.m3u8");
    }

    #[test]
    fn parses_media_playlist_with_map_aes128_byterange_and_rejects_drm() {
        let media = r#"#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/k1",IV=0x0000000000000000000000000000000a
#EXTINF:5.5,
#EXT-X-BYTERANGE:1000@0
seg1.m4s
#EXTINF:4.25,
#EXT-X-BYTERANGE:1200
seg2.m4s
#EXT-X-ENDLIST
"#;
        let pl = parse_media_playlist(media, "https://cdn.example/hls/v.m3u8").unwrap();
        assert_eq!(pl.target_duration, 6);
        assert_eq!(pl.media_sequence, 10);
        assert_eq!(pl.segments.len(), 2);
        assert_eq!(pl.segments[0].byte_range, Some((0, 1000)));
        assert_eq!(pl.segments[1].byte_range, Some((1000, 1200)));
        assert_eq!(pl.segments[0].map_uri.as_deref(), Some("https://cdn.example/hls/init.mp4"));

        let mut maps = HashMap::new();
        maps.insert("https://cdn.example/hls/init.mp4".into(), "vinit_0.mp4".into());
        let mut keys = HashMap::new();
        keys.insert("https://keys.example/k1".into(), "vkey_0.key".into());
        let rewritten = build_local_m3u8(&pl, "vseg", &maps, &keys);
        assert!(rewritten.contains("#EXT-X-MAP:URI=\"vinit_0.mp4\""));
        assert!(rewritten.contains("#EXT-X-KEY:METHOD=AES-128,URI=\"vkey_0.key\""));
        assert!(rewritten.contains("vseg_000000.m4s"));
        assert!(rewritten.contains("vseg_000001.m4s"));
        assert!(rewritten.contains("#EXT-X-ENDLIST"));

        let drm = "#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://fairplay\"\n#EXTINF:4,\nseg.ts\n";
        assert!(parse_media_playlist(drm, "https://cdn.example/drm.m3u8").is_err());
    }

    #[test]
    fn confines_index_deletion_inside_downloads_root() {
        let base = std::env::temp_dir().join(format!("abx-dl-confinement-{}", std::process::id()));
        let root = base.join("root");
        let outside = base.join("outside.mp4");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&outside, b"keep").unwrap();

        assert!(ensure_path_inside_root(&outside, &root).is_err());
        assert_eq!(std::fs::read(&outside).unwrap(), b"keep");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_slow_finish_is_not_a_stuck_one() {
        let mut watch = StallWatch::new();
        let t0 = watch.since;
        let at = |s: u64| t0 + Duration::from_secs(s);
        // An hour of steady disk work with nothing reported is fine.
        for minute in 1..=60u64 {
            assert!(!watch.stalled_at(minute * 500 * 1024 * 1024, at(minute * 60)));
        }
        // Progress lines alone (a few hundred bytes) don't count as work.
        let done = 60 * 500 * 1024 * 1024;
        assert!(!watch.stalled_at(done + 400, at(3600 + 119)));
        assert!(watch.stalled_at(done + 900, at(3600 + 121)));
    }

    /// Needs the bundled tools, like the test below.
    #[test]
    #[ignore]
    fn a_dash_download_keeps_to_the_limit_and_still_stops_at_once() {
        let ffmpeg = PathBuf::from(std::env::var_os("ABX_FFMPEG").expect("ABX_FFMPEG"));
        let dir = std::env::temp_dir().join(format!("abx-dash-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(crate::background_command(&ffmpeg)
            .current_dir(&dir)
            .args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24:d=20", "-pix_fmt", "yuv420p", "-c:v", "libopenh264", "-b:v", "3M", "-g", "24", "-seg_duration", "1", "-f", "dash", "film.mpd"])
            .status()
            .unwrap()
            .success());
        // A server that needs a moment for each piece: read from disk, it would be over in one gulp.
        let files = dir.clone();
        let server = TestServer::start(0, move |req| {
            std::thread::sleep(Duration::from_millis(60));
            let name = req.split_whitespace().nth(1).unwrap_or("/").trim_start_matches('/');
            let body = std::fs::read(files.join(name)).unwrap_or_default();
            let mut res = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
            res.extend(body);
            res
        });
        let url = format!("http://127.0.0.1:{}/film.mpd", server.port);
        let off = AtomicBool::new(false);
        let out = dir.join("film.mp4");
        let run = |pause: &AtomicBool| {
            let t = Instant::now();
            let done = run_dash_ffmpeg(&ffmpeg, &url, &Hdrs::default(), 0, None, "mp4", &out, Some(20.0), &off, &off, pause, |_, _| {});
            (done, t.elapsed())
        };

        let (done, free) = run(&off);
        assert!(done.is_ok());
        let size = out.metadata().unwrap().len();

        // Slow enough to need about six seconds.
        crate::pace::download_pace(size / 6);
        let (done, slow) = run(&off);
        assert!(done.is_ok());
        assert!(out.metadata().unwrap().len().abs_diff(size) < 1024, "the held copy is whole");
        assert!(slow > free + Duration::from_secs(2), "free {free:?}, limited {slow:?}");

        // Far too slow to finish: held for good, until the viewer pauses it.
        crate::pace::download_pace(size / 600);
        let pause = AtomicBool::new(false);
        let (done, took) = std::thread::scope(|sc| {
            sc.spawn(|| {
                std::thread::sleep(Duration::from_secs(2));
                pause.store(true, Ordering::Relaxed);
            });
            run(&pause)
        });
        crate::pace::download_pace(0);
        assert!(matches!(done, Err(JobStop::Paused)));
        assert!(took >= Duration::from_secs(2) && took < Duration::from_secs(12), "{took:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Needs the bundled tools: `ABX_FFMPEG=<ffmpeg.exe> cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn hevc_is_saved_to_mp4_with_the_tag_apple_players_need() {
        let ffmpeg = PathBuf::from(std::env::var_os("ABX_FFMPEG").expect("ABX_FFMPEG"));
        let dir = std::env::temp_dir().join(format!("abx-hvc1-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let off = AtomicBool::new(false);
        for (codec, want) in [("libkvazaar", "hvc1"), ("libopenh264", "avc1")] {
            let (src, dst) = (dir.join(format!("{codec}.mkv")), dir.join(format!("{codec}.mp4")));
            assert!(crate::background_command(&ffmpeg)
                .args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=24:d=1", "-pix_fmt", "yuv420p", "-c:v", codec])
                .arg(&src)
                .status()
                .unwrap()
                .success());
            assert_eq!(remux_direct_file(&ffmpeg, &src, &dst, "mp4", &off, &off, &off).ok(), Some(true));
            let out = crate::background_command(&ffmpeg.with_file_name("ffprobe.exe"))
                .args(["-v", "error", "-show_entries", "stream=codec_tag_string", "-of", "csv=p=0"])
                .arg(&dst)
                .output()
                .unwrap();
            assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), want);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn deserializes_phase1_index_without_art_fields() {
        let raw = serde_json::json!({
            "items": [{
                "id": "dl_1",
                "mediaKey": "tmdb:movie:693134",
                "canonicalKey": "tmdb:movie:693134",
                "title": "Dune: Part Two",
                "mediaKind": "movie",
                "isFilm": true,
                "providerId": "vidlink-direct",
                "providerName": "VidLink",
                "filePath": "C:/Downloads/Movies/Dune.mp4",
                "fileSize": 1024,
                "downloadedAt": 1700000000000u64
            }]
        });
        let store: IndexStore = serde_json::from_value(raw).unwrap();
        assert_eq!(store.items.len(), 1);
        assert_eq!(store.items[0].poster_path, None);
        assert_eq!(store.items[0].backdrop_path, None);
    }

    #[test]
    fn cleans_up_orphaned_artwork_only_when_no_other_entry_references_it() {
        let base = std::env::temp_dir().join(format!("abx-art-cleanup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let art = art_dir(&base);
        std::fs::create_dir_all(&art).unwrap();
        let poster_file = art.join("show_poster.jpg");
        let shared_backdrop = art.join("show_backdrop.jpg");
        std::fs::write(&poster_file, b"poster").unwrap();
        std::fs::write(&shared_backdrop, b"backdrop").unwrap();

        let mk = |id: &str, poster: Option<&PathBuf>| DownloadedEntry {
            id: id.into(),
            media_key: "tmdb:tv:1".into(),
            canonical_key: "tmdb:tv:1".into(),
            title: "Show".into(),
            media_kind: "tv".into(),
            is_film: false,
            year: None,
            season: Some(1),
            episode: Some(1),
            episode_title: None,
            audio: None,
            quality: Some(1080),
            quality_verified: true,
            requested_quality: None,
            video_codec: Some("H.264".into()),
            container: Some("mp4".into()),
            web_ready: true,
            audio_codec: Some("aac".into()),
            audio_channels: Some(2),
            provider_id: "vidlink".into(),
            provider_name: "VidLink".into(),
            file_path: base.join(format!("{id}.mp4")).to_string_lossy().into_owned(),
            file_size: 100,
            subtitle_paths: Vec::new(),
            poster_path: poster.map(|p| p.to_string_lossy().into_owned()),
            backdrop_path: Some(shared_backdrop.to_string_lossy().into_owned()),
            downloaded_at: 1,
            media_snapshot: serde_json::json!({}),
        };

        let ep1 = mk("ep1", Some(&poster_file));
        let ep2 = mk("ep2", None);

        // Removing ep1 deletes unreferenced poster_file, keeps shared_backdrop referenced by ep2.
        remove_orphaned_artwork(&base, std::slice::from_ref(&ep2), &ep1);
        assert!(!poster_file.exists());
        assert!(shared_backdrop.exists());

        // Removing ep2 deletes the now-orphaned shared_backdrop.
        remove_orphaned_artwork(&base, &[], &ep2);
        assert!(!shared_backdrop.exists());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn select_hls_variant_respects_preferred_cap_and_closest_above_fallback() {
        let variants = vec![
            HlsVariant {
                uri: "https://cdn.example/480.m3u8".into(),
                bandwidth: 900_000,
                height: Some(480),
                audio_group: None,
                subtitles_group: None,
            },
            HlsVariant {
                uri: "https://cdn.example/720.m3u8".into(),
                bandwidth: 2_200_000,
                height: Some(720),
                audio_group: None,
                subtitles_group: None,
            },
            HlsVariant {
                uri: "https://cdn.example/1080.m3u8".into(),
                bandwidth: 5_000_000,
                height: Some(1080),
                audio_group: None,
                subtitles_group: None,
            },
            HlsVariant {
                uri: "https://cdn.example/2160.m3u8".into(),
                bandwidth: 14_000_000,
                height: Some(2160),
                audio_group: None,
                subtitles_group: None,
            },
        ];

        assert_eq!(
            select_hls_variant(&variants, Some(720)).and_then(|v| v.height),
            Some(720)
        );
        assert_eq!(
            select_hls_variant(&variants, Some(1080)).and_then(|v| v.height),
            Some(1080)
        );
        assert_eq!(
            select_hls_variant(&variants, Some(2160)).and_then(|v| v.height),
            Some(2160)
        );

        let high_only = &variants[2..]; // 1080p and 2160p only
        assert_eq!(
            select_hls_variant(high_only, Some(720)).and_then(|v| v.height),
            Some(1080)
        );
    }

    #[test]
    fn normalizes_cinemascope_resolutions_and_friendly_codecs() {
        assert_eq!(normalize_video_resolution(Some(1920), Some(804)), Some(1080));
        assert_eq!(normalize_video_resolution(Some(2582), Some(1080)), Some(1080));
        assert_eq!(normalize_video_resolution(Some(2560), Some(1080)), Some(1080));
        assert_eq!(normalize_video_resolution(Some(2560), Some(1072)), Some(1440));
        assert_eq!(normalize_video_resolution(Some(1918), Some(802)), Some(1080));
        assert_eq!(normalize_video_resolution(Some(1280), Some(534)), Some(720));
        assert_eq!(normalize_video_resolution(Some(3840), Some(1608)), Some(2160));
        assert_eq!(normalize_video_resolution(Some(854), Some(480)), Some(480));
        assert_eq!(normalize_video_resolution(Some(100), Some(100)), None);

        assert_eq!(friendly_video_codec("h264").as_deref(), Some("H.264"));
        assert_eq!(friendly_video_codec("hevc").as_deref(), Some("HEVC"));
        assert_eq!(friendly_video_codec("av1").as_deref(), Some("AV1"));
        assert_eq!(friendly_video_codec("vp9").as_deref(), Some("VP9"));
    }

    #[test]
    fn rejects_html_text_content_types_and_detects_local_fatal_errors() {
        assert!(is_invalid_video_content_type(Some("text/html; charset=utf-8")));
        assert!(is_invalid_video_content_type(Some("application/json")));
        assert!(!is_invalid_video_content_type(Some("video/mp2t")));
        assert!(!is_invalid_video_content_type(Some("application/octet-stream")));
        assert!(!is_invalid_video_content_type(None));

        assert!(is_local_fatal_error("Disk write error: No space left on device"));
        assert!(is_local_fatal_error("Access is denied (os error 5)"));
        assert!(!is_local_fatal_error("HTTP 502 Bad Gateway"));
        assert!(!is_local_fatal_error("Stream stalled while downloading"));
    }

    #[test]
    fn advance_job_to_next_fallback_skips_same_provider_and_invalid_urls() {
        let mut job = DownloadJob {
            id: "dl_test".into(),
            root: "C:/Downloads".into(),
            media_key: "tmdb:movie:1".into(),
            canonical_key: "tmdb:movie:1".into(),
            title: "Test Movie".into(),
            media_kind: "movie".into(),
            is_film: true,
            year: Some(2024),
            season: None,
            episode: None,
            episode_title: None,
            audio: None,
            quality: Some(1080),
            resolved_quality: Some(1080),
            quality_verified: true,
            requested_quality: None,
            video_codec: Some("H.264".into()),
            container: None,
            provider_id: "p1".into(),
            provider_name: "Server One".into(),
            url: "https://cdn1.example/v.m3u8".into(),
            kind: "hls".into(),
            headers: Hdrs::default(),
            preferred_quality: Some(1080),
            preferred_format: Some("mp4".into()),
            quality_policy: None,
            allow_below_target: false,
            available_quality: None,
            subtitles: Vec::new(),
            preferred_sub_langs: Vec::new(),
            fallbacks: vec![
                DownloadFallbackSource {
                    provider_id: "p1".into(),
                    provider_name: "Server One Dup".into(),
                    url: "https://cdn1b.example/v.m3u8".into(),
                    kind: "hls".into(),
                    headers: Hdrs::default(),
                    quality: Some(1080),
                    subtitles: Vec::new(),
                },
                DownloadFallbackSource {
                    provider_id: "p2".into(),
                    provider_name: "Bad URL".into(),
                    url: "http://169.254.169.254/latest/meta-data".into(),
                    kind: "mp4".into(),
                    headers: Hdrs::default(),
                    quality: Some(720),
                    subtitles: Vec::new(),
                },
                DownloadFallbackSource {
                    provider_id: "p2b".into(),
                    provider_name: "File Scheme".into(),
                    url: "file:///C:/secret.mp4".into(),
                    kind: "mp4".into(),
                    headers: Hdrs::default(),
                    quality: Some(720),
                    subtitles: Vec::new(),
                },
                DownloadFallbackSource {
                    provider_id: "p3".into(),
                    provider_name: "Server Three".into(),
                    url: "https://cdn3.example/video.mp4".into(),
                    kind: "mp4".into(),
                    headers: Hdrs::default(),
                    quality: Some(720),
                    subtitles: Vec::new(),
                },
            ],
            tried_providers: Vec::new(),
            tried_urls: Vec::new(),
            failover_notes: Vec::new(),
            attempt_index: 1,
            total_sources: 3,
            poster_url: None,
            backdrop_url: None,
            status: DownloadStatus::Downloading,
            stage: None,
            bytes_downloaded: 1234,
            total_bytes: Some(5000),
            segments_done: Some(3),
            segments_total: Some(10),
            speed_bps: 100,
            eta_sec: Some(20),
            percent: 30.0,
            file_path: None,
            finished: None,
            error: Some("HTTP 403".into()),
            created_at: 1,
            updated_at: 2,
            media_snapshot: serde_json::json!({}),
        };

        let switched = advance_job_to_next_fallback(&mut job, "HTTP 403");
        assert_eq!(switched, Some(("Server One".into(), "Server Three".into())));
        assert_eq!(job.provider_id, "p3");
        assert_eq!(job.url, "https://cdn3.example/video.mp4");
        assert_eq!(job.attempt_index, 2);
        assert_eq!(job.bytes_downloaded, 0);
        assert!(!job.quality_verified);
        assert_eq!(job.failover_notes, vec!["Server One: HTTP 403".to_string()]);
        assert_eq!(advance_job_to_next_fallback(&mut job, "Timeout"), None);
    }

    #[test]
    fn deserializes_legacy_queue_store_without_failover_fields() {
        let raw = serde_json::json!({
            "jobs": [{
                "id": "dl_legacy",
                "root": "C:/Downloads",
                "mediaKey": "tmdb:movie:2",
                "canonicalKey": "tmdb:movie:2",
                "title": "Legacy Film",
                "mediaKind": "movie",
                "isFilm": true,
                "providerId": "vidlink",
                "providerName": "VidLink",
                "url": "https://cdn.example/master.m3u8",
                "kind": "hls",
                "status": "paused",
                "bytesDownloaded": 500,
                "speedBps": 0,
                "percent": 10.0,
                "createdAt": 100,
                "updatedAt": 200
            }]
        });
        let store: QueueStore = serde_json::from_value(raw).unwrap();
        assert_eq!(store.jobs.len(), 1);
        assert_eq!(store.jobs[0].attempt_index, 1);
        assert_eq!(store.jobs[0].total_sources, 1);
        assert!(store.jobs[0].fallbacks.is_empty());
        assert!(!store.jobs[0].quality_verified);
    }

    #[test]
    fn validates_migration_targets_and_rewrites_prefixes() {
        assert_eq!(
            validate_migration_target(Path::new(r"\\?\C:\Downloads\Abix"), Path::new(r"C:/Downloads/Abix/")),
            Ok(false)
        );
        assert!(validate_migration_target(Path::new(r"C:\Downloads"), Path::new(r"C:\Downloads\Nested")).is_err());
        assert!(validate_migration_target(Path::new(r"C:\Downloads\Sub"), Path::new(r"C:\Downloads")).is_err());
        assert_eq!(
            validate_migration_target(Path::new(r"C:\Downloads"), Path::new(r"D:\Media\AbixCine")),
            Ok(true)
        );
        // Sibling folders sharing prefix must not be rejected as nested
        assert_eq!(
            validate_migration_target(Path::new(r"C:\Downloads"), Path::new(r"C:\Downloads2")),
            Ok(true)
        );

        let rewritten = rewrite_root_prefix(
            r"\\?\C:\Users\Demo\Videos\AbixCine Downloads\Series\Andor (2022)\Season 01\ep1.mp4",
            Path::new(r"C:\Users\Demo\Videos\AbixCine Downloads"),
            Path::new(r"E:\Vault"),
        );
        assert_eq!(
            PathBuf::from(&rewritten),
            PathBuf::from(r"E:\Vault\Series\Andor (2022)\Season 01\ep1.mp4")
        );
    }

    #[test]
    fn move_path_recursive_migrates_files_and_cleans_source_dirs() {
        let base = std::env::temp_dir().join(format!("abixcine_migrate_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let old_dir = base.join("old");
        let new_dir = base.join("new");
        let ep_dir = old_dir.join("Series").join("Andor (2022)").join("Season 01");
        std::fs::create_dir_all(&ep_dir).unwrap();
        let src_file = ep_dir.join("Andor - S01E01.mp4");
        std::fs::write(&src_file, b"video-bytes-12345").unwrap();

        let count = move_path_recursive(&old_dir.join("Series"), &new_dir.join("Series"), &mut Vec::new()).unwrap();
        assert_eq!(count, 1);
        assert!(!src_file.exists());
        let dst_file = new_dir.join("Series").join("Andor (2022)").join("Season 01").join("Andor - S01E01.mp4");
        assert_eq!(std::fs::read(dst_file).unwrap(), b"video-bytes-12345");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn bulk_pause_and_scoped_cancel_all_clear_matching_jobs() {
        let base = std::env::temp_dir().join(format!("abixcine_bulk_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let mk_job = |id: &str, ckey: &str, season: u32, ep: u32, status: DownloadStatus| {
            let mut req = sample_req("hls", false);
            req.root = base.to_string_lossy().into_owned();
            req.canonical_key = ckey.into();
            req.media_key = ckey.into();
            req.season = Some(season);
            req.episode = Some(ep);
            DownloadJob {
                id: id.into(),
                root: req.root,
                media_key: req.media_key,
                canonical_key: req.canonical_key,
                title: "Test".into(),
                media_kind: "tv".into(),
                is_film: false,
                year: Some(2024),
                season: Some(season),
                episode: Some(ep),
                episode_title: None,
                audio: None,
                quality: Some(1080),
                resolved_quality: None,
                quality_verified: false,
                requested_quality: None,
                video_codec: None,
                container: None,
                provider_id: "p1".into(),
                provider_name: "P1".into(),
                url: "https://cdn.example/v.m3u8".into(),
                kind: "hls".into(),
                headers: Hdrs::default(),
                preferred_quality: Some(1080),
                preferred_format: Some("mp4".into()),
                quality_policy: None,
                allow_below_target: false,
                available_quality: None,
                subtitles: Vec::new(),
                preferred_sub_langs: Vec::new(),
                fallbacks: Vec::new(),
                tried_providers: Vec::new(),
                tried_urls: Vec::new(),
                failover_notes: Vec::new(),
                attempt_index: 1,
                total_sources: 1,
                poster_url: None,
                backdrop_url: None,
                status,
                stage: None,
                bytes_downloaded: 0,
                total_bytes: None,
                segments_done: None,
                segments_total: None,
                speed_bps: 100,
                eta_sec: Some(5),
                percent: 25.0,
                file_path: None,
                finished: None,
                error: None,
                created_at: 1,
                updated_at: 1,
                media_snapshot: serde_json::json!({}),
            }
        };

        let j1 = mk_job("j_s1e1", "tmdb:tv:1", 1, 1, DownloadStatus::Downloading);
        let (ep_folder, ep_target) = resolve_target_paths(&base, &start_req_from_job(&j1), "mp4");
        std::fs::create_dir_all(&ep_folder).unwrap();
        let part_path = ep_folder.join(format!(
            ".{}.abxpart",
            ep_target.file_name().unwrap().to_string_lossy()
        ));
        std::fs::write(&part_path, b"partial-bytes").unwrap();

        let mut g = ManagerState {
            root: Some(base.clone()),
            jobs: vec![
                j1,
                mk_job("j_s1e2", "tmdb:tv:1", 1, 2, DownloadStatus::Queued),
                mk_job("j_s2e1", "tmdb:tv:1", 2, 1, DownloadStatus::Downloading),
                mk_job("j_done", "tmdb:tv:1", 1, 3, DownloadStatus::Completed),
            ],
            ..Default::default()
        };
        g.queue.push_back("j_s1e2".into());

        // Pause ONLY Season 1 -> pauses j_s1e1 & j_s1e2 while S2 stays Downloading
        let paused_s1 = g.pause_all_locked(Some("tmdb:tv:1"), Some(1));
        assert_eq!(paused_s1.len(), 2);
        assert_eq!(g.jobs[0].status, DownloadStatus::Paused);
        assert_eq!(g.jobs[1].status, DownloadStatus::Paused);
        assert_eq!(g.jobs[2].status, DownloadStatus::Downloading);

        // Resume ONLY Season 1 -> re-queues j_s1e1 & j_s1e2 cleanly
        let (resumed_s1, should_pump) = g.resume_all_locked(Some("tmdb:tv:1"), Some(1));
        assert!(should_pump);
        assert_eq!(resumed_s1.len(), 2);
        assert_eq!(g.queue.len(), 2);

        // Global pause pauses everything non-completed (now including S2)
        let paused_all = g.pause_all_locked(None, None);
        assert_eq!(paused_all.len(), 3);
        assert_eq!(g.jobs[2].status, DownloadStatus::Paused);

        // Cancel only Season 1 of tmdb:tv:1 -> removes j_s1e1 and j_s1e2, preserves S2 and Completed
        let (to_clean_s1, _) = g.cancel_all_locked(Some("tmdb:tv:1"), Some(1));
        for job in &to_clean_s1 {
            cleanup_job_artifacts(job);
        }
        assert!(!part_path.exists());
        let ids: Vec<_> = g.jobs.iter().map(|j| j.id.as_str()).collect();
        assert_eq!(ids, vec!["j_s2e1", "j_done"]);

        // Cancel remaining unscoped -> clears j_s2e1, preserves Completed
        let (to_clean_all, _) = g.cancel_all_locked(None, None);
        for job in &to_clean_all {
            cleanup_job_artifacts(job);
        }
        let ids_final: Vec<_> = g.jobs.iter().map(|j| j.id.as_str()).collect();
        assert_eq!(ids_final, vec!["j_done"]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(windows)]
    #[test]
    fn remove_keeps_the_entry_when_the_file_is_in_use() {
        use std::os::windows::fs::OpenOptionsExt;
        let base = std::env::temp_dir().join(format!("abixcine_remove_locked_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let dir = base.join("Series").join("Show").join("Season 01");
        std::fs::create_dir_all(&dir).unwrap();
        let ep = dir.join("Show - S01E01.mp4");
        std::fs::write(&ep, b"ep1").unwrap();
        let entry = DownloadedEntry {
            id: "dl_1".into(),
            media_key: "anilist:1".into(),
            canonical_key: "anilist:1".into(),
            title: "Show".into(),
            media_kind: "anime".into(),
            is_film: false,
            year: None,
            season: Some(1),
            episode: Some(1),
            episode_title: None,
            audio: Some("sub".into()),
            quality: None,
            quality_verified: false,
            requested_quality: None,
            video_codec: None,
            container: None,
            web_ready: true,
            audio_codec: None,
            audio_channels: None,
            provider_id: "p".into(),
            provider_name: "P".into(),
            file_path: ep.to_string_lossy().into_owned(),
            file_size: 3,
            subtitle_paths: Vec::new(),
            poster_path: None,
            backdrop_path: None,
            downloaded_at: 1,
            media_snapshot: serde_json::json!({}),
        };
        let state = Mutex::new(ManagerState {
            root: Some(base.clone()),
            items: vec![entry.clone()],
            ..Default::default()
        });
        let items = || state.lock().unwrap().items.len();

        // Open with no sharing, as a player holding the file would: the delete fails.
        let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(&ep).unwrap();
        assert!(remove_entry_in(&state, "dl_1", true).is_err());
        assert_eq!(items(), 1, "the entry stays while its file is on disk");
        assert!(ep.exists());
        drop(lock);

        assert!(remove_entry_in(&state, "dl_1", true).is_ok());
        assert_eq!(items(), 0);
        assert!(!ep.exists());
        assert!(!dir.exists(), "emptied season folder pruned");

        // A file already gone counts as deleted.
        state.lock().unwrap().items = vec![entry];
        assert!(remove_entry_in(&state, "dl_1", true).is_ok());
        assert_eq!(items(), 0);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn reconcile_missing_files_prunes_deleted_entries_but_preserves_when_root_missing() {
        let base = std::env::temp_dir().join(format!("abixcine_reconcile_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let ep_dir = base.join("Series").join("Andor (2022)").join("Season 01");
        std::fs::create_dir_all(&ep_dir).unwrap();
        let ep1 = ep_dir.join("Andor - S01E01.mp4");
        let ep2 = ep_dir.join("Andor - S01E02.mp4");
        let sub1 = ep_dir.join("Andor - S01E01.en.vtt");
        std::fs::write(&ep1, b"ep1").unwrap();
        std::fs::write(&ep2, b"ep2").unwrap();
        std::fs::write(&sub1, b"WEBVTT").unwrap();

        let mk_entry = |id: &str, ep: u32, path: &Path, subs: Vec<String>| DownloadedEntry {
            id: id.into(),
            media_key: "tmdb:tv:100".into(),
            canonical_key: "tmdb:tv:100".into(),
            title: "Andor".into(),
            media_kind: "tv".into(),
            is_film: false,
            year: Some(2022),
            season: Some(1),
            episode: Some(ep),
            episode_title: None,
            audio: None,
            quality: Some(1080),
            quality_verified: true,
            requested_quality: None,
            video_codec: Some("H.264".into()),
            container: Some("mp4".into()),
            web_ready: true,
            audio_codec: Some("aac".into()),
            audio_channels: Some(2),
            provider_id: "p1".into(),
            provider_name: "P1".into(),
            file_path: path.to_string_lossy().into_owned(),
            file_size: 3,
            subtitle_paths: subs,
            poster_path: None,
            backdrop_path: None,
            downloaded_at: 1000,
            media_snapshot: serde_json::json!({}),
        };

        let mut g = ManagerState {
            root: Some(base.clone()),
            items: vec![
                mk_entry("dl_1", 1, &ep1, vec![sub1.to_string_lossy().into_owned()]),
                mk_entry("dl_2", 2, &ep2, Vec::new()),
            ],
            ..Default::default()
        };

        // Simulate user deleting ep2 and sub1 via File Explorer
        std::fs::remove_file(&ep2).unwrap();
        std::fs::remove_file(&sub1).unwrap();

        let (removed, _, changed) = g.reconcile_missing_files_locked();
        assert!(changed);
        assert_eq!(removed.len(), 1);
        assert_eq!(removed[0].id, "dl_2");
        assert_eq!(g.items.len(), 1);
        assert_eq!(g.items[0].id, "dl_1");
        assert!(g.items[0].subtitle_paths.is_empty());

        // If the entire root directory disappears (unplugged drive), keep items intact
        std::fs::remove_dir_all(&base).unwrap();
        let (removed2, _, changed2) = g.reconcile_missing_files_locked();
        assert!(!changed2);
        assert!(removed2.is_empty());
        assert_eq!(g.items.len(), 1);
    }

    #[test]
    fn master_playlist_normalizes_cinemascope_and_infers_untagged_uri_quality() {
        let m3u8 = "#EXTM3U\n\
            #EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1138x640\n\
            low.m3u8\n\
            #EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x804\n\
            cinemascope.m3u8\n\
            #EXT-X-STREAM-INF:BANDWIDTH=2600000\n\
            stream_720p.m3u8\n";
        let (variants, _) = parse_master_playlist(m3u8, "https://cdn.example/master.m3u8").unwrap();
        assert_eq!(variants[0].height, Some(640));
        assert_eq!(variants[1].height, Some(1080));
        assert_eq!(variants[2].height, Some(720));
        assert_eq!(select_hls_variant(&variants, Some(1080)).and_then(|v| v.height), Some(1080));
        assert_eq!(select_hls_variant(&variants, Some(720)).and_then(|v| v.height), Some(720));
    }

    #[test]
    fn parses_master_playlist_subtitle_renditions_and_groups() {
        let master = r#"#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="eng",DEFAULT=YES,AUTOSELECT=YES,URI="subs/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Signs & Songs",LANGUAGE="eng",FORCED=YES,URI="subs/en_forced.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,SUBTITLES="subs"
1080p/index.m3u8
"#;
        let (variants, _audios, subs) =
            parse_master_playlist_full(master, "https://cdn.example/master.m3u8").unwrap();
        assert_eq!(variants[0].subtitles_group.as_deref(), Some("subs"));
        assert_eq!(subs.len(), 2);
        assert_eq!(subs[0].group_id, "subs");
        assert_eq!(subs[0].language.as_deref(), Some("eng"));
        assert_eq!(subs[0].uri, "https://cdn.example/subs/en.m3u8");
        assert!(subs[0].is_default && subs[0].autoselect && !subs[0].forced);
        assert!(subs[1].forced);
    }

    #[test]
    fn stitches_vtt_segments_and_deduplicates_boundary_cues() {
        let seg1 = "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nFirst line\n\n00:00:04.000 --> 00:00:06.000\nBoundary cue";
        let seg2 = "\u{feff}WEBVTT\nKind: captions\nLanguage: en\n\n00:00:04.000 --> 00:00:06.000\nBoundary cue\n\n00:00:07.000 --> 00:00:09.000\nNext line";
        let merged = stitch_vtt_segments(&[seg1.to_string(), seg2.to_string()]);
        assert!(merged.starts_with("WEBVTT\n\n"));
        assert_eq!(merged.matches("WEBVTT").count(), 1);
        assert_eq!(merged.matches("X-TIMESTAMP-MAP").count(), 0);
        assert_eq!(merged.matches("Boundary cue").count(), 1);
        assert!(merged.contains("First line"));
        assert!(merged.contains("Next line"));
    }

    #[test]
    fn rejects_html_error_pages_and_infers_subtitle_extension() {
        assert!(looks_like_html_error(b"<!DOCTYPE html><html><title>403 Forbidden</title></html>"));
        assert!(looks_like_html_error(b"\xef\xbb\xbf  <html><body>Blocked</body></html>"));
        assert!(!looks_like_html_error(b"WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello"));
        assert_eq!(infer_ext_from_content(b"WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi", "srt"), "vtt");
        assert_eq!(infer_ext_from_content(b"[Script Info]\nTitle: Anime\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Yo", "vtt"), "ass");
        assert_eq!(infer_ext_from_content(b"1\n00:00:01,000 --> 00:00:02,000\nHi", "vtt"), "srt");
    }

    #[test]
    fn writes_inline_content_subtitles_and_preserves_across_failover() {
        let dir = std::env::temp_dir().join(format!("abixcine_sub_inline_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let video = dir.join("Show - S01E01 [1080p].mp4");
        std::fs::write(&video, b"fake-video").unwrap();

        let inline_sub = DownloadSubtitleReq {
            lang: "en".into(),
            label: "English (Online)".into(),
            url: "https://subs.example/en.srt".into(),
            format: Some("srt".into()),
            headers: None,
            is_forced: Some(false),
            is_hearing_impaired: Some(false),
            content: Some("1\n00:00:01,000 --> 00:00:03,000\nInline offline subtitle\n".into()),
        };

        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let written = rt.block_on(download_sidecar_subtitles(
            &video,
            std::slice::from_ref(&inline_sub),
            &[],
            &Hdrs::default(),
            &["en".into()],
        ));
        assert_eq!(written.len(), 1);
        assert!(written[0].ends_with(".en.srt"));
        assert!(std::fs::read_to_string(&written[0]).unwrap().contains("Inline offline subtitle"));

        let merged = merge_subtitles_for_failover(&[inline_sub], Vec::new());
        assert_eq!(merged.len(), 1);
        assert!(merged[0].content.is_some());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn discovers_sidecars_in_same_folder_and_subs_subfolder() {
        let dir = std::env::temp_dir().join(format!("abixcine_discover_subs_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let subs_dir = dir.join("Subs");
        std::fs::create_dir_all(&subs_dir).unwrap();
        let video = dir.join("Dune Part Two (2024) [1080p].mkv");
        let matching_sidecar = dir.join("Dune Part Two (2024) [1080p].en.ass");
        let subfolder_sidecar = subs_dir.join("English.srt");
        std::fs::write(&video, b"vid").unwrap();
        std::fs::write(&matching_sidecar, b"[Script Info]\n").unwrap();
        std::fs::write(&subfolder_sidecar, b"1\n00:00:01,000 --> 00:00:02,000\nHi\n").unwrap();

        let found = discover_sidecars_for_video(&video);
        assert_eq!(found.len(), 2);
        assert!(found.iter().any(|p| p.ends_with("Dune Part Two (2024) [1080p].en.ass")));
        assert!(found.iter().any(|p| p.ends_with("English.srt")));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalizes_preferred_format_and_selects_dash_video_stream_by_cap() {
        assert_eq!(normalize_preferred_format(Some("mkv")), "mkv");
        assert_eq!(normalize_preferred_format(Some("MKV")), "mkv");
        assert_eq!(normalize_preferred_format(Some("matroska")), "mkv");
        assert_eq!(normalize_preferred_format(Some("mp4")), "mp4");
        assert_eq!(normalize_preferred_format(None), "mp4");
        assert_eq!(container_from_path(Path::new("C:/Vault/movie.MKV")), "mkv");
        assert_eq!(container_from_path(Path::new("C:/Vault/movie.mp4")), "mp4");

        let streams = vec![
            (0usize, Some(480u32), 800_000u64),
            (1, Some(720), 2_200_000),
            (2, Some(1080), 4_800_000),
            (3, Some(2160), 14_000_000),
        ];
        assert_eq!(select_ffprobe_video_stream(&streams, Some(720)), Some((1, Some(720))));
        assert_eq!(select_ffprobe_video_stream(&streams, Some(1080)), Some((2, Some(1080))));
        assert_eq!(select_ffprobe_video_stream(&streams, Some(360)), Some((0, Some(480))));
        assert_eq!(select_ffprobe_video_stream(&streams, None), Some((3, Some(2160))));
    }

    #[test]
    fn quality_consistency_guards_prevent_token_false_positives_and_overshoot() {
        // CDN token with "4k" must never override explicit "480p" path.
        assert_eq!(
            infer_height_from_hint(None, "https://cdn.example/v4k9a/480p.m3u8?tok=1080abc"),
            Some(480)
        );
        assert_eq!(
            infer_height_from_hint(Some("1080p HD"), "https://cdn.example/stream.m3u8"),
            Some(1080)
        );
        // Bandwidth-only HLS honors 480p / 720p cap instead of picking max bandwidth.
        let bw_only = vec![
            HlsVariant { uri: "low.m3u8".into(), bandwidth: 950_000, height: None, audio_group: None, subtitles_group: None },
            HlsVariant { uri: "mid.m3u8".into(), bandwidth: 2_800_000, height: None, audio_group: None, subtitles_group: None },
            HlsVariant { uri: "hi.m3u8".into(), bandwidth: 7_500_000, height: None, audio_group: None, subtitles_group: None },
        ];
        assert_eq!(select_hls_variant(&bw_only, Some(480)).unwrap().uri, "low.m3u8");
        assert_eq!(select_hls_variant(&bw_only, Some(720)).unwrap().uri, "mid.m3u8");
        assert_eq!(select_hls_variant(&bw_only, Some(1080)).unwrap().uri, "hi.m3u8");

        // Untagged high-bitrate rendition beats a lone 480p tag when user wants 1080p.
        let mixed = vec![
            HlsVariant { uri: "sd.m3u8".into(), bandwidth: 800_000, height: Some(480), audio_group: None, subtitles_group: None },
            HlsVariant { uri: "hd.m3u8".into(), bandwidth: 4_800_000, height: None, audio_group: None, subtitles_group: None },
        ];
        assert_eq!(select_hls_variant(&mixed, Some(1080)).unwrap().uri, "hd.m3u8");

        // Closer quality helper prefers <= target highest, else lowest > target.
        assert!(is_closer_quality_to_target(720, 480, 1080));
        assert!(is_closer_quality_to_target(720, 1080, 720));
        assert!(is_closer_quality_to_target(1080, 2160, 720));
    }

    #[test]
    fn finds_episode_markers_in_common_release_names() {
        let m = |t: &str| find_episode_marker(t, true, true).map(|m| (m.season, m.episode));
        assert_eq!(m("Silo - S03E07 - Radio [1080p]"), Some((Some(3), 7)));
        assert_eq!(m("S01 E02 - Witch Hat Atelier [Sub] [1080p]"), Some((Some(1), 2)));
        assert_eq!(m("show.s1.e12.720p"), Some((Some(1), 12)));
        assert_eq!(m("Tanya The Evil S02 - 10 [Sub]"), Some((Some(2), 10)));
        assert_eq!(m("Tanya The Evil S2 - 11"), Some((Some(2), 11)));
        assert_eq!(m("Fleabag 1x02"), Some((Some(1), 2)));
        assert_eq!(m("EP09"), Some((None, 9)));
        assert_eq!(m("Frieren - 12 [Sub]"), Some((None, 12)));
        assert_eq!(m("Dune Part Two (2024) [1080p]"), None);
        assert_eq!(m("Blade Runner - 2049"), None);
        assert_eq!(find_episode_marker("Star Wars Episode 1", false, false), None);
    }

    #[test]
    fn rereads_old_adoptions_and_groups_local_shows_under_one_key() {
        let root = Path::new(r"C:\Vault");
        let mk = |path: &str, title: &str, kind: &str| DownloadedEntry {
            id: format!("adopted_{title}"),
            media_key: format!("local:adopted_{title}"),
            canonical_key: format!("local:adopted_{title}"),
            title: title.into(),
            media_kind: kind.into(),
            is_film: true,
            year: None,
            season: None,
            episode: None,
            episode_title: None,
            audio: None,
            quality: None,
            quality_verified: false,
            requested_quality: None,
            video_codec: None,
            container: None,
            web_ready: true,
            audio_codec: None,
            audio_channels: None,
            provider_id: "local-vault".into(),
            provider_name: "Local Vault".into(),
            file_path: path.into(),
            file_size: 0,
            subtitle_paths: vec![],
            poster_path: None,
            backdrop_path: None,
            downloaded_at: 0,
            media_snapshot: serde_json::json!({}),
        };
        let mut items = vec![
            mk(r"C:\Vault\Movies\S01 E02 - Witch Hat Atelier\S01 E02 - Witch Hat Atelier [Sub] [1080p].mkv", "S01 E02 - Witch Hat Atelier", "anime"),
            mk(r"C:\Vault\Movies\S01 E03 - Witch Hat Atelier\S01 E03 - Witch Hat Atelier [Sub] [1080p].mkv", "S01 E03 - Witch Hat Atelier", "anime"),
            mk(r"C:\Vault\Movies\Tanya The Evil S02 - 10\Tanya The Evil S02 - 10 [Sub] [1080p].mkv", "Tanya The Evil S02 - 10", "anime"),
            mk(r"C:\Vault\Movies\Tanya The Evil S2 - 11\Tanya The Evil S2 - 11 [Sub] [1080p].mkv", "Tanya The Evil S2 - 11", "anime"),
            mk(r"C:\Vault\Movies\What Is Chernobyl (2019)\What Is Chernobyl (2019) [1080p].mkv", "What Is Chernobyl", "movie"),
        ];
        assert!(normalize_local_vault_entries(root, &mut items) > 0);
        assert_eq!(items[0].title, "Witch Hat Atelier");
        assert_eq!((items[0].season, items[0].episode, items[0].is_film), (Some(1), Some(2), false));
        assert_eq!(items[0].canonical_key, items[1].canonical_key);
        assert_eq!(items[0].canonical_key, "local:anime:witch-hat-atelier");
        assert_eq!(items[2].title, "Tanya The Evil");
        assert_eq!((items[3].season, items[3].episode), (Some(2), Some(11)));
        assert_eq!(items[2].canonical_key, items[3].canonical_key);
        assert!(items[4].is_film);
        assert_eq!(items[4].episode, None);
        // Idempotent.
        assert_eq!(normalize_local_vault_entries(root, &mut items), 0);
    }

    #[test]
    fn parses_vault_filenames_and_organizes_stray_files_into_canonical_dirs() {
        let base = std::env::temp_dir().join(format!("abx_org_vault_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let stray_movie = base.join("Dune Part Two (2024) [1080p].mp4");
        let stray_ep = base.join("Severance - S01E02 [720p].mkv");
        let stray_sub = base.join("Severance - S01E02 [720p].en.srt");
        std::fs::write(&stray_movie, b"moviebytes").unwrap();
        std::fs::write(&stray_ep, b"epbytes").unwrap();
        std::fs::write(&stray_sub, b"1\n00:00:01,000 --> 00:00:02,000\nSub\n").unwrap();

        let parsed_ep = parse_vault_filename(&stray_ep, &base);
        assert_eq!(parsed_ep.title, "Severance");
        assert_eq!(parsed_ep.season, Some(1));
        assert_eq!(parsed_ep.episode, Some(2));
        assert!(!parsed_ep.is_film);

        let mut items = Vec::new();
        let mut jobs = Vec::new();
        let (moved, adopted) = organize_vault_root(&base, &mut items, &mut jobs, None);
        assert_eq!(adopted, 2);
        assert!(moved >= 3);

        let canon_movie = base.join("Movies").join("Dune Part Two (2024)").join("Dune Part Two (2024) [1080p].mp4");
        let canon_ep = base.join("Series").join("Severance").join("Season 01").join("Severance - S01E02 [720p].mkv");
        let canon_sub = base.join("Series").join("Severance").join("Season 01").join("Severance - S01E02 [720p].en.srt");
        assert!(canon_movie.is_file());
        assert!(canon_ep.is_file());
        assert!(canon_sub.is_file());

        // Second pass should be a clean idempotent no-op.
        let (moved2, adopted2) = organize_vault_root(&base, &mut items, &mut jobs, None);
        assert_eq!(moved2, 0);
        assert_eq!(adopted2, 0);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn is_media_web_ready_checks_container_codecs_and_channels() {
        assert!(is_media_web_ready("mp4", Some("h264"), Some("aac"), Some(2)));
        assert!(is_media_web_ready("mp4", Some("vp9"), Some("mp3"), Some(2)));
        assert!(is_media_web_ready("mp4", Some("h264"), Some("aac"), Some(6)));
        assert!(is_media_web_ready("mp4", Some("hevc"), Some("aac"), Some(2)));
        assert!(is_media_web_ready("mkv", Some("h264"), Some("aac"), Some(2)));
        assert!(is_media_web_ready("mkv", Some("vp9"), Some("opus"), Some(6)));
        assert!(!is_media_web_ready("mp4", Some("h264"), Some("ac3"), Some(2)));
        assert!(!is_media_web_ready("mkv", Some("h264"), Some("eac3"), Some(6)));
        assert!(!is_media_web_ready("mkv", Some("h264"), Some("dts"), Some(6)));
        assert!(!is_media_web_ready("avi", Some("h264"), Some("aac"), Some(2)));
    }

    #[test]
    fn normalizes_quality_policy_and_serializes_awaiting_quality_status() {
        assert_eq!(normalize_quality_policy(None), "ask");
        assert_eq!(normalize_quality_policy(Some("unknown")), "ask");
        assert_eq!(normalize_quality_policy(Some("ASK")), "ask");
        assert_eq!(normalize_quality_policy(Some("strict")), "strict");
        assert_eq!(normalize_quality_policy(Some("best")), "best");
        assert_eq!(serde_json::to_string(&DownloadStatus::AwaitingQuality).unwrap(), "\"awaitingQuality\"");
    }

    #[test]
    fn preserves_hls_segments_across_volatile_token_refreshes() {
        let old = HlsWorkState {
            video_playlist_url: "https://cdn.example/show/1080p/index.m3u8?exp=100&sig=abc".into(),
            audio_playlist_url: None,
            video: HlsMediaPlaylist {
                target_duration: 6,
                media_sequence: 0,
                segments: vec![
                    HlsSegment {
                        index: 0,
                        uri: "https://cdn.example/s0.ts".into(),
                        duration: 6.0,
                        byte_range: None,
                        discontinuity: false,
                        map_uri: None,
                        map_range: None,
                        key: None,
                    },
                    HlsSegment {
                        index: 1,
                        uri: "https://cdn.example/s1.ts".into(),
                        duration: 6.0,
                        byte_range: None,
                        discontinuity: false,
                        map_uri: None,
                        map_range: None,
                        key: None,
                    },
                ],
            },
            audio: None,
            selected_height: Some(1080),
            selected_bandwidth: None,
            available_heights: vec![1080],
            preferred_quality: Some(1080),
            subtitles: Vec::new(),
        };
        assert!(!should_purge_hls_segments_on_refresh(
            &old,
            2,
            Some(1080),
            "https://cdn.example/show/1080p/index.m3u8?exp=200&sig=def"
        ));
        assert!(should_purge_hls_segments_on_refresh(
            &old,
            2,
            Some(720),
            "https://cdn.example/show/720p/index.m3u8?exp=200&sig=def"
        ));
        assert!(should_purge_hls_segments_on_refresh(
            &old,
            3,
            Some(1080),
            "https://cdn.example/show/1080p/index.m3u8?exp=200&sig=def"
        ));
    }
    fn quality_job(policy: &str, target: u32) -> DownloadJob {
        serde_json::from_value(serde_json::json!({
            "id": "dl_q", "root": "C:/Downloads", "mediaKey": "anilist:1", "canonicalKey": "anilist:1",
            "title": "Show", "mediaKind": "tv", "isFilm": false, "season": 1, "episode": 3,
            "providerId": "p1", "providerName": "Server One", "url": "https://cdn.example/v.m3u8",
            "kind": "hls", "preferredQuality": target, "qualityPolicy": policy,
            "status": "queued", "bytesDownloaded": 0, "speedBps": 0, "percent": 0.0,
            "createdAt": 1, "updatedAt": 1
        }))
        .expect("job json")
    }

    #[test]
    fn a_different_resolution_is_never_taken_silently_unless_policy_is_best() {
        // Lower than asked: held ("ask"), failed ("strict"), accepted ("best").
        assert!(should_reject_quality_mismatch(&quality_job("ask", 1080), 720, 1080));
        assert!(should_reject_quality_mismatch(&quality_job("strict", 1080), 720, 1080));
        assert!(!should_reject_quality_mismatch(&quality_job("best", 1080), 720, 1080));
        // Higher than asked: the same rule. A 720p season must not come out partly 1080p.
        assert!(should_reject_quality_mismatch(&quality_job("ask", 720), 1080, 720));
        assert!(should_reject_quality_mismatch(&quality_job("strict", 720), 1080, 720));
        assert!(!should_reject_quality_mismatch(&quality_job("best", 720), 1080, 720));
        // The exact resolution is always accepted.
        assert!(!should_reject_quality_mismatch(&quality_job("ask", 720), 720, 720));
    }

    #[test]
    fn requested_quality_survives_and_older_jobs_fall_back_to_the_target() {
        let job = quality_job("ask", 1080);
        assert_eq!(job.requested_quality, None, "older saved jobs have no requestedQuality");
        assert_eq!(DownloadJobView::from(&job).requested_quality, Some(1080));

        let mut approved = job.clone();
        approved.requested_quality = Some(1080);
        approved.preferred_quality = Some(720); // user approved the lower quality
        let v = DownloadJobView::from(&approved);
        assert_eq!(v.requested_quality, Some(1080));
        assert_eq!(v.preferred_quality, Some(720));
    }

    fn store_dir(name: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!("abixcine_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(meta_dir(&base)).unwrap();
        base
    }

    fn index_with(ids: &[&str]) -> IndexStore {
        let items = ids
            .iter()
            .map(|id| {
                serde_json::from_value(serde_json::json!({
                    "id": id, "mediaKey": "tmdb:movie:1", "canonicalKey": "tmdb:movie:1", "title": "T",
                    "mediaKind": "movie", "isFilm": true, "providerId": "p", "providerName": "P",
                    "filePath": format!("C:/V/{id}.mp4"), "fileSize": 1, "downloadedAt": 1
                }))
                .unwrap()
            })
            .collect();
        IndexStore { items }
    }

    fn ids(store: &IndexStore) -> Vec<&str> {
        store.items.iter().map(|i| i.id.as_str()).collect()
    }

    /// Contents of the files that were set aside.
    fn set_aside(root: &Path) -> Vec<Vec<u8>> {
        std::fs::read_dir(meta_dir(root))
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".damaged-"))
            .map(|e| std::fs::read(e.path()).unwrap())
            .collect()
    }

    #[test]
    fn a_missing_index_is_a_first_run() {
        let root = store_dir("store_missing");
        let (idx, origin) = load_index(&root).unwrap();
        assert!(idx.items.is_empty());
        assert_eq!(origin, StoreOrigin::Current);
        assert_eq!(store_notice(StoreOrigin::Current, origin), None);
        assert!(set_aside(&root).is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_damaged_index_loads_its_backup_and_is_set_aside() {
        let root = store_dir("store_damaged");
        let path = index_path(&root);
        save_store(&path, &index_with(&["a"])).unwrap();
        save_store(&path, &index_with(&["a", "b"])).unwrap();
        assert_eq!(ids(&load_index(&root).unwrap().0), ["a", "b"]);

        // What a power cut leaves behind: the right length, all zeros.
        std::fs::write(&path, [0u8; 64]).unwrap();
        let (idx, origin) = load_index(&root).unwrap();
        assert_eq!(ids(&idx), ["a"], "the version before the last save");
        assert_eq!(origin, StoreOrigin::Backup);
        assert!(store_notice(StoreOrigin::Current, origin).is_some());
        assert_eq!(set_aside(&root), [vec![0u8; 64]]);

        // The save that follows start-up must not turn the damaged file into the backup.
        save_store(&path, &idx).unwrap();
        assert_eq!(ids(&load_index(&root).unwrap().0), ["a"]);
        assert!(matches!(read_store::<IndexStore>(&store_backup_path(&path)), StoreRead::Ok(_)));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_damaged_index_without_a_backup_is_kept_aside() {
        let root = store_dir("store_lost");
        let path = index_path(&root);
        std::fs::write(&path, b"{\"items\":[{\"id\":").unwrap();
        std::fs::write(store_backup_path(&path), b"").unwrap();
        let (idx, origin) = load_index(&root).unwrap();
        assert!(idx.items.is_empty());
        assert_eq!(origin, StoreOrigin::Lost);
        save_store(&path, &idx).unwrap();
        save_store(&path, &idx).unwrap();
        let mut kept = set_aside(&root);
        kept.sort();
        assert_eq!(kept, [b"".to_vec(), b"{\"items\":[{\"id\":".to_vec()]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn an_older_copy_never_replaces_a_newer_one() {
        let root = store_dir("store_order");
        let path = index_path(&root);
        let (first, second) = (next_store_order(), next_store_order());
        save_store_copy(&path, &index_with(&["a", "b"]), second).unwrap();
        save_store_copy(&path, &index_with(&["a"]), first).unwrap();
        assert_eq!(ids(&load_index(&root).unwrap().0), ["a", "b"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn saving_the_same_again_keeps_the_backup_useful() {
        let root = store_dir("store_same");
        let path = index_path(&root);
        save_store(&path, &index_with(&["a"])).unwrap();
        save_store(&path, &index_with(&["a", "b"])).unwrap();
        save_store(&path, &index_with(&["a", "b"])).unwrap();
        let StoreRead::Ok(backup) = read_store::<IndexStore>(&store_backup_path(&path)) else { panic!("no backup") };
        assert_eq!(ids(&backup), ["a"]);
        // Damaged since: the same contents are written again.
        std::fs::write(&path, b"").unwrap();
        save_store(&path, &index_with(&["a", "b"])).unwrap();
        assert_eq!(ids(&load_index(&root).unwrap().0), ["a", "b"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_save_cut_short_between_its_renames_loads_the_backup() {
        let root = store_dir("store_between");
        let path = index_path(&root);
        save_store(&path, &index_with(&["a"])).unwrap();
        std::fs::rename(&path, store_backup_path(&path)).unwrap();
        let (idx, origin) = load_index(&root).unwrap();
        assert_eq!((ids(&idx), origin), (vec!["a"], StoreOrigin::Backup));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A list another program holds open may be perfectly fine: loading fails, and nothing changes.
    #[cfg(windows)]
    #[test]
    fn an_index_in_use_is_left_alone() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = store_dir("store_locked");
        let path = index_path(&root);
        save_store(&path, &index_with(&["a"])).unwrap();
        for with_backup in [false, true] {
            if with_backup {
                save_store(&path, &index_with(&["a", "b"])).unwrap();
            }
            let before = std::fs::read(&path).unwrap();
            let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
            assert!(load_index(&root).unwrap_err().starts_with("The download list can't be read"));
            drop(lock);
            assert_eq!(std::fs::read(&path).unwrap(), before);
            assert!(set_aside(&root).is_empty());
        }
        assert_eq!(ids(&load_index(&root).unwrap().0), ["a", "b"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn saving_from_many_threads_leaves_a_whole_file() {
        let root = store_dir("store_threads");
        let path = index_path(&root);
        std::thread::scope(|sc| {
            for t in 0..4 {
                let path = &path;
                sc.spawn(move || {
                    let many: Vec<String> = (0..(t + 1) * 20).map(|n| format!("{t}-{n}")).collect();
                    let refs: Vec<&str> = many.iter().map(String::as_str).collect();
                    for _ in 0..10 {
                        save_store(path, &index_with(&refs)).unwrap();
                    }
                });
            }
        });
        for p in [path.clone(), store_backup_path(&path)] {
            assert!(matches!(read_store::<IndexStore>(&p), StoreRead::Ok(_)), "{}", p.display());
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    fn staged(id: &str, status: DownloadStatus, stage: &str) -> DownloadJob {
        DownloadJob { id: id.into(), status, stage: Some(stage.into()), ..quality_job("best", 1080) }
    }

    #[test]
    fn a_folder_move_keeps_finished_files_and_what_changed_meanwhile() {
        let (old, new) = (Path::new("C:/Old"), Path::new("D:/New"));
        let mut arrived = staged("arrived", DownloadStatus::Paused, MOVE_PAUSE_STAGE);
        arrived.root = "C:/Old".into();
        arrived.finished = Some(FinishedFile { path: "C:/Old/Movies/.film.mp4.abxpart".into(), subtitles: Vec::new() });
        let mut g = ManagerState {
            root: Some(old.into()),
            // "added" was put in the queue while the files moved.
            jobs: vec![staged("added", DownloadStatus::Queued, "Queued"), arrived],
            queue: ["added".to_string()].into(),
            ..Default::default()
        };
        g.finish_move_locked(old, new, Vec::new(), vec![staged("arrived", DownloadStatus::Failed, "Old copy"), staged("there", DownloadStatus::Failed, "Failed")]);
        assert_eq!(g.jobs.iter().map(|j| j.id.as_str()).collect::<Vec<_>>(), ["added", "arrived", "there"]);
        assert_eq!(g.queue, ["added"]);
        assert!(g.jobs[..2].iter().all(|j| Path::new(&j.root) == new));
        let kept = &g.jobs[1].finished.as_ref().unwrap().path;
        assert_eq!(Path::new(kept), new.join("Movies/.film.mp4.abxpart"));
    }

    #[test]
    fn nothing_starts_while_the_folder_moves() {
        let mgr = Arc::new(DownloadManager::new());
        {
            let mut g = mgr.state.lock().unwrap();
            g.moving = true;
            g.queue.push_back("later".into());
        }
        mgr.pump();
        assert_eq!(mgr.state.lock().unwrap().queue.len(), 1);
        drop(MoveHold(&mgr));
        let g = mgr.state.lock().unwrap();
        assert!(!g.moving && g.queue.is_empty());
    }

    #[test]
    fn only_jobs_the_app_interrupted_resume_and_only_once() {
        let mut g = ManagerState {
            // Newest first, as `enqueue` keeps them.
            jobs: vec![
                staged("ep3", DownloadStatus::Paused, RESTART_PAUSE_STAGE),
                staged("viewer", DownloadStatus::Paused, "Paused"),
                staged("viewer_finishing", DownloadStatus::Paused, "Paused (awaiting finish)"),
                staged("moved", DownloadStatus::Paused, MOVE_PAUSE_STAGE),
                staged("failed", DownloadStatus::Failed, "Failed"),
                staged("asking", DownloadStatus::AwaitingQuality, "No 4K found"),
                staged("done", DownloadStatus::Completed, "Saved offline"),
                staged("ep2", DownloadStatus::Paused, RESTART_PAUSE_STAGE),
                staged("ep1", DownloadStatus::Paused, RESTART_PAUSE_STAGE),
            ],
            ..Default::default()
        };

        // Smart Offline asks for one of its own first...
        let (views, pump) = g.resume_interrupted_locked(Some(&["ep2".into(), "viewer".into()]));
        assert_eq!(views.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(), ["ep2"]);
        assert!(pump);
        // ...then the start-up resume takes the rest, oldest first, and leaves that one alone.
        let (views, _) = g.resume_interrupted_locked(None);
        assert_eq!(views.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(), ["ep1", "moved", "ep3"]);
        assert_eq!(g.queue, ["ep2", "ep1", "moved", "ep3"]);
        let (views, pump) = g.resume_interrupted_locked(None);
        assert!(views.is_empty() && !pump);
        assert_eq!(g.queue.len(), 4);
        assert_eq!(g.jobs[1].status, DownloadStatus::Paused);
        assert_eq!(g.jobs[1].stage.as_deref(), Some("Paused"));
    }

    #[test]
    fn closing_the_app_keeps_the_viewers_own_pauses() {
        let mut g = ManagerState {
            jobs: vec![
                staged("running", DownloadStatus::Downloading, "Downloading file…"),
                staged("waiting", DownloadStatus::Queued, "Queued"),
                staged("viewer", DownloadStatus::Paused, "Paused"),
                staged("viewer_stopping", DownloadStatus::Remuxing, "Remuxing container…"),
            ],
            ..Default::default()
        };
        let (running, stopping) = (JobSignals::default(), JobSignals::default());
        stopping.signal_pause();
        g.active.insert("running".into(), running.clone());
        g.active.insert("viewer_stopping".into(), stopping.clone());

        // The window's close and destroy events both end up here.
        g.pause_for_exit_locked();
        g.jobs[0].status = DownloadStatus::Remuxing;
        g.pause_for_exit_locked();

        let stages: Vec<_> = g.jobs.iter().map(|j| (j.status, j.stage.as_deref().unwrap())).collect();
        assert_eq!(
            stages,
            [
                (DownloadStatus::Paused, RESTART_PAUSE_STAGE),
                (DownloadStatus::Paused, RESTART_PAUSE_STAGE),
                (DownloadStatus::Paused, "Paused"),
                (DownloadStatus::Paused, "Paused"),
            ]
        );
        // What each worker writes when it stops agrees.
        assert_eq!(running.paused_stage("Paused"), RESTART_PAUSE_STAGE);
        assert_eq!(stopping.paused_stage("Paused"), "Paused");
        // Running again clears it.
        running.signal_resume_pending();
        running.signal_pause();
        assert_eq!(running.paused_stage("Paused"), "Paused");
    }

    #[test]
    fn an_expired_link_is_not_glued_to_the_saved_part() {
        const GB: u64 = 1 << 30;
        // The same file goes on.
        assert!(!resumed_link_changed(GB, GB / 2, 206, Some(GB)));
        assert!(!resumed_link_changed(GB, GB / 2, 206, None));
        // A different file, or one shorter than what we already have.
        assert!(resumed_link_changed(GB, GB / 2, 206, Some(3_000_000)));
        assert!(resumed_link_changed(GB, GB / 2, 416, None));
        assert!(resumed_link_changed(GB, GB / 2, 200, Some(3_000_000)));
        // No partial answers: it starts over. All of it already saved: the old 416 path handles it.
        assert!(!resumed_link_changed(GB, GB / 2, 200, Some(GB)));
        assert!(!resumed_link_changed(GB, GB, 416, None));
        // Refusals have their own handling.
        assert!(!resumed_link_changed(GB, GB / 2, 403, Some(120)));
    }

    /* ---- downloads against a local server ---- */

    fn header<'a>(request: &'a str, name: &str) -> Option<&'a str> {
        request.lines().find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case(name).then(|| v.trim())
        })
    }

    /// Answers each request with the bytes `answer` makes of it, then closes. Stops when dropped.
    struct TestServer {
        port: u16,
        stop: Arc<AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl TestServer {
        fn start(port: u16, answer: impl Fn(&str) -> Vec<u8> + Send + 'static) -> Self {
            use std::io::{Read, Write};
            let listener = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
            let port = listener.local_addr().unwrap().port();
            listener.set_nonblocking(true).unwrap();
            let stop = Arc::new(AtomicBool::new(false));
            let stop_c = stop.clone();
            let thread = std::thread::spawn(move || {
                while !stop_c.load(Ordering::Relaxed) {
                    let Ok((mut sock, _)) = listener.accept() else {
                        std::thread::sleep(Duration::from_millis(3));
                        continue;
                    };
                    let _ = sock.set_nonblocking(false);
                    let _ = sock.set_read_timeout(Some(Duration::from_secs(2)));
                    let mut req = Vec::new();
                    let mut buf = [0u8; 2048];
                    while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                        match sock.read(&mut buf) {
                            Ok(n) if n > 0 => req.extend_from_slice(&buf[..n]),
                            _ => break,
                        }
                    }
                    let _ = sock.write_all(&answer(&String::from_utf8_lossy(&req)));
                    let _ = sock.shutdown(std::net::Shutdown::Write);
                    // Read what is left, or Windows resets the connection before the answer arrives.
                    while matches!(sock.read(&mut buf), Ok(n) if n > 0) {}
                }
            });
            Self { port, stop, thread: Some(thread) }
        }

        fn url(&self) -> String {
            format!("http://127.0.0.1:{}/film.mp4", self.port)
        }
    }

    impl Drop for TestServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }

    fn film(len: usize) -> Vec<u8> {
        (0..len).map(|i| (i * 7 + i / 251) as u8).collect()
    }

    /// `body` from the byte the request asks for, but only `most` bytes of it before the line drops.
    fn serve(request: &str, body: &[u8], most: usize) -> Vec<u8> {
        let from = header(request, "range")
            .and_then(|r| r.strip_prefix("bytes=")?.split('-').next()?.parse::<usize>().ok());
        let start = from.unwrap_or(0);
        let head = match from {
            Some(f) => format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {f}-{}/{}\r\nContent-Length: {}\r\n",
                body.len() - 1,
                body.len(),
                body.len() - f
            ),
            None => format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n", body.len()),
        };
        let mut out = format!("{head}Content-Type: video/mp4\r\nConnection: close\r\n\r\n").into_bytes();
        if !request.starts_with("HEAD") {
            out.extend_from_slice(&body[start..(start + most).min(body.len())]);
        }
        out
    }

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("abx-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn film_job(root: &Path, url: String) -> DownloadJob {
        DownloadJob {
            root: root.to_string_lossy().into_owned(),
            url,
            kind: "mp4".into(),
            title: "Film".into(),
            media_kind: "movie".into(),
            is_film: true,
            season: None,
            episode: None,
            quality: None,
            preferred_quality: None,
            requested_quality: None,
            preferred_format: Some("mp4".into()),
            bytes_downloaded: 0,
            total_bytes: None,
            fallbacks: Vec::new(),
            subtitles: Vec::new(),
            tried_providers: Vec::new(),
            tried_urls: Vec::new(),
            finished: None,
            file_path: None,
            ..quality_job("best", 1080)
        }
    }

    /// Runs `job` to its end and returns what became of it.
    fn run_to_end(job: DownloadJob) -> (DownloadManager, DownloadJob) {
        let mgr = DownloadManager::new();
        {
            let mut g = mgr.state.lock().unwrap();
            g.root = Some(PathBuf::from(&job.root));
            g.jobs.push(job.clone());
        }
        let id = job.id.clone();
        tauri::async_runtime::block_on(async {
            tokio::time::timeout(Duration::from_secs(20), mgr.run_job(job, JobSignals::default())).await.expect("the download ends")
        });
        let after = mgr.state.lock().unwrap().jobs.iter().find(|j| j.id == id).cloned().unwrap();
        (mgr, after)
    }

    #[test]
    fn a_connection_that_keeps_dropping_still_gets_the_whole_file() {
        let root = temp_root("drops");
        let body = film(900_000);
        let served = body.clone();
        let server = TestServer::start(0, move |req| serve(req, &served, 300_000));
        let (_, job) = run_to_end(film_job(&root, server.url()));
        assert_eq!(job.status, DownloadStatus::Completed, "{:?}", job.error);
        assert_eq!(std::fs::read(job.file_path.unwrap()).unwrap(), body);
        let _ = std::fs::remove_dir_all(&root);
    }

    fn backup(url: &str) -> DownloadFallbackSource {
        DownloadFallbackSource {
            provider_id: "backup".into(),
            provider_name: "Backup".into(),
            url: url.into(),
            kind: "mp4".into(),
            headers: Hdrs::default(),
            quality: None,
            subtitles: Vec::new(),
        }
    }

    #[test]
    fn losing_the_internet_waits_and_keeps_the_server_and_the_data() {
        let root = temp_root("outage");
        let body = film(900_000);
        let served = body.clone();
        let lost_at = Mutex::new(None::<Instant>);
        let ranges = Arc::new(Mutex::new(Vec::<String>::new()));
        let ranges_c = ranges.clone();
        let server = TestServer::start(0, move |req| {
            let mut lost_at = lost_at.lock().unwrap();
            match *lost_at {
                None => {
                    *lost_at = Some(Instant::now());
                    serve(req, &served, 400_000)
                }
                // No answer at all, to anything.
                Some(t) if t.elapsed() < Duration::from_millis(900) => Vec::new(),
                Some(_) => {
                    if !req.starts_with("HEAD") {
                        ranges_c.lock().unwrap().push(header(req, "range").unwrap_or("").to_string());
                    }
                    serve(req, &served, usize::MAX / 2)
                }
            }
        });
        let mut job = film_job(&root, server.url());
        // Would take over, and start from zero, if the outage counted against the server.
        job.fallbacks = vec![backup("http://127.0.0.1:9/other.mp4")];
        let (_, job) = run_to_end(job);
        assert_eq!(job.status, DownloadStatus::Completed, "{:?}", job.error);
        assert_ne!(job.provider_id, "backup");
        assert_eq!(*ranges.lock().unwrap(), ["bytes=400000-"]);
        assert_eq!(std::fs::read(job.file_path.unwrap()).unwrap(), body);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_link_that_expires_halfway_is_not_glued_to_the_film() {
        let root = temp_root("expired");
        let (body, clip) = (film(900_000), film(120_000));
        let (served, first) = (body.clone(), AtomicBool::new(true));
        let server = TestServer::start(0, move |req| {
            if first.swap(false, Ordering::Relaxed) {
                serve(req, &served, 400_000)
            } else if req.contains("/backup.mp4") {
                serve(req, &served, usize::MAX / 2)
            } else {
                // From now on the link leads to a short "expired" clip.
                let whole = req.replace("range", "x-ignored").replace("Range", "x-ignored");
                serve(&whole, &clip, usize::MAX / 2)
            }
        });
        let mut job = film_job(&root, server.url());
        job.fallbacks = vec![backup(&format!("http://127.0.0.1:{}/backup.mp4", server.port))];
        let (_, job) = run_to_end(job);
        assert_eq!(job.status, DownloadStatus::Completed, "{:?}", job.error);
        assert_eq!(job.provider_id, "backup");
        assert_eq!(std::fs::read(job.file_path.unwrap()).unwrap(), body);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_dead_server_is_left_for_the_backup() {
        let root = temp_root("dead");
        let body = film(200_000);
        let served = body.clone();
        let server = TestServer::start(0, move |req| {
            if req.contains("/backup.mp4") { serve(req, &served, usize::MAX / 2) } else { Vec::new() }
        });
        let mut job = film_job(&root, server.url());
        job.fallbacks = vec![backup(&format!("http://127.0.0.1:{}/backup.mp4", server.port))];
        let (_, job) = run_to_end(job);
        assert_eq!(job.status, DownloadStatus::Completed, "{:?}", job.error);
        assert_eq!(job.provider_id, "backup");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn closing_the_app_in_the_finishing_steps_does_not_download_again() {
        let root = temp_root("finishing");
        let body = film(200_000);
        let saved = root.join("Movies").join("Film").join("Film.mp4");
        std::fs::create_dir_all(saved.parent().unwrap()).unwrap();
        std::fs::write(&saved, &body).unwrap();
        // Nothing answers here: asking for the film again would fail.
        let mut job = film_job(&root, "http://127.0.0.1:9/film.mp4".into());
        job.finished = Some(FinishedFile { path: saved.to_string_lossy().into_owned(), subtitles: Vec::new() });
        // It survives being saved to disk and read back.
        let job: DownloadJob = serde_json::from_str(&serde_json::to_string(&job).unwrap()).unwrap();
        let (mgr, job) = run_to_end(job);
        assert_eq!(job.status, DownloadStatus::Completed, "{:?}", job.error);
        assert_eq!(job.finished, None);
        // Clearing the finished job from the list must not touch the film.
        cleanup_job_artifacts(&job);
        assert_eq!(std::fs::read(&mgr.state.lock().unwrap().items[0].file_path).unwrap(), body);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn resuming_finds_the_part_file_whatever_type_the_first_run_learned() {
        let root = temp_root("mkvpart");
        let body = film(300_000);
        let served = body.clone();
        let ranges = Arc::new(Mutex::new(Vec::<String>::new()));
        let ranges_c = ranges.clone();
        let server = TestServer::start(0, move |req| {
            ranges_c.lock().unwrap().push(header(req, "range").unwrap_or("").to_string());
            serve(req, &served, usize::MAX / 2)
        });
        let mut job = film_job(&root, format!("http://127.0.0.1:{}/get?id=1", server.port));
        job.preferred_format = Some("mkv".into());
        let (_, target) = resolve_target_paths(&root, &start_req_from_job(&job), "mkv");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        let part = target.with_file_name(format!(".{}.abxpart", target.file_name().unwrap().to_str().unwrap()));
        std::fs::write(&part, &body[..100_000]).unwrap();
        job.total_bytes = Some(body.len() as u64);
        let (_, job) = run_to_end(job);
        assert_eq!(job.status, DownloadStatus::Completed, "{:?}", job.error);
        assert_eq!(*ranges.lock().unwrap(), ["bytes=100000-"]);
        assert_eq!(std::fs::read(&target).unwrap(), body);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_part_is_cut_out_when_the_server_sends_the_whole_file() {
        let root = temp_root("wholefile");
        let body = film(200_000);
        let served = body.clone();
        let server = TestServer::start(0, move |req| {
            let whole = req.replace("range", "x-ignored").replace("Range", "x-ignored");
            serve(&whole, &served, usize::MAX / 2)
        });
        let dest = root.join("vinit_0.mp4");
        let got = tauri::async_runtime::block_on(download_single_segment(
            &server.url(),
            Some((1_000, 70_000)),
            &dest,
            &Hdrs::default(),
            &JobSignals::default(),
        ));
        assert_eq!(got.ok(), Some(70_000));
        assert_eq!(std::fs::read(&dest).unwrap(), body[1_000..71_000]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn init_parts_inside_the_video_file_keep_their_range_and_clear_parts_say_so() {
        let text = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI=\"all.mp4\",BYTERANGE=\"720@0\"\n#EXT-X-KEY:METHOD=AES-128,URI=\"k\"\n#EXTINF:4,\n#EXT-X-BYTERANGE:1000@720\nall.mp4\n#EXT-X-DISCONTINUITY\n#EXT-X-KEY:METHOD=NONE\n#EXT-X-MAP:URI=\"all.mp4\",BYTERANGE=\"700@9000\"\n#EXTINF:4,\n#EXT-X-BYTERANGE:1000@9700\nall.mp4\n#EXT-X-ENDLIST\n";
        let pl = parse_media_playlist(text, "https://cdn.example/v.m3u8").unwrap();
        assert_eq!(pl.segments[0].map_range, Some((0, 720)));
        assert_eq!(pl.segments[1].map_range, Some((9000, 700)));
        let maps: HashMap<String, String> =
            pl.segments.iter().enumerate().map(|(i, s)| (s.map_key().unwrap(), format!("vinit_{i}.mp4"))).collect();
        assert_eq!(maps.len(), 2, "two init parts in one file are two files here");
        let keys = HashMap::from([("https://cdn.example/k".to_string(), "vkey_0.key".to_string())]);
        let local = build_local_m3u8(&pl, "vseg", &maps, &keys);
        let after_break = local.split("#EXT-X-DISCONTINUITY").nth(1).unwrap();
        assert!(after_break.contains("#EXT-X-KEY:METHOD=NONE"), "{local}");
        assert!(after_break.contains("vinit_1.mp4"), "{local}");
        // A playlist without keys doesn't mention them.
        let plain = parse_media_playlist("#EXTM3U\n#EXTINF:4,\na.ts\n", "https://cdn.example/v.m3u8").unwrap();
        assert!(!build_local_m3u8(&plain, "vseg", &HashMap::new(), &HashMap::new()).contains("EXT-X-KEY"));
    }

    #[test]
    fn long_titles_keep_the_episode_number_and_the_tags() {
        let root = Path::new("C:/D");
        for title in ["\u{3042}".repeat(60), "A very long light novel title that goes on and on ".repeat(4)] {
            let mut names = HashSet::new();
            for ep in [1, 2] {
                for audio in ["sub", "dub"] {
                    let mut req = start_req_from_job(&quality_job("best", 1080));
                    req.media_kind = "anime".into();
                    req.title = title.clone();
                    req.episode = Some(ep);
                    req.episode_title = Some("The one where the name is long as well, of course".into());
                    req.audio = Some(audio.into());
                    req.quality = Some(1080);
                    let (_, path) = resolve_target_paths(root, &req, "mkv");
                    let name = path.file_stem().unwrap().to_str().unwrap().to_string();
                    assert!(name.contains(&format!("S01E{ep:02}")) && name.ends_with("[1080p]"), "{name}");
                    assert!(name.len() <= MAX_NAME_BYTES, "{name}");
                    names.insert(name);
                }
            }
            assert_eq!(names.len(), 4);
        }
        // A film's year and tags stay too.
        let mut req = start_req_from_job(&quality_job("best", 1080));
        (req.is_film, req.media_kind, req.title, req.year, req.quality) =
            (true, "movie".into(), "Word ".repeat(40), Some(1999), Some(720));
        let (_, path) = resolve_target_paths(root, &req, "mp4");
        assert!(path.to_string_lossy().contains("(1999)"), "{path:?}");
        // Ordinary names are what they always were.
        (req.is_film, req.media_kind, req.title, req.episode_title) = (false, "tv".into(), "Show".into(), Some("Ash".into()));
        let (_, path) = resolve_target_paths(root, &req, "mp4");
        assert_eq!(path.file_name().unwrap().to_str(), Some("Show - S01E03 - Ash [720p].mp4"));
    }

    #[test]
    fn a_full_or_missing_drive_is_recognised_in_any_language() {
        for full in ["There is not enough space on the disk. (os error 112)", "Der Datentr\u{e4}ger ist voll (os error 112)"] {
            assert!(is_local_fatal_error(full));
            assert!(shown_error(full.into()).starts_with("Disk full"));
        }
        assert!(is_local_fatal_error("The system cannot find the path specified. (os error 3)"));
        assert!(!is_local_fatal_error("connection reset (os error 10054)"));
        assert_eq!(shown_error("HTTP 502".into()), "HTTP 502");
    }

    #[test]
    fn one_server_gets_new_chances_only_while_data_keeps_coming() {
        let mut tries = SameServerTries::default();
        assert!(tries.again(0) && tries.again(0));
        assert!(!tries.again(1000));
        assert!(tries.again(FRESH_PROGRESS_BYTES + 1000));
        // Starting over from zero is not progress.
        assert!(tries.again(0));
        assert!(!tries.again(FRESH_PROGRESS_BYTES));
    }

    #[test]
    fn a_folder_move_that_fails_puts_everything_back() {
        let base = temp_root("undo");
        let (old, new) = (base.join("old"), base.join("new"));
        std::fs::create_dir_all(old.join("Series/A")).unwrap();
        std::fs::create_dir_all(new.join("Series/A")).unwrap();
        std::fs::write(old.join("Series/A/1.mp4"), b"one").unwrap();
        std::fs::write(new.join("Series/A/mine.mp4"), b"was here before").unwrap();
        let mut moved = Vec::new();
        assert_eq!(move_path_recursive(&old.join("Series"), &new.join("Series"), &mut moved), Ok(1));
        assert!(!old.join("Series/A/1.mp4").exists());
        undo_moves(&moved);
        assert_eq!(std::fs::read(old.join("Series/A/1.mp4")).unwrap(), b"one");
        assert!(new.join("Series/A/mine.mp4").is_file() && !old.join("Series/A/mine.mp4").exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn tidying_keeps_what_happened_meanwhile() {
        let entry = |id: &str, path: &str| {
            let mut e = index_with(&[id]).items.remove(0);
            e.file_path = path.into();
            e
        };
        let before: HashSet<String> = ["a", "gone"].map(String::from).into();
        // Meanwhile "gone" was deleted, "new" finished downloading and one job is in its last steps.
        let live = [entry("new", "C:/V/new.mp4"), entry("a", "C:/V/a.mp4")];
        let mut finishing = quality_job("best", 1080);
        finishing.finished = Some(FinishedFile { path: "C:/V/last.mp4".into(), subtitles: Vec::new() });
        let tidied = vec![
            entry("a", "C:/V/A/a.mp4"),
            entry("gone", "C:/V/gone.mp4"),
            entry("adopted_1", "C:/V/new.mp4"),
            entry("adopted_2", "C:/V/last.mp4"),
            entry("adopted_3", "C:/V/own.mp4"),
        ];
        let merged = merge_tidied(&live, &[finishing], &before, tidied);
        let got: Vec<(&str, &str)> = merged.iter().map(|e| (e.id.as_str(), e.file_path.as_str())).collect();
        assert_eq!(got, [("new", "C:/V/new.mp4"), ("a", "C:/V/A/a.mp4"), ("adopted_3", "C:/V/own.mp4")]);
    }

    #[test]
    fn saving_an_episode_again_removes_only_our_older_copy() {
        let root = temp_root("again");
        let entry = |id: &str, name: &str| {
            let mut e = index_with(&[id]).items.remove(0);
            e.file_path = root.join(name).to_string_lossy().into_owned();
            std::fs::write(root.join(name), b"x").unwrap();
            e
        };
        let (mut old, mut new) = (entry("old", "Film [720p].mp4"), entry("new", "Film [1080p].mp4"));
        for (e, sub) in [(&mut old, "Film [720p].en.srt"), (&mut new, "Film [1080p].en.srt")] {
            std::fs::write(root.join(sub), b"s").unwrap();
            e.subtitle_paths = vec![root.join(sub).to_string_lossy().into_owned()];
        }
        assert!(is_superseded_by(&old, &new) && !is_superseded_by(&new, &new));
        let mut own = old.clone();
        own.provider_id = "local-vault".into();
        assert!(!is_superseded_by(&own, &new), "the viewer's own file");
        remove_superseded_files(&root, &old, std::slice::from_ref(&new));
        let mut left: Vec<String> =
            std::fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, ["Film [1080p].en.srt", "Film [1080p].mp4"]);
        let _ = std::fs::remove_dir_all(&root);
    }
}
