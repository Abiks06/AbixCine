//! What each running copy was doing, kept where the next start can read it.
//!
//! Nothing inside a process runs when something else ends it (Task Manager, an antivirus, a power
//! cut), so the evidence has to be on disk before that. Each copy keeps one small file,
//! `running\<pid>.txt` in the app's data folder: when it was last alive, what played, the memory in
//! use, whether the PC slept and whether WebView2 failed. It is rewritten every minute and when one
//! of those changes, and taken away by an orderly exit.
//!
//! The copy holds its file locked. Windows drops that lock however the process ends, so a start can
//! tell a copy that is still open from one that was ended. startup.log can't: a second launch and a
//! test copy may write there as well, and four of the seven "ended" lines of December 2026 were that.
//!
//! Never in here: titles, links, paths or keys. startup.log goes into bug reports.

use crate::diagnostics::{self, stamp_at, unix_now};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

const FOLDER: &str = "running";
/// How often the mark is rewritten while nothing changes.
const BEAT: Duration = Duration::from_secs(60);
/// A beat this much late means nothing of the app ran: the PC slept, or Windows held the app still.
const LATE_SECS: i64 = 60;

#[derive(Clone, Debug, Default, PartialEq)]
struct Mark {
    pid: u32,
    version: String,
    started: i64,
    alive: i64,
    /// The last playback line of startup.log (server and format, never the title).
    playing: String,
    memory: String,
    asleep_since: i64,
    screen_off_since: i64,
    /// The last WebView2 process that failed.
    webview: String,
    /// A way out that was logged but doesn't pass through Tauri's exit event ("update", "panic").
    leaving: String,
}

impl Mark {
    fn to_text(&self) -> String {
        let one_line = |s: &str| s.replace(['\r', '\n'], " ");
        format!(
            "pid={}\nversion={}\nstarted={}\nalive={}\nplaying={}\nmemory={}\nasleep_since={}\nscreen_off_since={}\nwebview={}\nleaving={}\n",
            self.pid,
            self.version,
            self.started,
            self.alive,
            one_line(&self.playing),
            one_line(&self.memory),
            self.asleep_since,
            self.screen_off_since,
            one_line(&self.webview),
            one_line(&self.leaving),
        )
    }

    /// `None` when the file holds no mark: a power cut can leave it empty or full of zeros.
    fn parse(text: &str) -> Option<Mark> {
        // The first of a name wins: a shorter mark over a longer one may leave old lines behind it.
        let field = |name: &str| text.lines().find_map(|l| l.strip_prefix(name)?.strip_prefix('=')).unwrap_or("").trim().to_string();
        let number = |name: &str| field(name).parse::<i64>().unwrap_or(0);
        let mark = Mark {
            pid: field("pid").parse().ok()?,
            version: field("version"),
            started: number("started"),
            alive: number("alive"),
            playing: field("playing"),
            memory: field("memory"),
            asleep_since: number("asleep_since"),
            screen_off_since: number("screen_off_since"),
            webview: field("webview"),
            leaving: field("leaving"),
        };
        (mark.alive > 0).then_some(mark)
    }
}

/// The startup.log line for a copy that is gone, or `None` when its way out was logged.
fn describe_end(mark: &Mark, booted: Option<i64>) -> Option<String> {
    if !mark.leaving.is_empty() {
        return None;
    }
    let mut parts = vec![
        format!("previous session ended without shutting down: pid {} v{}", mark.pid, mark.version),
        format!("started {}", stamp_at(mark.started)),
        format!("last alive {}", stamp_at(mark.alive)),
        if mark.playing.is_empty() { "nothing playing".into() } else { mark.playing.clone() },
    ];
    if !mark.memory.is_empty() {
        parts.push(mark.memory.clone());
    }
    if mark.screen_off_since > 0 {
        parts.push(format!("screen off since {}", stamp_at(mark.screen_off_since)));
    }
    if mark.asleep_since > 0 {
        parts.push(format!("PC going to sleep since {}", stamp_at(mark.asleep_since)));
    }
    if !mark.webview.is_empty() {
        parts.push(format!("last WebView2 failure: {}", mark.webview));
    }
    parts.push(match booted {
        Some(at) if at > mark.alive => {
            format!("Windows started again at {}, so the whole PC went down (power loss, crash or forced restart)", stamp_at(at))
        }
        _ if mark.asleep_since > 0 => "it ended while the PC slept or as it woke".into(),
        _ => "Windows kept running, so something ended the app (Task Manager, antivirus, the program that started it) or it crashed: \
              see Windows' Application log (event 1000) and the Defender log after that time"
            .into(),
    });
    Some(parts.join("; "))
}

/// What the marks in a folder say about other copies of the app.
#[derive(Debug, Default, PartialEq)]
struct Others {
    /// Still running.
    open: Vec<String>,
    /// Log lines about copies that ended without saying so.
    ended: Vec<String>,
}

/// Read every mark, and take away those of copies that are gone.
fn look_back(dir: &Path, booted: Option<i64>) -> Others {
    let mut others = Others::default();
    let Ok(entries) = std::fs::read_dir(dir.join(FOLDER)) else { return others };
    for path in entries.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "txt")) {
        let Ok(mut file) = File::options().read(true).write(true).open(&path) else { continue };
        if file.try_lock().is_err() {
            others.open.push(path.file_stem().unwrap_or_default().to_string_lossy().into_owned());
            continue;
        }
        let mut raw = Vec::new();
        let _ = file.read_to_end(&mut raw);
        match Mark::parse(&String::from_utf8_lossy(&raw)) {
            Some(mark) => others.ended.extend(describe_end(&mark, booted)),
            None => others.ended.push("previous session ended without shutting down: its last mark can't be read, as after a power cut".into()),
        }
        let _ = std::fs::remove_file(&path);
    }
    others
}

/// Log the copies that ended without saying so; the pids of those still open are returned.
pub fn report_earlier(dir: &Path) -> Vec<String> {
    let others = look_back(dir, os::booted_at());
    others.ended.iter().for_each(diagnostics::log);
    others.open
}

struct Keeper {
    /// Held open and locked for as long as this copy runs.
    file: File,
    path: PathBuf,
    mark: Mark,
}

impl Keeper {
    fn begin(dir: &Path, pid: u32, now: i64) -> std::io::Result<Keeper> {
        let folder = dir.join(FOLDER);
        std::fs::create_dir_all(&folder)?;
        let path = folder.join(format!("{pid}.txt"));
        let file = File::options().read(true).write(true).create(true).truncate(true).open(&path)?;
        file.try_lock()?;
        let mark = Mark { pid, version: env!("CARGO_PKG_VERSION").into(), started: now, ..Mark::default() };
        let mut keeper = Keeper { file, path, mark };
        keeper.write(now)?;
        Ok(keeper)
    }

    fn write(&mut self, now: i64) -> std::io::Result<()> {
        self.mark.alive = now;
        self.mark.memory = os::memory();
        let text = self.mark.to_text();
        self.file.seek(SeekFrom::Start(0))?;
        self.file.write_all(text.as_bytes())?;
        self.file.set_len(text.len() as u64)
    }

    /// The minute's mark. Returns what to log when it comes far too late.
    fn beat(&mut self, now: i64) -> Option<String> {
        let (before, gap) = (self.mark.alive, now - self.mark.alive);
        // Still here a minute after an update or a closing began: it isn't on its way out any more.
        self.mark.leaving.clear();
        let _ = self.write(now);
        (gap > BEAT.as_secs() as i64 + LATE_SECS)
            .then(|| format!("nothing ran from {} to {} ({} min): the PC slept, or Windows held the app still", stamp_at(before), stamp_at(now), gap / 60))
    }

    fn end(self) {
        drop(self.file);
        let _ = std::fs::remove_file(&self.path);
    }
}

static KEEPER: Mutex<Option<Keeper>> = Mutex::new(None);

fn keeper() -> MutexGuard<'static, Option<Keeper>> {
    KEEPER.lock().unwrap_or_else(|e| e.into_inner())
}

/// Put the mark through to the disk: after a power cut, that is all there is. It can take a while on
/// a busy disk, so never with the mark held, nor on the window's thread.
fn flush() {
    let file = keeper().as_ref().and_then(|k| k.file.try_clone().ok());
    if let Some(f) = file {
        let _ = f.sync_data();
    }
}

/// Change this copy's mark and write it at once. Does nothing before [`start`] or after [`finish`].
fn note(change: impl FnOnce(&mut Mark)) {
    if let Some(k) = keeper().as_mut() {
        change(&mut k.mark);
        let _ = k.write(unix_now());
    }
}

/// This copy is the one that stays open: begin its mark, and keep it until [`finish`].
pub fn start(dir: &Path) {
    match Keeper::begin(dir, std::process::id(), unix_now()) {
        Ok(k) => *keeper() = Some(k),
        Err(e) => return diagnostics::log(format!("no running mark: {e}")),
    }
    let beats = std::thread::Builder::new().name("running-mark".into()).spawn(|| loop {
        std::thread::sleep(BEAT);
        let late = match keeper().as_mut() {
            Some(k) => k.beat(unix_now()),
            None => return,
        };
        flush();
        if let Some(line) = late {
            diagnostics::log(line);
        }
    });
    if let Err(e) = beats {
        diagnostics::log(format!("the running mark won't be kept up: {e}"));
    }
    os::watch_power();
}

/// An orderly exit, already in the log: there is nothing left to explain.
pub fn finish() {
    if let Some(k) = keeper().take() {
        k.end();
    }
}

/// A way out that never reaches [`finish`] is in the log. Called from the panic hook as well, which
/// may run while this thread holds the mark: then it is left as it is.
pub fn leaving(how: &str) {
    if let Ok(mut guard) = KEEPER.try_lock() {
        if let Some(k) = guard.as_mut() {
            k.mark.leaving = how.into();
            let _ = k.write(unix_now());
        }
    }
}

/// Follow the page's playback lines, which name the server and the format and nothing personal.
pub fn note_playback(line: &str) {
    if line.starts_with("playback playing ") {
        let since = stamp_at(unix_now());
        note(|m| m.playing = format!("{line} since {since}"));
    } else if line.starts_with("playback failed ") {
        note(|m| m.playing.clear());
    }
}

/// The player closed, or the page loaded anew.
#[tauri::command]
pub fn playback_stopped() {
    note(|m| m.playing.clear());
}

fn went_to_sleep() {
    diagnostics::log("the PC is going to sleep");
    note(|m| m.asleep_since = unix_now());
    flush();
}

fn woke() {
    let mut since = 0;
    note(|m| since = std::mem::take(&mut m.asleep_since));
    diagnostics::log(if since > 0 { format!("the PC woke up (asleep since {})", stamp_at(since)) } else { "the PC woke up".into() });
}

/// Only in the mark: a screen going off is an everyday thing, but on a PC with Modern Standby it is
/// also how sleep begins, and Windows doesn't always announce that sleep to programs.
fn screen(on: bool) {
    note(|m| m.screen_off_since = if on { 0 } else { unix_now() });
}

#[cfg(windows)]
mod os {
    use windows::core::GUID;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Power::{
        PowerRegisterSuspendResumeNotification, PowerSettingRegisterNotification, DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, POWERBROADCAST_SETTING,
    };
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows::Win32::System::SystemInformation::{GetTickCount64, GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows::Win32::System::Threading::GetCurrentProcess;
    use windows::Win32::UI::WindowsAndMessaging::{DEVICE_NOTIFY_CALLBACK, PBT_APMRESUMEAUTOMATIC, PBT_APMSUSPEND, PBT_POWERSETTINGCHANGE};

    const CONSOLE_DISPLAY_STATE: GUID = GUID::from_u128(0x6fe69556_704a_47a0_8f24_c28d936fda47);

    /// When Windows itself started. Its counter goes on through sleep and hibernation.
    pub(super) fn booted_at() -> Option<i64> {
        Some(super::unix_now() - (unsafe { GetTickCount64() } / 1000) as i64)
    }

    pub(super) fn memory() -> String {
        const MB: u64 = 1024 * 1024;
        let mut own = PROCESS_MEMORY_COUNTERS::default();
        let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        let own_mb = match unsafe { GetProcessMemoryInfo(GetCurrentProcess(), &mut own, size) } {
            Ok(()) => own.PagefileUsage as u64 / MB,
            Err(_) => 0,
        };
        let mut pc = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
        if unsafe { GlobalMemoryStatusEx(&mut pc) }.is_err() {
            return format!("memory: app {own_mb} MB");
        }
        format!(
            "memory: app {own_mb} MB, PC {} of {} MB, with page file {} of {} MB",
            (pc.ullTotalPhys - pc.ullAvailPhys) / MB,
            pc.ullTotalPhys / MB,
            (pc.ullTotalPageFile - pc.ullAvailPageFile) / MB,
            pc.ullTotalPageFile / MB,
        )
    }

    unsafe extern "system" fn power_changed(_: *const core::ffi::c_void, what: u32, setting: *const core::ffi::c_void) -> u32 {
        match what {
            PBT_APMSUSPEND => super::went_to_sleep(),
            PBT_APMRESUMEAUTOMATIC => super::woke(),
            PBT_POWERSETTINGCHANGE if !setting.is_null() => {
                let s = unsafe { &*(setting as *const POWERBROADCAST_SETTING) };
                // 0 off, 1 on, 2 dimmed (which is still on).
                if s.PowerSetting == CONSOLE_DISPLAY_STATE {
                    super::screen(s.Data[0] != 0);
                }
            }
            _ => {}
        }
        0
    }

    /// For as long as the process lives, so neither registration is ever undone.
    pub(super) fn watch_power() {
        let how = Box::leak(Box::new(DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS { Callback: Some(power_changed), Context: std::ptr::null_mut() }));
        let recipient = HANDLE(how as *mut _ as *mut core::ffi::c_void);
        let (mut sleep, mut display) = (std::ptr::null_mut(), std::ptr::null_mut());
        let results = unsafe {
            [
                PowerRegisterSuspendResumeNotification(DEVICE_NOTIFY_CALLBACK, recipient, &mut sleep),
                PowerSettingRegisterNotification(&CONSOLE_DISPLAY_STATE, DEVICE_NOTIFY_CALLBACK, recipient, &mut display),
            ]
        };
        if let Some(e) = results.iter().find(|r| r.0 != 0) {
            crate::diagnostics::log(format!("sleep and wake won't be logged (error {})", e.0));
        }
    }
}

#[cfg(not(windows))]
mod os {
    pub(super) fn booted_at() -> Option<i64> {
        None
    }

    pub(super) fn memory() -> String {
        String::new()
    }

    pub(super) fn watch_power() {}
}

/// Log every WebView2 process that fails under the main window, and keep the last one in the mark.
/// The picture, the sound and the page each run in one of them, and the window stays when they go.
#[cfg(windows)]
pub fn watch_webview(pw: &tauri::webview::PlatformWebview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::{take_pwstr, ProcessFailedEventHandler};
    use windows::core::{Interface, PWSTR};

    let Ok(core) = (unsafe { pw.controller().CoreWebView2() }) else { return };
    let mut token = Default::default();
    let handler = ProcessFailedEventHandler::create(Box::new(|_, args| {
        let Some(args) = args else { return Ok(()) };
        let mut failure = WebviewFailure::default();
        unsafe {
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            args.ProcessFailedKind(&mut kind)?;
            failure.kind = kind.0;
            if let Ok(args) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
                failure.reason = args.Reason(&mut reason).ok().map(|()| reason.0);
                let mut code = 0;
                failure.exit_code = args.ExitCode(&mut code).ok().map(|()| code);
                let mut what = PWSTR::null();
                if args.ProcessDescription(&mut what).is_ok() {
                    failure.what = take_pwstr(what);
                }
            }
            if let Ok(args) = args.cast::<ICoreWebView2ProcessFailedEventArgs3>() {
                let mut module = PWSTR::null();
                if args.FailureSourceModulePath(&mut module).is_ok() {
                    failure.module = take_pwstr(module);
                }
            }
        }
        let text = failure.describe();
        diagnostics::log(format!("WebView2 process failed: {text}"));
        note(|m| m.webview = format!("{text} at {}", stamp_at(unix_now())));
        Ok(())
    }));
    if let Err(e) = unsafe { core.add_ProcessFailed(&handler, &mut token) } {
        diagnostics::log(format!("WebView2 failures won't be logged: {e}"));
    }
}

#[cfg(not(windows))]
pub fn watch_webview(_pw: &tauri::webview::PlatformWebview) {}

#[derive(Default)]
#[cfg_attr(not(windows), allow(dead_code))]
struct WebviewFailure {
    kind: i32,
    reason: Option<i32>,
    exit_code: Option<i32>,
    what: String,
    module: String,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl WebviewFailure {
    /// Names as in COREWEBVIEW2_PROCESS_FAILED_KIND and _REASON; a newer one shows its number.
    fn describe(&self) -> String {
        const KINDS: [&str; 10] = [
            "browser", "page", "page not responding", "frame", "utility", "sandbox helper", "GPU", "plugin", "plugin broker", "unknown",
        ];
        const REASONS: [&str; 7] = ["unexpected", "not responding", "ended from outside", "crashed", "couldn't start", "out of memory", "profile deleted"];
        let name = |names: &[&str], n: i32| usize::try_from(n).ok().and_then(|i| names.get(i)).map_or_else(|| n.to_string(), |s| s.to_string());
        let mut text = name(&KINDS, self.kind);
        if !self.what.is_empty() {
            text += &format!(" ({})", self.what);
        }
        if let Some(r) = self.reason {
            text += &format!(", {}", name(&REASONS, r));
        }
        if let Some(c) = self.exit_code {
            text += &format!(", exit code {c} (0x{c:08X})");
        }
        // The file alone: its folder can carry the Windows user's name.
        if let Some(file) = self.module.rsplit(['\\', '/']).next().filter(|f| !f.is_empty()) {
            text += &format!(", in {file}");
        }
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("abx-alive-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn marks(dir: &Path) -> usize {
        std::fs::read_dir(dir.join(FOLDER)).map_or(0, |d| d.count())
    }

    const NOON: i64 = 1_798_804_800; // 2027-01-01 12:00:00Z

    fn film() -> Mark {
        Mark {
            pid: 18212,
            version: "4.0.1".into(),
            started: NOON - 7200,
            alive: NOON,
            playing: "playback playing server=downloads kind=file listed=2160p since 2027-01-01 10:05:00Z".into(),
            memory: "memory: app 54 MB".into(),
            ..Mark::default()
        }
    }

    #[test]
    fn a_mark_reads_back_as_it_was_written() {
        let mark = Mark { asleep_since: 5, screen_off_since: 4, webview: "GPU, crashed".into(), leaving: "update".into(), ..film() };
        assert_eq!(Mark::parse(&mark.to_text()), Some(mark.clone()));
        // A line break in a value can't pass for another field.
        let broken = Mark { playing: "a\nleaving=update".into(), ..film() };
        assert_eq!(Mark::parse(&broken.to_text()).unwrap().leaving, "");
        // What a power cut leaves behind.
        assert_eq!(Mark::parse(""), None);
        assert_eq!(Mark::parse(&"\0".repeat(300)), None);
    }

    /// 24 and 31 December and 1 January: a copy that is still open was reported as ended.
    #[test]
    fn a_copy_that_is_still_open_has_not_ended() {
        let d = temp_dir("open");
        let open = Keeper::begin(&d, 28360, NOON).unwrap();
        assert_eq!(look_back(&d, None), Others { open: vec!["28360".into()], ended: vec![] });
        assert_eq!(marks(&d), 1, "its mark must stay");
        // Flushing closes a second handle on the file: that must not let go of it.
        open.file.try_clone().unwrap().sync_data().unwrap();
        assert_eq!(look_back(&d, None).open.len(), 1);

        // The same copy, ended from outside: nothing of it runs, and Windows drops the lock.
        drop(open);
        let after = look_back(&d, None);
        assert!(after.open.is_empty());
        assert_eq!(after.ended.len(), 1);
        assert!(after.ended[0].starts_with("previous session ended without shutting down: pid 28360 "), "{}", after.ended[0]);
        // Told once.
        assert_eq!(look_back(&d, None), Others::default());
    }

    /// 1 January, 02:08: the installed app closed properly while a second copy was ended unnoticed.
    #[test]
    fn two_copies_are_told_apart() {
        let d = temp_dir("two");
        let installed = Keeper::begin(&d, 2396, NOON).unwrap();
        let second = Keeper::begin(&d, 6268, NOON).unwrap();
        installed.end();
        drop(second);
        let after = look_back(&d, None);
        assert_eq!(after.ended.len(), 1);
        assert!(after.ended[0].contains("pid 6268 "));
    }

    #[test]
    fn an_orderly_exit_leaves_nothing_to_explain() {
        let d = temp_dir("orderly");
        Keeper::begin(&d, 1, NOON).unwrap().end();
        assert_eq!(marks(&d), 0);
        assert_eq!(look_back(&d, None), Others::default());

        // The updater and a panic end the process past the exit event, but they are in the log.
        let mut k = Keeper::begin(&d, 2, NOON).unwrap();
        k.mark.leaving = "update".into();
        k.write(NOON).unwrap();
        drop(k);
        assert_eq!(look_back(&d, None), Others::default());
        assert_eq!(marks(&d), 0);
    }

    #[test]
    fn a_mark_lost_in_a_power_cut_still_counts() {
        let d = temp_dir("zeros");
        std::fs::create_dir_all(d.join(FOLDER)).unwrap();
        std::fs::write(d.join(FOLDER).join("77.txt"), vec![0u8; 400]).unwrap();
        let after = look_back(&d, None);
        assert_eq!(after.ended.len(), 1);
        assert!(after.ended[0].contains("can't be read"));
    }

    #[test]
    fn the_line_says_what_was_going_on_and_what_it_can_have_been() {
        let line = describe_end(&film(), Some(NOON - 90_000)).unwrap();
        for part in [
            "pid 18212 v4.0.1",
            "started 2027-01-01 10:00:00Z",
            "last alive 2027-01-01 12:00:00Z",
            "server=downloads kind=file listed=2160p",
            "app 54 MB",
            "Windows kept running",
        ] {
            assert!(line.contains(part), "{part} missing in {line}");
        }
        assert!(!line.contains("sleep") && !line.contains("WebView2"), "{line}");

        // 26 and 30 December: Windows itself went down.
        let line = describe_end(&film(), Some(NOON + 3600)).unwrap();
        assert!(line.contains("Windows started again at 2027-01-01 13:00:00Z"), "{line}");
        assert!(!line.contains("Windows kept running"), "{line}");

        let slept = Mark { asleep_since: NOON - 5, screen_off_since: NOON - 60, webview: "GPU, crashed".into(), playing: String::new(), ..film() };
        let line = describe_end(&slept, Some(0)).unwrap();
        for part in ["nothing playing", "screen off since 2027-01-01 11:59:00Z", "while the PC slept", "last WebView2 failure: GPU, crashed"] {
            assert!(line.contains(part), "{part} missing in {line}");
        }
    }

    #[test]
    fn a_long_silence_is_told_and_an_ordinary_minute_is_not() {
        let d = temp_dir("gap");
        let mut k = Keeper::begin(&d, 3, NOON).unwrap();
        assert_eq!(k.beat(NOON + 61), None);
        let line = k.beat(NOON + 61 + 600).unwrap();
        assert!(line.contains("from 2027-01-01 12:01:01Z to 2027-01-01 12:11:01Z (10 min)"), "{line}");
        // An update that didn't happen: a minute on, the app is as open as before.
        k.mark.leaving = "update".into();
        k.beat(NOON + 720);
        drop(k);
        assert_eq!(look_back(&d, None).ended.len(), 1);
    }

    #[test]
    fn a_shorter_mark_leaves_nothing_of_the_longer_one() {
        let d = temp_dir("shorter");
        let mut k = Keeper::begin(&d, 4, NOON).unwrap();
        k.mark.playing = "playback playing server=downloads ".repeat(20);
        k.write(NOON).unwrap();
        k.mark.playing.clear();
        k.write(NOON + 1).unwrap();
        drop(k);
        let text = std::fs::read_to_string(d.join(FOLDER).join("4.txt")).unwrap();
        assert!(!text.contains("server="), "{text}");
        assert_eq!(text.lines().filter(|l| l.starts_with("leaving=")).count(), 1);
    }

    #[test]
    fn webview_failures_are_named_without_folders() {
        let gpu = WebviewFailure {
            kind: 6,
            reason: Some(3),
            exit_code: Some(-1_073_741_819),
            what: String::new(),
            module: r"C:\Users\Someone\x\igd11.dll".into(),
        };
        assert_eq!(gpu.describe(), "GPU, crashed, exit code -1073741819 (0xC0000005), in igd11.dll");
        let sound = WebviewFailure { kind: 4, reason: Some(2), exit_code: Some(1), what: "Audio Service".into(), ..Default::default() };
        assert_eq!(sound.describe(), "utility (Audio Service), ended from outside, exit code 1 (0x00000001)");
        assert_eq!(WebviewFailure { kind: 42, reason: Some(-1), ..Default::default() }.describe(), "42, -1");
    }

    #[cfg(windows)]
    #[test]
    fn windows_gives_its_start_and_the_memory_in_use() {
        let booted = os::booted_at().unwrap();
        assert!(booted > 1_700_000_000 && booted <= unix_now());
        let memory = os::memory();
        assert!(memory.starts_with("memory: app ") && memory.contains(" MB, PC ") && !memory.contains("app 0 MB"), "{memory}");
    }
}
