//! Startup diagnostics for machines we can't debug directly.
//!
//! A release build is a GUI-subsystem exe with `panic = "abort"`: if WebView2 is missing, the GPU
//! process crashes, or Tauri fails to build the window, the app just vanishes. This module:
//!
//! * appends a plain-text `startup.log` under `%LOCALAPPDATA%\app.abixcine.desktop\` (version,
//!   OS, WebView2 version, every startup failure and any panic with a backtrace),
//! * shows a native message box for fatal startup errors instead of exiting silently,
//! * keeps a "launch pending" marker that the frontend clears once it has rendered
//!   ([`app_ready`]). If a launch never got that far, the next one starts in *safe graphics
//!   mode* (WebView2 with GPU compositing off), which persists until the viewer turns it off.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

/// Must match `identifier` in tauri.conf.json (Tauri's own app-data folder).
const APP_ID: &str = "app.abixcine.desktop";
const LOG_NAME: &str = "startup.log";
const PENDING_NAME: &str = "startup.pending";
const SAFE_NAME: &str = "safe-graphics";
const MAX_LOG_BYTES: u64 = 256 * 1024;
const SAFE_MODE_FAIL_THRESHOLD: u32 = 2;

/// Base WebView2 arguments (also `additionalBrowserArgs` in tauri.conf.json, overridden at
/// startup). Autoplay with sound is allowed: pressing Play in the app is the gesture, and the
/// stream should never start muted. Every webview sharing the data folder must use identical
/// arguments (WebView2 runs one browser per folder), so the main window and sniff windows both
/// read [`browser_args`].
pub const BASE_BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI --autoplay-policy=no-user-gesture-required";
const SAFE_GPU_ARGS: &str = "--disable-gpu --disable-gpu-compositing";

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupInfo {
    /// Running with GPU compositing disabled.
    pub safe_mode: bool,
    /// Safe mode was switched on this launch because the previous one never finished starting.
    pub safe_mode_new: bool,
    pub log_path: Option<String>,
}

static INFO: OnceLock<StartupInfo> = OnceLock::new();
static ARGS: OnceLock<String> = OnceLock::new();
static READY: AtomicBool = AtomicBool::new(false);

fn dir() -> Option<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("XDG_DATA_HOME").map(PathBuf::from))
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("share")))?;
    let d = base.join(APP_ID);
    std::fs::create_dir_all(&d).ok()?;
    Some(d)
}

pub fn log_path() -> Option<PathBuf> {
    dir().map(|d| d.join(LOG_NAME))
}

/// `2026-11-19 13:44:52Z` from the system clock, without a date crate.
fn stamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil-from-days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02} {:02}:{:02}:{:02}Z", rem / 3600, (rem % 3600) / 60, rem % 60)
}

/// Append one line to startup.log. Never fails loudly: diagnostics must not cause a crash.
pub fn log(msg: impl AsRef<str>) {
    // Unit tests cause failures on purpose: those don't belong in the log of the installed app.
    if cfg!(test) {
        eprintln!("{}", msg.as_ref());
        return;
    }
    let Some(path) = log_path() else { return };
    if std::fs::metadata(&path).map(|m| m.len() > MAX_LOG_BYTES).unwrap_or(false) {
        let _ = std::fs::rename(&path, path.with_extension("log.old"));
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[{}] {}", stamp(), msg.as_ref());
    }
}

fn read_pending_fails(pending: &Path) -> u32 {
    let Ok(raw) = std::fs::read_to_string(pending) else {
        return 0;
    };
    raw.lines()
        .find_map(|l| l.strip_prefix("fails="))
        .and_then(|n| n.trim().parse::<u32>().ok())
        .filter(|&n| n > 0)
        .unwrap_or(1) // legacy PID-only startup.pending counts as 1
}

fn decide_safe_mode_with(dir: &Path, forced: bool, auto_latch: bool) -> (bool, bool) {
    let safe_flag = dir.join(SAFE_NAME);
    let pending = dir.join(PENDING_NAME);
    let already = safe_flag.exists();
    // Dev builds get killed mid-start all the time (Ctrl-C, hot restarts): only honour --safe-mode there.
    let prior_fails = if auto_latch { read_pending_fails(&pending) } else { 0 };
    let latch = prior_fails >= SAFE_MODE_FAIL_THRESHOLD;
    let new = !already && (latch || forced);
    if new && latch {
        let _ = std::fs::write(&safe_flag, b"2 consecutive launches did not finish starting\n");
    }
    let next_fails = if already || latch { 1 } else { prior_fails.saturating_add(1) };
    let _ = std::fs::write(&pending, format!("fails={next_fails}\npid={}\n", std::process::id()));
    (already || new, new)
}

/// Decide safe mode from the marker files: pure so it can be tested.
fn decide_safe_mode(dir: &Path, forced: bool) -> (bool, bool) {
    decide_safe_mode_with(dir, forced, !cfg!(debug_assertions))
}

/// Did the last session in this log finish starting and then end without any shutdown line?
/// Nothing inside the process runs when something else terminates it (an antivirus remediation,
/// Task Manager, a power cut), so the next launch is the first chance to say so.
fn previous_run_ended_abruptly(log: &str) -> bool {
    let Some(start) = log.rfind("] start v") else { return false };
    let after = &log[start..];
    let ended = after.lines().any(|l| {
        l.ends_with("] exit")
            || l.contains("] exit requested")
            || l.contains("] exiting for update")
            || l.contains("] FATAL ")
            || l.contains("] PANIC ")
    });
    after.lines().any(|l| l.contains("] ready ")) && !ended
}

/// Call first thing in `run()`: panic hook, header line, safe-mode decision.
pub fn init() -> &'static StartupInfo {
    INFO.get_or_init(|| {
        if let Some(text) = log_path().and_then(|p| std::fs::read_to_string(p).ok()) {
            if previous_run_ended_abruptly(&text) {
                log("previous session ended without shutting down: terminated from outside (antivirus, Task Manager) or power loss");
            }
        }
        install_panic_hook();
        let forced = std::env::args().any(|a| a == "--safe-mode") || std::env::var_os("ABIXCINE_SAFE_MODE").is_some();
        let (safe_mode, safe_mode_new) = match dir() {
            Some(d) => decide_safe_mode(&d, forced),
            None => (forced, forced),
        };
        log(format!(
            "start v{} {}-{} pid={} safe_mode={}{}",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS,
            std::env::consts::ARCH,
            std::process::id(),
            safe_mode,
            if safe_mode_new { " (enabled after 2 unfinished launches)" } else { "" },
        ));
        StartupInfo { safe_mode, safe_mode_new, log_path: log_path().map(|p| p.display().to_string()) }
    })
}

/// WebView2 arguments for every webview this process creates.
pub fn browser_args() -> &'static str {
    ARGS.get_or_init(|| {
        if INFO.get().is_some_and(|i| i.safe_mode) {
            format!("{BASE_BROWSER_ARGS} {SAFE_GPU_ARGS}")
        } else {
            BASE_BROWSER_ARGS.to_string()
        }
    })
}

fn install_panic_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let bt = std::backtrace::Backtrace::force_capture();
        log(format!("PANIC {info}\n{bt}"));
        prev(info);
    }));
}

/// A fatal startup error: log it, tell the viewer where the log is, exit non-zero.
pub fn fatal(title: &str, body: &str) -> ! {
    log(format!("FATAL {title}: {body}"));
    let where_ = log_path().map(|p| format!("\n\nDetails were saved to:\n{}", p.display())).unwrap_or_default();
    message_box(title, &format!("{body}{where_}"));
    std::process::exit(1);
}

#[cfg(windows)]
fn message_box(title: &str, body: &str) {
    use windows::core::PCWSTR;
    use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let w = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (t, b) = (w(title), w(body));
    unsafe {
        MessageBoxW(None, PCWSTR(b.as_ptr()), PCWSTR(t.as_ptr()), MB_OK | MB_ICONERROR);
    }
}

#[cfg(not(windows))]
fn message_box(title: &str, body: &str) {
    eprintln!("{title}: {body}");
}

/// Refuse to start without WebView2 (portable copies, broken installs) with a clear way out.
pub fn require_webview() {
    match tauri::webview_version() {
        Ok(v) => log(format!("webview {v}")),
        Err(e) => {
            #[cfg(windows)]
            open_url("https://go.microsoft.com/fwlink/p/?LinkId=2124703");
            fatal(
                "AbixCine can't start",
                &format!(
                    "The Microsoft Edge WebView2 Runtime is missing or broken ({e}).\n\n\
                     A download page has been opened — install the Evergreen runtime, then start AbixCine again."
                ),
            );
        }
    }
}

#[cfg(windows)]
fn open_url(url: &str) {
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let w = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (op, u) = (w("open"), w(url));
    unsafe {
        ShellExecuteW(None, PCWSTR(op.as_ptr()), PCWSTR(u.as_ptr()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL);
    }
}

/// The frontend rendered: this launch succeeded, so the next one needn't fall back.
#[tauri::command]
pub fn app_ready() -> StartupInfo {
    READY.store(true, Ordering::Relaxed);
    if let Some(d) = dir() {
        let _ = std::fs::remove_file(d.join(PENDING_NAME));
    }
    let info = INFO.get().cloned().unwrap_or(StartupInfo { safe_mode: false, safe_mode_new: false, log_path: None });
    log(format!("ready safe_mode={}", info.safe_mode));
    info
}

/// The app was started again while this copy runs. That other launch has already counted itself as
/// unfinished, and it ends here by design: left standing, opening the app from the Start menu twice
/// while it was open turned the GPU off at the next real launch.
pub fn second_launch() {
    if READY.load(Ordering::Relaxed) {
        if let Some(d) = dir() {
            let _ = std::fs::remove_file(d.join(PENDING_NAME));
        }
    }
}

/// Leave safe graphics mode from the next launch on.
#[tauri::command]
pub fn reset_safe_mode() {
    if let Some(d) = dir() {
        let _ = std::fs::remove_file(d.join(SAFE_NAME));
    }
    log("safe graphics mode turned off for the next launch");
}

/// Use safe graphics mode from the next launch on.
#[tauri::command]
pub fn enable_safe_mode() -> Result<(), String> {
    let d = dir().ok_or("no app data folder")?;
    std::fs::write(d.join(SAFE_NAME), b"turned on in Settings\n").map_err(|e| e.to_string())?;
    log("safe graphics mode turned on for the next launch");
    Ok(())
}

/// Show startup.log in its folder.
#[tauri::command]
pub fn reveal_log() -> Result<(), String> {
    let path = log_path().ok_or("no log yet")?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Explorer parses `/select,"path"` itself, so it must not be quoted again as one argument.
        std::process::Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{}\"", path.display()))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    let _ = path;
    Ok(())
}

/// Renderer-side errors worth keeping (uncaught errors before/after first render).
#[tauri::command]
pub fn log_frontend_error(message: String) {
    let clipped: String = message.chars().take(4000).collect();
    log(format!("frontend {}", redact_secrets(&clipped)));
}

/// Query parameters whose values are credentials or signed grants (case-insensitive).
const SECRET_KEYS: &[&str] = &[
    "api_key", "apikey", "access_token", "token", "auth", "key", "sig", "signature",
    "x-emby-token", "x-mediabrowser-token", "password", "pass", "secret",
];

/// Mask credential-looking `name=value` pairs in text bound for the log file. startup.log is
/// what a user attaches to a bug report, so an error that quoted a Jellyfin or CDN URL must not
/// carry its key along.
pub fn redact_secrets(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        // A parameter name starts after `?`, `&` or `;` (also the start of the text after one of those).
        if matches!(bytes[i], b'?' | b'&' | b';') {
            out.push(bytes[i] as char);
            i += 1;
            let name_start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'_' | b'-' | b'.')) {
                i += 1;
            }
            let name = &text[name_start..i];
            out.push_str(name);
            if i < bytes.len() && bytes[i] == b'=' && SECRET_KEYS.iter().any(|k| k.eq_ignore_ascii_case(name)) {
                out.push_str("=REDACTED");
                i += 1;
                while i < bytes.len() && !matches!(bytes[i], b'&' | b';' | b'#' | b'"' | b'\'' | b')' | b' ' | b'\n' | b'\r' | b'\t') {
                    i += 1;
                }
            }
            continue;
        }
        // Copy one whole UTF-8 character.
        let ch = text[i..].chars().next().unwrap_or('\u{fffd}');
        out.push(ch);
        i += ch.len_utf8().max(1);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn abrupt_end_is_told_apart_from_a_clean_exit() {
        let started = "[t] start v2.0.1 windows-x86_64 pid=1 safe_mode=false\n[t] webview 158\n[t] setup\n[t] ready safe_mode=false\n";
        // Killed from outside: ready, then nothing.
        assert!(previous_run_ended_abruptly(started));
        // Every logged way out counts as an end.
        for end in ["[t] exit", "[t] exit requested (code None)", "[t] exiting for update", "[t] FATAL WebView2: missing", "[t] PANIC at src/x.rs"] {
            assert!(!previous_run_ended_abruptly(&format!("{started}{end}\n")), "{end}");
        }
        // A launch that never finished starting is the safe-mode counter's business, not this.
        assert!(!previous_run_ended_abruptly("[t] start v2.0.1 pid=2\n[t] webview 158\n"));
        // Only the last session matters.
        assert!(!previous_run_ended_abruptly(&format!("{started}[t] start v2.0.1 pid=3\n[t] ready safe_mode=false\n[t] exit\n")));
        assert!(!previous_run_ended_abruptly(""));
    }

    #[test]
    fn log_redaction_masks_credentials_and_keeps_the_rest() {
        let raw = "fetch failed: error sending request for url (http://nas:8096/Videos/9/stream?static=true&api_key=abc123&Container=mkv) — retry";
        let out = redact_secrets(raw);
        assert!(!out.contains("abc123"), "{out}");
        assert!(out.contains("api_key=REDACTED&Container=mkv)"), "{out}");
        assert!(out.contains("static=true") && out.ends_with("— retry"), "{out}");
        assert_eq!(redact_secrets("cdn.example/a.m3u8?Token=x.y-z#t=3"), "cdn.example/a.m3u8?Token=REDACTED#t=3");
        assert_eq!(redact_secrets("no secrets here: ?q=naruto&page=2"), "no secrets here: ?q=naruto&page=2");
        assert_eq!(redact_secrets("ünïcode ok ?sig=✓✓&n=1"), "ünïcode ok ?sig=REDACTED&n=1");
        assert_eq!(redact_secrets("dangling ?api_key"), "dangling ?api_key");
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("abx-diag-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn clean_launch_is_not_safe_mode_and_leaves_marker() {
        let d = temp_dir("clean");
        assert_eq!(decide_safe_mode(&d, false), (false, false));
        assert!(d.join(PENDING_NAME).exists());
    }

    #[test]
    fn unfinished_launch_turns_on_persistent_safe_mode() {
        let d = temp_dir("crash");
        // 1 unfinished launch does not latch yet and recovers cleanly.
        assert_eq!(decide_safe_mode_with(&d, false, true), (false, false));
        std::fs::remove_file(d.join(PENDING_NAME)).unwrap();
        assert_eq!(decide_safe_mode_with(&d, false, true), (false, false));

        // 2 consecutive unfinished launches latch safe-graphics on launch 3.
        assert_eq!(decide_safe_mode_with(&d, false, true), (false, false)); // fails=2
        assert_eq!(decide_safe_mode_with(&d, false, true), (true, true)); // latched!
        std::fs::remove_file(d.join(PENDING_NAME)).unwrap(); // clean launch
        assert_eq!(decide_safe_mode_with(&d, false, true), (true, false)); // stays on
        std::fs::remove_file(d.join(SAFE_NAME)).unwrap(); // viewer turned it off
        std::fs::remove_file(d.join(PENDING_NAME)).unwrap();
        assert_eq!(decide_safe_mode_with(&d, false, true), (false, false));

        // Legacy PID-only pending marker counts as 1 prior failure (latches after 1 more failure).
        std::fs::write(d.join(PENDING_NAME), b"12345").unwrap();
        assert_eq!(decide_safe_mode_with(&d, false, true), (false, false)); // fails=2
        assert_eq!(decide_safe_mode_with(&d, false, true), (true, true));
    }

    #[test]
    fn forced_safe_mode_does_not_persist() {
        let d = temp_dir("forced");
        assert_eq!(decide_safe_mode(&d, true), (true, true));
        assert!(!d.join(SAFE_NAME).exists());
    }

    #[test]
    fn stamp_is_iso_like() {
        let s = stamp();
        assert_eq!(s.len(), 20, "{s}");
        assert!(s.ends_with('Z'));
    }

    #[test]
    fn base_browser_args_excludes_smartscreen_disable() {
        assert!(!BASE_BROWSER_ARGS.contains("SmartScreen"));
    }
}
