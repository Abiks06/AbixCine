//! Keeps Windows from going to sleep on its own while downloads run.
//!
//! Only the system is kept awake: the screen still turns off, and sleep the viewer asks for (lid,
//! power button, Start menu) still happens. `SetThreadExecutionState` belongs to the thread that
//! calls it, so one long-lived thread owns the request; Windows drops it when the process ends,
//! however it ends.
//!
//! On battery the PC is kept awake only while the charge is above [`BATTERY_FLOOR_PERCENT`] and
//! battery saver is off. Below that Windows sleeps as usual, and the download goes on after it wakes.

use std::sync::{Condvar, Mutex, OnceLock};
use std::time::Duration;

const BATTERY_FLOOR_PERCENT: u8 = 30;
/// How often the power source and charge are looked at while downloads run.
const POWER_CHECK: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Power {
    on_battery: bool,
    /// `None` when Windows can't tell.
    percent: Option<u8>,
    saver: bool,
}

/// Whether the PC should be held awake right now.
fn should_hold(downloads_running: bool, power: Power) -> bool {
    downloads_running
        && (!power.on_battery || (!power.saver && power.percent.is_none_or(|p| p > BATTERY_FLOOR_PERCENT)))
}

struct Shared {
    running: Mutex<bool>,
    changed: Condvar,
}

static SHARED: OnceLock<Shared> = OnceLock::new();

/// Tell the keeper whether any download is running. Cheap, and safe to call from any thread.
pub(crate) fn set_downloads_running(running: bool) {
    if !running && SHARED.get().is_none() {
        return;
    }
    let shared = SHARED.get_or_init(|| {
        if let Err(e) = std::thread::Builder::new().name("keep-awake".into()).spawn(keeper) {
            crate::diagnostics::log(format!("keep-awake thread failed to start: {e}"));
        }
        Shared { running: Mutex::new(false), changed: Condvar::new() }
    });
    let mut g = shared.running.lock().unwrap_or_else(|e| e.into_inner());
    if *g != running {
        *g = running;
        shared.changed.notify_one();
    }
}

fn keeper() {
    // `get_or_init` in the caller may still be finishing: wait for it.
    let shared = loop {
        match SHARED.get() {
            Some(s) => break s,
            None => std::thread::sleep(Duration::from_millis(5)),
        }
    };
    let mut held = false;
    let mut running = shared.running.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        let hold = should_hold(*running, os::power());
        if hold != held {
            os::set_system_required(hold);
            held = hold;
        }
        running = if *running {
            shared
                .changed
                .wait_timeout(running, POWER_CHECK)
                .map(|(g, _)| g)
                .unwrap_or_else(|e| e.into_inner().0)
        } else {
            shared.changed.wait(running).unwrap_or_else(|e| e.into_inner())
        };
    }
}

#[cfg(windows)]
mod os {
    use super::Power;
    use windows::Win32::System::Power::{
        GetSystemPowerStatus, SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED, SYSTEM_POWER_STATUS,
    };

    pub(super) fn power() -> Power {
        let mut s = SYSTEM_POWER_STATUS::default();
        if unsafe { GetSystemPowerStatus(&mut s) }.is_err() {
            return Power { on_battery: false, percent: None, saver: false };
        }
        Power {
            // 0 offline, 1 online, 255 unknown (desktops without a battery report online).
            on_battery: s.ACLineStatus == 0,
            percent: (s.BatteryLifePercent <= 100).then_some(s.BatteryLifePercent),
            saver: s.SystemStatusFlag == 1,
        }
    }

    pub(super) fn set_system_required(on: bool) {
        let flags = if on { ES_CONTINUOUS | ES_SYSTEM_REQUIRED } else { ES_CONTINUOUS };
        if unsafe { SetThreadExecutionState(flags) }.0 == 0 {
            crate::diagnostics::log("keep-awake request refused by Windows");
        }
    }
}

#[cfg(not(windows))]
mod os {
    use super::Power;

    pub(super) fn power() -> Power {
        Power { on_battery: false, percent: None, saver: false }
    }

    pub(super) fn set_system_required(_on: bool) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLUGGED_IN: Power = Power { on_battery: false, percent: Some(5), saver: false };

    #[test]
    fn holds_only_while_downloads_run() {
        assert!(should_hold(true, PLUGGED_IN));
        assert!(!should_hold(false, PLUGGED_IN));
    }

    #[test]
    fn lets_a_low_battery_or_battery_saver_sleep() {
        let battery = |percent, saver| Power { on_battery: true, percent, saver };
        assert!(should_hold(true, battery(Some(80), false)));
        assert!(should_hold(true, battery(None, false)));
        assert!(!should_hold(true, battery(Some(BATTERY_FLOOR_PERCENT), false)));
        assert!(!should_hold(true, battery(Some(80), true)));
    }

    /// Asks Windows itself: the call that sets a state returns the one before it.
    #[cfg(windows)]
    #[test]
    fn the_request_is_set_and_cleared_on_the_calling_thread() {
        use windows::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};
        std::thread::spawn(|| {
            os::set_system_required(true);
            let on = unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
            assert_eq!(on.0 & ES_SYSTEM_REQUIRED.0, ES_SYSTEM_REQUIRED.0);
            os::set_system_required(false);
            let off = unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
            assert_eq!(off.0 & ES_SYSTEM_REQUIRED.0, 0);
        })
        .join()
        .unwrap();
    }
}
