//! What an error means, and which server a download goes to next.

use super::*;

pub(super) fn fallback_is_already_tried(job: &DownloadJob, fb: &DownloadFallbackSource, is_quality_mismatch: bool) -> bool {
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

/// Another server, not tried yet, is said to have the size asked for or the size this one has.
pub(super) fn has_equal_untried_fallback(job: &DownloadJob) -> bool {
    job.fallbacks.iter().any(|fb| {
        !fallback_is_already_tried(job, fb, false)
            && stream::validate_http_url(&fb.url).is_ok()
            && (fb.quality.is_some() && (fb.quality == job.preferred_quality || fb.quality == job.quality))
    })
}

pub(super) fn has_better_untried_fallback(job: &DownloadJob, actual_h: u32, target: u32) -> bool {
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

pub(super) fn should_reject_quality_mismatch(job: &DownloadJob, actual_h: u32, target: u32) -> bool {
    if actual_h == target {
        return false;
    }
    let policy = normalize_quality_policy(job.quality_policy.as_deref());
    let has_better = !job.picked && has_better_untried_fallback(job, actual_h, target);
    // Either direction is a substitution. Under "ask" and "strict" a different resolution is
    // never taken silently: better-matching fallbacks are tried first, then the job is held for
    // the user ("ask") or fails ("strict"). Only "best" accepts whatever is closest.
    // (Overshoot used to be accepted under "ask", which mixed 720p and 1080p in one season.)
    policy != "best" || has_better
}

pub(super) fn is_closer_quality_to_target(candidate_h: u32, current_best_h: u32, target: u32) -> bool {
    let cand_le = candidate_h <= target;
    let best_le = current_best_h <= target;
    match (cand_le, best_le) {
        (true, false) => true,
        (false, true) => false,
        (true, true) => candidate_h > current_best_h,
        (false, false) => candidate_h < current_best_h,
    }
}

pub(super) fn fallback_from_job(job: &DownloadJob, verified_quality: Option<u32>) -> DownloadFallbackSource {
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

pub(super) fn apply_deferred_low_res_fallback(job: &mut DownloadJob, src: DownloadFallbackSource, actual_h: u32) {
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

/// Windows words its errors in the viewer's language, so the codes count too: 39/112 (and 28
/// elsewhere) disk full, 3/21/1167 the drive is gone, 5/19/32/33 not writable or in use.
pub(super) fn has_os_error(low: &str, codes: &[u32]) -> bool {
    codes.iter().any(|c| low.contains(&format!("(os error {c})")))
}

pub(super) fn is_disk_full(low: &str) -> bool {
    low.contains("no space") || low.contains("disk full") || low.contains("not enough space") || has_os_error(low, &[28, 39, 112])
}

pub(super) fn is_drive_gone(low: &str) -> bool {
    has_os_error(low, &[3, 21, 1167])
}

/// What the viewer reads for a download that failed.
pub(super) fn shown_error(msg: String) -> String {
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
pub(super) fn is_connection_error(msg: &str) -> bool {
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

/// The server answered, but only that it can't right now.
pub(super) fn is_busy_error(msg: &str) -> bool {
    msg.strip_prefix("Segment HTTP ")
        .or_else(|| msg.strip_prefix("Playlist HTTP "))
        .and_then(|code| code.trim().parse::<u16>().ok())
        .is_some_and(|code| code == 408 || stream::is_retryable_status(code))
        || (msg.starts_with("Server returned ") && msg.ends_with(" instead of a media segment"))
}

/// Whether anything out there answers: the app's own services, or a server of this download (the
/// first two are blocked in some countries).
pub(super) async fn internet_reachable(job: &DownloadJob) -> bool {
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
pub(super) struct SameServerTries {
    pub(super) count: u32,
    pub(super) most_bytes: u64,
}

impl SameServerTries {
    /// Whether to go on with the same server, `bytes` into the download.
    pub(super) fn again(&mut self, bytes: u64) -> bool {
        if bytes >= self.most_bytes.saturating_add(FRESH_PROGRESS_BYTES) {
            self.count = 0;
        }
        self.most_bytes = self.most_bytes.max(bytes);
        self.count += 1;
        self.count <= SAME_SERVER_RETRIES
    }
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

pub(super) fn norm_sub_lang_key(lang: &str) -> String {
    let base = lang
        .trim()
        .split(['-', '_'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    canon_lang_code(&base).to_string()
}

pub(super) fn canon_lang_code(code: &str) -> &str {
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

/// Goes on to the next server, if there is one. Never from a server the viewer picked: what happens
/// then is for them to say (`asksAboutServer` in downloads.ts).
pub(crate) fn advance_job_to_next_fallback(
    job: &mut DownloadJob,
    failed_reason: &str,
) -> Option<(String, String)> {
    if job.picked {
        return None;
    }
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
