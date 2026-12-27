//! Scanning the viewer's folders for videos and the subtitles beside them.

use super::*;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LibFile {
    pub(crate) path: String,
    pub(crate) name: String,
    pub(crate) size: u64,
    /// When it was put there or last changed, in milliseconds: "recently added" goes by it.
    pub(crate) added_at: Option<u64>,
    /// Sidecar subtitle files next to the video whose name starts with the video's
    /// ("Movie.srt", "Movie.en.srt", "Movie.English.forced.vtt").
    pub(crate) subs: Vec<String>,
}

pub(crate) const VIDEO_EXTS: &[&str] = &["mp4", "m4v", "webm", "mkv", "mov", "ts", "m3u8"];

pub(crate) const SUB_EXTS: &[&str] = &["srt", "vtt", "ass", "ssa"];

pub(crate) const SUB_DIRS: &[&str] = &["subs", "subtitles", "sub"];

pub(crate) const MAX_DEPTH: u32 = 8;

/// Stop listing past this many files; a library bigger than this is almost certainly a wrong folder.
pub(crate) const MAX_FILES: usize = 50_000;

/// `.ts` is also TypeScript: only count it as video (MPEG-TS) when it's big enough to be one.
pub(crate) const MIN_TS_BYTES: u64 = 1_000_000;

pub(crate) fn ext_in(path: &Path, list: &[&str]) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| list.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

pub(crate) fn is_hidden_name(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.starts_with('.') || n.starts_with('$'))
        .unwrap_or(false)
}

pub(crate) fn is_sub_folder_name(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .map(|n| SUB_DIRS.contains(&n.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

pub(crate) fn is_video_file_entry(path: &Path, entry: &std::fs::DirEntry) -> Option<u64> {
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

pub(crate) fn is_sub_tag_token(tok: &str) -> bool {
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
pub(crate) fn sidecar_matches_stem(sub_stem: &str, video_stem: &str) -> bool {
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
pub(crate) fn is_sample_name(path: &Path) -> bool {
    path.file_stem()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .is_some_and(|s| s == "sample" || s.starts_with("sample") || s.ends_with("sample") || s.contains("-sample") || s.contains(".sample"))
}

pub(crate) fn collect_sub_folder(sub_dir: &Path) -> (Vec<PathBuf>, Vec<(String, Vec<PathBuf>)>) {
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

pub(crate) fn push_unique_sub(subs: &mut Vec<String>, path: &Path) {
    let s = path.to_string_lossy().into_owned();
    if !subs.contains(&s) {
        subs.push(s);
    }
}

pub(crate) fn attach_matching_subs(out_subs: &mut Vec<String>, candidates: &[PathBuf], video_stem: &str, lone: bool) {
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

/// A copied file keeps its old "modified" date and gets a new "created" one: the later of the two.
fn added_at(entry: &std::fs::DirEntry) -> Option<u64> {
    let meta = entry.metadata().ok()?;
    let ms = |t: std::io::Result<std::time::SystemTime>| {
        t.ok()?
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .map(|d| d.as_millis() as u64)
    };
    ms(meta.created()).max(ms(meta.modified()))
}

pub(crate) fn walk(dir: &Path, out: &mut Vec<LibFile>, seen: &mut HashSet<PathBuf>, depth: u32) {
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
                added_at: added_at(&entry),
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
pub(crate) struct ScanResult {
    pub(crate) files: Vec<LibFile>,
    /// Folders that couldn't be read (unplugged drive, no permission), so the UI can say so.
    pub(crate) errors: Vec<ScanError>,
}

#[derive(Serialize)]
pub(crate) struct ScanError {
    pub(crate) path: String,
    pub(crate) message: String,
}

/// Recursively list video files under the given folders. Runs off the UI thread.
///
/// The asset protocol starts with an empty scope (see tauri.conf.json); only folders the user
/// chose as library folders are opened to it here, so the webview can never read arbitrary files.
#[tauri::command]
pub(crate) async fn scan_library(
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
