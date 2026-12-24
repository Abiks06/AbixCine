//! Subtitles inside or beside a local video: listing, extracting and saving them.

use super::*;

pub(crate) const MAX_EXTRACTED_SUB_BYTES: u64 = 20 * 1024 * 1024;

pub(crate) const MAX_SAVED_SUB_BYTES: usize = 10 * 1024 * 1024;

pub(crate) fn is_text_sub_codec(codec: &str) -> bool {
    matches!(
        codec.trim().to_ascii_lowercase().as_str(),
        "subrip" | "srt" | "ass" | "ssa" | "webvtt" | "mov_text" | "text"
    )
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EmbeddedSubtitle {
    pub(crate) index: u64,
    pub(crate) codec: String,
    pub(crate) lang: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) is_default: bool,
    pub(crate) is_forced: bool,
    pub(crate) is_hearing_impaired: bool,
    pub(crate) is_text: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExtractedSubtitle {
    pub(crate) format: String,
    pub(crate) content: String,
    pub(crate) path: String,
}

pub(crate) fn get_tag_ci(tags: Option<&serde_json::Map<String, serde_json::Value>>, key: &str) -> Option<String> {
    let map = tags?;
    map.iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .and_then(|(_, v)| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub(crate) fn disposition_flag(disp: Option<&serde_json::Map<String, serde_json::Value>>, key: &str) -> bool {
    disp.and_then(|m| m.get(key))
        .map(|v| v.as_u64() == Some(1) || v.as_i64() == Some(1) || v.as_bool() == Some(true))
        .unwrap_or(false)
}

pub(crate) fn parse_ffprobe_subtitles(probe: &serde_json::Value) -> Vec<EmbeddedSubtitle> {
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

pub(crate) fn probe_subtitles_sync(canonical: &Path, ffprobe: &Path) -> Result<Vec<EmbeddedSubtitle>, String> {
    let parsed = probe_local_media_cached(canonical, ffprobe)?;
    Ok(parse_ffprobe_subtitles(&parsed))
}

/// What the player needs to know before it trusts a file on this PC: it is there, readable and
/// not empty. Answered from the filesystem, never through the loopback gateway, so a gateway that
/// is still starting (or a firewall blocking loopback) can't mark a download unavailable.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalMediaStatus {
    pub(crate) ok: bool,
    pub(crate) size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
}

pub(crate) fn local_media_status_sync(path: &Path, allowed_roots: &[PathBuf]) -> LocalMediaStatus {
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
pub(crate) async fn local_media_status(path: String) -> Result<LocalMediaStatus, String> {
    let path = PathBuf::from(path);
    tauri::async_runtime::spawn_blocking(move || {
        let roots = all_allowed_roots()?;
        Ok(local_media_status_sync(&path, &roots))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod local_media_status_tests;

#[tauri::command]
pub(crate) async fn probe_local_subtitles(app: tauri::AppHandle, path: String) -> Result<Vec<EmbeddedSubtitle>, String> {
    let ffprobe = ffprobe_tool(&app)?;
    let path = PathBuf::from(path);
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = ensure_in_library_roots(&path)?;
        probe_subtitles_sync(&canonical, &ffprobe)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn read_text_capped(path: &Path, max_bytes: u64) -> Result<String, String> {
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

pub(crate) fn extracted_sub_format_and_codec(codec: &str) -> (&'static str, &'static str) {
    match codec.trim().to_ascii_lowercase().as_str() {
        "ass" | "ssa" => ("ass", "ass"),
        _ => ("vtt", "webvtt"),
    }
}

pub(crate) fn extracted_sub_cache_key(canonical: &Path, size: u64, modified_nanos: u128, stream_index: u64, format: &str) -> u64 {
    stable_hash(&[
        canonical.to_string_lossy().as_bytes(),
        &size.to_le_bytes(),
        &modified_nanos.to_le_bytes(),
        &stream_index.to_le_bytes(),
        format.as_bytes(),
        b"abixcine-local-sub-v2",
    ])
}

pub(crate) fn extract_local_subtitle_sync(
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
pub(crate) async fn extract_local_subtitle(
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

pub(crate) fn validate_sidecar_filename(filename: &str) -> Result<String, String> {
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

pub(crate) fn save_sidecar_subtitle_in_roots(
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
pub(crate) async fn save_sidecar_subtitle(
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
