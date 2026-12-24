//! FFmpeg and ffprobe: checking, joining and converting what was downloaded.

use super::*;

/// ffprobe looked at the file and found no picture in it. Not being able to look counts as fine.
pub(super) fn has_no_video(ffprobe: &Path, path: &Path) -> bool {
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
pub(super) struct ProbedMedia {
    pub(super) quality: Option<u32>,
    pub(super) video_codec_raw: Option<String>,
    pub(super) video_codec: Option<String>,
    pub(super) audio_codec: Option<String>,
    pub(super) audio_channels: Option<u32>,
    pub(super) audio_stream_count: usize,
}

pub(super) fn is_media_web_ready(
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

pub(super) fn spawn_bounded_stderr_drain(stderr: Option<std::process::ChildStderr>) -> Option<std::thread::JoinHandle<String>> {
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

pub(super) fn probe_remote_video_height(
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
    let Some(input) = crate::gateway::proxied_input_url(url, headers) else {
        return Ok(None);
    };
    let mut cmd = crate::background_command(ffprobe);
    cmd.args(crate::remote_media::INPUT_ARGS);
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
        .arg(input);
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

pub(super) fn probe_downloaded_video(app: &tauri::AppHandle, path: &Path) -> Option<(Option<u32>, Option<String>)> {
    let ffprobe = crate::ffmpeg_tool(app, "ffprobe").ok()?;
    probe_video_with_ffprobe(&ffprobe, path)
}

pub(super) fn probe_downloaded_media(app: &tauri::AppHandle, path: &Path) -> Option<ProbedMedia> {
    let ffprobe = crate::ffmpeg_tool(app, "ffprobe").ok()?;
    probe_media_with_ffprobe(&ffprobe, path)
}

pub(super) fn probe_video_with_ffprobe(ffprobe: &Path, path: &Path) -> Option<(Option<u32>, Option<String>)> {
    let m = probe_media_with_ffprobe(ffprobe, path)?;
    if m.quality.is_none() && m.video_codec.is_none() {
        return None;
    }
    Some((m.quality, m.video_codec))
}

pub(super) fn probe_media_with_ffprobe(ffprobe: &Path, path: &Path) -> Option<ProbedMedia> {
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

pub(super) fn normalize_media_audio_to_aac(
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

/// How long FFmpeg may do nothing at all before it counts as stuck. There is no limit on the
/// whole step: moving the index of a 40 GB file to its front takes many minutes, during which
/// FFmpeg reports no progress but keeps reading and writing.
pub(super) const FFMPEG_STALL: Duration = Duration::from_secs(120);

/// Traffic below this doesn't count as work (the `-progress` lines are written while stuck too).
pub(super) const FFMPEG_STALL_MIN_BYTES: u64 = 1024 * 1024;

/// Bytes the process has read and written so far.
pub(super) fn process_io_bytes(child: &std::process::Child) -> Option<u64> {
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

pub(super) struct StallWatch {
    pub(super) bytes: u64,
    pub(super) since: Instant,
}

impl StallWatch {
    pub(super) fn new() -> Self {
        Self { bytes: 0, since: Instant::now() }
    }

    /// `bytes` is a running total of the work done. True once it has stood still for `FFMPEG_STALL`.
    pub(super) fn stalled_at(&mut self, bytes: u64, now: Instant) -> bool {
        if bytes >= self.bytes.saturating_add(FFMPEG_STALL_MIN_BYTES) {
            self.bytes = bytes;
            self.since = now;
        }
        now.saturating_duration_since(self.since) > FFMPEG_STALL
    }

    pub(super) fn stalled(&mut self, child: &std::process::Child, out_path: &Path) -> bool {
        let bytes = process_io_bytes(child).unwrap_or_else(|| out_path.metadata().map(|m| m.len()).unwrap_or(0));
        self.stalled_at(bytes, Instant::now())
    }

    /// It is being held back on purpose: that isn't standing still.
    pub(super) fn held(&mut self) {
        self.since = Instant::now();
    }
}

/// The first picture stream of `input` is HEVC. Unreadable counts as no.
pub(super) fn source_is_hevc(ffmpeg: &Path, work_dir: Option<&Path>, input: &Path) -> bool {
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

pub(super) fn wait_ffmpeg_child(
    mut child: std::process::Child,
    out_path: &Path,
    cancel_flag: &AtomicBool,
    replaced_flag: &AtomicBool,
    pause_flag: Option<&AtomicBool>,
) -> Result<(), JobStop> {
    // Left running, it would go on writing to a file the next start of the app picks up again.
    let _guard = crate::ActivePidGuard::new(&child);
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
pub(super) fn remux_local_hls(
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

pub(super) fn remux_direct_file(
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

pub(super) fn mux_subtitles_into_mkv(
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
            if tmp_mkv.metadata().is_ok_and(|m| m.len() >= 1024) && std::fs::rename(&tmp_mkv, mkv_path).is_ok() {
                return Ok(mkv_path.metadata().ok().map(|m| m.len()));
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
pub(super) type DashProbe = (Vec<(usize, Option<u32>, u64)>, Option<usize>, Option<f64>);

/// `input`: the manifest's address at the gateway.
pub(super) fn probe_dash_streams(ffprobe: &Path, input: &str) -> Result<DashProbe, String> {
    let mut cmd = crate::background_command(ffprobe);
    cmd.args(GATEWAY_ONLY);
    cmd.args([
        "-v",
        "error",
        "-show_entries",
        "stream=index,codec_type,width,height,bit_rate:stream_tags=variant_bitrate:format=duration",
        "-of",
        "json",
        input,
    ]);
    let out = crate::run_background_output(&mut cmd).map_err(|e| format!("Failed starting ffprobe: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        if err.to_ascii_lowercase().contains("encrypt") || err.to_ascii_lowercase().contains("drm") {
            return Err("DRM-protected DASH streams cannot be downloaded offline".into());
        }
        return Err(format!("Could not inspect DASH manifest: {}", crate::gateway::without_proxy_urls(err.trim())));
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
pub(super) fn run_dash_ffmpeg(
    ffmpeg: &Path,
    input: &str,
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
        cmd.args(GATEWAY_ONLY);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", input])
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
        let _guard = crate::ActivePidGuard::new(&child);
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
        Err(JobStop::Failed(crate::gateway::without_proxy_urls(stderr_buf.trim())))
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
