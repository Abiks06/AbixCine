//! Running one download from start to finish: direct files, HLS and DASH.

use super::*;

impl DownloadManager {
    pub(super) async fn run_job(&self, mut job: DownloadJob, sig: JobSignals) {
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
                    match self.maybe_remux_direct_to_preferred_format(&job, &path, size, &sig).await {
                        Ok((conv_path, conv_size)) => {
                            self.note_finished(&mut job, &conv_path, &subs);
                            Ok((conv_path, conv_size, subs))
                        }
                        Err(stop) => Err(stop),
                    }
                }
                Err(stop) => Err(stop),
            };
            let outcome = match outcome {
                Err(JobStop::Failed(msg)) if !is_local_fatal_error(&msg) => {
                    match self.ride_out_outage(&job, &msg, &mut tries, &sig).await {
                        Ok(true) => {
                            // The part already saved counts, with the size it was started with.
                            let g = self.state.lock();
                            if let Some(j) = g.jobs.iter().find(|j| j.id == job.id) {
                                job = j.clone();
                            }
                            continue;
                        }
                        Ok(false) => {
                            tries = SameServerTries::default();
                            crate::diagnostics::log(format!(
                                "download: {} gave up{}: {}",
                                job.provider_id,
                                if job.picked { ", picked by the viewer" } else { "" },
                                crate::diagnostics::redact_secrets(&msg).chars().take(200).collect::<String>()
                            ));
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
                                    let mut g = self.state.lock();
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
                                    g.save_on_unlock();
                                    out
                                };
                                if let Some(v) = view {
                                    self.emit_job(&v);
                                }
                            }
                            JobStop::Cancelled => {
                                cleanup_job_artifacts(&job);
                                let view = {
                                    let mut g = self.state.lock();
                                    g.pending_replace.remove(&job.id);
                                    let mut out = None;
                                    if let Some(pos) = g.jobs.iter().position(|j| j.id == job.id) {
                                        let mut removed = g.jobs.remove(pos);
                                        removed.status = DownloadStatus::Cancelled;
                                        removed.stage = Some("Cancelled".into());
                                        out = Some(DownloadJobView::from(&removed));
                                    }
                                    g.save_on_unlock();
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

                    let (mut subtitle_paths, art) = tokio::join!(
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
                            job.logo_url.as_deref(),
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
                                    let mut g = self.state.lock();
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
                                    g.save_on_unlock();
                                    out
                                };
                                if let Some(v) = view {
                                    self.emit_job(&v);
                                }
                            }
                            JobStop::Cancelled => {
                                let view = {
                                    let mut g = self.state.lock();
                                    g.pending_replace.remove(&job.id);
                                    let mut out = None;
                                    if let Some(pos) = g.jobs.iter().position(|j| j.id == job.id) {
                                        let mut removed = g.jobs.remove(pos);
                                        removed.status = DownloadStatus::Cancelled;
                                        removed.stage = Some("Cancelled".into());
                                        out = Some(DownloadJobView::from(&removed));
                                    }
                                    g.save_on_unlock();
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
                        for p in [&art.poster, &art.backdrop, &art.logo].into_iter().flatten() {
                            let _ = scope.allow_file(Path::new(p));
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
                        poster_path: art.poster,
                        backdrop_path: art.backdrop,
                        logo_path: art.logo,
                        downloaded_at: now_ms(),
                        media_snapshot: job.media_snapshot.clone(),
                        missing: false,
                    };
                    let mut superseded = Vec::new();
                    let mut remaining = Vec::new();
                    let view = {
                        let mut g = self.state.lock();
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
                        g.save_on_unlock();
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
                        let mut g = self.state.lock();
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
                        g.save_on_unlock();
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
                        let mut g = self.state.lock();
                        g.pending_replace.remove(&job.id);
                        let mut out = None;
                        if let Some(pos) = g.jobs.iter().position(|j| j.id == job.id) {
                            let mut removed = g.jobs.remove(pos);
                            removed.status = DownloadStatus::Cancelled;
                            removed.stage = Some("Cancelled".into());
                            out = Some(DownloadJobView::from(&removed));
                        }
                        g.save_on_unlock();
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
                        let mut g = self.state.lock();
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
                            g.save_on_unlock();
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
                            let mut g = self.state.lock();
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
                            g.save_on_unlock();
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
                            let mut g = self.state.lock();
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
                                g.save_on_unlock();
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
                                let mut g = self.state.lock();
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
                                g.save_on_unlock();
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

    pub(super) async fn run_direct_job(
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
            let mut res = res;
            // Read ahead under a label that isn't video, to go by what the file is.
            let mut ahead = None;
            if is_invalid_video_content_type(ct.as_deref()) {
                ahead = tokio::select! {
                    stop = wait_interrupt(sig) => return Err(stop),
                    c = tokio::time::timeout(Duration::from_secs(20), res.chunk()) => c.ok().and_then(Result::ok).flatten(),
                };
                if is_text_not_media(ct.as_deref(), ahead.as_deref().unwrap_or_default()) {
                    let _ = tokio::fs::remove_file(&part_path).await;
                    return Err(JobStop::Failed("Server returned a webpage instead of video".into()));
                }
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
                    c = async {
                        match ahead.take() {
                            Some(first) => Ok(Ok(Some(first))),
                            None => tokio::time::timeout(Duration::from_secs(20), res.chunk()).await,
                        }
                    } => c,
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

    pub(super) async fn maybe_remux_direct_to_preferred_format(
        &self,
        job: &DownloadJob,
        dl_path: &Path,
        dl_size: u64,
        sig: &JobSignals,
    ) -> Result<(PathBuf, u64), JobStop> {
        let target_fmt = self.wanted_format(job);
        let named = container_from_path(dl_path);
        let cur_ext = real_container(dl_path).map_or_else(|| named.clone(), str::to_string);
        if cur_ext == target_fmt {
            if named == target_fmt {
                return Ok((dl_path.to_path_buf(), dl_size));
            }
            // The right format under the wrong name.
            let renamed = dl_path.with_extension(target_fmt);
            tokio::fs::rename(dl_path, &renamed).await.map_err(|e| JobStop::Failed(format!("Could not finalize file: {e}")))?;
            return Ok((renamed, dl_size));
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

    pub(super) async fn run_dash_job(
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

        let input = crate::gateway::proxied_input_url(&job.url, &job.headers)
            .ok_or_else(|| JobStop::Failed("The local gateway isn't running".into()))?;
        let input_c = input.clone();
        let (videos, audio_idx, duration_sec) =
            tauri::async_runtime::spawn_blocking(move || probe_dash_streams(&ffprobe, &input_c))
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
                &input,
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

    pub(super) async fn run_hls_job(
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
                // What is here decides whether this server gets another chance.
                self.update_job_progress(&job.id, |j| j.bytes_downloaded = total_bytes_done.load(Ordering::Relaxed));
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
        let pref_fmt = self.wanted_format(job).to_string();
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

    pub(super) async fn fetch_and_save_hls_state(
        &self,
        job: &DownloadJob,
        state_path: &Path,
        sig: &JobSignals,
        force_refresh: bool,
    ) -> Result<HlsWorkState, JobStop> {
        let master_or_media = fetch_playlist(&job.url, job, sig).await?;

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
            let v_txt = fetch_playlist(&picked.uri, job, sig).await?;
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
            let a_txt = fetch_playlist(au, job, sig).await?;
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
