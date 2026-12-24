//! Plays online files the WebView can't open by itself (MKV with HEVC, Dolby or DTS sound) by
//! rewriting them into a short-lived HLS stream while they play.
//!
//! FFmpeg reads the file through the loopback gateway, so the headers, address checks and
//! connection handling are the proxy's own. The picture is copied, not re-encoded, unless this PC
//! can't decode it.
//!
//! Disk use stays bounded, whatever the size of the film. Only a window around the viewer is kept:
//! once enough is ready ahead, the gateway stops feeding FFmpeg until the viewer catches up, and
//! segments well behind the viewer are deleted. Seeking outside the window starts a new conversion
//! there ([`remote_media_covers`] says which it is).

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::Manager;

/// Pause reading once this much is ready beyond what the player asked for, and resume below the second.
const AHEAD_PAUSE_SEC: f64 = 180.0;
const AHEAD_RESUME_SEC: f64 = 90.0;
/// Kept behind the last segment the player asked for, for short jumps back.
const BEHIND_SEC: f64 = 180.0;
/// The same limits in bytes, for very high bitrates.
const AHEAD_MAX_BYTES: u64 = 3 << 30;
const BEHIND_MAX_BYTES: u64 = 2 << 30;
/// Whatever the bitrate, this many segments are kept on either side.
const MIN_SEGMENTS: usize = 3;
/// Don't start with less free space than the window can take, plus some room for Windows.
const MIN_FREE_BYTES: u64 = 7 << 30;
/// How long the first segments may take: a far seek on a slow host reads the index first.
const START_TIMEOUT: Duration = Duration::from_secs(45);

struct Session {
    token: u64,
    dir: PathBuf,
    dir_name: String,
    /// The gateway stops feeding FFmpeg while this is set.
    held: AtomicBool,
    stopped: AtomicBool,
    done: AtomicBool,
    /// Last segment the player asked for, -1 before the first.
    requested: AtomicI64,
    /// Segments before this one were deleted.
    kept_from: AtomicUsize,
    error: Mutex<Option<String>>,
}

static CURRENT: Mutex<Option<Arc<Session>>> = Mutex::new(None);
/// Every token up to this one was stopped, including ones whose conversion hadn't started yet.
static STOPPED_UP_TO: AtomicU64 = AtomicU64::new(0);

fn current() -> Option<Arc<Session>> {
    CURRENT.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

fn session(token: u64) -> Option<Arc<Session>> {
    current().filter(|s| s.token == token)
}

/// The folder in use, which pruning the media cache must leave alone.
pub(crate) fn active_dir() -> Option<PathBuf> {
    current().map(|s| s.dir.clone())
}

/// Which conversion a gateway request belongs to (`&s=<token>` on its input address).
pub(crate) fn token_in_query(path_and_query: &str) -> Option<u64> {
    let query = path_and_query.split_once('?')?.1;
    query.split('&').find_map(|kv| kv.strip_prefix("s="))?.parse().ok()
}

/// Called between two pieces of the online file: waits while enough is ready ahead of the viewer.
/// False once the conversion is over and the rest isn't wanted.
pub(crate) async fn wait_for_room(token: u64) -> bool {
    loop {
        // A probe reads before its conversion exists.
        let Some(s) = session(token) else { return token > STOPPED_UP_TO.load(Ordering::SeqCst) };
        if s.stopped.load(Ordering::Acquire) {
            return false;
        }
        if !s.held.load(Ordering::Acquire) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

fn segment_index(file: &str) -> Option<usize> {
    file.strip_prefix("seg_")?.split('.').next()?.parse().ok()
}

/// The player asked the gateway for `file`: that is how far the viewer has got.
pub(crate) fn note_requested(dir_name: &str, file: &str) {
    if let (Some(s), Some(i)) = (current(), segment_index(file)) {
        if s.dir_name == dir_name {
            s.requested.store(i as i64, Ordering::Release);
        }
    }
}

fn segment_durations(playlist: &str) -> Vec<f64> {
    playlist
        .lines()
        .filter_map(|l| l.trim().strip_prefix("#EXTINF:"))
        .map(|rest| rest.split(',').next().unwrap_or("").trim().parse::<f64>().unwrap_or(0.0))
        .collect()
}

#[derive(Debug, PartialEq)]
struct Window {
    hold: bool,
    keep_from: usize,
}

/// What to do with `segments` (seconds, bytes) when the player last asked for `requested`.
fn plan_window(segments: &[(f64, u64)], requested: Option<usize>, held: bool, kept_from: usize) -> Window {
    let next = requested.map_or(0, |r| r + 1).min(segments.len());
    let ahead = &segments[next..];
    let ahead_sec: f64 = ahead.iter().map(|s| s.0).sum();
    let ahead_bytes: u64 = ahead.iter().map(|s| s.1).sum();
    let limit_sec = if held { AHEAD_RESUME_SEC } else { AHEAD_PAUSE_SEC };
    let limit_bytes = if held { AHEAD_MAX_BYTES / 2 } else { AHEAD_MAX_BYTES };
    let hold = ahead.len() > MIN_SEGMENTS && (ahead_sec > limit_sec || ahead_bytes > limit_bytes);

    let mut keep_from = next;
    let (mut sec, mut bytes) = (0.0, 0u64);
    while keep_from > kept_from {
        let (d, b) = segments[keep_from - 1];
        if next - keep_from >= MIN_SEGMENTS && (sec + d > BEHIND_SEC || bytes + b > BEHIND_MAX_BYTES) {
            break;
        }
        sec += d;
        bytes += b;
        keep_from -= 1;
    }
    Window { hold, keep_from: keep_from.max(kept_from) }
}

/// Is `at` (seconds into the converted stream) ready to play right now?
fn window_covers(durations: &[f64], kept_from: usize, at: f64) -> bool {
    let start: f64 = durations.iter().take(kept_from).sum();
    let end: f64 = durations.iter().sum();
    at >= start && at < end - 0.5
}

fn segment_name(i: usize, fmp4: bool) -> String {
    format!("seg_{i:05}.{}", if fmp4 { "m4s" } else { "ts" })
}

fn read_playlist(dir: &Path) -> String {
    std::fs::read_to_string(dir.join("playlist.m3u8")).unwrap_or_default()
}

fn tidy(s: &Session, fmp4: bool) {
    let durations = segment_durations(&read_playlist(&s.dir));
    let kept_from = s.kept_from.load(Ordering::Acquire);
    let segments: Vec<(f64, u64)> = durations
        .iter()
        .enumerate()
        .map(|(i, &d)| {
            let bytes = if i < kept_from { 0 } else { s.dir.join(segment_name(i, fmp4)).metadata().map_or(0, |m| m.len()) };
            (d, bytes)
        })
        .collect();
    let requested = usize::try_from(s.requested.load(Ordering::Acquire)).ok();
    let window = plan_window(&segments, requested, s.held.load(Ordering::Acquire), kept_from);
    s.held.store(window.hold, Ordering::Release);
    s.kept_from.store(window.keep_from, Ordering::Release);
    for i in kept_from..window.keep_from {
        let _ = std::fs::remove_file(s.dir.join(segment_name(i, fmp4)));
    }
}

/// Containers read from the network. No playlists: one could point FFmpeg at other addresses.
const FORMATS: &str = "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mpegts,mpeg,avi,flv,asf,ogg";
pub(crate) const INPUT_ARGS: [&str; 12] = [
    "-protocol_whitelist",
    "http,tcp",
    "-format_whitelist",
    FORMATS,
    // A paused or cut connection is picked up again where it stopped.
    "-reconnect",
    "1",
    "-reconnect_on_network_error",
    "1",
    "-reconnect_on_http_error",
    "5xx",
    "-reconnect_delay_max",
    "4",
];

/// `online`: `input` is an address rather than a file on this PC.
fn ffprobe_json(ffprobe: &Path, input: &Path, online: bool, extra: &[&str]) -> Result<serde_json::Value, String> {
    let mut cmd = crate::background_command(ffprobe);
    cmd.args(["-v", "error"]);
    if online {
        cmd.args(["-rw_timeout", "15000000"]).args(INPUT_ARGS);
    }
    cmd.args(extra).args(["-of", "json"]).arg(input);
    let out = crate::run_background_output(&mut cmd).map_err(|e| format!("Could not inspect the stream: {e}"))?;
    if !out.status.success() {
        let why = String::from_utf8_lossy(&out.stderr);
        return Err(format!("Could not inspect the stream: {}", crate::gateway::without_proxy_urls(why.trim())));
    }
    serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())
}

/// The last few probes: a seek converts the same file again, and needn't inspect it again.
static PROBES: Mutex<Vec<(String, serde_json::Value)>> = Mutex::new(Vec::new());

fn probe(ffprobe: &Path, query: &str, input: &str) -> Result<serde_json::Value, String> {
    if let Some((_, hit)) = PROBES.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(k, _)| k == query) {
        return Ok(hit.clone());
    }
    let entries = crate::PROBE_ENTRIES.replacen("format=duration", "format=duration,format_name", 1);
    let value = ffprobe_json(ffprobe, Path::new(input), true, &["-show_entries", &entries])?;
    let mut cache = PROBES.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= 8 {
        cache.remove(0);
    }
    cache.push((query.to_string(), value.clone()));
    Ok(value)
}

/// Where the picture really starts when copying from `at`: the key frame at or before it. Knowing
/// it exactly keeps the clock and the subtitles right after a seek.
pub(crate) fn key_frame_before(ffprobe: &Path, input: &Path, online: bool, at: f64) -> Option<f64> {
    let interval = format!("{at:.3}%+#1");
    let v = ffprobe_json(ffprobe, input, online, &["-select_streams", "V:0", "-read_intervals", &interval, "-show_entries", "packet=pts_time"]).ok()?;
    let t: f64 = v.get("packets")?.get(0)?.get("pts_time")?.as_str()?.parse().ok()?;
    (t.is_finite() && t >= 0.0 && t <= at + 0.5).then_some(t)
}

fn duration_of(probe: &serde_json::Value) -> Option<f64> {
    probe
        .get("format")
        .and_then(|f| f.get("duration"))
        .and_then(serde_json::Value::as_str)
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d > 0.0)
}

/// Would the WebView show this file by itself?
fn plays_as_it_is(probe: &serde_json::Value) -> bool {
    let format = probe.get("format").and_then(|f| f.get("format_name")).and_then(serde_json::Value::as_str).unwrap_or("");
    let hevc = matches!(crate::primary_video_codec(probe).as_deref(), Some("hevc" | "h265"));
    let container = if format.contains("matroska") && !hevc {
        "x.mkv"
    } else if format.contains("mp4") {
        "x.mp4"
    } else {
        return false;
    };
    !crate::media_needs_audio_conversion(Path::new(container), probe)
}

/// Let Windows end `child` when this app ends, however that happens. An online conversion waits for
/// more of its film, so left alone after a crash it would sit there for good.
#[cfg(windows)]
pub(crate) fn end_with_app(child: &std::process::Child) {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    // Never closed by us: Windows closes it with the app, and that is what ends the children.
    static JOB: std::sync::OnceLock<Option<isize>> = std::sync::OnceLock::new();
    let job = JOB.get_or_init(|| unsafe {
        let job = CreateJobObjectW(None, None).ok()?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let size = std::mem::size_of_val(&limits) as u32;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, std::ptr::from_ref(&limits).cast(), size).ok()?;
        Some(job.0 as isize)
    });
    if let Some(job) = job {
        // Failing here only loses the safety net.
        let _ = unsafe { AssignProcessToJobObject(HANDLE(*job as *mut _), HANDLE(child.as_raw_handle())) };
    }
}

#[cfg(not(windows))]
pub(crate) fn end_with_app(_child: &std::process::Child) {}

fn stop_up_to(token: u64) {
    STOPPED_UP_TO.fetch_max(token, Ordering::SeqCst);
    let mut slot = CURRENT.lock().unwrap_or_else(|e| e.into_inner());
    if slot.as_ref().is_some_and(|s| s.token <= token) {
        if let Some(s) = slot.take() {
            // Its thread ends FFmpeg and deletes the folder.
            s.stopped.store(true, Ordering::Release);
        }
    }
}

struct Job {
    token: u64,
    ffmpeg: PathBuf,
    ffprobe: PathBuf,
    cache_dir: PathBuf,
    query: String,
    input: String,
    start_at: f64,
    audio_index: Option<u32>,
    transcode_hevc: bool,
}

/// Start converting and wait for the first segments. Returns the playlist's folder and where in the
/// film it starts.
fn start(job: Job) -> Result<(String, f64), String> {
    // A newer one replaces whatever was running.
    stop_up_to(job.token.saturating_sub(1));
    let cancelled = || job.token <= STOPPED_UP_TO.load(Ordering::SeqCst);
    if crate::free_bytes_at(&job.cache_dir).is_ok_and(|free| free < MIN_FREE_BYTES) {
        return Err("Not enough free disk space to convert this stream".into());
    }
    let probe = probe(&job.ffprobe, &job.query, &job.input)?;
    let codec = crate::primary_video_codec(&probe);
    let transcode = job.transcode_hevc && matches!(codec.as_deref(), Some("hevc" | "h265"));
    let audio = (crate::audio_stream_count(&probe) > 0).then(|| job.audio_index.unwrap_or(0));
    let (copy_audio, channels) = crate::local_audio_plan(&probe, audio);
    let duration = duration_of(&probe);

    let mut offset = 0.0;
    if job.start_at > 30.0 && duration.is_none_or(|d| job.start_at < d - 10.0) {
        let want = job.start_at - 2.0;
        offset = if transcode { want } else { key_frame_before(&job.ffprobe, Path::new(&job.input), true, want).unwrap_or(want) };
    }
    if cancelled() {
        return Err("cancelled".into());
    }

    let dir_name = format!("hls-sess-r{:x}", job.token);
    let dir = job.cache_dir.join(&dir_name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let hdr = crate::hdr_info(&probe);
    let (mut command, fmp4) = crate::local_hls_command(
        &job.ffmpeg,
        &dir,
        Path::new(&job.input),
        &INPUT_ARGS,
        offset,
        audio,
        transcode,
        copy_audio,
        channels,
        codec.as_deref(),
        hdr.as_ref(),
        false,
    );
    command.stdout(Stdio::null()).stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|e| {
        let _ = std::fs::remove_dir_all(&dir);
        format!("Could not start converting the stream: {e}")
    })?;
    end_with_app(&child);

    let s = Arc::new(Session {
        token: job.token,
        dir: dir.clone(),
        dir_name: dir_name.clone(),
        held: AtomicBool::new(false),
        stopped: AtomicBool::new(false),
        done: AtomicBool::new(false),
        requested: AtomicI64::new(-1),
        kept_from: AtomicUsize::new(0),
        error: Mutex::new(None),
    });
    {
        let mut slot = CURRENT.lock().unwrap_or_else(|e| e.into_inner());
        // Checked under the lock `stop_up_to` takes, so a stop can't slip in between.
        if cancelled() {
            s.stopped.store(true, Ordering::Release);
        } else {
            *slot = Some(Arc::clone(&s));
        }
    }

    let guard = crate::ActivePidGuard::new(&child);
    let bg = Arc::clone(&s);
    std::thread::spawn(move || {
        let _guard = guard;
        let stderr = child.stderr.take().map(|mut pipe| {
            std::thread::spawn(move || {
                // Kept short: a damaged file can log for hours.
                let (mut tail, mut buf) = (Vec::new(), [0u8; 4096]);
                while let Ok(n @ 1..) = pipe.read(&mut buf) {
                    tail.extend_from_slice(&buf[..n]);
                    if tail.len() > 8192 {
                        tail.drain(..tail.len() - 4096);
                    }
                }
                String::from_utf8_lossy(&tail).into_owned()
            })
        });
        let mut last_tidy = Instant::now();
        while !bg.stopped.load(Ordering::Acquire) {
            if !bg.done.load(Ordering::Acquire) {
                if let Ok(Some(status)) = child.try_wait() {
                    if !status.success() {
                        *bg.error.lock().unwrap_or_else(|e| e.into_inner()) = Some(format!("FFmpeg ended with {status}"));
                    }
                    bg.done.store(true, Ordering::Release);
                }
            }
            if last_tidy.elapsed() >= Duration::from_millis(500) {
                last_tidy = Instant::now();
                tidy(&bg, fmp4);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = child.kill();
        let _ = child.wait();
        let detail = stderr.and_then(|h| h.join().ok()).unwrap_or_default();
        if !detail.trim().is_empty() {
            let last = detail.lines().last().unwrap_or("").trim();
            crate::diagnostics::log(format!("stream conversion: {}", crate::gateway::without_proxy_urls(last)));
        }
        bg.done.store(true, Ordering::Release);
        // The gateway may still be sending a segment.
        for _ in 0..20 {
            if std::fs::remove_dir_all(&bg.dir).is_ok() || !bg.dir.exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    });

    let want = (job.start_at - offset).max(0.0) + 2.0;
    let started = Instant::now();
    loop {
        if s.stopped.load(Ordering::Acquire) {
            return Err("cancelled".into());
        }
        let done = s.done.load(Ordering::Acquire);
        let covered: f64 = segment_durations(&read_playlist(&dir)).iter().sum();
        let init_ready = !fmp4 || dir.join("init.mp4").metadata().is_ok_and(|m| m.len() > 0);
        if init_ready && covered > 0.0 && (covered >= want || done) {
            return Ok((dir_name, offset));
        }
        if done || started.elapsed() > START_TIMEOUT {
            let why = s.error.lock().unwrap_or_else(|e| e.into_inner()).clone();
            stop_up_to(job.token);
            return Err(why.unwrap_or_else(|| "The stream took too long to convert".into()));
        }
        std::thread::sleep(Duration::from_millis(40));
    }
}

/// The proxy query (`u=…&h=…`) of a stream address the frontend built with `proxyUrl`.
fn query_of(proxied: &str) -> Result<String, String> {
    let query = proxied.split_once("/p?").map(|(_, q)| q).unwrap_or("");
    let clean = query.starts_with("u=")
        && query.len() < 16_384
        && query.bytes().all(|b| b.is_ascii_alphanumeric() || b"=&_-%.+/".contains(&b));
    // `s` is ours to add: it names the conversion.
    if !clean || query.split('&').any(|kv| kv.starts_with("s=")) {
        return Err("Not a stream address".into());
    }
    Ok(query.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProbe {
    /// The WebView can open it without help.
    plays: bool,
    video_codec: Option<String>,
    duration_sec: Option<f64>,
    audio: Vec<crate::LocalAudioTrack>,
}

/// Look inside an online file.
#[tauri::command]
pub async fn probe_remote_media(app: tauri::AppHandle, url: String, token: u64) -> Result<RemoteProbe, String> {
    let ffprobe = crate::ffmpeg_tool(&app, "ffprobe")?;
    let query = query_of(&url)?;
    let input = crate::gateway::remote_input_url(&query, token).ok_or("The local gateway isn't running")?;
    tauri::async_runtime::spawn_blocking(move || {
        let probe = probe(&ffprobe, &query, &input)?;
        Ok(RemoteProbe {
            plays: plays_as_it_is(&probe),
            video_codec: crate::primary_video_codec(&probe),
            duration_sec: duration_of(&probe),
            audio: crate::parse_local_audio_tracks(&probe),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStream {
    url: String,
    start_offset_sec: f64,
}

/// Convert an online file from `start_at` and return the stream to play. `token` grows with every
/// call and names the conversion.
#[tauri::command]
pub async fn start_remote_media(
    app: tauri::AppHandle,
    url: String,
    token: u64,
    start_at: Option<f64>,
    audio_index: Option<u32>,
    transcode_hevc: Option<bool>,
) -> Result<RemoteStream, String> {
    let query = query_of(&url)?;
    let input = crate::gateway::remote_input_url(&query, token).ok_or("The local gateway isn't running")?;
    let cache_dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("local-media");
    std::fs::create_dir_all(&cache_dir).map_err(|e| e.to_string())?;
    crate::register_local_media_cache_root(&cache_dir);
    let job = Job {
        token,
        ffmpeg: crate::ffmpeg_tool(&app, "ffmpeg")?,
        ffprobe: crate::ffmpeg_tool(&app, "ffprobe")?,
        cache_dir,
        query,
        input,
        start_at: start_at.filter(|s| s.is_finite() && *s > 0.0).unwrap_or(0.0),
        audio_index,
        transcode_hevc: transcode_hevc.unwrap_or(false),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let (dir_name, start_offset_sec) = start(job)?;
        let url = crate::gateway::local_hls_url(&dir_name, "playlist.m3u8").ok_or("The local gateway isn't running")?;
        Ok(RemoteStream { url, start_offset_sec })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Can the running conversion play from `at_sec` (its own clock), or does a seek need a new one?
#[tauri::command]
pub fn remote_media_covers(token: u64, at_sec: f64) -> bool {
    session(token).is_some_and(|s| window_covers(&segment_durations(&read_playlist(&s.dir)), s.kept_from.load(Ordering::Acquire), at_sec))
}

/// Stop the conversion `token` names, and any older one.
#[tauri::command]
pub fn stop_remote_media(token: u64) {
    stop_up_to(token);
}

#[cfg(test)]
#[path = "remote_media_tests.rs"]
mod tests;
