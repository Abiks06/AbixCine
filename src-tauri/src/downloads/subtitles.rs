//! Subtitles beside a downloaded video: fetching them, and finding the ones already there.

use super::*;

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

pub(super) async fn download_hls_subtitle_rendition(uri: &str, headers: &Hdrs) -> Option<Vec<u8>> {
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
    let bytes = stream::body_up_to(res, MAX_SUBTITLE_BYTES).await.ok()?;
    if bytes.is_empty() || looks_like_html_error(&bytes) {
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
            let b = stream::body_up_to(r, 2 * 1024 * 1024).await.ok()?;
            if b.is_empty() || looks_like_html_error(&b) {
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

pub(super) struct CachedDirListing {
    pub(super) single_video_in_dir: bool,
    pub(super) sub_files: Vec<PathBuf>,
    pub(super) subfolders: Vec<Vec<PathBuf>>,
}

pub(super) fn read_dir_listing_cached<'a>(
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

pub(super) fn discover_sidecars_for_video_cached(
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

pub(super) fn merge_sidecar_paths(existing: &mut Vec<String>, extra: Vec<String>) -> bool {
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

/// A subtitle's language, as the key it is compared by and as the part of a file name it becomes. The
/// server chose the words, so nothing in them may lead out of the film's folder.
pub(super) fn lang_for_file(raw: &str) -> (String, String) {
    let clean = sanitize_component(if raw.trim().is_empty() { "und" } else { raw }).to_ascii_lowercase();
    let key = norm_sub_lang_key(&clean);
    let tag = if key.is_empty() { clean } else { key.clone() };
    (key, tag)
}

pub(super) async fn download_sidecar_subtitles(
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
                    Ok(res) if res.status().is_success() => match stream::body_up_to(res, MAX_SUBTITLE_BYTES).await {
                        Ok(bytes) if !bytes.is_empty() && !looks_like_html_error(&bytes) => Some(bytes),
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
        let (lang_norm, lang_tag) = lang_for_file(&sub.lang);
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
            let (lang_norm, lang_tag) = lang_for_file(raw_l);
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
