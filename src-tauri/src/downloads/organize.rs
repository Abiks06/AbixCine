//! "Tidy folders": every video in the downloads folder in its place and on the list.

use super::*;

pub(super) fn is_vault_video_path(path: &Path) -> bool {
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

pub(super) fn collect_vault_videos(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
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

pub(super) fn entry_req_for_organize(entry: &DownloadedEntry) -> DownloadStartReq {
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
        picked: false,
        poster_url: None,
        backdrop_url: None,
        logo_url: None,
        media_snapshot: serde_json::json!({}),
    }
}

pub(super) fn prune_empty_vault_dirs(dir: &Path, root: &Path) {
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
pub(super) fn unlisted_job_paths(job: &DownloadJob) -> Vec<String> {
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
pub(super) fn merge_tidied(live: &[DownloadedEntry], jobs: &[DownloadJob], before: &HashSet<String>, tidied: Vec<DownloadedEntry>) -> Vec<DownloadedEntry> {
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

/// A file changed this recently may still be on its way in (somebody is copying it).
const STILL_ARRIVING: Duration = Duration::from_secs(60);

fn may_still_be_arriving(path: &Path) -> bool {
    let changed = path.metadata().and_then(|m| m.modified()).ok();
    changed.and_then(|t| t.elapsed().ok()).is_some_and(|age| age < STILL_ARRIVING)
}

/// Lists videos the viewer put in the folder, where they are: nothing is moved or renamed.
/// `unasked`: the app is looking by itself, so files still being copied wait for the next time.
/// Returns how many files are new, or were found again in another place.
pub(crate) fn adopt_found_files(
    root: &Path,
    items: &mut Vec<DownloadedEntry>,
    jobs: &[DownloadJob],
    ffprobe: Option<&Path>,
    unasked: bool,
) -> usize {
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
        if unasked && may_still_be_arriving(&video_path) {
            continue;
        }
        // A file the viewer moved to another folder here: the same one, not a new one.
        let size = video_path.metadata().map(|m| m.len()).unwrap_or(0);
        let name = video_path.file_name();
        if let Some(it) = items
            .iter_mut()
            .find(|it| size > 0 && it.file_size == size && !Path::new(&it.file_path).is_file() && Path::new(&it.file_path).file_name() == name)
        {
            it.file_path = clean_native_path(&video_path.to_string_lossy()).to_string_lossy().into_owned();
            it.missing = false;
            it.subtitle_paths = discover_sidecars_for_video(&video_path);
            indexed_paths.insert(norm_v);
            continue;
        }
        let parsed = parse_vault_filename(&video_path, root);
        let probed = ffprobe
            .and_then(|fp| probe_media_with_ffprobe(fp, &video_path))
            .unwrap_or_default();
        let final_q = probed.quality.or(parsed.quality);
        let q_verified = probed.quality.is_some();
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
            episode_title: parsed.episode_title,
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
            file_size: size,
            subtitle_paths,
            poster_path: None,
            backdrop_path: None,
            logo_path: None,
            downloaded_at: now,
            media_snapshot: serde_json::json!({}),
            missing: false,
        });
        indexed_paths.insert(norm_v);
        adopted_files += 1;
    }
    adopted_files
}

/// "Tidy folders": lists what is there, then moves every file to its place.
pub(crate) fn organize_vault_root(
    root: &Path,
    items: &mut Vec<DownloadedEntry>,
    jobs: &mut [DownloadJob],
    ffprobe: Option<&Path>,
) -> (usize, usize) {
    let adopted_files = adopt_found_files(root, items, jobs, ffprobe, false);
    let mut moved_files = 0usize;
    let mut path_updates: Vec<(String, String)> = Vec::new();
    for it in items.iter_mut() {
        let cur_path = clean_native_path(&it.file_path);
        if !cur_path.is_file() {
            continue;
        }
        // Its place would be named after an episode nobody knows the number of, or "Untitled".
        if (!it.is_film && it.episode.is_none()) || it.title == "Untitled" {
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
