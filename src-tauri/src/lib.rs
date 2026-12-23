use serde::Serialize;
mod diagnostics;
mod downloads;
mod gateway;
mod keep_awake;
mod library_db;
mod pace;
mod remote_media;
mod snap;
mod shield;
mod stream;
mod torrent;
mod trickplay;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{Emitter, Manager};

static LIBRARY_ROOTS: OnceLock<Mutex<Vec<PathBuf>>> = OnceLock::new();
static DOWNLOADS_ROOT: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
static LOCAL_MEDIA_CACHE_ROOT: OnceLock<Arc<PathBuf>> = OnceLock::new();
static MEDIA_PREPARE_LOCK: Mutex<()> = Mutex::new(());
static ACTIVE_MEDIA_PIDS: OnceLock<Mutex<HashSet<u32>>> = OnceLock::new();
static LOCAL_PREPARE_GEN: AtomicU64 = AtomicU64::new(0);
/// Bumped by `cancel_local_prewarm`: a pre-warm still probing when it is cancelled never starts.
static LOCAL_PREWARM_GEN: AtomicU64 = AtomicU64::new(0);
static LOCAL_PREPARE_PID: OnceLock<Mutex<Option<(u64, u32)>>> = OnceLock::new();
/// The one background pre-warm (the next episode, prepared near the end of the current one).
/// It has its own slot so it never takes the playing episode's place in `LOCAL_PREPARE_PID`.
static LOCAL_PREWARM: Mutex<Option<LocalPrewarm>> = Mutex::new(None);
static PRUNE_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static ACTIVE_HLS_SESSION_DIR: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();
type FfprobeCacheKey = (PathBuf, u64, u128);
static FFPROBE_CACHE: OnceLock<Mutex<Vec<(FfprobeCacheKey, serde_json::Value)>>> = OnceLock::new();
const FFPROBE_CACHE_MAX: usize = 32;
const LOCAL_MEDIA_CACHE_CAP_BYTES: u64 = 8 * 1024 * 1024 * 1024;
/// A converted copy nobody has watched for this long goes, however much room is left. Watching the
/// film again makes a new one.
const LOCAL_MEDIA_CACHE_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(30 * 24 * 3600);

fn ffprobe_cache_get_from(
    entries: &mut Vec<(FfprobeCacheKey, serde_json::Value)>,
    key: &FfprobeCacheKey,
) -> Option<serde_json::Value> {
    let idx = entries.iter().position(|(k, _)| k == key)?;
    let entry = entries.remove(idx);
    let val = entry.1.clone();
    entries.push(entry);
    Some(val)
}

fn ffprobe_cache_insert_into(
    entries: &mut Vec<(FfprobeCacheKey, serde_json::Value)>,
    key: FfprobeCacheKey,
    val: serde_json::Value,
    cap: usize,
) {
    if let Some(idx) = entries.iter().position(|(k, _)| k == &key) {
        entries.remove(idx);
    }
    entries.push((key, val));
    while entries.len() > cap {
        entries.remove(0);
    }
}

/// Everything the local-media code reads from ffprobe. A field missing here is simply absent from
/// the answer, so anything new that is read must be added.
const PROBE_ENTRIES: &str = "format=duration:stream=index,codec_type,codec_name,channels,width,color_transfer,color_primaries,color_space:stream_tags=language,title:stream_disposition=attached_pic,default,forced,hearing_impaired:chapter=start_time,end_time:chapter_tags=title";

fn probe_local_media_cached(canonical: &Path, ffprobe: &Path) -> Result<serde_json::Value, String> {
    let meta = std::fs::metadata(canonical).map_err(|e| e.to_string())?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|time| time.as_nanos())
        .unwrap_or_default();
    let key = (canonical.to_path_buf(), meta.len(), modified);
    if let Ok(mut cache) = FFPROBE_CACHE.get_or_init(|| Mutex::new(Vec::new())).lock() {
        if let Some(hit) = ffprobe_cache_get_from(&mut cache, &key) {
            return Ok(hit);
        }
    }

    let mut probe_cmd = background_command(ffprobe);
    probe_cmd
        .args([
            "-v",
            "error",
            "-show_entries",
            PROBE_ENTRIES,
            "-of",
            "json",
        ])
        .arg(canonical);
    let probe = run_background_output(&mut probe_cmd)
        .map_err(|e| format!("Could not inspect local media: {e}"))?;
    if !probe.status.success() {
        return Err(format!(
            "Could not inspect local media: {}",
            String::from_utf8_lossy(&probe.stderr)
        ));
    }
    let parsed: serde_json::Value = serde_json::from_slice(&probe.stdout).map_err(|e| e.to_string())?;
    if let Ok(mut cache) = FFPROBE_CACHE.get_or_init(|| Mutex::new(Vec::new())).lock() {
        ffprobe_cache_insert_into(&mut cache, key, parsed.clone(), FFPROBE_CACHE_MAX);
    }
    Ok(parsed)
}

fn set_active_hls_session_dir(next: Option<PathBuf>) {
    let prev = {
        let mut slot = ACTIVE_HLS_SESSION_DIR
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let old = slot.take();
        *slot = next.clone();
        old
    };
    if let Some(dir) = prev {
        if next.as_ref() != Some(&dir) {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}

fn cleanup_hls_session_dir() {
    set_active_hls_session_dir(None);
}

fn active_hls_session_dir() -> Option<PathBuf> {
    ACTIVE_HLS_SESSION_DIR
        .get()
        .and_then(|m| m.lock().unwrap_or_else(|e| e.into_inner()).clone())
}

/// Drop the seek session only if it is still `expected`: a newer seek may have replaced it.
fn cleanup_hls_session_dir_if(expected: &Path) {
    let stale = {
        let mut slot = ACTIVE_HLS_SESSION_DIR
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if slot.as_deref() == Some(expected) {
            slot.take()
        } else {
            None
        }
    };
    if let Some(dir) = stale {
        let _ = std::fs::remove_dir_all(&dir);
    }
}

fn spawn_prune_local_media_cache(cache_dir: PathBuf, preserve: Vec<PathBuf>) {
    if PRUNE_IN_FLIGHT
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    std::thread::spawn(move || {
        struct ResetFlag;
        impl Drop for ResetFlag {
            fn drop(&mut self) {
                PRUNE_IN_FLIGHT.store(false, Ordering::Release);
            }
        }
        let _reset = ResetFlag;
        prune_local_media_cache(&cache_dir, LOCAL_MEDIA_CACHE_CAP_BYTES, &protected_cache_paths(preserve));
    });
}

fn active_media_pids() -> &'static Mutex<HashSet<u32>> {
    ACTIVE_MEDIA_PIDS.get_or_init(|| Mutex::new(HashSet::new()))
}

fn local_prepare_pid_slot() -> &'static Mutex<Option<(u64, u32)>> {
    LOCAL_PREPARE_PID.get_or_init(|| Mutex::new(None))
}

pub(crate) fn terminate_pid(pid: u32) {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
        unsafe {
            if let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, pid) {
                let _ = TerminateProcess(handle, 1);
                let _ = CloseHandle(handle);
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
    }
}

/// Lexical form for comparing Windows paths: no verbatim prefix, backslashes, lower case, no
/// trailing separator. Touches nothing on disk (so an untrusted UNC path is never contacted).
fn path_compare_key(p: &str) -> String {
    let s = p.strip_prefix(r"\\?\").unwrap_or(p).replace('/', "\\").to_lowercase();
    s.trim_end_matches('\\').to_string()
}

/// `path` names the registered downloads folder (or a folder inside it): returns that folder.
fn downloads_root_for(path: &str, root: Option<&Path>) -> Result<PathBuf, String> {
    if path.is_empty() || path.contains('\0') || !Path::new(path).is_absolute() {
        return Err("Not a usable folder path".into());
    }
    let root = root.ok_or("The downloads folder isn't set up yet")?;
    let (want, have) = (path_compare_key(path), path_compare_key(&root.to_string_lossy()));
    if want != have && !want.starts_with(&format!("{have}\\")) {
        return Err("Free space is only checked for the downloads folder".into());
    }
    Ok(root.to_path_buf())
}

fn free_bytes_at(dir: &Path) -> Result<u64, String> {
    #[cfg(windows)]
    {
        use windows::core::HSTRING;
        use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        let mut free: u64 = 0;
        unsafe { GetDiskFreeSpaceExW(&HSTRING::from(dir.as_os_str()), Some(&mut free), None, None) }
            .map_err(|e| e.to_string())?;
        Ok(free)
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        Err("Free space is only checked on Windows".into())
    }
}

/// Free bytes on the drive holding the downloads folder: Smart Offline stops queueing before it
/// would fill the disk. Only that folder is accepted, and the query runs off the main thread (a
/// sleeping or removable drive can take seconds to answer).
#[derive(Serialize)]
struct MediaCacheUsage {
    converted: u64,
    previews: u64,
}

/// Space taken by converted copies and seek previews of local files.
#[tauri::command]
async fn media_cache_usage() -> Result<MediaCacheUsage, String> {
    tauri::async_runtime::spawn_blocking(|| MediaCacheUsage {
        converted: local_media_cache_root().map(|r| dir_size_bytes(&r)).unwrap_or(0),
        previews: trickplay::used_bytes(),
    })
    .await
    .map_err(|e| e.to_string())
}

/// Empty both caches, except what is playing or being made. Returns the bytes left behind.
#[tauri::command]
async fn clear_media_cache() -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(|| {
        trickplay::clear();
        let mut left = trickplay::used_bytes();
        if let Some(root) = local_media_cache_root() {
            prune_local_media_cache(&root, 0, &protected_cache_paths(Vec::new()));
            left = left.saturating_add(dir_size_bytes(&root));
        }
        left
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn disk_free_bytes(path: String) -> Result<u64, String> {
    let root = DOWNLOADS_ROOT
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let dir = downloads_root_for(&path, root.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || free_bytes_at(&dir))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn cancel_local_prepare() {
    let gen = LOCAL_PREPARE_GEN.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
    let pid_opt = {
        let mut slot = local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner());
        match *slot {
            Some((owner_gen, pid)) if owner_gen < gen => {
                *slot = None;
                Some(pid)
            }
            _ => None,
        }
    };
    if let Some(pid) = pid_opt {
        terminate_pid(pid);
    }
    // Only the session that was live when this was cancelled: a seek right after makes a new one.
    if let Some(stale) = active_hls_session_dir() {
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(80));
            cleanup_hls_session_dir_if(&stale);
        });
    }
}

pub(crate) struct ActivePidGuard(u32);

impl ActivePidGuard {
    pub(crate) fn new(pid: u32) -> Self {
        let mut set = active_media_pids().lock().unwrap_or_else(|e| e.into_inner());
        set.insert(pid);
        Self(pid)
    }
}

impl Drop for ActivePidGuard {
    fn drop(&mut self) {
        let mut set = active_media_pids().lock().unwrap_or_else(|e| e.into_inner());
        set.remove(&self.0);
    }
}

#[derive(Serialize)]
struct LibFile {
    path: String,
    name: String,
    size: u64,
    /// Sidecar subtitle files next to the video whose name starts with the video's
    /// ("Movie.srt", "Movie.en.srt", "Movie.English.forced.vtt").
    subs: Vec<String>,
}

const VIDEO_EXTS: &[&str] = &["mp4", "m4v", "webm", "mkv", "mov", "ts", "m3u8"];
const SUB_EXTS: &[&str] = &["srt", "vtt", "ass", "ssa"];
const SUB_DIRS: &[&str] = &["subs", "subtitles", "sub"];
const MAX_DEPTH: u32 = 8;
/// Stop listing past this many files; a library bigger than this is almost certainly a wrong folder.
const MAX_FILES: usize = 50_000;
/// `.ts` is also TypeScript: only count it as video (MPEG-TS) when it's big enough to be one.
const MIN_TS_BYTES: u64 = 1_000_000;
const MAX_EXTRACTED_SUB_BYTES: u64 = 20 * 1024 * 1024;
const MAX_SAVED_SUB_BYTES: usize = 10 * 1024 * 1024;

fn ext_in(path: &Path, list: &[&str]) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| list.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn is_hidden_name(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.starts_with('.') || n.starts_with('$'))
        .unwrap_or(false)
}

fn is_sub_folder_name(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|n| SUB_DIRS.contains(&n.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn is_video_file_entry(path: &Path, entry: &std::fs::DirEntry) -> Option<u64> {
    if !ext_in(path, VIDEO_EXTS) {
        return None;
    }
    let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if ext == "ts" && size < MIN_TS_BYTES {
        return None;
    }
    Some(size)
}

fn is_sub_tag_token(tok: &str) -> bool {
    matches!(
        tok,
        "en" | "eng" | "english"
            | "ja" | "jp" | "jpn" | "japanese"
            | "es" | "spa" | "spanish"
            | "fr" | "fre" | "fra" | "french"
            | "de" | "ger" | "deu" | "german"
            | "pt" | "por" | "portuguese" | "pob" | "br"
            | "it" | "ita" | "italian"
            | "ar" | "ara" | "arabic"
            | "zh" | "chi" | "zho" | "chinese" | "chs" | "cht"
            | "ko" | "kor" | "korean"
            | "ru" | "rus" | "russian"
            | "hi" | "hin" | "hindi"
            | "nl" | "dut" | "nld" | "dutch"
            | "pl" | "pol" | "polish"
            | "tr" | "tur" | "turkish"
            | "vi" | "vie" | "vietnamese"
            | "th" | "tha" | "thai"
            | "id" | "ind" | "indonesian"
            | "sv" | "swe" | "swedish"
            | "no" | "nor" | "norwegian"
            | "da" | "dan" | "danish"
            | "fi" | "fin" | "finnish"
            | "cs" | "ces" | "cze" | "czech"
            | "ro" | "ron" | "rum" | "romanian"
            | "el" | "ell" | "gre" | "greek"
            | "he" | "heb" | "hebrew"
            | "uk" | "ukr" | "ukrainian"
            | "forced" | "sdh" | "cc" | "signs" | "songs" | "honorifics" | "dialogue" | "full" | "default" | "us" | "gb" | "latam"
    )
}

/// Match a subtitle stem against a video stem (both lowercased).
/// `"show - 1.en"` and `"show - 1.forced"` match `"show - 1"`, while `"show - 10"` does not.
fn sidecar_matches_stem(sub_stem: &str, video_stem: &str) -> bool {
    if video_stem.is_empty() {
        return false;
    }
    let Some(rest) = sub_stem.strip_prefix(video_stem) else {
        return false;
    };
    if rest.is_empty() || rest.starts_with('.') {
        return true;
    }
    if rest.starts_with('_') || rest.starts_with('-') || rest.starts_with(' ') {
        let tokens: Vec<&str> = rest
            .split(['.', '_', '-', ' '])
            .filter(|t| !t.is_empty())
            .collect();
        return !tokens.is_empty() && tokens.iter().all(|t| is_sub_tag_token(t));
    }
    false
}

/// Collect subtitle files from a `subs`/`subtitles`/`sub` directory unless it holds video files
/// (e.g. an anime `Sub/` folder containing episodes). Also collects 1-level video-named folders.
fn is_sample_name(path: &Path) -> bool {
    path.file_stem()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .is_some_and(|s| s == "sample" || s.starts_with("sample") || s.ends_with("sample") || s.contains("-sample") || s.contains(".sample"))
}

fn collect_sub_folder(sub_dir: &Path) -> (Vec<PathBuf>, Vec<(String, Vec<PathBuf>)>) {
    let Ok(entries) = std::fs::read_dir(sub_dir) else {
        return (Vec::new(), Vec::new());
    };
    let mut direct_subs = Vec::new();
    let mut nested_dirs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() {
            if !is_hidden_name(&path) {
                nested_dirs.push(path);
            }
            continue;
        }
        // A folder holding real episodes (anime "Sub/" folders) is not a subtitle folder; a stray
        // sample clip doesn't make it one, though, and used to discard every subtitle in it.
        if is_video_file_entry(&path, &entry).is_some() && !is_sample_name(&path) {
            return (Vec::new(), Vec::new());
        }
        if ext_in(&path, SUB_EXTS) {
            direct_subs.push(path);
        }
    }
    let mut nested_subs = Vec::new();
    for nd in nested_dirs {
        let Some(name) = nd.file_name().and_then(|n| n.to_str()).map(|n| n.to_lowercase()) else {
            continue;
        };
        let Ok(nd_entries) = std::fs::read_dir(&nd) else { continue };
        let mut files = Vec::new();
        let mut has_video = false;
        for entry in nd_entries.flatten() {
            let path = entry.path();
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                continue;
            }
            if is_video_file_entry(&path, &entry).is_some() {
                has_video = true;
                break;
            }
            if ext_in(&path, SUB_EXTS) {
                files.push(path);
            }
        }
        if !has_video && !files.is_empty() {
            nested_subs.push((name, files));
        }
    }
    (direct_subs, nested_subs)
}

fn push_unique_sub(subs: &mut Vec<String>, path: &Path) {
    let s = path.to_string_lossy().into_owned();
    if !subs.contains(&s) {
        subs.push(s);
    }
}

fn attach_matching_subs(out_subs: &mut Vec<String>, candidates: &[PathBuf], video_stem: &str, lone: bool) {
    for s in candidates {
        let sub_stem = s
            .file_stem()
            .map(|n| n.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if lone || sidecar_matches_stem(&sub_stem, video_stem) {
            push_unique_sub(out_subs, s);
        }
    }
}

fn walk(dir: &Path, out: &mut Vec<LibFile>, seen: &mut HashSet<PathBuf>, depth: u32) {
    if depth > MAX_DEPTH || out.len() >= MAX_FILES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut videos: Vec<LibFile> = Vec::new();
    let mut subs: Vec<PathBuf> = Vec::new();
    let mut sub_dirs: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        // The cap applies inside a folder too: one folder of 100k files used to blow straight past it.
        if out.len() + videos.len() >= MAX_FILES {
            break;
        }
        let path = entry.path();
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_dir() {
            // Skip hidden and system folders like .git or $RECYCLE.BIN.
            if !is_hidden_name(&path) {
                if is_sub_folder_name(&path) {
                    sub_dirs.push(path.clone());
                }
                walk(&path, out, seen, depth + 1);
            }
            continue;
        }
        if ext_in(&path, SUB_EXTS) {
            subs.push(path);
        } else if let Some(size) = is_video_file_entry(&path, &entry) {
            // Overlapping folders (D:\Media and D:\Media\Anime) must not list a file twice.
            let canon = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            if !seen.insert(canon) {
                continue;
            }
            videos.push(LibFile {
                name: path
                    .file_stem()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                path: path.to_string_lossy().into_owned(),
                size,
                subs: Vec::new(),
            });
        }
    }
    if videos.is_empty() {
        return;
    }
    let sub_folder_entries: Vec<_> = sub_dirs.iter().map(|d| collect_sub_folder(d)).collect();
    // A lone video in a folder takes every subtitle there (common for "Movie (2010)/" folders).
    let lone = videos.len() == 1;
    for v in videos.iter_mut() {
        let stem = v.name.to_lowercase();
        attach_matching_subs(&mut v.subs, &subs, &stem, lone);
        for (direct_subs, nested_subs) in &sub_folder_entries {
            attach_matching_subs(&mut v.subs, direct_subs, &stem, lone);
            for (folder_name, files) in nested_subs {
                if folder_name == &stem || sidecar_matches_stem(folder_name, &stem) {
                    for s in files {
                        push_unique_sub(&mut v.subs, s);
                    }
                }
            }
        }
        v.subs.sort();
    }
    out.extend(videos);
}

#[derive(Serialize)]
struct ScanResult {
    files: Vec<LibFile>,
    /// Folders that couldn't be read (unplugged drive, no permission), so the UI can say so.
    errors: Vec<ScanError>,
}

#[derive(Serialize)]
struct ScanError {
    path: String,
    message: String,
}

/// Recursively list video files under the given folders. Runs off the UI thread.
///
/// The asset protocol starts with an empty scope (see tauri.conf.json); only folders the user
/// chose as library folders are opened to it here, so the webview can never read arbitrary files.
#[tauri::command]
async fn scan_library(
    app: tauri::AppHandle,
    paths: Vec<String>,
    register_roots: Option<bool>,
) -> Result<ScanResult, String> {
    let should_register = register_roots.unwrap_or(true);
    let scope = app.asset_protocol_scope();
    let mut roots = Vec::new();
    let mut allowed_roots = Vec::new();
    let mut errors = Vec::new();
    for p in paths {
        let dir = PathBuf::from(&p);
        match std::fs::metadata(&dir) {
            Ok(m) if m.is_dir() => {
                let canonical = match std::fs::canonicalize(&dir) {
                    Ok(c) => c,
                    Err(e) => {
                        errors.push(ScanError { path: p, message: e.to_string() });
                        continue;
                    }
                };
                if let Err(e) = scope.allow_directory(&canonical, true) {
                    errors.push(ScanError { path: p, message: e.to_string() });
                    continue;
                }
                allowed_roots.push(canonical.clone());
                roots.push(canonical);
            }
            Ok(_) => errors.push(ScanError { path: p, message: "not a folder".into() }),
            Err(e) => errors.push(ScanError { path: p, message: e.to_string() }),
        }
    }
    if should_register {
        *LIBRARY_ROOTS
            .get_or_init(|| Mutex::new(Vec::new()))
            .lock()
            .map_err(|e| e.to_string())? = allowed_roots;
    }
    let files = tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for r in roots {
            walk(&r, &mut out, &mut seen, 0);
        }
        out
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(ScanResult { files, errors })
}

fn platform_tool_name(name: &str) -> String {
    let base = name.strip_suffix(".exe").unwrap_or(name);
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

fn resolve_tool_in_dirs_and_path(
    bin_name: &str,
    bundle_dirs: &[PathBuf],
    path_env: Option<&std::ffi::OsStr>,
) -> Option<PathBuf> {
    for dir in bundle_dirs {
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if let Some(paths) = path_env {
        for dir in std::env::split_paths(paths) {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn bundled_ffmpeg_dirs(app: &tauri::AppHandle) -> Vec<PathBuf> {
    if cfg!(debug_assertions) {
        vec![PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources").join("ffmpeg")]
    } else {
        match app.path().resource_dir() {
            Ok(res) => vec![res.join("ffmpeg"), res.join("resources").join("ffmpeg")],
            Err(_) => Vec::new(),
        }
    }
}

pub(crate) fn ffmpeg_tool(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    let bin_name = platform_tool_name(name);
    let bundle_dirs = bundled_ffmpeg_dirs(app);
    let path_env = std::env::var_os("PATH");
    resolve_tool_in_dirs_and_path(&bin_name, &bundle_dirs, path_env.as_deref())
        .ok_or_else(|| format!("Bundled media tool is missing: {bin_name}"))
}

fn ffprobe_tool(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    ffmpeg_tool(app, "ffprobe")
}

pub(crate) fn background_command(program: &Path) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub(crate) fn run_background_output(cmd: &mut std::process::Command) -> std::io::Result<std::process::Output> {
    use std::process::Stdio;
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let _guard = ActivePidGuard::new(child.id());
    child.wait_with_output()
}

pub(crate) fn strip_verbatim_prefix(p: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = p.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    p
}

pub(crate) fn register_downloads_root(app: &tauri::AppHandle, dir: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Could not create downloads folder: {e}"))?;
    let canonical = std::fs::canonicalize(dir).map_err(|e| e.to_string())?;
    app.asset_protocol_scope()
        .allow_directory(&canonical, true)
        .map_err(|e| e.to_string())?;
    let clean = strip_verbatim_prefix(canonical);
    let _ = app.asset_protocol_scope().allow_directory(&clean, true);
    *DOWNLOADS_ROOT
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map_err(|e| e.to_string())? = Some(clean.clone());
    Ok(clean)
}

fn ensure_in_allowed_roots(path: &Path, allowed_roots: &[PathBuf]) -> Result<PathBuf, String> {
    let canonical = strip_verbatim_prefix(std::fs::canonicalize(path).map_err(|e| e.to_string())?);
    if !canonical.is_file()
        || !allowed_roots
            .iter()
            .any(|root| canonical.starts_with(strip_verbatim_prefix(root.clone())))
    {
        return Err("The requested file is not inside a selected library folder".into());
    }
    Ok(canonical)
}

fn register_local_media_cache_root(dir: &Path) {
    let _ = std::fs::create_dir_all(dir);
    if let Ok(canon) = std::fs::canonicalize(dir) {
        let clean = strip_verbatim_prefix(canon);
        let _ = LOCAL_MEDIA_CACHE_ROOT.set(Arc::new(clean));
    }
}

pub(crate) fn local_media_cache_root() -> Option<Arc<PathBuf>> {
    LOCAL_MEDIA_CACHE_ROOT.get().cloned()
}

fn all_allowed_roots() -> Result<Vec<PathBuf>, String> {
    let mut allowed_roots = LIBRARY_ROOTS
        .get_or_init(|| Mutex::new(Vec::new()))
        .lock()
        .map_err(|e| e.to_string())?
        .clone();
    if let Some(dl_root) = DOWNLOADS_ROOT
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
    {
        if !allowed_roots.contains(&dl_root) {
            allowed_roots.push(dl_root);
        }
    }
    if let Some(cache_root) = LOCAL_MEDIA_CACHE_ROOT.get() {
        let cache_pb = cache_root.as_ref().clone();
        if !allowed_roots.contains(&cache_pb) {
            allowed_roots.push(cache_pb);
        }
    }
    Ok(allowed_roots)
}

pub(crate) fn ensure_in_library_roots(path: &Path) -> Result<PathBuf, String> {
    let allowed_roots = all_allowed_roots()?;
    ensure_in_allowed_roots(path, &allowed_roots)
}

const OSHASH_CHUNK_BYTES: usize = 64 * 1024;

/// Compute the standard OpenSubtitles 64-bit file hash:
/// `file_size + sum_u64_le(first 64 KiB) + sum_u64_le(last 64 KiB)` (wrapping 64-bit arithmetic),
/// formatted as 16 lowercase hex characters.
fn compute_oshash_from_path(canonical: &Path) -> Result<String, String> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = std::fs::File::open(canonical).map_err(|e| e.to_string())?;
    let file_size = file.metadata().map_err(|e| e.to_string())?.len();
    if file_size < OSHASH_CHUNK_BYTES as u64 {
        return Err("File is smaller than 64 KiB; cannot compute OpenSubtitles hash".into());
    }

    let sum_chunk = |buf: &[u8]| -> u64 {
        buf.as_chunks::<8>().0.iter().fold(0u64, |acc, chunk| {
            acc.wrapping_add(u64::from_le_bytes([
                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
            ]))
        })
    };

    let mut buf = vec![0u8; OSHASH_CHUNK_BYTES];
    file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    let head_sum = sum_chunk(&buf);

    file.seek(SeekFrom::Start(file_size - OSHASH_CHUNK_BYTES as u64))
        .map_err(|e| e.to_string())?;
    file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    let tail_sum = sum_chunk(&buf);

    let hash = file_size.wrapping_add(head_sum).wrapping_add(tail_sum);
    Ok(format!("{hash:016x}"))
}

#[cfg(test)]
fn compute_oshash_in_roots(path: &Path, allowed_roots: &[PathBuf]) -> Result<String, String> {
    let canonical = ensure_in_allowed_roots(path, allowed_roots)?;
    compute_oshash_from_path(&canonical)
}

#[derive(serde::Serialize)]
struct OsHashResult {
    hash: String,
    /// OpenSubtitles matches on hash *and* size; the size is free here (the hash is built from it).
    size: u64,
}

#[tauri::command]
async fn compute_oshash(path: String) -> Result<OsHashResult, String> {
    let path = PathBuf::from(&path);
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = ensure_in_library_roots(&path)?;
        let hash = compute_oshash_from_path(&canonical)?;
        let size = std::fs::metadata(&canonical).map_err(|e| e.to_string())?.len();
        Ok(OsHashResult { hash, size })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn is_text_sub_codec(codec: &str) -> bool {
    matches!(
        codec.trim().to_ascii_lowercase().as_str(),
        "subrip" | "srt" | "ass" | "ssa" | "webvtt" | "mov_text" | "text"
    )
}

fn audio_downmix_filter(channels: Option<u64>) -> Option<&'static str> {
    if channels.unwrap_or(2) > 2 {
        Some("pan=stereo|FL=0.5*FL+0.707*FC+0.35*BL+0.35*SL+0.35*LFE|FR=0.5*FR+0.707*FC+0.35*BR+0.35*SR+0.35*LFE")
    } else {
        None
    }
}

fn is_attached_pic_stream(s: &serde_json::Value) -> bool {
    s.get("disposition")
        .and_then(|d| d.get("attached_pic"))
        .and_then(serde_json::Value::as_u64)
        == Some(1)
}

/// The first H.264 encoder that works on this machine: the GPU's (Intel, NVIDIA, AMD), then
/// Windows Media Foundation, then software. Checked once with a tiny test encode.
fn h264_encoder(ffmpeg: &Path) -> &'static str {
    static PICK: OnceLock<&'static str> = OnceLock::new();
    PICK.get_or_init(|| {
        // Hardware first; Media Foundation before AMF (its key-frame control is the dependable
        // one); then the software encoders, which a given FFmpeg build may or may not include.
        // Every candidate is tried at once, so the first HEVC play waits for one probe, not six.
        const ORDER: [&str; 6] = ["h264_qsv", "h264_nvenc", "h264_mf", "h264_amf", "libx264", "libopenh264"];
        let probes: Vec<_> = ORDER
            .iter()
            .map(|&enc| {
                let ffmpeg = ffmpeg.to_path_buf();
                std::thread::spawn(move || {
                    let pix = if enc.starts_with("lib") { "yuv420p" } else { "nv12" };
                    background_command(&ffmpeg)
                        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-f", "lavfi", "-i", "color=c=black:s=320x240:d=0.2"])
                        .args(["-vf", &format!("format={pix}"), "-c:v", enc, "-f", "null", "-"])
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .status()
                        .is_ok_and(|st| st.success())
                })
            })
            .collect();
        let ok: Vec<bool> = probes.into_iter().map(|h| h.join().unwrap_or(false)).collect();
        ORDER
            .iter()
            .zip(ok)
            .find_map(|(&enc, ok)| ok.then_some(enc))
            // Nothing passed the probe: the build's own default H.264 encoder is the last resort.
            .unwrap_or("libx264")
    })
}

/// Color metadata for an HDR (PQ or HLG) video stream.
#[derive(Debug, Clone, PartialEq, Eq)]
struct HdrInfo {
    width: u64,
    transfer: String,
    primaries: Option<String>,
    space: Option<String>,
}

impl HdrInfo {
    /// OpenCL `tonemap_opencl` aborts unless input colorspace is `bt2020nc` or `bt709` (or unknown,
    /// which we label `bt2020nc`). `bt2020c` and other spaces must go through CPU `zscale`.
    fn supports_opencl(&self) -> bool {
        matches!(self.space.as_deref(), None | Some("" | "unknown" | "bt2020nc" | "bt709"))
    }

    fn safe_primaries(&self) -> &str {
        match self.primaries.as_deref() {
            Some(p) if !p.is_empty() && p != "unknown" => p,
            _ => "bt2020",
        }
    }

    fn safe_space(&self) -> &str {
        match self.space.as_deref() {
            Some("bt709") => "bt709",
            Some(s) if !s.is_empty() && s != "unknown" && s != "bt2020c" => s,
            _ => "bt2020nc",
        }
    }
}

/// Color metadata when the primary video stream is HDR (PQ or HLG), or `None` for ordinary video.
fn hdr_info(probe: &serde_json::Value) -> Option<HdrInfo> {
    let video = probe.get("streams")?.as_array()?.iter().find(|s| {
        s.get("codec_type").and_then(serde_json::Value::as_str) == Some("video") && !is_attached_pic_stream(s)
    })?;
    let transfer = video.get("color_transfer").and_then(serde_json::Value::as_str)?;
    if !matches!(transfer, "smpte2084" | "arib-std-b67") {
        return None;
    }
    let width = video.get("width").and_then(serde_json::Value::as_u64).unwrap_or(3840);
    let primaries = video.get("color_primaries").and_then(serde_json::Value::as_str).map(str::to_string);
    let space = video.get("color_space").and_then(serde_json::Value::as_str).map(str::to_string);
    Some(HdrInfo { width, transfer: transfer.to_string(), primaries, space })
}

const OPENCL_DEVICE_ARGS: [&str; 4] = ["-init_hw_device", "opencl=ocl", "-filter_hw_device", "ocl"];
const OPENCL_TONEMAP: &str =
    "format=p010le,hwupload,tonemap_opencl=tonemap=hable:desat=0:t=bt709:m=bt709:p=bt709:r=tv:format=nv12,hwdownload,format=nv12";

/// The graphics card can tone-map (OpenCL). Checked once, on the first HDR conversion.
fn opencl_tonemap_works(ffmpeg: &Path) -> bool {
    static WORKS: OnceLock<bool> = OnceLock::new();
    *WORKS.get_or_init(|| {
        background_command(ffmpeg)
            .args(["-hide_banner", "-loglevel", "error", "-nostdin"])
            .args(OPENCL_DEVICE_ARGS)
            .args(["-f", "lavfi", "-i", "color=c=gray:s=320x240:d=0.1"])
            .args(["-vf", &format!("format=p010le,setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,{OPENCL_TONEMAP}")])
            .args(["-f", "null", "-"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|st| st.success())
    })
}

/// Filter that turns an HDR picture into ordinary (BT.709) video. Without it, converted HDR looked
/// grey and washed out. Conversion has to outrun playback, so the picture is brought down first: a
/// 4K tone-map runs slower than real time even on a good PC. Always rounds to even dimensions and
/// fills missing color tags so neither OpenCL `tonemap_opencl` nor CPU `zscale` aborts on odd sizes
/// or sparse MKV headers.
fn hdr_to_sdr_filter(hdr: &HdrInfo, gpu: bool) -> String {
    let max = if gpu { 1920 } else { 1280 };
    let scale = if hdr.width > max {
        format!("scale={max}:-2:flags=fast_bilinear,")
    } else {
        "scale=trunc(iw/2)*2:trunc(ih/2)*2:flags=fast_bilinear,".to_string()
    };
    let setparams = format!(
        "setparams=color_primaries={}:color_trc={}:colorspace={},",
        hdr.safe_primaries(),
        hdr.transfer,
        hdr.safe_space()
    );
    if gpu {
        format!("{setparams}{scale}{OPENCL_TONEMAP}")
    } else {
        format!(
            "{setparams}{scale}zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv"
        )
    }
}

/// FFmpeg arguments that go before the input when converting an HDR picture.
fn hdr_device_args(ffmpeg: &Path, transcode: bool, hdr: Option<&HdrInfo>) -> &'static [&'static str] {
    if transcode && hdr.is_some_and(HdrInfo::supports_opencl) && opencl_tonemap_works(ffmpeg) {
        &OPENCL_DEVICE_ARGS
    } else {
        &[]
    }
}

/// FFmpeg arguments that convert the picture to 8-bit H.264 with a key frame every 4 s (one per
/// HLS segment). 10-bit sources are brought down to 8-bit, which every decoder handles, and HDR
/// is tone-mapped. Goes with `hdr_device_args` before the input.
fn h264_encode_args(ffmpeg: &Path, hdr: Option<&HdrInfo>) -> Vec<String> {
    let enc = h264_encoder(ffmpeg);
    let pix = if enc.starts_with("lib") { "yuv420p" } else { "nv12" };
    let filter = match hdr {
        // The labels are set again at the end: with some encoders the source's HDR ones survived the
        // conversion, and a player then dims a picture that is already ordinary.
        Some(info) => format!(
            "{},format={pix},setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709",
            hdr_to_sdr_filter(info, info.supports_opencl() && opencl_tonemap_works(ffmpeg))
        ),
        None => format!("format={pix}"),
    };
    let mut args: Vec<String> = vec!["-vf".into(), filter, "-c:v".into(), enc.into()];
    args.extend(
        ["-b:v", "8M", "-maxrate", "12M", "-bufsize", "16M", "-force_key_frames", "expr:gte(t,n_forced*4)"]
            .iter()
            .map(|s| s.to_string()),
    );
    // Without these, Quick Sync and NVENC ignore the forced key frames (one 24 s segment).
    // AMF and the software encoders get a bounded GOP as well, so a segment can always be cut
    // near 4 s even where forced key frames are only a hint.
    let extra: &[&str] = match enc {
        "h264_qsv" => &["-forced_idr", "1"],
        "h264_nvenc" => &["-forced-idr", "1"],
        "h264_mf" => &["-hw_encoding", "1"],
        "h264_amf" => &["-g", "96", "-header_insertion_mode", "idr"],
        "libx264" => &["-preset", "veryfast", "-g", "96"],
        "libopenh264" => &["-g", "96"],
        _ => &[],
    };
    args.extend(extra.iter().map(|s| s.to_string()));
    args
}

fn primary_video_codec(probe: &serde_json::Value) -> Option<String> {
    let streams = probe
        .get("streams")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten();
    streams
        .filter(|s| {
            s.get("codec_type").and_then(serde_json::Value::as_str) == Some("video")
                && !is_attached_pic_stream(s)
        })
        .filter_map(|s| s.get("codec_name").and_then(serde_json::Value::as_str))
        .map(|s| s.trim().to_ascii_lowercase())
        .next()
}

fn media_needs_audio_conversion(path: &Path, probe: &serde_json::Value) -> bool {
    let extension = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let streams = probe
        .get("streams")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    // Ignore embedded cover-art streams (`attached_pic == 1`, e.g. mjpeg/png in MKVs).
    let video_codecs: Vec<String> = streams
        .iter()
        .filter(|s| {
            s.get("codec_type").and_then(serde_json::Value::as_str) == Some("video")
                && !is_attached_pic_stream(s)
        })
        .filter_map(|s| s.get("codec_name").and_then(serde_json::Value::as_str))
        .map(|s| s.trim().to_ascii_lowercase())
        .collect();
    let audio_codecs: Vec<String> = streams
        .iter()
        .filter(|s| s.get("codec_type").and_then(serde_json::Value::as_str) == Some("audio"))
        .filter_map(|s| s.get("codec_name").and_then(serde_json::Value::as_str))
        .map(|s| s.trim().to_ascii_lowercase())
        .collect();
    // Chromium/WebView2 natively decodes & downmixes multichannel AAC/Opus/FLAC/MP3; only audio
    // codecs WebView2 cannot decode (AC3, EAC3, DTS, TrueHD, PCM, WMA, etc.) require conversion.
    match extension.as_str() {
        "mp4" | "m4v" | "mov" => {
            audio_codecs
                .iter()
                .any(|c| !["aac", "mp3", "opus", "flac"].contains(&c.as_str()))
        }
        "mkv" => {
            video_codecs.is_empty()
                || video_codecs
                    .iter()
                    .any(|c| !["h264", "avc1", "hevc", "h265", "vp8", "vp9", "av1"].contains(&c.as_str()))
                || audio_codecs
                    .iter()
                    .any(|c| !["aac", "mp3", "opus", "vorbis", "flac"].contains(&c.as_str()))
        }
        "webm" => audio_codecs.iter().any(|c| !["opus", "vorbis"].contains(&c.as_str())),
        _ => true,
    }
}

#[cfg(test)]
mod hdr_tests {
    use super::*;

    #[test]
    fn only_pq_and_hlg_count_as_hdr() {
        let asked = PROBE_ENTRIES.split(':').find_map(|p| p.strip_prefix("stream=")).unwrap();
        for field in ["codec_type", "width", "color_transfer", "color_primaries", "color_space"] {
            assert!(asked.split(',').any(|f| f == field), "ffprobe isn't asked for {field}");
        }
        let probe = |transfer: &str| {
            serde_json::json!({"streams": [
                {"codec_type": "video", "width": 600, "color_transfer": "smpte2084", "disposition": {"attached_pic": 1}},
                {"codec_type": "video", "width": 3840, "color_transfer": transfer},
            ]})
        };
        assert_eq!(hdr_info(&probe("smpte2084")).map(|h| h.width), Some(3840));
        assert_eq!(hdr_info(&probe("arib-std-b67")).map(|h| h.width), Some(3840));
        assert_eq!(hdr_info(&probe("bt709")), None);
        assert_eq!(hdr_info(&serde_json::json!({"streams": [{"codec_type": "video", "width": 1920}]})), None);
    }

    #[test]
    fn hdr_is_scaled_down_and_fills_color_tags_safely() {
        let info = |width: u64, primaries: Option<&str>, space: Option<&str>| HdrInfo {
            width,
            transfer: "smpte2084".into(),
            primaries: primaries.map(str::to_string),
            space: space.map(str::to_string),
        };
        let uhd_gpu = hdr_to_sdr_filter(&info(3840, None, None), true);
        assert!(uhd_gpu.contains("scale=1920:-2"));
        assert!(uhd_gpu.starts_with("setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,"));
        let hd_gpu = hdr_to_sdr_filter(&info(1920, None, None), true);
        assert!(hd_gpu.contains("scale=trunc(iw/2)*2:trunc(ih/2)*2"));
        let fhd_cpu = hdr_to_sdr_filter(&info(1920, Some("bt2020"), Some("bt2020nc")), false);
        assert!(fhd_cpu.contains("scale=1280:-2"));
        assert!(fhd_cpu.contains("zscale"));
        let hd_cpu = hdr_to_sdr_filter(&info(1280, None, Some("bt2020c")), false);
        assert!(hd_cpu.starts_with("setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,"));
        assert!(hd_cpu.contains("scale=trunc(iw/2)*2:trunc(ih/2)*2"));
        assert!(!info(1920, None, Some("bt2020c")).supports_opencl());
        assert!(info(1920, None, None).supports_opencl());

        // The converted picture is labelled as what it is, after every other filter.
        let args = h264_encode_args(Path::new("no-such-ffmpeg"), Some(&info(1920, None, Some("bt2020c"))));
        assert!(args[1].ends_with("setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709"));
        assert!(!h264_encode_args(Path::new("no-such-ffmpeg"), None)[1].contains("setparams"));
    }
}

/// FNV-1a over a list of parts. Cache file names must stay the same across Rust releases:
/// `DefaultHasher` makes no such promise, and a toolchain update would orphan every cached file.
pub(crate) fn stable_hash(parts: &[&[u8]]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for part in parts {
        for b in part.iter().chain(std::iter::once(&0xffu8)) {
            h ^= u64::from(*b);
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }
    h
}

/// Audio codecs that can be stream-copied directly into MP4/fMP4 without re-encoding.
fn mp4_audio_compatible(probe: &serde_json::Value) -> bool {
    let codecs: Vec<&str> = probe
        .get("streams")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter(|s| s.get("codec_type").and_then(serde_json::Value::as_str) == Some("audio"))
        .filter_map(|s| s.get("codec_name").and_then(serde_json::Value::as_str))
        .collect();
    !codecs.is_empty() && codecs.iter().all(|c| ["aac", "mp3", "opus", "flac"].contains(c))
}

pub(crate) fn dir_size_bytes(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    entries
        .flatten()
        .filter_map(|e| e.metadata().ok())
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .fold(0u64, u64::saturating_add)
}

fn hls_playlist_complete(text: &str) -> bool {
    text.contains("#EXT-X-ENDLIST")
}

fn hls_playlist_duration(text: &str) -> f64 {
    let mut total = 0.0_f64;
    for line in text.lines() {
        if let Some(rest) = line.trim().strip_prefix("#EXTINF:") {
            let num = rest.split(',').next().unwrap_or("").trim();
            if let Ok(sec) = num.parse::<f64>() {
                if sec.is_finite() && sec > 0.0 {
                    total += sec;
                }
            }
        }
    }
    total
}

fn hls_playlist_segment_count(text: &str) -> usize {
    text.lines()
        .filter(|l| {
            let t = l.trim();
            !t.is_empty() && !t.starts_with('#')
        })
        .count()
}

/// Remove conversions that never finished (the app was closed mid-way).
fn sweep_partials(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let path = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if path.is_file() && name.contains(".partial.") {
            let _ = std::fs::remove_file(&path);
        } else if path.is_dir() && name.starts_with("hls-") {
            let is_session = name.starts_with("hls-sess-");
            let playlist = path.join("playlist.m3u8");
            let complete = !is_session
                && std::fs::read_to_string(&playlist)
                    .map(|t| hls_playlist_complete(&t))
                    .unwrap_or(false);
            if !complete {
                let _ = std::fs::remove_dir_all(&path);
            }
        }
    }
}

/// Remember that a converted copy (a file or a folder) is being watched now: its modified time says
/// when it was last used, which is what pruning goes by.
fn mark_cache_used(path: &Path) {
    let mut opts = std::fs::OpenOptions::new();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_WRITE_ATTRIBUTES};
        // Only the right to change the time, and the flag Windows wants for opening a folder.
        opts.access_mode(FILE_WRITE_ATTRIBUTES.0).custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0);
    }
    #[cfg(not(windows))]
    opts.read(true);
    // Failing (it doesn't exist yet, say) only means it counts as used when it was made.
    let _ = opts.open(path).and_then(|f| f.set_modified(std::time::SystemTime::now()));
}

/// Remove finished conversions in `local-media` that weren't used for `LOCAL_MEDIA_CACHE_MAX_AGE`,
/// then the least recently used ones while the total size exceeds `max_bytes`.
fn prune_local_media_cache(cache_dir: &Path, max_bytes: u64, preserve: &[PathBuf]) {
    let Ok(entries) = std::fs::read_dir(cache_dir) else { return };
    let mut items: Vec<(PathBuf, bool, u64, std::time::SystemTime)> = Vec::new();
    let mut total: u64 = 0;
    for ent in entries.flatten() {
        let path = ent.path();
        let name = ent.file_name().to_string_lossy().into_owned();
        let Ok(meta) = ent.metadata() else { continue };
        let (is_dir, len) = if path.is_file() {
            if name.contains(".partial.") || !name.to_ascii_lowercase().ends_with(".mp4") {
                continue;
            }
            (false, meta.len())
        } else if path.is_dir() && name.starts_with("hls-") {
            (true, dir_size_bytes(&path))
        } else {
            continue;
        };
        total = total.saturating_add(len);
        if preserve.contains(&path) {
            continue;
        }
        let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
        items.push((path, is_dir, len, modified));
    }
    items.sort_by_key(|(_, _, _, modified)| *modified);
    for (path, is_dir, len, modified) in items {
        // A time in the future (the clock was changed) isn't old.
        let expired = modified.elapsed().is_ok_and(|age| age > LOCAL_MEDIA_CACHE_MAX_AGE);
        if total <= max_bytes && !expired {
            break;
        }
        if is_dir {
            // A partial failure (a segment still open) frees only what was actually removed.
            if std::fs::remove_dir_all(&path).is_ok() {
                total = total.saturating_sub(len);
            } else {
                total = total.saturating_sub(len.saturating_sub(dir_size_bytes(&path)));
            }
        } else if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(len);
        }
    }
}

#[cfg(test)]
fn compatible_subtitle_indices(probe: &serde_json::Value) -> Vec<u64> {
    probe
        .get("streams")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter(|s| s.get("codec_type").and_then(serde_json::Value::as_str) == Some("subtitle"))
        .filter(|s| {
            s.get("codec_name")
                .and_then(serde_json::Value::as_str)
                .map(is_text_sub_codec)
                .unwrap_or(false)
        })
        .filter_map(|s| s.get("index").and_then(serde_json::Value::as_u64))
        .collect()
}

#[cfg(test)]
mod local_media_tests {
    use super::*;

    fn probe(streams: &[(&str, &str)]) -> serde_json::Value {
        serde_json::json!({
            "streams": streams.iter().enumerate().map(|(index, (kind, codec))| {
                serde_json::json!({"index": index, "codec_type": kind, "codec_name": codec})
            }).collect::<Vec<_>>()
        })
    }

    #[test]
    fn converts_audio_codecs_not_supported_by_the_webview_container() {
        assert!(media_needs_audio_conversion(
            Path::new("Film.mp4"),
            &probe(&[("video", "h264"), ("audio", "ac3")]),
        ));
        assert!(media_needs_audio_conversion(
            Path::new("Film.mkv"),
            &probe(&[("video", "h264"), ("audio", "eac3")]),
        ));
        assert!(media_needs_audio_conversion(
            Path::new("Film.mkv"),
            &probe(&[("video", "h264"), ("audio", "dts")]),
        ));
        assert!(media_needs_audio_conversion(
            Path::new("Film.mkv"),
            &probe(&[("video", "mpeg4"), ("audio", "aac")]),
        ));
    }

    #[test]
    fn leaves_supported_mp4_mkv_and_webm_media_alone_including_cover_art_and_surround_aac() {
        assert!(!media_needs_audio_conversion(
            Path::new("Film.mp4"),
            &probe(&[("video", "h264"), ("audio", "aac")]),
        ));
        assert!(!media_needs_audio_conversion(
            Path::new("Film.mkv"),
            &probe(&[("video", "h264"), ("audio", "aac")]),
        ));
        assert!(!media_needs_audio_conversion(
            Path::new("Film.mkv"),
            &probe(&[("video", "hevc"), ("audio", "aac")]),
        ));
        assert!(!media_needs_audio_conversion(
            Path::new("Film.mkv"),
            &probe(&[("video", "vp9"), ("audio", "opus")]),
        ));
        assert!(!media_needs_audio_conversion(
            Path::new("Clip.webm"),
            &probe(&[("video", "vp9"), ("audio", "opus")]),
        ));
        // MKVs with embedded JPEG cover art (`attached_pic: 1`) must NOT trigger remux.
        let mkv_with_cover = serde_json::json!({
            "streams": [
                { "index": 0, "codec_type": "video", "codec_name": "h264" },
                { "index": 1, "codec_type": "audio", "codec_name": "aac", "channels": 2 },
                { "index": 2, "codec_type": "video", "codec_name": "mjpeg", "disposition": { "attached_pic": 1 } }
            ]
        });
        assert!(!media_needs_audio_conversion(Path::new("Show.mkv"), &mkv_with_cover));
        // Multichannel AAC/Opus plays natively in Chromium/WebView2 without watch-time conversion.
        let surround_aac = serde_json::json!({
            "streams": [
                { "index": 0, "codec_type": "video", "codec_name": "h264" },
                { "index": 1, "codec_type": "audio", "codec_name": "aac", "channels": 6 }
            ]
        });
        assert!(mp4_audio_compatible(&surround_aac));
        assert!(!media_needs_audio_conversion(Path::new("Film.mp4"), &surround_aac));
        assert!(!media_needs_audio_conversion(Path::new("Film.mkv"), &surround_aac));
        assert!(audio_downmix_filter(Some(6)).is_some_and(|f| f.contains("pan=stereo")));
        assert!(audio_downmix_filter(Some(2)).is_none());
    }

    #[test]
    fn hls_playlist_helpers_sum_durations_and_detect_endlist() {
        let partial = "#EXTM3U\n#EXT-X-VERSION:7\n#EXTINF:4.004,\nseg_00000.m4s\n#EXTINF:3.996,\nseg_00001.m4s\n";
        assert!(!hls_playlist_complete(partial));
        assert_eq!(hls_playlist_segment_count(partial), 2);
        assert!((hls_playlist_duration(partial) - 8.0).abs() < 0.01);
        let done = format!("{partial}#EXT-X-ENDLIST\n");
        assert!(hls_playlist_complete(&done));
    }

    #[test]
    fn keeps_text_subtitle_streams_and_skips_bitmap_subtitles() {
        let streams = serde_json::json!({
            "streams": [
                {"index": 2, "codec_type": "subtitle", "codec_name": "subrip"},
                {"index": 3, "codec_type": "subtitle", "codec_name": "hdmv_pgs_subtitle"},
                {"index": 4, "codec_type": "subtitle", "codec_name": "ass"}
            ]
        });
        assert_eq!(compatible_subtitle_indices(&streams), vec![2, 4]);
    }

    #[test]
    fn lists_audio_tracks_and_picks_the_chosen_codec() {
        let audio_only = serde_json::json!({ "streams": [
            { "index": 1, "codec_name": "eac3", "channels": 6, "tags": { "language": "jpn", "title": "Japanese 5.1" }, "disposition": { "default": 1 } },
            { "index": 2, "codec_name": "aac", "channels": 2, "tags": { "language": "eng" }, "disposition": { "default": 0 } },
            { "index": 3, "codec_name": "aac", "tags": { "language": "und" } }
        ]});
        let tracks = parse_local_audio_tracks(&audio_only);
        assert_eq!(tracks.len(), 3);
        assert_eq!(tracks[0].index, 0);
        assert!(tracks[0].is_default);
        assert_eq!(tracks[0].channels, Some(6));
        assert_eq!(tracks[1].language.as_deref(), Some("eng"));
        assert_eq!(tracks[2].language, None); // "und" means unknown

        let full = serde_json::json!({ "streams": [
            { "index": 0, "codec_type": "video", "codec_name": "h264" },
            { "index": 1, "codec_type": "audio", "codec_name": "eac3" },
            { "index": 2, "codec_type": "subtitle", "codec_name": "ass" },
            { "index": 3, "codec_type": "audio", "codec_name": "aac" }
        ]});
        assert_eq!(audio_stream_count(&full), 2);
        assert_eq!(nth_audio_codec(&full, 0).as_deref(), Some("eac3"));
        assert_eq!(nth_audio_codec(&full, 1).as_deref(), Some("aac"));
        assert_eq!(nth_audio_codec(&full, 2), None);
    }

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!("abixcine-test-{label}-{}-{n}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn classifies_text_and_bitmap_subtitle_codecs() {
        for codec in ["subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text", "ASS", "WebVTT"] {
            assert!(is_text_sub_codec(codec), "expected text codec for {codec}");
        }
        for codec in ["hdmv_pgs_subtitle", "dvd_subtitle", "dvb_subtitle", "xsub", ""] {
            assert!(!is_text_sub_codec(codec), "expected non-text codec for {codec}");
        }
        assert_eq!(extracted_sub_format_and_codec("ass"), ("ass", "ass"));
        assert_eq!(extracted_sub_format_and_codec("SSA"), ("ass", "ass"));
        assert_eq!(extracted_sub_format_and_codec("subrip"), ("vtt", "webvtt"));
        assert_eq!(extracted_sub_format_and_codec("mov_text"), ("vtt", "webvtt"));
    }

    #[test]
    fn parses_ffprobe_chapters_in_order_and_drops_bad_ones() {
        let probe = serde_json::json!({
            "chapters": [
                { "start_time": "90.5", "end_time": "180.0", "tags": { "title": " Opening " } },
                { "start_time": "0.000000", "end_time": "90.500000", "tags": { "title": "Prologue" } },
                { "start_time": "180.0", "end_time": "180.0", "tags": { "title": "Empty" } },
                { "start_time": "nope", "end_time": "200.0" },
                { "start_time": "180.0", "end_time": "1400.0", "tags": { "title": "" } }
            ]
        });
        let got = super::parse_local_chapters(&probe);
        assert_eq!(
            got,
            vec![
                super::LocalChapter { start_sec: 0.0, end_sec: 90.5, title: Some("Prologue".into()) },
                super::LocalChapter { start_sec: 90.5, end_sec: 180.0, title: Some("Opening".into()) },
                super::LocalChapter { start_sec: 180.0, end_sec: 1400.0, title: None },
            ]
        );
        assert!(super::parse_local_chapters(&serde_json::json!({ "format": {} })).is_empty());
    }

    #[test]
    fn parses_ffprobe_subtitles_metadata_and_flags() {
        let payload = serde_json::json!({
            "streams": [
                {
                    "index": 2,
                    "codec_type": "subtitle",
                    "codec_name": "ass",
                    "tags": { "LANGUAGE": "jpn", "Title": "Dialogue" },
                    "disposition": { "default": 1, "forced": 0, "hearing_impaired": 0 }
                },
                {
                    "index": 3,
                    "codec_type": "subtitle",
                    "codec_name": "subrip",
                    "tags": { "language": "eng", "title": "English (SDH)" },
                    "disposition": { "default": 0, "forced": 1, "hearing_impaired": 1 }
                },
                {
                    "index": 4,
                    "codec_type": "subtitle",
                    "codec_name": "hdmv_pgs_subtitle",
                    "tags": { "language": "eng" }
                }
            ]
        });
        let parsed = parse_ffprobe_subtitles(&payload);
        assert_eq!(parsed.len(), 3);
        assert_eq!(
            parsed[0],
            EmbeddedSubtitle {
                index: 2,
                codec: "ass".into(),
                lang: Some("jpn".into()),
                title: Some("Dialogue".into()),
                is_default: true,
                is_forced: false,
                is_hearing_impaired: false,
                is_text: true,
            }
        );
        assert!(parsed[1].is_forced && parsed[1].is_hearing_impaired && parsed[1].is_text);
        assert!(!parsed[2].is_text);
    }

    #[test]
    fn matches_sidecar_subtitles_including_ass_ssa_and_subs_subfolders() {
        let root = TempDirGuard::new("sidecars");
        let movie_dir = root.0.join("Movie (2010)");
        let movie_subs = movie_dir.join("Subs");
        std::fs::create_dir_all(&movie_subs).unwrap();
        std::fs::write(movie_dir.join("Movie (2010).mkv"), b"vid").unwrap();
        std::fs::write(movie_dir.join("Movie (2010).en.ass"), b"ass").unwrap();
        std::fs::write(movie_subs.join("English.srt"), b"srt").unwrap();

        let show_dir = root.0.join("Show");
        let show_subs = show_dir.join("Subtitles");
        let ep1_nested = show_subs.join("Show - 1");
        std::fs::create_dir_all(&ep1_nested).unwrap();
        std::fs::write(show_dir.join("Show - 1.mkv"), b"v1").unwrap();
        std::fs::write(show_dir.join("Show - 10.mkv"), b"v10").unwrap();
        std::fs::write(show_dir.join("Show - 1.forced.srt"), b"f1").unwrap();
        std::fs::write(show_subs.join("Show - 1.ja.ssa"), b"s1").unwrap();
        std::fs::write(show_subs.join("Show - 10.en.ass"), b"s10").unwrap();
        std::fs::write(ep1_nested.join("2_English.vtt"), b"vtt1").unwrap();

        // Anime Sub/ folder holding actual videos must NOT be treated as sidecar subfolder for parent video
        let anime_dir = root.0.join("Anime");
        let anime_sub_dir = anime_dir.join("Sub");
        std::fs::create_dir_all(&anime_sub_dir).unwrap();
        std::fs::write(anime_dir.join("Trailer.mp4"), b"trailer").unwrap();
        std::fs::write(anime_sub_dir.join("Ep01.mkv"), b"ep1").unwrap();
        std::fs::write(anime_sub_dir.join("Ep01.ass"), b"ep1sub").unwrap();

        let mut out = Vec::new();
        let mut seen = HashSet::new();
        walk(&root.0, &mut out, &mut seen, 0);

        let movie = out.iter().find(|f| f.name == "Movie (2010)").unwrap();
        assert_eq!(movie.subs.len(), 2);
        assert!(movie.subs.iter().any(|s| s.ends_with("Movie (2010).en.ass")));
        assert!(movie.subs.iter().any(|s| s.ends_with("English.srt")));

        let ep1 = out.iter().find(|f| f.name == "Show - 1").unwrap();
        assert_eq!(ep1.subs.len(), 3);
        assert!(ep1.subs.iter().any(|s| s.ends_with("Show - 1.forced.srt")));
        assert!(ep1.subs.iter().any(|s| s.ends_with("Show - 1.ja.ssa")));
        assert!(ep1.subs.iter().any(|s| s.ends_with("2_English.vtt")));
        assert!(!ep1.subs.iter().any(|s| s.contains("Show - 10")));

        let ep10 = out.iter().find(|f| f.name == "Show - 10").unwrap();
        assert_eq!(ep10.subs.len(), 1);
        assert!(ep10.subs[0].ends_with("Show - 10.en.ass"));

        let trailer = out.iter().find(|f| f.name == "Trailer").unwrap();
        assert!(trailer.subs.is_empty());

        let anime_ep1 = out.iter().find(|f| f.name == "Ep01").unwrap();
        assert_eq!(anime_ep1.subs.len(), 1);
        assert!(anime_ep1.subs[0].ends_with("Ep01.ass"));
    }

    #[test]
    fn validates_sidecar_filenames_and_library_root_confinement() {
        for bad in [
            "",
            "   ",
            "../evil.srt",
            "..\\evil.srt",
            "sub/file.srt",
            "sub\\file.vtt",
            "..",
            ".",
            "movie..srt",
            "movie.srt\0.txt",
            "movie.exe",
            "movie.txt",
            "C:movie.srt",
            "CON.srt",
            "movie.srt.",
        ] {
            assert!(validate_sidecar_filename(bad).is_err(), "expected error for {bad:?}");
        }
        for good in ["Movie.en.srt", "Movie.forced.vtt", "Anime.ja.ASS", "Show.ssa"] {
            assert!(validate_sidecar_filename(good).is_ok(), "expected ok for {good:?}");
        }

        let root = TempDirGuard::new("save-sidecar-root");
        let outside = TempDirGuard::new("save-sidecar-outside");
        let canonical_root = std::fs::canonicalize(&root.0).unwrap();
        let video = root.0.join("Film.mkv");
        let outside_video = outside.0.join("Outside.mkv");
        std::fs::write(&video, b"mkv").unwrap();
        std::fs::write(&outside_video, b"mkv").unwrap();

        let saved = save_sidecar_subtitle_in_roots(
            &video,
            "Film.en.ass",
            "[Script Info]\n",
            std::slice::from_ref(&canonical_root),
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&saved).unwrap(), "[Script Info]\n");

        // Outside LIBRARY_ROOTS rejected
        assert!(save_sidecar_subtitle_in_roots(
            &outside_video,
            "Outside.en.srt",
            "1\n",
            std::slice::from_ref(&canonical_root),
        )
        .is_err());

        // Stripped Windows root (matching register_downloads_root) is accepted alongside canonical paths
        let stripped_root = strip_verbatim_prefix(canonical_root.clone());
        let saved2 = save_sidecar_subtitle_in_roots(
            &video,
            "Film.fr.srt",
            "1\n",
            &[stripped_root],
        )
        .unwrap();
        assert!(saved2.ends_with("Film.fr.srt"));

        // Oversized > 10 MiB rejected
        let too_big = "a".repeat(MAX_SAVED_SUB_BYTES + 1);
        assert!(save_sidecar_subtitle_in_roots(&video, "Film.en.srt", &too_big, &[canonical_root]).is_err());
    }

    #[test]
    fn prunes_oldest_local_media_cache_files_when_over_budget() {
        let dir = TempDirGuard::new("local-media-prune");
        let f1 = dir.0.join("old.mp4");
        let f2 = dir.0.join("mid.mp4");
        let f3 = dir.0.join("new.mp4");
        std::fs::write(&f1, vec![1u8; 60]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));
        std::fs::write(&f2, vec![2u8; 60]).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(25));
        std::fs::write(&f3, vec![3u8; 60]).unwrap();

        prune_local_media_cache(&dir.0, 120, std::slice::from_ref(&f1));
        assert!(f1.is_file(), "preserved file should not be evicted");
        assert!(!f2.is_file(), "oldest non-preserved file should be evicted");
        assert!(f3.is_file(), "newest file should remain under budget");
    }

    #[test]
    fn prunes_converted_copies_nobody_watched_for_a_month() {
        let dir = TempDirGuard::new("local-media-age");
        let entry = |name: &str, days: u64| {
            let path = dir.0.join(name);
            if name.starts_with("hls-") {
                std::fs::create_dir_all(&path).unwrap();
                std::fs::write(path.join("seg_00000.ts"), b"x").unwrap();
            } else {
                std::fs::write(&path, b"x").unwrap();
            }
            let then = std::time::SystemTime::now() - std::time::Duration::from_secs(days * 24 * 3600);
            let mut opts = std::fs::OpenOptions::new();
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                opts.access_mode(0x100).custom_flags(0x0200_0000);
            }
            #[cfg(not(windows))]
            opts.read(true);
            opts.open(&path).unwrap().set_modified(then).unwrap();
            path
        };
        let (old, old_dir) = (entry("old.mp4", 31), entry("hls-old", 31));
        let recent = entry("recent.mp4", 29);
        let playing = entry("playing.mp4", 90);
        // Made long ago, but watched just now.
        let (rewatched, rewatched_dir) = (entry("rewatched.mp4", 90), entry("hls-rewatched", 90));
        mark_cache_used(&rewatched);
        mark_cache_used(&rewatched_dir);
        mark_cache_used(&dir.0.join("not-made-yet.mp4"));

        prune_local_media_cache(&dir.0, u64::MAX, std::slice::from_ref(&playing));
        assert!(!old.exists() && !old_dir.exists(), "unwatched for over 30 days");
        assert!(recent.exists() && playing.exists());
        assert!(rewatched.exists() && rewatched_dir.exists());
        assert!(!dir.0.join("not-made-yet.mp4").exists());
    }

    #[test]
    fn resolves_media_tools_from_bundle_then_path() {
        let root = TempDirGuard::new("tool-res");
        let bundle = root.0.join("bundle");
        let path_dir = root.0.join("path");
        std::fs::create_dir_all(&bundle).unwrap();
        std::fs::create_dir_all(&path_dir).unwrap();
        let bin = platform_tool_name("ffprobe");
        let path_tool = path_dir.join(&bin);
        std::fs::write(&path_tool, b"path").unwrap();

        let resolved_from_path =
            resolve_tool_in_dirs_and_path(&bin, std::slice::from_ref(&bundle), Some(path_dir.as_os_str()));
        assert_eq!(resolved_from_path.as_deref(), Some(path_tool.as_path()));

        let bundled_tool = bundle.join(&bin);
        std::fs::write(&bundled_tool, b"bundle").unwrap();
        let resolved_from_bundle =
            resolve_tool_in_dirs_and_path(&bin, &[bundle], Some(path_dir.as_os_str()));
        assert_eq!(resolved_from_bundle.as_deref(), Some(bundled_tool.as_path()));
    }

    // One test for all of the pre-warm slot rules: they share process-wide slots.
    #[test]
    fn prewarm_slot_handover_stop_and_cache_protection() {
        let root = TempDirGuard::new("prewarm-slot");
        let a = root.0.join("hls-aaaa");
        let b = root.0.join("hls-bbbb");
        let entry = |dir: &PathBuf, done: bool| LocalPrewarm {
            dir: dir.clone(),
            pid: 0,
            use_fmp4: true,
            done: Arc::new(AtomicBool::new(done)),
            error: Arc::new(Mutex::new(None)),
        };
        let prep = || *local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner());

        // Adoption: only its own running folder, registered as the prepare in flight in one step.
        *local_prepare_pid_slot().lock().unwrap() = None;
        *local_prewarm_slot() = Some(entry(&a, false));
        assert!(adopt_local_prewarm(&b, Some(7)).is_none(), "another episode's folder");
        assert_eq!(prep(), None);
        let taken = adopt_local_prewarm(&a, Some(7)).expect("its own running pre-warm");
        assert_eq!(taken.dir, a);
        assert_eq!(prep(), Some((7, 0)), "registered before the slot lock is released");
        assert!(local_prewarm_slot().is_none(), "adoption takes it out of the slot");
        *local_prepare_pid_slot().lock().unwrap() = None;

        *local_prewarm_slot() = Some(entry(&a, true));
        assert!(adopt_local_prewarm(&a, Some(8)).is_none(), "already exited");
        assert_eq!(prep(), None);

        // Pruning keeps the live pre-warm's folder and what playback reads.
        *local_prewarm_slot() = Some(entry(&a, false));
        *PLAYBACK_CACHE_PATH.lock().unwrap() = Some(b.clone());
        let kept = protected_cache_paths(vec![]);
        assert!(kept.contains(&a) && kept.contains(&b));
        *PLAYBACK_CACHE_PATH.lock().unwrap() = None;

        // A conversion that fails takes its protection back; one that worked keeps it; and a late
        // failure never clears what a newer prepare claimed, even for the same folder.
        let reads = || PLAYBACK_CACHE_PATH.lock().unwrap().clone();
        drop(PlaybackCacheClaim(Some(set_playback_cache_path(Some(a.clone())))));
        assert_eq!(reads(), None);
        PlaybackCacheClaim(Some(set_playback_cache_path(Some(a.clone())))).keep();
        assert_eq!(reads(), Some(a.clone()));
        let old = PlaybackCacheClaim(Some(set_playback_cache_path(Some(a.clone()))));
        set_playback_cache_path(Some(a.clone()));
        drop(old);
        assert_eq!(reads(), Some(a.clone()));
        set_playback_cache_path(None);

        // Stop waits for the exit, then drops the unfinished folder, and leaves the slot empty.
        std::fs::create_dir_all(&a).unwrap();
        std::fs::write(a.join("playlist.m3u8"), "#EXTM3U\n#EXTINF:4.0,\nseg_00000.m4s\n").unwrap();
        let live = entry(&a, false);
        let exit = Arc::clone(&live.done);
        *local_prewarm_slot() = Some(live);
        let exiting = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(60));
            exit.store(true, Ordering::Release);
        });
        assert!(stop_local_prewarm().is_ok());
        exiting.join().unwrap();
        assert!(local_prewarm_slot().is_none());
        assert!(!a.exists(), "unfinished folder removed once FFmpeg has exited");

        // A finished folder is kept: it's a cache hit for Next.
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(b.join("playlist.m3u8"), "#EXTM3U\n#EXTINF:4.0,\nseg_00000.m4s\n#EXT-X-ENDLIST\n").unwrap();
        *local_prewarm_slot() = Some(entry(&b, true));
        assert!(stop_local_prewarm().is_ok());
        assert!(b.join("playlist.m3u8").is_file());
        assert!(stop_local_prewarm().is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn disk_free_bytes_reads_the_drive_and_rejects_bad_paths() {
        let tmp = std::env::temp_dir();
        assert!(free_bytes_at(&tmp).unwrap() > 0);
        assert!(free_bytes_at(Path::new(r"Q:\no\such\drive")).is_err());
        let root = Path::new(r"D:\Media\AbixCine");
        assert_eq!(downloads_root_for(r"d:/media/abixcine/", Some(root)).unwrap(), root);
        assert_eq!(downloads_root_for(r"D:\Media\AbixCine\Show", Some(root)).unwrap(), root);
        for bad in ["", "relative\\dir", "D:\\Media\\AbixCine2", r"\\evil\share", "D:\\Media\\Abix\0Cine"] {
            assert!(downloads_root_for(bad, Some(root)).is_err(), "{bad:?}");
        }
        assert!(downloads_root_for(r"D:\Media\AbixCine", None).is_err());
    }

    #[test]
    fn prewarm_and_playback_build_the_same_hls_command() {
        let args = |progress: bool, seek: f64| {
            let (cmd, fmp4) = local_hls_command(
                Path::new("ffmpeg"),
                Path::new("."),
                Path::new("ep.mkv"),
                &[],
                seek,
                None,
                false,
                false,
                Some(6),
                Some("hevc"),
                None,
                progress,
            );
            let list: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
            (list, fmp4)
        };
        let (playback, fmp4) = args(true, 0.0);
        let (warm, _) = args(false, 0.0);
        assert!(fmp4);
        assert_eq!(playback.last().map(String::as_str), Some("playlist.m3u8"));
        assert_eq!(warm.last().map(String::as_str), Some("playlist.m3u8"));
        assert!(playback.windows(2).any(|w| w == ["-progress", "pipe:1"]));
        assert!(!warm.iter().any(|a| a == "-progress"));
        let without_progress: Vec<&String> = playback.iter().filter(|a| *a != "-progress" && *a != "pipe:1").collect();
        assert_eq!(without_progress, warm.iter().collect::<Vec<_>>());
        assert!(warm.windows(2).any(|w| w == ["-tag:v", "hvc1"]));
        assert!(warm.windows(2).any(|w| w == ["-c:a", "aac"]));
        assert!(!warm.iter().any(|a| a == "-ss"));
        let (seeked, _) = args(true, 61.5);
        // Just past the key frame it is meant to start at (see `local_hls_command`).
        assert!(seeked.windows(2).any(|w| w == ["-ss", "61.700"]));
    }

    #[test]
    fn invalidates_extracted_subtitle_cache_key_and_enforces_size_cap() {
        let p = Path::new("/media/movie.mkv");
        let k1 = extracted_sub_cache_key(p, 1000, 12345, 2, "ass");
        assert_ne!(k1, extracted_sub_cache_key(p, 1001, 12345, 2, "ass"));
        assert_ne!(k1, extracted_sub_cache_key(p, 1000, 12346, 2, "ass"));
        assert_ne!(k1, extracted_sub_cache_key(p, 1000, 12345, 3, "ass"));
        assert_ne!(k1, extracted_sub_cache_key(p, 1000, 12345, 2, "vtt"));

        let root = TempDirGuard::new("cap-test");
        let ok_file = root.0.join("ok.vtt");
        std::fs::write(&ok_file, "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n").unwrap();
        assert!(read_text_capped(&ok_file, 1024).is_ok());

        let big_file = root.0.join("big.vtt");
        std::fs::write(&big_file, vec![b'a'; 200]).unwrap();
        assert!(read_text_capped(&big_file, 100).is_err());
    }

    #[test]
    fn computes_standard_opensubtitles_64bit_hash_and_enforces_library_roots() {
        let root = TempDirGuard::new("oshash-root");
        let outside = TempDirGuard::new("oshash-outside");
        let canonical_root = std::fs::canonicalize(&root.0).unwrap();

        // Reject files smaller than 64 KiB
        let tiny = root.0.join("tiny.mkv");
        std::fs::write(&tiny, vec![0u8; OSHASH_CHUNK_BYTES - 1]).unwrap();
        assert!(compute_oshash_in_roots(&tiny, std::slice::from_ref(&canonical_root)).is_err());

        // Reject files outside LIBRARY_ROOTS
        let outside_vid = outside.0.join("outside.mkv");
        std::fs::write(&outside_vid, vec![0u8; OSHASH_CHUNK_BYTES]).unwrap();
        assert!(compute_oshash_in_roots(&outside_vid, std::slice::from_ref(&canonical_root)).is_err());

        // Exact 64 KiB file: head and tail overlap completely -> file_size + 2 * sum(64 KiB)
        let exact_64k = root.0.join("exact64k.mkv");
        let mut data_64k = Vec::with_capacity(OSHASH_CHUNK_BYTES);
        for i in 0..(OSHASH_CHUNK_BYTES / 8) {
            data_64k.extend_from_slice(&(i as u64 + 1).to_le_bytes());
        }
        std::fs::write(&exact_64k, &data_64k).unwrap();
        let sum_64k: u64 = (1..=(OSHASH_CHUNK_BYTES as u64 / 8)).fold(0u64, u64::wrapping_add);
        let expected_64k = (OSHASH_CHUNK_BYTES as u64)
            .wrapping_add(sum_64k)
            .wrapping_add(sum_64k);
        assert_eq!(
            compute_oshash_in_roots(&exact_64k, std::slice::from_ref(&canonical_root)).unwrap(),
            format!("{expected_64k:016x}")
        );

        // Non-overlapping head & tail (> 128 KiB) with wrapping overflow arithmetic
        let big_vid = root.0.join("movie.mkv");
        let total_size = OSHASH_CHUNK_BYTES * 2 + 123;
        let mut data_big = vec![0u8; total_size];
        // Put 0x0102030405060708 in first 8 bytes of head and 0xffffffffffffffff in last 8 bytes of tail
        let head_val: u64 = 0x0102_0304_0506_0708;
        let tail_val: u64 = u64::MAX;
        data_big[..8].copy_from_slice(&head_val.to_le_bytes());
        data_big[total_size - 8..].copy_from_slice(&tail_val.to_le_bytes());
        std::fs::write(&big_vid, &data_big).unwrap();
        let expected_big = (total_size as u64).wrapping_add(head_val).wrapping_add(tail_val);
        let got_big = compute_oshash_in_roots(&big_vid, &[canonical_root]).unwrap();
        assert_eq!(got_big.len(), 16);
        assert_eq!(got_big, format!("{expected_big:016x}"));
    }

    #[test]
    fn active_pid_guard_registers_and_cleans_up_on_drop() {
        const TEST_PID: u32 = 0xFFFF_FFFE;
        {
            let _guard = ActivePidGuard::new(TEST_PID);
            let set = active_media_pids().lock().unwrap_or_else(|e| e.into_inner());
            assert!(set.contains(&TEST_PID));
        }
        let set = active_media_pids().lock().unwrap_or_else(|e| e.into_inner());
        assert!(!set.contains(&TEST_PID));
    }

    #[test]
    fn parse_local_audio_tracks_filters_non_audio_when_codec_type_present() {
        let combined = serde_json::json!({
            "streams": [
                { "index": 0, "codec_type": "video", "codec_name": "h264" },
                { "index": 1, "codec_type": "audio", "codec_name": "eac3", "channels": 6, "tags": { "language": "jpn" }, "disposition": { "default": 1 } },
                { "index": 2, "codec_type": "subtitle", "codec_name": "ass" },
                { "index": 3, "codec_type": "audio", "codec_name": "aac", "channels": 2, "tags": { "language": "eng" }, "disposition": { "default": 0 } }
            ]
        });
        let tracks = parse_local_audio_tracks(&combined);
        assert_eq!(tracks.len(), 2);
        assert_eq!(tracks[0].index, 0);
        assert_eq!(tracks[0].codec, "eac3");
        assert!(tracks[0].is_default);
        assert_eq!(tracks[1].index, 1);
        assert_eq!(tracks[1].codec, "aac");
    }

    #[test]
    fn ffprobe_cache_evicts_lru_over_capacity() {
        let mut cache = Vec::new();
        let k1 = (PathBuf::from("a.mkv"), 10, 1);
        let k2 = (PathBuf::from("b.mkv"), 20, 2);
        let k3 = (PathBuf::from("c.mkv"), 30, 3);
        ffprobe_cache_insert_into(&mut cache, k1.clone(), serde_json::json!({"id": 1}), 2);
        ffprobe_cache_insert_into(&mut cache, k2.clone(), serde_json::json!({"id": 2}), 2);
        // Touch k1 so k2 becomes the LRU entry.
        assert_eq!(ffprobe_cache_get_from(&mut cache, &k1), Some(serde_json::json!({"id": 1})));
        ffprobe_cache_insert_into(&mut cache, k3.clone(), serde_json::json!({"id": 3}), 2);
        assert_eq!(ffprobe_cache_get_from(&mut cache, &k2), None);
        assert_eq!(ffprobe_cache_get_from(&mut cache, &k1), Some(serde_json::json!({"id": 1})));
        assert_eq!(ffprobe_cache_get_from(&mut cache, &k3), Some(serde_json::json!({"id": 3})));
    }
}

/// The codec of the `n`-th audio stream (audio-relative, as in `-map 0:a:n`).
fn nth_audio_codec(probe: &serde_json::Value, n: u32) -> Option<String> {
    probe
        .get("streams")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter(|s| s.get("codec_type").and_then(serde_json::Value::as_str) == Some("audio"))
        .nth(n as usize)
        .and_then(|s| s.get("codec_name").and_then(serde_json::Value::as_str))
        .map(str::to_string)
}

fn nth_audio_channels(probe: &serde_json::Value, n: u32) -> Option<u64> {
    probe
        .get("streams")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter(|s| s.get("codec_type").and_then(serde_json::Value::as_str) == Some("audio"))
        .nth(n as usize)
        .and_then(|s| s.get("channels").and_then(serde_json::Value::as_u64))
}

fn audio_stream_count(probe: &serde_json::Value) -> u32 {
    probe
        .get("streams")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter(|s| s.get("codec_type").and_then(serde_json::Value::as_str) == Some("audio"))
        .count() as u32
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalPrepareProgress {
    path: String,
    percent: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PreparedLocalMedia {
    /// Local file path (when `is_hls == false`) or loopback gateway `.m3u8` URL (when `is_hls == true`).
    url: String,
    is_hls: bool,
    duration_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    start_offset_sec: Option<f64>,
}

/// Size and modified time: with the path, they key every cached copy of a local file.
pub(crate) fn local_file_stamp(canonical: &Path) -> Result<(u64, u128), String> {
    let metadata = std::fs::metadata(canonical).map_err(|e| e.to_string())?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|time| time.as_nanos())
        .unwrap_or_default();
    Ok((metadata.len(), modified))
}

/// A converted (H.264) copy is cached apart from a re-packaged one, so a later launch with
/// working HEVC decode doesn't keep playing the slower converted copy.
fn local_hls_dir_name(canonical: &Path, len: u64, modified: u128, chosen: Option<u32>, tx: bool) -> String {
    let key = stable_hash(&[
        canonical.to_string_lossy().as_bytes(),
        &len.to_le_bytes(),
        &modified.to_le_bytes(),
        b"abixcine-local-hls-v1",
        &chosen.map(|i| i.to_le_bytes()).unwrap_or([0xff; 4]),
        if tx { b"tx-h264-v2" } else { b"" },
    ]);
    format!("hls-{key:016x}")
}

fn local_mp4_cache_name(canonical: &Path, len: u64, modified: u128, chosen: Option<u32>, tx: bool) -> String {
    let key = stable_hash(&[
        canonical.to_string_lossy().as_bytes(),
        &len.to_le_bytes(),
        &modified.to_le_bytes(),
        b"abixcine-local-mp4-aac-v5",
        &chosen.map(|i| i.to_le_bytes()).unwrap_or([0xff; 4]),
        if tx { b"tx-h264-v2" } else { b"" },
    ]);
    format!("{key:016x}.mp4")
}

/// A finished cached copy (complete HLS folder or converted MP4) exists for this choice.
fn local_cache_ready(cache_dir: &Path, canonical: &Path, len: u64, modified: u128, chosen: Option<u32>, tx: bool) -> bool {
    let playlist = cache_dir
        .join(local_hls_dir_name(canonical, len, modified, chosen, tx))
        .join("playlist.m3u8");
    if let Ok(text) = std::fs::read_to_string(&playlist) {
        if hls_playlist_complete(&text) && hls_playlist_segment_count(&text) > 0 {
            return true;
        }
    }
    cache_dir
        .join(local_mp4_cache_name(canonical, len, modified, chosen, tx))
        .metadata()
        .map(|m| m.len() > 0)
        .unwrap_or(false)
}

/// Whether the chosen audio can be copied as is, and its channel count (for the downmix).
fn local_audio_plan(probe: &serde_json::Value, chosen_audio: Option<u32>) -> (bool, Option<u64>) {
    let copy_audio = match chosen_audio {
        Some(i) => nth_audio_codec(probe, i).is_some_and(|c| matches!(c.as_str(), "aac" | "mp3" | "opus" | "flac")),
        None => mp4_audio_compatible(probe),
    };
    let target_channels = chosen_audio
        .and_then(|i| nth_audio_channels(probe, i))
        .or_else(|| nth_audio_channels(probe, 0));
    (copy_audio, target_channels)
}

fn local_convert_error(stderr: &str) -> String {
    let tail = stderr
        .chars()
        .rev()
        .take(900)
        .collect::<String>()
        .chars()
        .rev()
        .collect::<String>();
    if tail.trim().is_empty() {
        "Could not convert local audio".to_string()
    } else {
        format!("Could not convert local audio: {tail}")
    }
}

/// The FFmpeg command that writes a local file as a live (event) HLS stream into `dir`.
/// Returns the command and whether it writes fMP4 segments (which need `init.mp4`).
#[allow(clippy::too_many_arguments)]
fn local_hls_command(
    ffmpeg: &Path,
    dir: &Path,
    canonical: &Path,
    input_args: &[&str],
    seek_offset_sec: f64,
    chosen_audio: Option<u32>,
    transcode: bool,
    copy_audio: bool,
    target_channels: Option<u64>,
    v_codec: Option<&str>,
    hdr: Option<&HdrInfo>,
    progress: bool,
) -> (std::process::Command, bool) {
    use std::process::Stdio;
    let use_fmp4 = matches!(v_codec, Some("h264" | "avc1" | "hevc" | "h265" | "vp9" | "av1"));
    let is_hevc = matches!(v_codec, Some("hevc" | "h265"));
    let mut command = background_command(ffmpeg);
    command
        .current_dir(dir)
        .stdin(Stdio::null())
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"])
        .args(hdr_device_args(ffmpeg, transcode, hdr));
    if seek_offset_sec > 0.0 {
        // FFmpeg steps back 0.13 s before it looks for a key frame, so asking for the exact time of
        // one lands on the one before it. A copied picture still starts at the key frame itself.
        let ask = if transcode { seek_offset_sec } else { seek_offset_sec + 0.2 };
        command.args(["-ss", &format!("{ask:.3}")]);
    }
    command
        .args(input_args)
        .arg("-i")
        .arg(canonical)
        // `V` (capital) skips attached pictures: `v:0` picked an MKV's embedded cover JPEG over the film.
        .args(["-map", "0:V:0", "-map"])
        .arg(match chosen_audio {
            Some(i) => format!("0:a:{i}"),
            None => "0:a?".to_string(),
        });
    if transcode {
        command.args(h264_encode_args(ffmpeg, hdr));
    } else {
        command.args(["-c:v", "copy"]);
        if use_fmp4 && is_hevc {
            command.args(["-tag:v", "hvc1"]);
        }
    }
    if copy_audio {
        command.args(["-c:a", "copy", "-map_metadata", "0", "-sn", "-dn"]);
    } else {
        if let Some(af) = audio_downmix_filter(target_channels) {
            command.args(["-af", af]);
        }
        command.args(["-c:a", "aac", "-ac", "2", "-b:a", "256k", "-map_metadata", "0", "-sn", "-dn"]);
    }
    command.args(["-f", "hls", "-hls_time", "4", "-hls_list_size", "0", "-hls_playlist_type", "event"]);
    if use_fmp4 {
        command.args([
            "-hls_segment_type",
            "fmp4",
            "-hls_fmp4_init_filename",
            "init.mp4",
            "-hls_flags",
            "independent_segments+temp_file",
            "-hls_segment_filename",
            "seg_%05d.m4s",
        ]);
    } else {
        command.args(["-hls_flags", "temp_file", "-hls_segment_filename", "seg_%05d.ts"]);
    }
    if progress {
        command.args(["-progress", "pipe:1"]);
    }
    command.arg("playlist.m3u8");
    (command, use_fmp4)
}

/// A next-episode pre-warm in flight: FFmpeg writing the same HLS folder `prepare_local_media`
/// would, at below-normal priority, so pressing Next finds it finished or part-way done.
///
/// Ownership: while it sits in `LOCAL_PREWARM` the pre-warm owns its folder. Playback adopting
/// it, or `stop_local_prewarm`, takes it out of the slot first; its thread never deletes anything,
/// so a folder can't be removed from under a prepare that has started writing it again.
struct LocalPrewarm {
    dir: PathBuf,
    pid: u32,
    use_fmp4: bool,
    /// Set once FFmpeg has exited (after `error`, when it failed).
    done: Arc<AtomicBool>,
    error: Arc<Mutex<Option<String>>>,
}

fn local_prewarm_slot() -> std::sync::MutexGuard<'static, Option<LocalPrewarm>> {
    LOCAL_PREWARM.lock().unwrap_or_else(|e| e.into_inner())
}

/// A foreground prepare's FFmpeg is still running (the playing episode converting, say).
fn foreground_prepare_running() -> bool {
    local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner()).is_some()
}

/// Hand a still-running pre-warm of `dir` over to playback. Its pid is registered as the prepare
/// in flight while the pre-warm slot is still locked: its thread clears that registration on
/// exit under the same lock order (pre-warm slot, then prepare slot), so a pid that exits during
/// the handover is never left registered.
fn adopt_local_prewarm(dir: &Path, expected_gen: Option<u64>) -> Option<LocalPrewarm> {
    let mut slot = local_prewarm_slot();
    if !slot.as_ref().is_some_and(|w| w.dir == dir && !w.done.load(Ordering::Acquire)) {
        return None;
    }
    let warm = slot.take()?;
    if let Some(g) = expected_gen {
        *local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner()) = Some((g, warm.pid));
    }
    drop(slot);
    Some(warm)
}

/// Stop the pre-warm, if any, wait for its FFmpeg to exit, and drop its unfinished folder.
/// Callers hold `MEDIA_PREPARE_LOCK`, so no prepare can start writing that folder meanwhile.
///
/// `Err(dir)` when its exit could not be confirmed: it goes back in the slot (its thread clears
/// it on exit, and pruning keeps protecting the folder), and nothing may write `dir` meanwhile.
fn stop_local_prewarm() -> Result<(), PathBuf> {
    let Some(warm) = local_prewarm_slot().take() else {
        return Ok(());
    };
    if !warm.done.load(Ordering::Acquire) {
        terminate_pid(warm.pid);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !warm.done.load(Ordering::Acquire) && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
    }
    if !warm.done.load(Ordering::Acquire) {
        let dir = warm.dir.clone();
        let mut slot = local_prewarm_slot();
        if slot.is_none() {
            *slot = Some(warm);
        }
        return Err(dir);
    }
    let complete = std::fs::read_to_string(warm.dir.join("playlist.m3u8"))
        .map(|t| hls_playlist_complete(&t))
        .unwrap_or(false);
    if !complete {
        let _ = std::fs::remove_dir_all(&warm.dir);
    }
    Ok(())
}

/// Playback took a pre-warm over: give its FFmpeg back normal priority.
fn raise_process_priority(pid: u32) {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{
            OpenProcess, SetPriorityClass, NORMAL_PRIORITY_CLASS, PROCESS_SET_INFORMATION,
        };
        unsafe {
            if let Ok(handle) = OpenProcess(PROCESS_SET_INFORMATION, false, pid) {
                let _ = SetPriorityClass(handle, NORMAL_PRIORITY_CLASS);
                let _ = CloseHandle(handle);
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
    }
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum LocalPrewarmState {
    /// Nothing to do: a finished copy is cached, or the file plays as it is.
    Ready,
    /// FFmpeg is preparing it in the background (now, or from an earlier call).
    Warming,
    /// Not now: the playing episode is still converting, or this machine can't (no FFmpeg, or no
    /// loopback gateway to serve HLS from). The player may ask again later.
    Skipped,
}

/// Prepare a local file the way `prepare_local_media` would with no audio track chosen, but in
/// the background: own slot, below-normal priority, and no waiting for the first segments.
fn prewarm_local_media_file(
    path: PathBuf,
    cache_dir: PathBuf,
    ffmpeg: Result<PathBuf, String>,
    ffprobe: PathBuf,
    transcode_hevc: bool,
    my_gen: u64,
) -> Result<LocalPrewarmState, String> {
    use std::io::Read;
    use std::process::Stdio;

    // The slow parts (ffprobe, the encoder probe) run before the prepare lock is taken, so
    // pressing Next right at 75% never waits on them.
    let canonical = ensure_in_library_roots(&path)?;
    let extension = canonical.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if !ext_in(&canonical, VIDEO_EXTS) || extension == "m3u8" {
        return Err("The requested file is not a supported local video".into());
    }
    let (len, modified) = local_file_stamp(&canonical)?;
    if local_cache_ready(&cache_dir, &canonical, len, modified, None, transcode_hevc) {
        return Ok(LocalPrewarmState::Ready);
    }
    // Never compete with the playing episode's own conversion for the CPU or the encoder.
    if foreground_prepare_running() {
        return Ok(LocalPrewarmState::Skipped);
    }
    // Also warms the ffprobe cache, which saves the probe when the episode starts.
    let probe = probe_local_media_cached(&canonical, &ffprobe)?;
    let transcode = transcode_hevc && matches!(primary_video_codec(&probe).as_deref(), Some("hevc" | "h265"));
    if !transcode && !media_needs_audio_conversion(&canonical, &probe) {
        return Ok(LocalPrewarmState::Ready);
    }
    if local_cache_ready(&cache_dir, &canonical, len, modified, None, transcode) {
        return Ok(LocalPrewarmState::Ready);
    }
    let Ok(ffmpeg) = ffmpeg else {
        return Ok(LocalPrewarmState::Skipped);
    };
    let hls_name = local_hls_dir_name(&canonical, len, modified, None, transcode);
    if gateway::local_hls_url(&hls_name, "playlist.m3u8").is_none() {
        return Ok(LocalPrewarmState::Skipped);
    }
    let dir = cache_dir.join(&hls_name);
    let (copy_audio, target_channels) = local_audio_plan(&probe, None);
    let v_codec = primary_video_codec(&probe);
    let hdr = hdr_info(&probe);
    let (mut command, use_fmp4) = local_hls_command(
        &ffmpeg,
        &dir,
        &canonical,
        &[],
        0.0,
        None,
        transcode,
        copy_audio,
        target_channels,
        v_codec.as_deref(),
        hdr.as_ref(),
        false,
    );
    command.stdout(Stdio::null()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
        command.creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS);
    }

    let _prep_lock = MEDIA_PREPARE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // Checked again under the lock: playback may have started, or the viewer left, while this
    // probed (`cancel_local_prewarm` found nothing to stop then).
    if foreground_prepare_running() || LOCAL_PREWARM_GEN.load(Ordering::SeqCst) != my_gen {
        return Ok(LocalPrewarmState::Skipped);
    }
    if local_prewarm_slot()
        .as_ref()
        .is_some_and(|w| w.dir == dir && !w.done.load(Ordering::Acquire))
    {
        return Ok(LocalPrewarmState::Warming);
    }
    if stop_local_prewarm().is_err() {
        return Ok(LocalPrewarmState::Skipped);
    }
    // A pre-warm of this file may have just finished.
    if local_cache_ready(&cache_dir, &canonical, len, modified, None, transcode) {
        return Ok(LocalPrewarmState::Ready);
    }
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(format!("Could not start the pre-warm: {e}"));
        }
    };
    let pid = child.id();
    let done = Arc::new(AtomicBool::new(false));
    let error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    *local_prewarm_slot() = Some(LocalPrewarm {
        dir: dir.clone(),
        pid,
        use_fmp4,
        done: Arc::clone(&done),
        error: Arc::clone(&error),
    });
    spawn_prune_local_media_cache(cache_dir, vec![dir]);

    // Registered before the thread starts, so app exit can't miss it in between.
    let guard = ActivePidGuard::new(pid);
    std::thread::spawn(move || {
        let _guard = guard;
        let mut detail = String::new();
        if let Some(mut se) = child.stderr.take() {
            let _ = se.read_to_string(&mut detail);
        }
        let ok = child.wait().is_ok_and(|s| s.success());
        {
            // Same lock order as `adopt_local_prewarm`: pre-warm slot, then prepare slot.
            let mut slot = local_prewarm_slot();
            if slot.as_ref().is_some_and(|w| w.pid == pid) {
                slot.take();
            }
            let mut prep = local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner());
            if prep.is_some_and(|(_, p)| p == pid) {
                *prep = None;
            }
        }
        if !ok {
            if let Ok(mut slot) = error.lock() {
                *slot = Some(local_convert_error(&detail));
            }
        }
        done.store(true, Ordering::Release);
    });
    Ok(LocalPrewarmState::Warming)
}

#[tauri::command]
async fn prewarm_local_media(
    app: tauri::AppHandle,
    path: String,
    transcode_hevc: Option<bool>,
) -> Result<LocalPrewarmState, String> {
    // Taken here, not on the worker thread: a cancel while this waits for a worker counts too.
    let my_gen = LOCAL_PREWARM_GEN.load(Ordering::SeqCst);
    let cache_dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("local-media");
    std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
    register_local_media_cache_root(&cache_dir);
    app.asset_protocol_scope()
        .allow_directory(&cache_dir, true)
        .map_err(|e| e.to_string())?;
    let ffmpeg = ffmpeg_tool(&app, "ffmpeg");
    let ffprobe = ffprobe_tool(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        prewarm_local_media_file(PathBuf::from(path), cache_dir, ffmpeg, ffprobe, transcode_hevc.unwrap_or(false), my_gen)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn cancel_local_prewarm() {
    // First, so a pre-warm still probing sees it once it gets the lock.
    LOCAL_PREWARM_GEN.fetch_add(1, Ordering::SeqCst);
    let _ = tauri::async_runtime::spawn_blocking(|| {
        let _prep_lock = MEDIA_PREPARE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _ = stop_local_prewarm();
    })
    .await;
}

/// Where playback reads from now (a cache folder or converted file): pruning never removes it.
static PLAYBACK_CACHE_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);
/// Counts changes to `PLAYBACK_CACHE_PATH` (made under its lock), so a prepare that fails late
/// only takes back its own claim, never the one a newer prepare has made since.
static PLAYBACK_CACHE_CLAIM: AtomicU64 = AtomicU64::new(0);

/// Playback is about to read `path` from the cache: protect it, and keep the cache under its cap
/// (cache hits prune too, so a pre-warmed binge can't grow past it).
fn use_playback_cache(cache_dir: &Path, path: &Path) -> u64 {
    mark_cache_used(path);
    let claim = set_playback_cache_path(Some(path.to_path_buf()));
    spawn_prune_local_media_cache(cache_dir.to_path_buf(), vec![path.to_path_buf()]);
    claim
}

/// `None` when playback reads no cache entry of its own: it plays the file directly, or a seek
/// session that `ACTIVE_HLS_SESSION_DIR` protects. Returns the claim to take back on failure.
fn set_playback_cache_path(path: Option<PathBuf>) -> u64 {
    let mut slot = PLAYBACK_CACHE_PATH.lock().unwrap_or_else(|e| e.into_inner());
    *slot = path;
    PLAYBACK_CACHE_CLAIM.fetch_add(1, Ordering::SeqCst).wrapping_add(1)
}

/// Held while a conversion may still fail or be cancelled: dropped without `keep`, it unprotects
/// the entry that conversion was going to fill.
struct PlaybackCacheClaim(Option<u64>);

impl PlaybackCacheClaim {
    fn keep(mut self) {
        self.0 = None;
    }
}

impl Drop for PlaybackCacheClaim {
    fn drop(&mut self) {
        let Some(mine) = self.0 else { return };
        let mut slot = PLAYBACK_CACHE_PATH.lock().unwrap_or_else(|e| e.into_inner());
        if PLAYBACK_CACHE_CLAIM.load(Ordering::SeqCst) == mine {
            *slot = None;
        }
    }
}

/// Cache entries pruning must keep: the ones named, what playback reads, the live seek session
/// and the pre-warm still writing.
fn protected_cache_paths(mut preserve: Vec<PathBuf>) -> Vec<PathBuf> {
    if let Some(p) = PLAYBACK_CACHE_PATH.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        preserve.push(p);
    }
    if let Some(p) = ACTIVE_HLS_SESSION_DIR
        .get()
        .and_then(|m| m.lock().unwrap_or_else(|e| e.into_inner()).clone())
    {
        preserve.push(p);
    }
    if let Some(w) = local_prewarm_slot().as_ref() {
        preserve.push(w.dir.clone());
    }
    preserve.extend(remote_media::active_dir());
    preserve
}

/// Forget the prepare in flight, if it is still this one.
fn clear_prepare_pid(gen: u64, pid: u32) {
    let mut slot = local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner());
    if *slot == Some((gen, pid)) {
        *slot = None;
    }
}

fn is_prepare_superseded(expected_gen: Option<u64>) -> bool {
    expected_gen.is_some_and(|g| LOCAL_PREPARE_GEN.load(Ordering::SeqCst) != g)
}

// Tauri command plumbing: each argument comes from the frontend or the app state.
#[allow(clippy::too_many_arguments)]
fn prepare_local_media_file(
    app: Option<tauri::AppHandle>,
    raw_path: Option<String>,
    path: PathBuf,
    cache_dir: PathBuf,
    ffmpeg: Result<PathBuf, String>,
    ffprobe: PathBuf,
    audio_index: Option<u32>,
    force_remux: bool,
    start_at_sec: Option<f64>,
    expected_gen: Option<u64>,
    transcode_hevc: bool,
) -> Result<PreparedLocalMedia, String> {
    use std::io::{BufRead, BufReader, Read};
    use std::process::Stdio;

    if is_prepare_superseded(expected_gen) {
        return Err("cancelled".into());
    }
    let mut prep_lock = Some(MEDIA_PREPARE_LOCK.lock().unwrap_or_else(|e| e.into_inner()));
    if is_prepare_superseded(expected_gen) {
        return Err("cancelled".into());
    }
    let canonical = ensure_in_library_roots(&path)?;
    let extension = canonical.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if !ext_in(&canonical, VIDEO_EXTS) || extension == "m3u8" {
        return Err("The requested file is not a supported local video".into());
    }

    let metadata = std::fs::metadata(&canonical).map_err(|e| e.to_string())?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|time| time.as_nanos())
        .unwrap_or_default();
    let hls_dir_name_for = |chosen: Option<u32>, tx: bool| local_hls_dir_name(&canonical, metadata.len(), modified, chosen, tx);
    let cache_path_for =
        |chosen: Option<u32>, tx: bool| cache_dir.join(local_mp4_cache_name(&canonical, metadata.len(), modified, chosen, tx));

    // Instant cache hit BEFORE spawning ffprobe.exe on repeat plays of already-prepared files.
    let fast_hls_name = hls_dir_name_for(audio_index, transcode_hevc);
    if let Some(hls_url) = gateway::local_hls_url(&fast_hls_name, "playlist.m3u8") {
        let pl = cache_dir.join(&fast_hls_name).join("playlist.m3u8");
        if let Ok(text) = std::fs::read_to_string(&pl) {
            if hls_playlist_complete(&text) && hls_playlist_segment_count(&text) > 0 {
                let dur = hls_playlist_duration(&text);
                use_playback_cache(&cache_dir, &cache_dir.join(&fast_hls_name));
                return Ok(PreparedLocalMedia {
                    url: hls_url,
                    is_hls: true,
                    duration_sec: (dur > 0.0).then_some(dur),
                    start_offset_sec: None,
                });
            }
        }
    }
    let fast_output = cache_path_for(audio_index, transcode_hevc);
    if fast_output.metadata().map(|m| m.len() > 0).unwrap_or(false) {
        use_playback_cache(&cache_dir, &fast_output);
        return Ok(PreparedLocalMedia {
            url: fast_output.to_string_lossy().into_owned(),
            is_hls: false,
            duration_sec: None,
            start_offset_sec: None,
        });
    }

    let probe = probe_local_media_cached(&canonical, &ffprobe)?;
    let duration_sec = probe
        .get("format")
        .and_then(|f| f.get("duration"))
        .and_then(serde_json::Value::as_str)
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|&d| d.is_finite() && d > 0.0);
    // WebView2 can't switch audio tracks itself (no HTMLMediaElement.audioTracks), so choosing
    // a specific track (including returning to Track 0 on a multi-audio file) prepares an isolated track stream.
    let audio_count = audio_stream_count(&probe);
    let chosen_audio = audio_index.filter(|&i| i < audio_count && (i > 0 || audio_count > 1));
    let can_fast_path_default = chosen_audio.is_none() || chosen_audio == Some(0);
    // The WebView can't decode HEVC here (no hardware decoder, or safe graphics mode with the GPU
    // off): it plays the sound over a black picture. Convert the picture to H.264 instead.
    let transcode = transcode_hevc && matches!(primary_video_codec(&probe).as_deref(), Some("hevc" | "h265"));
    if !transcode && !force_remux && can_fast_path_default && !media_needs_audio_conversion(&canonical, &probe) {
        set_playback_cache_path(None);
        return Ok(PreparedLocalMedia {
            url: canonical.to_string_lossy().into_owned(),
            is_hls: false,
            duration_sec,
            start_offset_sec: None,
        });
    }
    let ffmpeg = ffmpeg?;

    let hls_name = hls_dir_name_for(chosen_audio, transcode);
    let hls_dir = cache_dir.join(&hls_name);
    if let Some(hls_url) = gateway::local_hls_url(&hls_name, "playlist.m3u8") {
        let pl = hls_dir.join("playlist.m3u8");
        if let Ok(text) = std::fs::read_to_string(&pl) {
            if hls_playlist_complete(&text) && hls_playlist_segment_count(&text) > 0 {
                let dur = hls_playlist_duration(&text);
                use_playback_cache(&cache_dir, &hls_dir);
                return Ok(PreparedLocalMedia {
                    url: hls_url,
                    is_hls: true,
                    duration_sec: duration_sec.or((dur > 0.0).then_some(dur)),
                    start_offset_sec: None,
                });
            }
        }
    }

    let output = cache_path_for(chosen_audio, transcode);
    if output.metadata().map(|m| m.len() > 0).unwrap_or(false) {
        use_playback_cache(&cache_dir, &output);
        return Ok(PreparedLocalMedia {
            url: output.to_string_lossy().into_owned(),
            is_hls: false,
            duration_sec,
            start_offset_sec: None,
        });
    }
    if is_prepare_superseded(expected_gen) {
        return Err("cancelled".into());
    }

    let (copy_audio, target_channels) = local_audio_plan(&probe, chosen_audio);
    let v_codec = primary_video_codec(&probe);

    // Preferred instant-start path: live streaming HLS transmux via the loopback gateway.
    // Playback begins as soon as the first segment (~0.4–1s) covers the start/resume timestamp,
    // while FFmpeg finishes the rest of the file in the background with ZERO +faststart rewrite.
    // For deep resumes (>30 s) that require audio transcoding, seek directly with `-ss` into an
    // uncached session folder so playback starts immediately without transcoding from 0:00.
    let seek_offset_sec = if !copy_audio || transcode {
        start_at_sec
            .filter(|s| s.is_finite() && *s > 30.0 && duration_sec.is_none_or(|d| *s < d - 10.0))
            .map(|s| (s - 4.0).max(0.0))
            // A copied picture can only start at a key frame: the clock and subtitles need its real time.
            .map(|s| if transcode { s } else { remote_media::key_frame_before(&ffprobe, &canonical, false, s).unwrap_or(s) })
            .unwrap_or(0.0)
    } else {
        0.0
    };
    let is_session_seek = seek_offset_sec > 0.0;
    let active_hls_name = if is_session_seek {
        let session_id = expected_gen.unwrap_or_else(|| LOCAL_PREPARE_GEN.fetch_add(1, Ordering::SeqCst).wrapping_add(1));
        format!("hls-sess-{session_id:x}")
    } else {
        hls_name.clone()
    };
    let active_hls_dir = cache_dir.join(&active_hls_name);

    if let Some(hls_url) = gateway::local_hls_url(&active_hls_name, "playlist.m3u8") {
        // The next-episode pre-warm may already be writing this very folder: take its running
        // FFmpeg over instead of deleting the segments it made. Any other pre-warm gives way.
        let adopted = if is_session_seek { None } else { adopt_local_prewarm(&active_hls_dir, expected_gen) };
        if adopted.is_none() {
            if let Err(busy) = stop_local_prewarm() {
                if busy == active_hls_dir {
                    return Err("The next episode's conversion is still stopping. Try again in a moment.".into());
                }
            }
            // Waiting for the pre-warm to exit may have taken a while: a newer prepare wins.
            if is_prepare_superseded(expected_gen) {
                return Err("cancelled".into());
            }
            // A pre-warm of this file may have finished since the cache check above.
            if !is_session_seek {
                if let Ok(text) = std::fs::read_to_string(active_hls_dir.join("playlist.m3u8")) {
                    if hls_playlist_complete(&text) && hls_playlist_segment_count(&text) > 0 {
                        let dur = hls_playlist_duration(&text);
                        cleanup_hls_session_dir();
                        use_playback_cache(&cache_dir, &active_hls_dir);
                        return Ok(PreparedLocalMedia {
                            url: hls_url,
                            is_hls: true,
                            duration_sec: duration_sec.or((dur > 0.0).then_some(dur)),
                            start_offset_sec: None,
                        });
                    }
                }
            }
        }
        if is_session_seek {
            set_active_hls_session_dir(Some(active_hls_dir.clone()));
        } else {
            cleanup_hls_session_dir();
        }

        let start_target = if seek_offset_sec > 0.0 {
            start_at_sec
                .filter(|s| s.is_finite() && *s > seek_offset_sec)
                .map(|s| ((s - seek_offset_sec) + 2.0).max(2.0))
                .unwrap_or(4.0)
        } else {
            start_at_sec
                .filter(|s| s.is_finite() && *s > 4.0)
                .map(|s| {
                    let capped = duration_sec.map(|d| s.min((d - 6.0).max(0.0))).unwrap_or(s);
                    (capped + 4.0).max(2.0)
                })
                .unwrap_or(2.0)
        };
        let startup_done = Arc::new(AtomicBool::new(false));

        let (child_pid, use_fmp4, bg_done, bg_error) = if let Some(warm) = adopted {
            // Already registered as the prepare in flight by `adopt_local_prewarm`. Superseded,
            // its unfinished folder is left alone, as a superseded prepare's is: the prepare that
            // replaced it may be about to write that very folder.
            if is_prepare_superseded(expected_gen) {
                terminate_pid(warm.pid);
                return Err("cancelled".into());
            }
            raise_process_priority(warm.pid);
            (warm.pid, warm.use_fmp4, warm.done, warm.error)
        } else {
            let _ = std::fs::remove_dir_all(&active_hls_dir);
            std::fs::create_dir_all(&active_hls_dir).map_err(|e| e.to_string())?;

            let hdr = hdr_info(&probe);
            let (mut command, use_fmp4) = local_hls_command(
                &ffmpeg,
                &active_hls_dir,
                &canonical,
                &[],
                seek_offset_sec,
                chosen_audio,
                transcode,
                copy_audio,
                target_channels,
                v_codec.as_deref(),
                hdr.as_ref(),
                true,
            );
            command.stdout(Stdio::piped()).stderr(Stdio::piped());

            let mut child = command
                .spawn()
                .map_err(|e| format!("Could not start local audio transmux: {e}"))?;
            let child_pid = child.id();
            if let Some(g) = expected_gen {
                let mut slot = local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner());
                *slot = Some((g, child_pid));
                drop(slot);
                if is_prepare_superseded(expected_gen) {
                    let _ = child.kill();
                    let _ = child.wait();
                    clear_prepare_pid(g, child_pid);
                    let _ = std::fs::remove_dir_all(&active_hls_dir);
                    return Err("cancelled".into());
                }
            }

            let bg_done = Arc::new(AtomicBool::new(false));
            let bg_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

            let startup_done_bg = Arc::clone(&startup_done);
            let bg_done_bg = Arc::clone(&bg_done);
            let bg_error_bg = Arc::clone(&bg_error);
            let hls_dir_bg = active_hls_dir.clone();
            let app_bg = app.clone();
            let event_path = raw_path.unwrap_or_else(|| canonical.to_string_lossy().into_owned());

            let guard = ActivePidGuard::new(child_pid);
            std::thread::spawn(move || {
                let _guard = guard;
                let stderr_handle = child.stderr.take().map(|mut se| {
                    std::thread::spawn(move || {
                        let mut s = String::new();
                        let _ = se.read_to_string(&mut s);
                        s
                    })
                });
                if let Some(stdout) = child.stdout.take() {
                    let reader = BufReader::new(stdout);
                    let mut last_emit = std::time::Instant::now()
                        .checked_sub(std::time::Duration::from_millis(200))
                        .unwrap_or_else(std::time::Instant::now);
                    let mut last_pct = -1.0_f64;
                    for line in reader.lines().map_while(Result::ok) {
                        if startup_done_bg.load(Ordering::Relaxed) {
                            continue;
                        }
                        if let Some(val) = line.strip_prefix("out_time_us=") {
                            if let Ok(us) = val.trim().parse::<u64>() {
                                let cur_sec = (us as f64) / 1_000_000.0;
                                let pct = (cur_sec / start_target.max(1.0) * 100.0).clamp(1.0, 99.0);
                                if pct - last_pct >= 2.0 || last_emit.elapsed().as_millis() >= 150 {
                                    last_pct = pct;
                                    last_emit = std::time::Instant::now();
                                    if let Some(ref handle) = app_bg {
                                        let _ = handle.emit(
                                            "abx://local-prepare-progress",
                                            LocalPrepareProgress {
                                                path: event_path.clone(),
                                                percent: pct,
                                            },
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
                let status = child.wait();
                if expected_gen.is_some() {
                    let mut slot = local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner());
                    if slot.is_some_and(|(g, _)| Some(g) == expected_gen) {
                        *slot = None;
                    }
                }
                let detail = stderr_handle.and_then(|h| h.join().ok()).unwrap_or_default();
                let superseded = is_prepare_superseded(expected_gen);
                let pl_complete = std::fs::read_to_string(hls_dir_bg.join("playlist.m3u8"))
                    .map(|t| hls_playlist_complete(&t))
                    .unwrap_or(false);
                let ok = status.as_ref().is_ok_and(|s| s.success()) && !superseded;
                if !ok {
                    if !superseded {
                        if let Ok(mut err_slot) = bg_error_bg.lock() {
                            *err_slot = Some(local_convert_error(&detail));
                        }
                    }
                    if !superseded && !pl_complete {
                        let _ = std::fs::remove_dir_all(&hls_dir_bg);
                    }
                }
                bg_done_bg.store(true, Ordering::Release);
            });
            (child_pid, use_fmp4, bg_done, bg_error)
        };
        drop(prep_lock.take());
        let claim = PlaybackCacheClaim(if is_session_seek {
            // `ACTIVE_HLS_SESSION_DIR` protects it; the earlier cache entry is no longer read.
            set_playback_cache_path(None);
            spawn_prune_local_media_cache(cache_dir.clone(), vec![active_hls_dir.clone()]);
            None
        } else {
            Some(use_playback_cache(&cache_dir, &active_hls_dir))
        });

        let playlist_path = active_hls_dir.join("playlist.m3u8");
        let init_path = active_hls_dir.join("init.mp4");
        let wait_started = std::time::Instant::now();
        let max_wait = std::time::Duration::from_secs(if start_target > 10.0 { 180 } else { 30 });
        loop {
            if is_prepare_superseded(expected_gen) {
                startup_done.store(true, Ordering::Release);
                terminate_pid(child_pid);
                return Err("cancelled".into());
            }
            let init_ok = !use_fmp4 || init_path.metadata().map(|m| m.len() > 0).unwrap_or(false);
            if init_ok {
                if let Ok(text) = std::fs::read_to_string(&playlist_path) {
                    let segs = hls_playlist_segment_count(&text);
                    let covered = hls_playlist_duration(&text);
                    let complete = hls_playlist_complete(&text);
                    if segs > 0 && (covered >= start_target || complete || bg_done.load(Ordering::Acquire)) {
                        startup_done.store(true, Ordering::Release);
                        claim.keep();
                        return Ok(PreparedLocalMedia {
                            url: hls_url,
                            is_hls: true,
                            duration_sec: duration_sec.or((covered > 0.0).then_some(covered)),
                            start_offset_sec: (seek_offset_sec > 0.0).then_some(seek_offset_sec),
                        });
                    }
                }
            }
            if bg_done.load(Ordering::Acquire) {
                startup_done.store(true, Ordering::Release);
                let err = bg_error
                    .lock()
                    .ok()
                    .and_then(|g| g.clone())
                    .unwrap_or_else(|| "Could not convert local audio".to_string());
                return Err(err);
            }
            if wait_started.elapsed() > max_wait {
                startup_done.store(true, Ordering::Release);
                terminate_pid(child_pid);
                return Err("Timed out starting local audio stream".into());
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }

    // Fallback when loopback gateway is unavailable: write cached MP4 file.
    let partial = output.with_extension("partial.mp4");
    let _ = std::fs::remove_file(&partial);
    let mut command = background_command(&ffmpeg);
    let hdr = hdr_info(&probe);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"])
        .args(hdr_device_args(&ffmpeg, transcode, hdr.as_ref()))
        .arg("-i")
        .arg(&canonical)
        .args(["-map", "0:V:0", "-map"])
        .arg(match chosen_audio {
            Some(i) => format!("0:a:{i}"),
            None => "0:a?".to_string(),
        });
    if transcode {
        command.args(h264_encode_args(&ffmpeg, hdr.as_ref()));
    } else {
        command.args(["-c:v", "copy"]);
    }
    if copy_audio {
        command.args(["-c:a", "copy", "-map_metadata", "0", "-sn", "-dn"]);
    } else {
        if let Some(af) = audio_downmix_filter(target_channels) {
            command.args(["-af", af]);
        }
        command.args([
            "-c:a",
            "aac",
            "-ac",
            "2",
            "-b:a",
            "256k",
            "-map_metadata",
            "0",
            "-sn",
            "-dn",
        ]);
    }
    command
        .args(["-movflags", "+faststart", "-f", "mp4", "-progress", "pipe:1"])
        .arg(&partial);
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not convert local audio: {e}"))?;
    let child_pid = child.id();
    let _guard = ActivePidGuard::new(child_pid);
    if let Some(g) = expected_gen {
        let mut slot = local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner());
        *slot = Some((g, child_pid));
        drop(slot);
        if is_prepare_superseded(expected_gen) {
            let _ = child.kill();
            let _ = child.wait();
            clear_prepare_pid(g, child_pid);
            let _ = std::fs::remove_file(&partial);
            return Err("cancelled".into());
        }
    }
    drop(prep_lock.take());
    let claim = PlaybackCacheClaim(Some(use_playback_cache(&cache_dir, &output)));
    let stderr_handle = child.stderr.take().map(|mut se| {
        std::thread::spawn(move || {
            let mut s = String::new();
            let _ = se.read_to_string(&mut s);
            s
        })
    });
    if let Some(stdout) = child.stdout.take() {
        let event_path = raw_path.unwrap_or_else(|| canonical.to_string_lossy().into_owned());
        let reader = BufReader::new(stdout);
        let mut last_emit = std::time::Instant::now()
            .checked_sub(std::time::Duration::from_millis(200))
            .unwrap_or_else(std::time::Instant::now);
        let mut last_pct = -1.0_f64;
        for line in reader.lines().map_while(Result::ok) {
            if let Some(val) = line.strip_prefix("out_time_us=") {
                if let (Ok(us), Some(tot)) = (val.trim().parse::<u64>(), duration_sec) {
                    let pct = (((us as f64) / 1_000_000.0) / tot * 100.0).clamp(0.0, 99.0);
                    if pct - last_pct >= 1.0 || last_emit.elapsed().as_millis() >= 150 {
                        last_pct = pct;
                        last_emit = std::time::Instant::now();
                        if let Some(ref handle) = app {
                            let _ = handle.emit(
                                "abx://local-prepare-progress",
                                LocalPrepareProgress {
                                    path: event_path.clone(),
                                    percent: pct,
                                },
                            );
                        }
                    }
                }
            } else if line.trim() == "progress=end" {
                if let Some(ref handle) = app {
                    let _ = handle.emit(
                        "abx://local-prepare-progress",
                        LocalPrepareProgress {
                            path: event_path.clone(),
                            percent: 100.0,
                        },
                    );
                }
            }
        }
    }
    let status = child
        .wait()
        .map_err(|e| format!("Could not convert local audio: {e}"))?;
    if expected_gen.is_some() {
        let mut slot = local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_some_and(|(g, _)| Some(g) == expected_gen) {
            *slot = None;
        }
    }
    let detail = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    if is_prepare_superseded(expected_gen) {
        let _ = std::fs::remove_file(&partial);
        return Err("cancelled".into());
    }
    if !status.success() || !partial.metadata().map(|m| m.len() > 0).unwrap_or(false) {
        let _ = std::fs::remove_file(&partial);
        let tail = detail.chars().rev().take(900).collect::<String>().chars().rev().collect::<String>();
        return Err(format!("Could not convert local audio: {tail}"));
    }
    std::fs::rename(&partial, &output).map_err(|e| {
        let _ = std::fs::remove_file(&partial);
        e.to_string()
    })?;
    claim.keep();
    Ok(PreparedLocalMedia {
        url: output.to_string_lossy().into_owned(),
        is_hls: false,
        duration_sec,
        start_offset_sec: None,
    })
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalAudioTrack {
    /// Audio-relative index, as `prepare_local_media`'s `audioIndex` takes it.
    index: u32,
    codec: String,
    channels: Option<u64>,
    language: Option<String>,
    title: Option<String>,
    is_default: bool,
}

#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct LocalChapter {
    start_sec: f64,
    end_sec: f64,
    title: Option<String>,
}

/// The chapter markers a library file carries (MKV/MP4), for the seek bar and Skip Intro.
#[tauri::command]
async fn probe_local_chapters(app: tauri::AppHandle, path: String) -> Result<Vec<LocalChapter>, String> {
    let path = PathBuf::from(path);
    let ffprobe = ffprobe_tool(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = ensure_in_library_roots(&path)?;
        let probe = probe_local_media_cached(&canonical, &ffprobe)?;
        Ok(parse_local_chapters(&probe))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Chapters in start order; ones with no usable times or no length are dropped.
fn parse_local_chapters(probe: &serde_json::Value) -> Vec<LocalChapter> {
    let secs = |c: &serde_json::Value, k: &str| {
        c.get(k)
            .and_then(|v| v.as_str().and_then(|s| s.parse::<f64>().ok()).or_else(|| v.as_f64()))
            .filter(|t| t.is_finite() && *t >= 0.0)
    };
    let mut out: Vec<LocalChapter> = probe
        .get("chapters")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| {
            let (start_sec, end_sec) = (secs(c, "start_time")?, secs(c, "end_time")?);
            (end_sec > start_sec).then(|| LocalChapter {
                start_sec,
                end_sec,
                title: c
                    .get("tags")
                    .and_then(|t| t.get("title"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|v| !v.is_empty())
                    .map(str::to_string),
            })
        })
        .collect();
    out.sort_by(|a, b| a.start_sec.total_cmp(&b.start_sec));
    out
}

/// The audio streams of a library file, so the player can offer a choice WebView2 can't make itself.
#[tauri::command]
async fn probe_local_audio(app: tauri::AppHandle, path: String) -> Result<Vec<LocalAudioTrack>, String> {
    let path = PathBuf::from(path);
    let ffprobe = ffprobe_tool(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = ensure_in_library_roots(&path)?;
        let probe = probe_local_media_cached(&canonical, &ffprobe)?;
        Ok(parse_local_audio_tracks(&probe))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn parse_local_audio_tracks(probe: &serde_json::Value) -> Vec<LocalAudioTrack> {
    let tag = |s: &serde_json::Value, k: &str| {
        s.get("tags")
            .and_then(|t| t.get(k))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    probe
        .get("streams")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter(|s| {
            s.get("codec_type")
                .and_then(serde_json::Value::as_str)
                .is_none_or(|t| t == "audio")
        })
        .enumerate()
        .map(|(i, s)| LocalAudioTrack {
            index: i as u32,
            codec: s.get("codec_name").and_then(serde_json::Value::as_str).unwrap_or("").to_string(),
            channels: s.get("channels").and_then(serde_json::Value::as_u64),
            language: tag(s, "language").filter(|l| l != "und"),
            title: tag(s, "title"),
            is_default: s
                .get("disposition")
                .and_then(|d| d.get("default"))
                .and_then(serde_json::Value::as_u64)
                == Some(1),
        })
        .collect()
}

#[tauri::command]
async fn prepare_local_media(
    app: tauri::AppHandle,
    path: String,
    audio_index: Option<u32>,
    force_remux: Option<bool>,
    start_at: Option<f64>,
    transcode_hevc: Option<bool>,
) -> Result<PreparedLocalMedia, String> {
    let raw_path = path.clone();
    let path = PathBuf::from(path);
    let cache_dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("local-media");
    std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
    register_local_media_cache_root(&cache_dir);
    let scope = app.asset_protocol_scope();
    scope.allow_directory(&cache_dir, true).map_err(|e| e.to_string())?;
    let ffmpeg = ffmpeg_tool(&app, "ffmpeg");
    let ffprobe = ffprobe_tool(&app)?;
    let app_handle = app.clone();
    let my_gen = LOCAL_PREPARE_GEN.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
    let stale_pid = {
        let mut slot = local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner());
        match *slot {
            Some((owner_gen, pid)) if owner_gen < my_gen => {
                *slot = None;
                Some(pid)
            }
            _ => None,
        }
    };
    if let Some(pid) = stale_pid {
        terminate_pid(pid);
    }
    tauri::async_runtime::spawn_blocking(move || {
        prepare_local_media_file(
            Some(app_handle),
            Some(raw_path),
            path,
            cache_dir,
            ffmpeg,
            ffprobe,
            audio_index,
            force_remux.unwrap_or(false),
            start_at,
            Some(my_gen),
            transcode_hevc.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct EmbeddedSubtitle {
    index: u64,
    codec: String,
    lang: Option<String>,
    title: Option<String>,
    is_default: bool,
    is_forced: bool,
    is_hearing_impaired: bool,
    is_text: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ExtractedSubtitle {
    format: String,
    content: String,
    path: String,
}

fn get_tag_ci(tags: Option<&serde_json::Map<String, serde_json::Value>>, key: &str) -> Option<String> {
    let map = tags?;
    map.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .and_then(|(_, v)| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn disposition_flag(disp: Option<&serde_json::Map<String, serde_json::Value>>, key: &str) -> bool {
    disp.and_then(|m| m.get(key))
        .map(|v| v.as_u64() == Some(1) || v.as_i64() == Some(1) || v.as_bool() == Some(true))
        .unwrap_or(false)
}

fn parse_ffprobe_subtitles(probe: &serde_json::Value) -> Vec<EmbeddedSubtitle> {
    probe
        .get("streams")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter(|s| {
            s.get("codec_type")
                .and_then(serde_json::Value::as_str)
                .map(|t| t == "subtitle")
                .unwrap_or(false)
        })
        .filter_map(|s| {
            let index = s.get("index").and_then(serde_json::Value::as_u64)?;
            let codec = s
                .get("codec_name")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let tags = s.get("tags").and_then(serde_json::Value::as_object);
            let disp = s.get("disposition").and_then(serde_json::Value::as_object);
            Some(EmbeddedSubtitle {
                index,
                is_text: is_text_sub_codec(&codec),
                codec,
                lang: get_tag_ci(tags, "language"),
                title: get_tag_ci(tags, "title"),
                is_default: disposition_flag(disp, "default"),
                is_forced: disposition_flag(disp, "forced"),
                is_hearing_impaired: disposition_flag(disp, "hearing_impaired"),
            })
        })
        .collect()
}

fn probe_subtitles_sync(canonical: &Path, ffprobe: &Path) -> Result<Vec<EmbeddedSubtitle>, String> {
    let parsed = probe_local_media_cached(canonical, ffprobe)?;
    Ok(parse_ffprobe_subtitles(&parsed))
}

/// What the player needs to know before it trusts a file on this PC: it is there, readable and
/// not empty. Answered from the filesystem, never through the loopback gateway, so a gateway that
/// is still starting (or a firewall blocking loopback) can't mark a download unavailable.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalMediaStatus {
    ok: bool,
    size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

fn local_media_status_sync(path: &Path, allowed_roots: &[PathBuf]) -> LocalMediaStatus {
    let fail = |reason: &str| LocalMediaStatus { ok: false, size: 0, reason: Some(reason.to_string()) };
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return fail("missing"),
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => return fail("permission"),
        Err(_) => return fail("unreachable"),
    };
    if !meta.is_file() {
        return fail("missing");
    }
    if meta.len() == 0 {
        return fail("empty");
    }
    if ensure_in_allowed_roots(path, allowed_roots).is_err() {
        return fail("outside-library");
    }
    // Opening proves we may read it (a file on a locked share or with denied ACLs fails here).
    if let Err(e) = std::fs::File::open(path) {
        return fail(if e.kind() == std::io::ErrorKind::PermissionDenied { "permission" } else { "unreachable" });
    }
    LocalMediaStatus { ok: true, size: meta.len(), reason: None }
}

#[tauri::command]
async fn local_media_status(path: String) -> Result<LocalMediaStatus, String> {
    let path = PathBuf::from(path);
    tauri::async_runtime::spawn_blocking(move || {
        let roots = all_allowed_roots()?;
        Ok(local_media_status_sync(&path, &roots))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod local_media_status_tests {
    use super::*;

    #[test]
    fn reports_missing_empty_outside_and_ok() {
        let root = std::env::temp_dir().join(format!("abx-lms-{}", std::process::id()));
        let inside = root.join("lib");
        let outside = root.join("elsewhere");
        std::fs::create_dir_all(&inside).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let roots = vec![std::fs::canonicalize(&inside).unwrap()];

        let missing = inside.join("nope.mkv");
        assert_eq!(local_media_status_sync(&missing, &roots).reason.as_deref(), Some("missing"));

        let empty = inside.join("empty.mkv");
        std::fs::write(&empty, b"").unwrap();
        assert_eq!(local_media_status_sync(&empty, &roots).reason.as_deref(), Some("empty"));

        let stray = outside.join("film.mkv");
        std::fs::write(&stray, b"data").unwrap();
        assert_eq!(local_media_status_sync(&stray, &roots).reason.as_deref(), Some("outside-library"));

        let good = inside.join("film.mkv");
        std::fs::write(&good, b"data").unwrap();
        let st = local_media_status_sync(&good, &roots);
        assert!(st.ok);
        assert_eq!(st.size, 4);

        let _ = std::fs::remove_dir_all(&root);
    }
}

#[tauri::command]
async fn probe_local_subtitles(app: tauri::AppHandle, path: String) -> Result<Vec<EmbeddedSubtitle>, String> {
    let ffprobe = ffprobe_tool(&app)?;
    let path = PathBuf::from(path);
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = ensure_in_library_roots(&path)?;
        probe_subtitles_sync(&canonical, &ffprobe)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn read_text_capped(path: &Path, max_bytes: u64) -> Result<String, String> {
    use std::io::Read;
    let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
    if meta.len() > max_bytes {
        return Err(format!("Subtitle file exceeds {} MiB limit", max_bytes / (1024 * 1024)));
    }
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.take(max_bytes + 1).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    if buf.len() as u64 > max_bytes {
        return Err(format!("Subtitle file exceeds {} MiB limit", max_bytes / (1024 * 1024)));
    }
    Ok(String::from_utf8(buf).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

fn extracted_sub_format_and_codec(codec: &str) -> (&'static str, &'static str) {
    match codec.trim().to_ascii_lowercase().as_str() {
        "ass" | "ssa" => ("ass", "ass"),
        _ => ("vtt", "webvtt"),
    }
}

fn extracted_sub_cache_key(canonical: &Path, size: u64, modified_nanos: u128, stream_index: u64, format: &str) -> u64 {
    stable_hash(&[
        canonical.to_string_lossy().as_bytes(),
        &size.to_le_bytes(),
        &modified_nanos.to_le_bytes(),
        &stream_index.to_le_bytes(),
        format.as_bytes(),
        b"abixcine-local-sub-v2",
    ])
}

fn extract_local_subtitle_sync(
    canonical: &Path,
    stream_index: u64,
    cache_dir: &Path,
    ffmpeg: &Path,
    ffprobe: &Path,
) -> Result<ExtractedSubtitle, String> {
    let streams = probe_subtitles_sync(canonical, ffprobe)?;
    let stream = streams
        .into_iter()
        .find(|s| s.index == stream_index)
        .ok_or_else(|| format!("Subtitle stream {stream_index} was not found"))?;
    if !stream.is_text {
        return Err(format!(
            "Subtitle stream {stream_index} ({}) is a bitmap subtitle and cannot be extracted as text",
            stream.codec
        ));
    }

    let (format, ffmpeg_codec) = extracted_sub_format_and_codec(&stream.codec);
    let metadata = std::fs::metadata(canonical).map_err(|e| e.to_string())?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|time| time.as_nanos())
        .unwrap_or_default();
    let hash = extracted_sub_cache_key(canonical, metadata.len(), modified, stream_index, format);
    let output = cache_dir.join(format!("{hash:016x}.{format}"));

    if output.metadata().map(|m| m.is_file() && m.len() > 0).unwrap_or(false) {
        let content = read_text_capped(&output, MAX_EXTRACTED_SUB_BYTES)?;
        return Ok(ExtractedSubtitle {
            format: format.to_string(),
            content,
            path: output.to_string_lossy().into_owned(),
        });
    }

    static PARTIAL_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = PARTIAL_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let partial = cache_dir.join(format!("{hash:016x}.partial.{}.{seq}.{format}", std::process::id()));
    let _ = std::fs::remove_file(&partial);

    let mut sub_cmd = background_command(ffmpeg);
    sub_cmd
        .args(["-hide_banner", "-nostdin", "-y", "-v", "error", "-i"])
        .arg(canonical)
        .arg("-map")
        .arg(format!("0:{stream_index}"))
        .args(["-c:s", ffmpeg_codec])
        .arg(&partial);
    let result = run_background_output(&mut sub_cmd)
        .map_err(|e| format!("Could not extract subtitle: {e}"))?;

    if !result.status.success() || !partial.metadata().map(|m| m.len() > 0).unwrap_or(false) {
        let _ = std::fs::remove_file(&partial);
        let detail = String::from_utf8_lossy(&result.stderr);
        let detail = detail.chars().rev().take(900).collect::<String>().chars().rev().collect::<String>();
        return Err(if detail.trim().is_empty() {
            format!("Could not extract subtitle stream {stream_index}")
        } else {
            format!("Could not extract subtitle: {}", detail.trim())
        });
    }

    let content = match read_text_capped(&partial, MAX_EXTRACTED_SUB_BYTES) {
        Ok(c) => c,
        Err(e) => {
            let _ = std::fs::remove_file(&partial);
            return Err(e);
        }
    };

    if let Err(e) = std::fs::rename(&partial, &output) {
        let _ = std::fs::remove_file(&partial);
        if !output.metadata().map(|m| m.is_file() && m.len() > 0).unwrap_or(false) {
            return Err(e.to_string());
        }
    }

    Ok(ExtractedSubtitle {
        format: format.to_string(),
        content,
        path: output.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
async fn extract_local_subtitle(
    app: tauri::AppHandle,
    path: String,
    stream_index: u64,
) -> Result<ExtractedSubtitle, String> {
    let cache_dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("local-subs");
    std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
    app.asset_protocol_scope()
        .allow_directory(&cache_dir, true)
        .map_err(|e| e.to_string())?;
    let ffmpeg = ffmpeg_tool(&app, "ffmpeg")?;
    let ffprobe = ffprobe_tool(&app)?;
    let path = PathBuf::from(path);
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = ensure_in_library_roots(&path)?;
        extract_local_subtitle_sync(&canonical, stream_index, &cache_dir, &ffmpeg, &ffprobe)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn validate_sidecar_filename(filename: &str) -> Result<String, String> {
    if filename.contains('\0') || filename.chars().any(|c| c.is_control()) {
        return Err("Invalid subtitle filename".into());
    }
    let name = filename.trim();
    if name.is_empty() {
        return Err("Subtitle filename cannot be empty".into());
    }
    if name.contains('/') || name.contains('\\') || name.contains(':') {
        return Err("Subtitle filename must not contain path separators".into());
    }
    if name.contains("..") || name == "." || name.ends_with('.') {
        return Err("Subtitle filename contains invalid path segments".into());
    }
    // Windows ignores trailing spaces, so "CON .srt" is the CON device too.
    let first_label = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    if matches!(
        first_label.as_str(),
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
    ) {
        return Err("Invalid reserved subtitle filename".into());
    }
    let p = Path::new(name);
    let mut comps = p.components();
    match (comps.next(), comps.next()) {
        (Some(std::path::Component::Normal(_)), None) => {}
        _ => return Err("Subtitle filename must be a plain file name".into()),
    }
    if p.file_name().and_then(|s| s.to_str()) != Some(name) {
        return Err("Subtitle filename must be a plain file name".into());
    }
    if !ext_in(p, SUB_EXTS) {
        return Err("Subtitle filename must end with .srt, .vtt, .ass, or .ssa".into());
    }
    Ok(name.to_string())
}

fn save_sidecar_subtitle_in_roots(
    video_path: &Path,
    filename: &str,
    content: &str,
    allowed_roots: &[PathBuf],
) -> Result<PathBuf, String> {
    if content.len() > MAX_SAVED_SUB_BYTES {
        return Err("Subtitle content exceeds 10 MiB limit".into());
    }
    let sanitized = validate_sidecar_filename(filename)?;
    let canonical_video = ensure_in_allowed_roots(video_path, allowed_roots)?;
    let parent = canonical_video
        .parent()
        .ok_or_else(|| "Video file has no parent directory".to_string())?;
    let canonical_parent = strip_verbatim_prefix(std::fs::canonicalize(parent).map_err(|e| e.to_string())?);
    if !canonical_parent.is_dir()
        || !allowed_roots
            .iter()
            .any(|root| canonical_parent.starts_with(strip_verbatim_prefix(root.clone())))
    {
        return Err("The requested folder is not inside a selected library folder".into());
    }
    let target = canonical_parent.join(&sanitized);
    if let Ok(meta) = std::fs::symlink_metadata(&target) {
        if meta.file_type().is_symlink() {
            return Err("Refusing to overwrite a symlink".into());
        }
    }
    std::fs::write(&target, content.as_bytes()).map_err(|e| e.to_string())?;
    Ok(target)
}

#[tauri::command]
async fn save_sidecar_subtitle(
    app: tauri::AppHandle,
    video_path: String,
    filename: String,
    content: String,
) -> Result<String, String> {
    let video_path = PathBuf::from(video_path);
    let saved = tauri::async_runtime::spawn_blocking(move || {
        let allowed_roots = all_allowed_roots()?;
        save_sidecar_subtitle_in_roots(&video_path, &filename, &content, &allowed_roots)
    })
    .await
    .map_err(|e| e.to_string())??;
    app.asset_protocol_scope()
        .allow_file(&saved)
        .map_err(|e| e.to_string())?;
    Ok(saved.to_string_lossy().into_owned())
}

#[cfg(debug_assertions)]
fn urlencoding_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Test-harness environment switches (`ABX_SNIFF_TEST`, `ABX_JS_TEST`, ...) only exist in debug
/// builds: in a release build they are always unset, so nothing on the machine can drive the app.
pub(crate) fn debug_env_var(name: &str) -> Option<std::ffi::OsString> {
    if cfg!(debug_assertions) {
        std::env::var_os(name)
    } else {
        None
    }
}

// Its callers are debug-only test hooks, so release builds never use it.
#[cfg_attr(not(debug_assertions), allow(dead_code))]
pub(crate) fn debug_env_string(name: &str) -> Result<String, std::env::VarError> {
    if cfg!(debug_assertions) {
        std::env::var(name)
    } else {
        Err(std::env::VarError::NotPresent)
    }
}

fn cleanup_before_exit(app: &tauri::AppHandle) {
    downloads::pause_all_on_exit();
    shield::close_all_sniff_windows(app);
    let pids: Vec<u32> = {
        let mut set = active_media_pids().lock().unwrap_or_else(|e| e.into_inner());
        set.drain().collect()
    };
    #[cfg(windows)]
    if !pids.is_empty() {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
        for pid in pids {
            // Terminate only PIDs spawned by AbixCine rather than invoking `taskkill /F /IM`.
            unsafe {
                if let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, pid) {
                    let _ = TerminateProcess(handle, 1);
                    let _ = CloseHandle(handle);
                }
            }
        }
    }
    #[cfg(not(windows))]
    let _ = pids;
}

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FullscreenState {
    pub(crate) active: bool,
    pub(crate) was_maximized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FullscreenOp {
    Noop(bool),
    Enter,
    Exit { restore_maximize: bool },
}

pub(crate) fn plan_fullscreen_transition(
    state: &mut FullscreenState,
    actual_full: bool,
    want_full: bool,
    is_currently_maximized: impl FnOnce() -> bool,
) -> FullscreenOp {
    state.active = actual_full;
    if want_full == actual_full {
        return FullscreenOp::Noop(actual_full);
    }
    if want_full {
        state.was_maximized = is_currently_maximized();
        state.active = true;
        FullscreenOp::Enter
    } else {
        let restore_maximize = std::mem::take(&mut state.was_maximized);
        state.active = false;
        FullscreenOp::Exit { restore_maximize }
    }
}

static FULLSCREEN_STATE: std::sync::Mutex<FullscreenState> =
    std::sync::Mutex::new(FullscreenState {
        active: false,
        was_maximized: false,
    });

#[cfg(windows)]
static SAVED_WINDOW_PLACEMENT: std::sync::Mutex<Option<windows::Win32::UI::WindowsAndMessaging::WINDOWPLACEMENT>> =
    std::sync::Mutex::new(None);

fn apply_window_fullscreen_on_main_thread(
    w: &tauri::WebviewWindow,
    fullscreen: bool,
) -> Result<bool, String> {
    let (op, was_maximized) = {
        let actual_full = w.is_fullscreen().unwrap_or(false);
        let mut st = FULLSCREEN_STATE.lock().unwrap_or_else(|e| e.into_inner());
        let op = plan_fullscreen_transition(&mut st, actual_full, fullscreen, || {
            w.is_maximized().unwrap_or(false)
        });
        (op, st.was_maximized)
    };
    let res = match op {
        FullscreenOp::Noop(active) => Ok(active),
        FullscreenOp::Enter => {
            #[cfg(windows)]
            {
                use windows::Win32::Foundation::HWND;
                use windows::Win32::UI::WindowsAndMessaging::{GetWindowPlacement, WINDOWPLACEMENT};
                if let Ok(raw_hwnd) = w.hwnd() {
                    let hwnd = HWND(raw_hwnd.0);
                    let mut wp = WINDOWPLACEMENT {
                        length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
                        ..Default::default()
                    };
                    if unsafe { GetWindowPlacement(hwnd, &mut wp) }.is_ok() {
                        if let Ok(mut slot) = SAVED_WINDOW_PLACEMENT.lock() {
                            *slot = Some(wp);
                        }
                    }
                }
                // Clear WS_MAXIMIZE before tao's set_fullscreen(true): tao-0.37 leaves MAXIMIZED
                // set in WindowFlags and calls ShowWindow(SW_MAXIMIZE) over borderless fullscreen,
                // which lets DWM/taskbar clip or misalign the fullscreen window.
                if was_maximized {
                    let _ = w.unmaximize();
                }
            }
            #[cfg(not(windows))]
            let _ = was_maximized;

            w.set_fullscreen(true).map_err(|e| e.to_string())?;

            #[cfg(windows)]
            {
                use windows::Win32::Foundation::HWND;
                use windows::Win32::UI::WindowsAndMessaging::{
                    SetWindowPos, HWND_TOP, SWP_FRAMECHANGED, SWP_SHOWWINDOW,
                };
                if let (Ok(raw_hwnd), Ok(Some(mon))) = (w.hwnd(), w.current_monitor()) {
                    let hwnd = HWND(raw_hwnd.0);
                    let pos = mon.position();
                    let size = mon.size();
                    unsafe {
                        let _ = SetWindowPos(
                            hwnd,
                            Some(HWND_TOP),
                            pos.x,
                            pos.y,
                            size.width as i32,
                            size.height as i32,
                            SWP_FRAMECHANGED | SWP_SHOWWINDOW,
                        );
                    }
                }
            }

            let actual = w.is_fullscreen().unwrap_or(true);
            let _ = w.emit("abx://fullscreen-changed", actual);
            Ok(actual)
        }
        FullscreenOp::Exit { restore_maximize } => {
            w.set_fullscreen(false).map_err(|e| e.to_string())?;

            #[cfg(windows)]
            {
                use windows::Win32::Foundation::HWND;
                use windows::Win32::UI::WindowsAndMessaging::{
                    SetWindowPlacement, SetWindowPos, SWP_FRAMECHANGED, SWP_NOMOVE, SWP_NOSIZE,
                    SWP_NOZORDER, SWP_SHOWWINDOW, SW_SHOWMAXIMIZED, SW_SHOWNORMAL,
                };
                let saved = SAVED_WINDOW_PLACEMENT
                    .lock()
                    .ok()
                    .and_then(|mut slot| slot.take());
                if let Ok(raw_hwnd) = w.hwnd() {
                    let hwnd = HWND(raw_hwnd.0);
                    if let Some(mut wp) = saved {
                        wp.length = std::mem::size_of::<windows::Win32::UI::WindowsAndMessaging::WINDOWPLACEMENT>() as u32;
                        wp.showCmd = if restore_maximize {
                            SW_SHOWMAXIMIZED.0 as u32
                        } else {
                            SW_SHOWNORMAL.0 as u32
                        };
                        unsafe {
                            let _ = SetWindowPlacement(hwnd, &wp);
                        }
                    }
                }
                if restore_maximize {
                    if !w.is_maximized().unwrap_or(false) {
                        let _ = w.maximize();
                    }
                } else if w.is_maximized().unwrap_or(false) {
                    let _ = w.unmaximize();
                }
                if let Ok(raw_hwnd) = w.hwnd() {
                    let hwnd = HWND(raw_hwnd.0);
                    unsafe {
                        let _ = SetWindowPos(
                            hwnd,
                            None,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW,
                        );
                    }
                }
            }
            #[cfg(not(windows))]
            if restore_maximize && !w.is_maximized().unwrap_or(false) {
                let _ = w.maximize();
            }

            let actual = w.is_fullscreen().unwrap_or(false);
            let _ = w.emit("abx://fullscreen-changed", actual);
            Ok(actual)
        }
    };
    res
}

#[cfg(windows)]
pub(crate) fn sync_webview_fullscreen(window: &tauri::WebviewWindow, fullscreen: bool) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        let _ = apply_window_fullscreen_on_main_thread(&w, fullscreen);
    });
}

#[tauri::command]
async fn get_window_fullscreen(window: tauri::WebviewWindow) -> Result<bool, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let w = window.clone();
    window
        .run_on_main_thread(move || {
            // Pure read: never wipe `was_maximized` or `SAVED_WINDOW_PLACEMENT` during transient
            // window transitions, or exiting fullscreen loses the user's maximized restore state.
            let res = w.is_fullscreen().map_err(|e| e.to_string());
            let _ = tx.send(res);
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|_| "window closed before fullscreen query".to_string())?
}

#[tauri::command]
async fn set_window_fullscreen(window: tauri::WebviewWindow, fullscreen: bool) -> Result<bool, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let w = window.clone();
    window
        .run_on_main_thread(move || {
            let res = apply_window_fullscreen_on_main_thread(&w, fullscreen);
            let _ = tx.send(res);
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|_| "window closed during fullscreen change".to_string())?
}

#[tauri::command]
fn prepare_for_update_exit(app: tauri::AppHandle) {
    // The updater ends the process itself once the installer starts, past Tauri's exit events.
    diagnostics::log("exiting for update");
    cleanup_before_exit(&app);
}

/// The portable zip carries `portable.txt` beside the program (see release.yml). The installer would
/// put a second copy elsewhere and leave this one old, so such a copy is sent to the new zip instead.
#[tauri::command]
fn is_portable() -> bool {
    std::env::current_exe().is_ok_and(|exe| exe.with_file_name("portable.txt").is_file())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before anything else: panic hook, startup.log, safe-graphics decision (see diagnostics.rs).
    let startup = diagnostics::init();
    #[cfg(windows)]
    diagnostics::require_webview();
    let mut context = tauri::generate_context!();
    // One argument string for every webview (WebView2 shares a browser per data folder); in safe
    // graphics mode it also turns GPU compositing off.
    for w in context.config_mut().app.windows.iter_mut() {
        w.additional_browser_args = Some(diagnostics::browser_args().to_string());
    }
    if startup.safe_mode {
        diagnostics::log(format!("webview args: {}", diagnostics::browser_args()));
    }
    let mut builder = tauri::Builder::default();
    // A second launch (e.g. from the Start menu while it's open) focuses the existing window.
    // The debug sniff harness runs alongside an installed copy, so it skips this.
    if debug_env_var("ABX_SNIFF_TEST").is_none() && debug_env_var("ABX_JS_TEST").is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            diagnostics::second_launch();
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            } else {
                diagnostics::log("second launch found no main window: exiting");
                app.exit(0);
            }
        }));
    }
    let result = builder
        .on_window_event(|window, event| {
            if window.label() == "main"
                && matches!(
                    event,
                    tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
                )
            {
                // Every way the app ends is written to startup.log, so a quiet exit in a user's
                // session can be told apart from a crash.
                diagnostics::log(match event {
                    tauri::WindowEvent::Destroyed => "main window destroyed: exiting",
                    _ => "main window close requested",
                });
                let app = window.app_handle().clone();
                cleanup_before_exit(&app);
                if matches!(event, tauri::WindowEvent::Destroyed) {
                    app.exit(0);
                }
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Direct streams play through this scheme (see stream.rs).
        .register_asynchronous_uri_scheme_protocol("abxs", |ctx, req, responder| {
            // Only the app's own window may use the proxy. Hidden `sniff-*` windows run untrusted
            // embed pages, which must not be able to fetch through it.
            if ctx.webview_label() != "main" {
                responder.respond(
                    tauri::http::Response::builder()
                        .status(tauri::http::StatusCode::FORBIDDEN)
                        .body(Vec::new())
                        .unwrap(),
                );
                return;
            }
            tauri::async_runtime::spawn(async move { responder.respond(stream::handle(req).await) });
        })
        .setup(|app| {
            diagnostics::log("setup");
            // Zero-copy loopback transport for proxied streams (gateway.rs); abxs: stays as fallback.
            gateway::start();
            torrent::clear_leftovers(app.handle());
            if let Ok(cache) = app.path().app_cache_dir() {
                let previews = cache.join("trickplay");
                std::thread::spawn(move || trickplay::init(previews));
                let dir = cache.join("local-media");
                register_local_media_cache_root(&dir);
                std::thread::spawn(move || {
                    sweep_partials(&dir);
                    prune_local_media_cache(&dir, LOCAL_MEDIA_CACHE_CAP_BYTES, &protected_cache_paths(Vec::new()));
                });
            }
            // Ad, tracker and pop-up shield on the main window, covering every embedded frame.
            if let Some(w) = app.get_webview_window("main") {
                let w_fs = w.clone();
                let _ = w.with_webview(move |pw| {
                    shield::install(&pw, true, None);
                    shield::install_fullscreen_sync(&pw, w_fs);
                });
            }
            // Debug harness: ABX_JS_TEST="<js expression returning a promise of a string>" runs in the
            // main window once the app has loaded; the result is written to the URL hash and printed.
            #[cfg(debug_assertions)]
            if let Ok(js) = debug_env_string("ABX_JS_TEST") {
                let h = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(6)).await;
                    if let Some(w) = h.get_webview_window("main") {
                        let wrapped = format!("Promise.resolve().then(async () => {{ return String(await ({js})); }}).catch(e => 'ERR ' + (e && e.stack || e)).then(r => history.replaceState(null, '', '#RESULT=' + encodeURIComponent(r)))");
                        // Re-run until the page is up and the hooks exist (dev server may still be compiling).
                        let wrapped = format!("if (window.__abx && !window.__abxRan) {{ window.__abxRan = 1; {wrapped}; }}");
                        for i in 0..120 {
                            if i % 3 == 0 {
                                let _ = w.eval(&wrapped);
                            }
                            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                            if debug_env_var("ABX_JS_VERBOSE").is_some() {
                                println!("JSURL {:?}", w.url().map(|u| u.to_string()));
                            }
                            if let Some(f) = w.url().ok().and_then(|u| u.fragment().map(|f| f.to_string())) {
                                if let Some(r) = f.strip_prefix("RESULT=") {
                                    println!("JSRESULT {}", urlencoding_decode(r));
                                    break;
                                }
                            }
                        }
                    }
                    h.exit(0);
                });
            }
            // Debug harness: ABX_SNIFF_TEST="url|url" sniffs each URL, prints the result, exits.
            #[cfg(debug_assertions)]
            if let Ok(list) = debug_env_string("ABX_SNIFF_TEST") {
                let h = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    // ABX_SNIFF_PARALLEL: run them all at once, like the app's race does.
                    if std::env::var_os("ABX_SNIFF_PARALLEL").is_some() {
                        let t = std::time::Instant::now();
                        let jobs: Vec<_> = list
                            .split('|')
                            .map(|u| {
                                let (h, u) = (h.clone(), u.to_string());
                                tauri::async_runtime::spawn(async move {
                                    let r = shield::sniff_media(h, u.clone(), Some(12_000), None).await.ok().flatten();
                                    (u, r.is_some())
                                })
                            })
                            .collect();
                        for j in jobs {
                            if let Ok((u, ok)) = j.await {
                                println!("SNIFF {u} found={ok} at {}ms", t.elapsed().as_millis());
                            }
                        }
                        h.exit(0);
                        return;
                    }
                    for u in list.split('|') {
                        let t = std::time::Instant::now();
                        let r = shield::sniff_media(h.clone(), u.to_string(), Some(16_000), None).await;
                        let found = r.ok().flatten();
                        println!("SNIFF {} {}ms {:?}", u, t.elapsed().as_millis(), found.as_ref().map(|s| (s.kind, &s.url[..s.url.len().min(80)])));
                        // Push the stream through the real proxy: playlist, then one nested hop, then bytes.
                        if let Some(s) = found {
                            let mut next = stream::proxy_path(&s.url, &s.headers);
                            for hop in 0..3 {
                                let req = tauri::http::Request::builder().uri(format!("http://abxs.localhost{next}")).body(Vec::new()).unwrap();
                                let res = stream::handle(req).await;
                                let body = res.body();
                                let text = String::from_utf8_lossy(&body[..body.len().min(4000)]).to_string();
                                println!("  hop{hop} status={} bytes={} head={:?}", res.status(), body.len(), text.chars().take(40).collect::<String>());
                                if std::env::var_os("ABX_DUMP").is_some() && text.starts_with("#EXTM3U") {
                                    for l in text.lines().take(14) { println!("    | {}", &l[..l.len().min(150)]); }
                                }
                                let full = String::from_utf8_lossy(body).to_string();
                                match full.lines().find(|l| l.starts_with("http://abxs.localhost/p?")) {
                                    Some(l) => next = l.trim_start_matches("http://abxs.localhost").to_string(),
                                    None => break,
                                }
                            }
                        }
                    }
                    // The webview itself must be able to read the proxy scheme (that's what hls.js does).
                    if let (Some(w), Ok(u)) = (h.get_webview_window("main"), debug_env_string("ABX_WEBVIEW_TEST")) {
                        if let Ok(Some(s)) = shield::sniff_media(h.clone(), u, Some(16_000), None).await {
                            let p = stream::proxy_path(&s.url, &s.headers);
                            let js = format!("fetch('http://abxs.localhost{p}').then(r=>r.text().then(t=>history.replaceState(null,'','#WV-'+r.status+'-'+t.length+'-'+encodeURIComponent(t.slice(0,7))))).catch(e=>history.replaceState(null,'','#WVERR-'+encodeURIComponent(String(e))))");
                            let _ = w.eval(&js);
                            tokio::time::sleep(std::time::Duration::from_secs(6)).await;
                            println!("SNIFF webview {:?}", w.url().map(|u| u.fragment().map(|f| f.to_string())));
                        }
                    }
                    println!("SNIFF blocked={}", shield::shield_stats());
                    h.exit(0);
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            scan_library,
            prepare_local_media,
            cancel_local_prepare,
            remote_media::probe_remote_media,
            remote_media::start_remote_media,
            remote_media::remote_media_covers,
            remote_media::stop_remote_media,
            prewarm_local_media,
            cancel_local_prewarm,
            disk_free_bytes,
            media_cache_usage,
            clear_media_cache,
            probe_local_audio,
            probe_local_chapters,
            trickplay::trickplay_start,
            trickplay::trickplay_sheet,
            trickplay::trickplay_stop,
            probe_local_subtitles,
            local_media_status,
            extract_local_subtitle,
            save_sidecar_subtitle,
            compute_oshash,
            stream::http_fetch,
            stream::http_fetch_bytes,
            shield::sniff_media,
            shield::cancel_sniff,
            shield::shield_stats,
            shield::open_external,
            torrent::torrent_is_supported,
            torrent::torrent_start_stream,
            torrent::torrent_status,
            torrent::torrent_stop,
            downloads::download_default_dir,
            downloads::download_init_root,
            downloads::download_migrate_root,
            downloads::download_start,
            pace::download_pace,
            library_db::library_copy_put,
            library_db::library_copy_load,
            snap::place_max_button,
            downloads::download_pause,
            downloads::download_pause_all,
            downloads::download_resume,
            downloads::download_resume_all,
            downloads::download_resume_interrupted,
            downloads::download_switch_source,
            downloads::download_cancel,
            downloads::download_cancel_all,
            downloads::download_resolve_quality,
            downloads::download_remove,
            downloads::download_clear_failed,
            downloads::download_list,
            downloads::download_open_folder,
            downloads::download_organize_vault,
            prepare_for_update_exit,
            is_portable,
            get_window_fullscreen,
            set_window_fullscreen,
            diagnostics::app_ready,
            gateway::stream_gateway,
            diagnostics::reset_safe_mode,
            diagnostics::enable_safe_mode,
            diagnostics::reveal_log,
            diagnostics::log_frontend_error
        ])
        .build(context)
        .map(|app| {
            app.run(|_app, event| match event {
                tauri::RunEvent::ExitRequested { code, .. } => diagnostics::log(format!("exit requested (code {code:?})")),
                tauri::RunEvent::Exit => diagnostics::log("exit"),
                _ => {}
            })
        });
    if let Err(e) = result {
        diagnostics::fatal(
            "AbixCine couldn't start",
            &format!(
                "The app window could not be created ({e}).\n\nIf this keeps happening, start AbixCine with \
                 --safe-mode, or update your graphics driver and the Microsoft Edge WebView2 Runtime."
            ),
        );
    }
}

#[cfg(test)]
mod fullscreen_transition_tests {
    use super::*;

    #[test]
    fn enter_and_exit_preserve_maximize_idempotently() {
        let mut st = FullscreenState::default();

        // Enter fullscreen while window is maximized -> remembers maximize without unmaximizing first.
        assert_eq!(
            plan_fullscreen_transition(&mut st, false, true, || true),
            FullscreenOp::Enter
        );
        assert!(st.active);
        assert!(st.was_maximized);

        // Second enter call while already fullscreen is a no-op and must not wipe was_maximized.
        assert_eq!(
            plan_fullscreen_transition(&mut st, true, true, || false),
            FullscreenOp::Noop(true)
        );
        assert!(st.was_maximized);

        // Exit fullscreen restores maximize once and clears was_maximized.
        assert_eq!(
            plan_fullscreen_transition(&mut st, true, false, || false),
            FullscreenOp::Exit { restore_maximize: true }
        );
        assert!(!st.active);
        assert!(!st.was_maximized);

        // Duplicate exit call (e.g. Player.leave + App route effect) is a no-op.
        assert_eq!(
            plan_fullscreen_transition(&mut st, false, false, || true),
            FullscreenOp::Noop(false)
        );

        // Enter from non-maximized window -> exit does NOT maximize.
        assert_eq!(
            plan_fullscreen_transition(&mut st, false, true, || false),
            FullscreenOp::Enter
        );
        assert_eq!(
            plan_fullscreen_transition(&mut st, true, false, || false),
            FullscreenOp::Exit { restore_maximize: false }
        );
    }
}

/// Windows only starts a program that uses Tauri's dialogs when it asks for version 6 of the common
/// controls. The app does so in its manifest (build.rs); test programs get none, so they ask here.
#[cfg(all(test, windows, target_env = "msvc"))]
#[used]
#[link_section = ".drectve"]
static COMMON_CONTROLS_FOR_TESTS: [u8; 168] = *b" /MANIFESTDEPENDENCY:\"type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'\" ";
