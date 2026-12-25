//! Playing files the webview can't play as they are: probing, converting and the cache for it.

use super::*;

pub(crate) static LOCAL_MEDIA_CACHE_ROOT: OnceLock<Arc<PathBuf>> = OnceLock::new();

pub(crate) static MEDIA_PREPARE_LOCK: Mutex<()> = Mutex::new(());

pub(crate) static LOCAL_PREPARE_GEN: AtomicU64 = AtomicU64::new(0);

/// Bumped by `cancel_local_prewarm`: a pre-warm still probing when it is cancelled never starts.
pub(crate) static LOCAL_PREWARM_GEN: AtomicU64 = AtomicU64::new(0);

pub(crate) static LOCAL_PREPARE_PID: OnceLock<Mutex<Option<(u64, u32)>>> = OnceLock::new();

/// The one background pre-warm (the next episode, prepared near the end of the current one).
/// It has its own slot so it never takes the playing episode's place in `LOCAL_PREPARE_PID`.
pub(crate) static LOCAL_PREWARM: Mutex<Option<LocalPrewarm>> = Mutex::new(None);

pub(crate) static PRUNE_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

pub(crate) static ACTIVE_HLS_SESSION_DIR: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

pub(crate) type FfprobeCacheKey = (PathBuf, u64, u128);

pub(crate) static FFPROBE_CACHE: OnceLock<Mutex<Vec<(FfprobeCacheKey, serde_json::Value)>>> = OnceLock::new();

pub(crate) const FFPROBE_CACHE_MAX: usize = 32;

pub(crate) const LOCAL_MEDIA_CACHE_CAP_BYTES: u64 = 8 * 1024 * 1024 * 1024;

/// A converted copy nobody has watched for this long goes, however much room is left. Watching the
/// film again makes a new one.
pub(crate) const LOCAL_MEDIA_CACHE_MAX_AGE: std::time::Duration = std::time::Duration::from_secs(30 * 24 * 3600);

pub(crate) fn ffprobe_cache_get_from(
    entries: &mut Vec<(FfprobeCacheKey, serde_json::Value)>,
    key: &FfprobeCacheKey,
) -> Option<serde_json::Value> {
    let idx = entries.iter().position(|(k, _)| k == key)?;
    let entry = entries.remove(idx);
    let val = entry.1.clone();
    entries.push(entry);
    Some(val)
}

pub(crate) fn ffprobe_cache_insert_into(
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
pub(crate) const PROBE_ENTRIES: &str = "format=duration:stream=index,codec_type,codec_name,channels,width,color_transfer,color_primaries,color_space:stream_tags=language,title:stream_disposition=attached_pic,default,forced,hearing_impaired:chapter=start_time,end_time:chapter_tags=title";

pub(crate) fn probe_local_media_cached(canonical: &Path, ffprobe: &Path) -> Result<serde_json::Value, String> {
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

pub(crate) fn set_active_hls_session_dir(next: Option<PathBuf>) {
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

pub(crate) fn cleanup_hls_session_dir() {
    set_active_hls_session_dir(None);
}

pub(crate) fn active_hls_session_dir() -> Option<PathBuf> {
    ACTIVE_HLS_SESSION_DIR
        .get()
        .and_then(|m| m.lock().unwrap_or_else(|e| e.into_inner()).clone())
}

/// Drop the seek session only if it is still `expected`: a newer seek may have replaced it.
pub(crate) fn cleanup_hls_session_dir_if(expected: &Path) {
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

pub(crate) fn spawn_prune_local_media_cache(cache_dir: PathBuf, preserve: Vec<PathBuf>) {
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

pub(crate) fn local_prepare_pid_slot() -> &'static Mutex<Option<(u64, u32)>> {
    LOCAL_PREPARE_PID.get_or_init(|| Mutex::new(None))
}

/// Free bytes on the drive holding the downloads folder: Smart Offline stops queueing before it
/// would fill the disk. Only that folder is accepted, and the query runs off the main thread (a
/// sleeping or removable drive can take seconds to answer).
#[derive(Serialize)]
pub(crate) struct MediaCacheUsage {
    pub(crate) converted: u64,
    pub(crate) previews: u64,
}

/// Space taken by converted copies and seek previews of local files.
#[tauri::command]
pub(crate) async fn media_cache_usage() -> Result<MediaCacheUsage, String> {
    tauri::async_runtime::spawn_blocking(|| MediaCacheUsage {
        converted: local_media_cache_root().map(|r| dir_size_bytes(&r)).unwrap_or(0),
        previews: trickplay::used_bytes(),
    })
    .await
    .map_err(|e| e.to_string())
}

/// Empty both caches, except what is playing or being made. Returns the bytes left behind.
#[tauri::command]
pub(crate) async fn clear_media_cache() -> Result<u64, String> {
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
pub(crate) fn cancel_local_prepare() {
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

pub(crate) fn register_local_media_cache_root(dir: &Path) {
    let _ = std::fs::create_dir_all(dir);
    if let Ok(canon) = std::fs::canonicalize(dir) {
        let clean = strip_verbatim_prefix(canon);
        let _ = LOCAL_MEDIA_CACHE_ROOT.set(Arc::new(clean));
    }
}

pub(crate) fn local_media_cache_root() -> Option<Arc<PathBuf>> {
    LOCAL_MEDIA_CACHE_ROOT.get().cloned()
}

pub(crate) fn audio_downmix_filter(channels: Option<u64>) -> Option<&'static str> {
    if channels.unwrap_or(2) > 2 {
        Some("pan=stereo|FL=0.5*FL+0.707*FC+0.35*BL+0.35*SL+0.35*LFE|FR=0.5*FR+0.707*FC+0.35*BR+0.35*SR+0.35*LFE")
    } else {
        None
    }
}

pub(crate) fn is_attached_pic_stream(s: &serde_json::Value) -> bool {
    s.get("disposition")
        .and_then(|d| d.get("attached_pic"))
        .and_then(serde_json::Value::as_u64)
        == Some(1)
}

/// The first H.264 encoder that works on this machine: the GPU's (Intel, NVIDIA, AMD), then
/// Windows Media Foundation, then software. Checked once with a tiny test encode.
pub(crate) fn h264_encoder(ffmpeg: &Path) -> &'static str {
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
pub(crate) struct HdrInfo {
    pub(crate) width: u64,
    pub(crate) transfer: String,
    pub(crate) primaries: Option<String>,
    pub(crate) space: Option<String>,
}

impl HdrInfo {
    /// OpenCL `tonemap_opencl` aborts unless input colorspace is `bt2020nc` or `bt709` (or unknown,
    /// which we label `bt2020nc`). `bt2020c` and other spaces must go through CPU `zscale`.
    pub(crate) fn supports_opencl(&self) -> bool {
        matches!(self.space.as_deref(), None | Some("" | "unknown" | "bt2020nc" | "bt709"))
    }

    pub(crate) fn safe_primaries(&self) -> &str {
        match self.primaries.as_deref() {
            Some(p) if !p.is_empty() && p != "unknown" => p,
            _ => "bt2020",
        }
    }

    pub(crate) fn safe_space(&self) -> &str {
        match self.space.as_deref() {
            Some("bt709") => "bt709",
            Some(s) if !s.is_empty() && s != "unknown" && s != "bt2020c" => s,
            _ => "bt2020nc",
        }
    }
}

/// Color metadata when the primary video stream is HDR (PQ or HLG), or `None` for ordinary video.
pub(crate) fn hdr_info(probe: &serde_json::Value) -> Option<HdrInfo> {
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

pub(crate) const OPENCL_DEVICE_ARGS: [&str; 4] = ["-init_hw_device", "opencl=ocl", "-filter_hw_device", "ocl"];

pub(crate) const OPENCL_TONEMAP: &str =
    "format=p010le,hwupload,tonemap_opencl=tonemap=hable:desat=0:t=bt709:m=bt709:p=bt709:r=tv:format=nv12,hwdownload,format=nv12";

/// The graphics card can tone-map (OpenCL). Checked once, on the first HDR conversion.
pub(crate) fn opencl_tonemap_works(ffmpeg: &Path) -> bool {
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
pub(crate) fn hdr_to_sdr_filter(hdr: &HdrInfo, gpu: bool) -> String {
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
pub(crate) fn hdr_device_args(ffmpeg: &Path, transcode: bool, hdr: Option<&HdrInfo>) -> &'static [&'static str] {
    if transcode && hdr.is_some_and(HdrInfo::supports_opencl) && opencl_tonemap_works(ffmpeg) {
        &OPENCL_DEVICE_ARGS
    } else {
        &[]
    }
}

/// FFmpeg arguments that convert the picture to 8-bit H.264 with a key frame every 4 s (one per
/// HLS segment). 10-bit sources are brought down to 8-bit, which every decoder handles, and HDR
/// is tone-mapped. Goes with `hdr_device_args` before the input.
pub(crate) fn h264_encode_args(ffmpeg: &Path, hdr: Option<&HdrInfo>) -> Vec<String> {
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

pub(crate) fn primary_video_codec(probe: &serde_json::Value) -> Option<String> {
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

/// Pictures the WebView can show, given a decoder for them.
fn is_web_video(codec: &str) -> bool {
    ["h264", "avc1", "hevc", "h265", "vp8", "vp9", "av1"].contains(&codec)
}

pub(crate) fn media_needs_audio_conversion(path: &Path, probe: &serde_json::Value) -> bool {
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
            video_codecs.iter().any(|c| !is_web_video(c))
                || audio_codecs
                    .iter()
                    .any(|c| !["aac", "mp3", "opus", "flac"].contains(&c.as_str()))
        }
        "mkv" => {
            video_codecs.is_empty()
                || video_codecs.iter().any(|c| !is_web_video(c))
                || audio_codecs
                    .iter()
                    .any(|c| !["aac", "mp3", "opus", "vorbis", "flac"].contains(&c.as_str()))
        }
        "webm" => audio_codecs.iter().any(|c| !["opus", "vorbis"].contains(&c.as_str())),
        _ => true,
    }
}

#[cfg(test)]
mod hdr_tests;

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
pub(crate) fn mp4_audio_compatible(probe: &serde_json::Value) -> bool {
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

pub(crate) fn hls_playlist_complete(text: &str) -> bool {
    text.contains("#EXT-X-ENDLIST")
}

pub(crate) fn hls_playlist_duration(text: &str) -> f64 {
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

pub(crate) fn hls_playlist_segment_count(text: &str) -> usize {
    text.lines()
        .filter(|l| {
            let t = l.trim();
            !t.is_empty() && !t.starts_with('#')
        })
        .count()
}

/// Remove conversions that never finished (the app was closed mid-way).
pub(crate) fn sweep_partials(dir: &Path) {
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
pub(crate) fn mark_cache_used(path: &Path) {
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
pub(crate) fn prune_local_media_cache(cache_dir: &Path, max_bytes: u64, preserve: &[PathBuf]) {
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
pub(crate) fn compatible_subtitle_indices(probe: &serde_json::Value) -> Vec<u64> {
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
mod local_media_tests;

/// The codec of the `n`-th audio stream (audio-relative, as in `-map 0:a:n`).
pub(crate) fn nth_audio_codec(probe: &serde_json::Value, n: u32) -> Option<String> {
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

pub(crate) fn nth_audio_channels(probe: &serde_json::Value, n: u32) -> Option<u64> {
    probe
        .get("streams")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter(|s| s.get("codec_type").and_then(serde_json::Value::as_str) == Some("audio"))
        .nth(n as usize)
        .and_then(|s| s.get("channels").and_then(serde_json::Value::as_u64))
}

pub(crate) fn audio_stream_count(probe: &serde_json::Value) -> u32 {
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
pub(crate) struct LocalPrepareProgress {
    pub(crate) path: String,
    pub(crate) percent: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreparedLocalMedia {
    /// Local file path (when `is_hls == false`) or loopback gateway `.m3u8` URL (when `is_hls == true`).
    pub(crate) url: String,
    pub(crate) is_hls: bool,
    pub(crate) duration_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) start_offset_sec: Option<f64>,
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
pub(crate) fn local_hls_dir_name(canonical: &Path, len: u64, modified: u128, chosen: Option<u32>, tx: bool) -> String {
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

pub(crate) fn local_mp4_cache_name(canonical: &Path, len: u64, modified: u128, chosen: Option<u32>, tx: bool) -> String {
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
pub(crate) fn local_cache_ready(cache_dir: &Path, canonical: &Path, len: u64, modified: u128, chosen: Option<u32>, tx: bool) -> bool {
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
pub(crate) fn local_audio_plan(probe: &serde_json::Value, chosen_audio: Option<u32>) -> (bool, Option<u64>) {
    let copy_audio = match chosen_audio {
        Some(i) => nth_audio_codec(probe, i).is_some_and(|c| matches!(c.as_str(), "aac" | "mp3" | "opus" | "flac")),
        None => mp4_audio_compatible(probe),
    };
    let target_channels = chosen_audio
        .and_then(|i| nth_audio_channels(probe, i))
        .or_else(|| nth_audio_channels(probe, 0));
    (copy_audio, target_channels)
}

pub(crate) fn local_convert_error(stderr: &str) -> String {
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
pub(crate) fn local_hls_command(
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
pub(crate) struct LocalPrewarm {
    pub(crate) dir: PathBuf,
    pub(crate) pid: u32,
    pub(crate) use_fmp4: bool,
    /// Set once FFmpeg has exited (after `error`, when it failed).
    pub(crate) done: Arc<AtomicBool>,
    pub(crate) error: Arc<Mutex<Option<String>>>,
}

pub(crate) fn local_prewarm_slot() -> std::sync::MutexGuard<'static, Option<LocalPrewarm>> {
    LOCAL_PREWARM.lock().unwrap_or_else(|e| e.into_inner())
}

/// A foreground prepare's FFmpeg is still running (the playing episode converting, say).
pub(crate) fn foreground_prepare_running() -> bool {
    local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner()).is_some()
}

/// Hand a still-running pre-warm of `dir` over to playback. Its pid is registered as the prepare
/// in flight while the pre-warm slot is still locked: its thread clears that registration on
/// exit under the same lock order (pre-warm slot, then prepare slot), so a pid that exits during
/// the handover is never left registered.
pub(crate) fn adopt_local_prewarm(dir: &Path, expected_gen: Option<u64>) -> Option<LocalPrewarm> {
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
pub(crate) fn stop_local_prewarm() -> Result<(), PathBuf> {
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

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum LocalPrewarmState {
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
pub(crate) fn prewarm_local_media_file(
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
    // Registered before the slot shows its pid, so neither a stop nor app exit can miss it.
    let guard = ActivePidGuard::new(&child);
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
pub(crate) async fn prewarm_local_media(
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
pub(crate) async fn cancel_local_prewarm() {
    // First, so a pre-warm still probing sees it once it gets the lock.
    LOCAL_PREWARM_GEN.fetch_add(1, Ordering::SeqCst);
    let _ = tauri::async_runtime::spawn_blocking(|| {
        let _prep_lock = MEDIA_PREPARE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _ = stop_local_prewarm();
    })
    .await;
}

/// Where playback reads from now (a cache folder or converted file): pruning never removes it.
pub(crate) static PLAYBACK_CACHE_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Counts changes to `PLAYBACK_CACHE_PATH` (made under its lock), so a prepare that fails late
/// only takes back its own claim, never the one a newer prepare has made since.
pub(crate) static PLAYBACK_CACHE_CLAIM: AtomicU64 = AtomicU64::new(0);

/// Playback is about to read `path` from the cache: protect it, and keep the cache under its cap
/// (cache hits prune too, so a pre-warmed binge can't grow past it).
pub(crate) fn use_playback_cache(cache_dir: &Path, path: &Path) -> u64 {
    mark_cache_used(path);
    let claim = set_playback_cache_path(Some(path.to_path_buf()));
    spawn_prune_local_media_cache(cache_dir.to_path_buf(), vec![path.to_path_buf()]);
    claim
}

/// `None` when playback reads no cache entry of its own: it plays the file directly, or a seek
/// session that `ACTIVE_HLS_SESSION_DIR` protects. Returns the claim to take back on failure.
pub(crate) fn set_playback_cache_path(path: Option<PathBuf>) -> u64 {
    let mut slot = PLAYBACK_CACHE_PATH.lock().unwrap_or_else(|e| e.into_inner());
    *slot = path;
    PLAYBACK_CACHE_CLAIM.fetch_add(1, Ordering::SeqCst).wrapping_add(1)
}

/// Held while a conversion may still fail or be cancelled: dropped without `keep`, it unprotects
/// the entry that conversion was going to fill.
pub(crate) struct PlaybackCacheClaim(pub(crate) Option<u64>);

impl PlaybackCacheClaim {
    pub(crate) fn keep(mut self) {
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
pub(crate) fn protected_cache_paths(mut preserve: Vec<PathBuf>) -> Vec<PathBuf> {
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
pub(crate) fn clear_prepare_pid(gen: u64, pid: u32) {
    let mut slot = local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner());
    if *slot == Some((gen, pid)) {
        *slot = None;
    }
}

pub(crate) fn is_prepare_superseded(expected_gen: Option<u64>) -> bool {
    expected_gen.is_some_and(|g| LOCAL_PREPARE_GEN.load(Ordering::SeqCst) != g)
}

// Tauri command plumbing: each argument comes from the frontend or the app state.
#[allow(clippy::too_many_arguments)]
pub(crate) fn prepare_local_media_file(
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
            // Before the slot shows its pid: a cancel can come at any moment after that.
            let guard = ActivePidGuard::new(&child);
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
    let _guard = ActivePidGuard::new(&child);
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
    pub(crate) index: u32,
    pub(crate) codec: String,
    pub(crate) channels: Option<u64>,
    pub(crate) language: Option<String>,
    pub(crate) title: Option<String>,
    pub(crate) is_default: bool,
}

#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalChapter {
    pub(crate) start_sec: f64,
    pub(crate) end_sec: f64,
    pub(crate) title: Option<String>,
}

/// The chapter markers a library file carries (MKV/MP4), for the seek bar and Skip Intro.
#[tauri::command]
pub(crate) async fn probe_local_chapters(app: tauri::AppHandle, path: String) -> Result<Vec<LocalChapter>, String> {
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
pub(crate) fn parse_local_chapters(probe: &serde_json::Value) -> Vec<LocalChapter> {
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
pub(crate) async fn probe_local_audio(app: tauri::AppHandle, path: String) -> Result<Vec<LocalAudioTrack>, String> {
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

pub(crate) fn parse_local_audio_tracks(probe: &serde_json::Value) -> Vec<LocalAudioTrack> {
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
pub(crate) async fn prepare_local_media(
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
