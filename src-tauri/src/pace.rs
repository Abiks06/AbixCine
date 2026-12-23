//! Slows downloads while something is streaming, so the film wins the connection.
//!
//! The player says how fast downloads may go (src/lib/downloadPace.ts) and repeats it while it
//! plays. A limit that isn't repeated runs out by itself: a player that crashed or a page that was
//! reloaded can't leave downloads slow for good.

use std::sync::Mutex;
use std::time::{Duration, Instant};

const LEASE: Duration = Duration::from_secs(20);
/// Longest single wait: a pause or a lifted limit is noticed within this time.
const MAX_WAIT: Duration = Duration::from_secs(3);
/// Cap on accumulated debt so one large burst cannot starve workers indefinitely.
const MAX_DEBT: Duration = Duration::from_secs(12);

struct Pace {
    bytes_per_sec: u64,
    until: Option<Instant>,
    /// When the bytes already taken will have been paid for.
    next: Option<Instant>,
}

static PACE: Mutex<Pace> = Mutex::new(Pace { bytes_per_sec: 0, until: None, next: None });
/// While limited, playlist segments go one at a time: each is fetched at full speed (a server may
/// drop a slow reader), so several at once would be a burst that defeats the limit.
static LANE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

impl Pace {
    fn limit(&self, now: Instant) -> Option<u64> {
        (self.bytes_per_sec > 0 && self.until.is_some_and(|u| now < u)).then_some(self.bytes_per_sec)
    }

    fn charge(&mut self, bytes: u64, now: Instant) {
        let Some(bps) = self.limit(now) else {
            self.next = None;
            return;
        };
        let from = self.next.filter(|n| *n > now).unwrap_or(now);
        self.next = Some((from + Duration::from_secs_f64(bytes as f64 / bps as f64)).min(now + MAX_DEBT));
    }

    fn wait(&self, now: Instant) -> Option<Duration> {
        self.limit(now)?;
        let left = self.next?.checked_duration_since(now)?;
        (!left.is_zero()).then(|| left.min(MAX_WAIT))
    }
}

fn pace() -> std::sync::MutexGuard<'static, Pace> {
    PACE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Count downloaded bytes against the limit.
pub fn charge(bytes: u64) {
    pace().charge(bytes, Instant::now());
}

/// How long to hold off before reading more, if at all.
pub fn wait() -> Option<Duration> {
    pace().wait(Instant::now())
}

/// Holds a download program back. FFmpeg fetches DASH streams itself, so its reads can't be paced from
/// here: it is stopped as a whole while the limit is used up. The server then waits for it, as it does
/// for our own paced downloads.
pub struct ProcessPace {
    counted: u64,
    held: bool,
}

impl ProcessPace {
    pub fn new() -> Self {
        Self { counted: 0, held: false }
    }

    /// Call often, with the bytes saved so far. True while the program is being held.
    pub fn tick(&mut self, child: &std::process::Child, saved: u64) -> bool {
        charge(saved.saturating_sub(self.counted));
        self.counted = self.counted.max(saved);
        let hold = wait().is_some();
        if hold != self.held && set_suspended(child, hold) {
            self.held = hold;
        }
        self.held
    }
}

#[cfg(windows)]
fn set_suspended(child: &std::process::Child, on: bool) -> bool {
    use std::os::windows::io::{AsRawHandle, RawHandle};
    #[link(name = "ntdll")]
    extern "system" {
        fn NtSuspendProcess(process: RawHandle) -> i32;
        fn NtResumeProcess(process: RawHandle) -> i32;
    }
    let process = child.as_raw_handle();
    // SAFETY: `child` keeps its handle open during the call, and it has full access to the process.
    (unsafe { if on { NtSuspendProcess(process) } else { NtResumeProcess(process) } }) >= 0
}

#[cfg(not(windows))]
fn set_suspended(_child: &std::process::Child, _on: bool) -> bool {
    false
}

/// The single lane for segments while a limit applies; `None` (go ahead) when none does.
pub async fn lane() -> Option<tokio::sync::MutexGuard<'static, ()>> {
    pace().limit(Instant::now())?;
    Some(LANE.lock().await)
}

/// Bytes per second all downloads together may use for the next 20 seconds; 0 lifts the limit.
#[tauri::command]
pub fn download_pace(bytes_per_sec: u64) {
    let mut p = pace();
    let now = Instant::now();
    if p.limit(now) != Some(bytes_per_sec) {
        // A debt run up at the old speed doesn't carry over to the new one.
        p.next = None;
    }
    p.bytes_per_sec = bytes_per_sec;
    p.until = (bytes_per_sec > 0).then(|| now + LEASE);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn holds_the_average_rate_and_expires() {
        let t0 = Instant::now();
        let mut p = Pace { bytes_per_sec: 1000, until: Some(t0 + LEASE), next: None };
        assert_eq!(p.wait(t0), None);
        p.charge(500, t0);
        p.charge(500, t0);
        assert_eq!(p.wait(t0), Some(Duration::from_secs(1)));
        assert_eq!(p.wait(t0 + Duration::from_secs(1)), None);
        p.charge(60_000, t0);
        assert_eq!(p.wait(t0), Some(MAX_WAIT));
        assert_eq!(p.wait(t0 + MAX_DEBT), None);
        assert_eq!(p.wait(t0 + LEASE), None);
    }

    #[test]
    fn no_limit_never_waits() {
        let t0 = Instant::now();
        let mut p = Pace { bytes_per_sec: 0, until: None, next: None };
        p.charge(u64::from(u32::MAX), t0);
        assert_eq!(p.wait(t0), None);
    }
}
