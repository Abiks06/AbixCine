//! Real full screen, and the way back to the window as it was.

use super::*;

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FullscreenState {
    pub(crate) active: bool,
    pub(crate) was_maximized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FullscreenOp {
    Noop(bool),
    Enter,
    Exit { restore_maximize: bool },
}

pub(crate) fn plan_fullscreen_transition(
    state: &mut FullscreenState,
    actual_full: bool,
    want_full: bool,
    is_currently_maximized: impl FnOnce() -> bool,
) -> FullscreenOp {
    state.active = actual_full;
    if want_full == actual_full {
        return FullscreenOp::Noop(actual_full);
    }
    if want_full {
        state.was_maximized = is_currently_maximized();
        state.active = true;
        FullscreenOp::Enter
    } else {
        let restore_maximize = std::mem::take(&mut state.was_maximized);
        state.active = false;
        FullscreenOp::Exit { restore_maximize }
    }
}

pub(crate) static FULLSCREEN_STATE: std::sync::Mutex<FullscreenState> =
    std::sync::Mutex::new(FullscreenState {
        active: false,
        was_maximized: false,
    });

#[cfg(windows)]
pub(crate) static SAVED_WINDOW_PLACEMENT: std::sync::Mutex<Option<windows::Win32::UI::WindowsAndMessaging::WINDOWPLACEMENT>> =
    std::sync::Mutex::new(None);

/// Holds back the window's size changes while full screen is entered or left, and reports only the
/// last one. The change takes several Win32 calls (style, position, placement), and each one used to
/// reach WebView2 as a size of its own: the page was laid out and painted three or four times, in
/// sizes nobody asked for, which took 0.2 to 1.6 s and looked like full screen misbehaving.
#[cfg(windows)]
pub(crate) struct SizeHold {
    hwnd: windows::Win32::Foundation::HWND,
    /// The kind (restored, maximised) of the last size held back, if there was one.
    held: Box<std::cell::Cell<Option<usize>>>,
}

#[cfg(windows)]
const SIZE_HOLD_ID: usize = 0x4142_5846;

#[cfg(windows)]
unsafe extern "system" fn size_hold_proc(
    hwnd: windows::Win32::Foundation::HWND,
    msg: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
    _id: usize,
    held: usize,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::{Shell::DefSubclassProc, WindowsAndMessaging::WM_SIZE};
    if msg == WM_SIZE {
        // SAFETY: `held` points into the SizeHold that installed this, which removes it before it goes.
        unsafe { (*(held as *const std::cell::Cell<Option<usize>>)).set(Some(wparam.0)) };
        return windows::Win32::Foundation::LRESULT(0);
    }
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}

#[cfg(windows)]
impl SizeHold {
    /// Call on the window's own thread. The newest subclass is asked first, so neither tao nor wry
    /// sees a size until this is dropped.
    pub(crate) fn begin(hwnd: windows::Win32::Foundation::HWND) -> Self {
        let held = Box::new(std::cell::Cell::new(None));
        let at = &*held as *const std::cell::Cell<Option<usize>> as usize;
        // Refused: the sizes simply pass through one by one, as before.
        let _ = unsafe { windows::Win32::UI::Shell::SetWindowSubclass(hwnd, Some(size_hold_proc), SIZE_HOLD_ID, at) };
        Self { hwnd, held }
    }
}

#[cfg(windows)]
impl Drop for SizeHold {
    fn drop(&mut self) {
        use windows::Win32::Foundation::{LPARAM, RECT, WPARAM};
        use windows::Win32::UI::WindowsAndMessaging::{GetClientRect, SendMessageW, WM_SIZE};
        unsafe {
            let _ = windows::Win32::UI::Shell::RemoveWindowSubclass(self.hwnd, Some(size_hold_proc), SIZE_HOLD_ID);
            let Some(kind) = self.held.get() else { return };
            let mut r = RECT::default();
            if GetClientRect(self.hwnd, &mut r).is_ok() {
                let size = ((r.bottom as u32 & 0xffff) << 16) | (r.right as u32 & 0xffff);
                SendMessageW(self.hwnd, WM_SIZE, Some(WPARAM(kind)), Some(LPARAM(size as isize)));
            }
        }
    }
}

pub(crate) fn apply_window_fullscreen_on_main_thread(
    w: &tauri::WebviewWindow,
    fullscreen: bool,
) -> Result<bool, String> {
    let (op, was_maximized) = {
        let actual_full = w.is_fullscreen().unwrap_or(false);
        let mut st = FULLSCREEN_STATE.lock().unwrap_or_else(|e| e.into_inner());
        let op = plan_fullscreen_transition(&mut st, actual_full, fullscreen, || {
            w.is_maximized().unwrap_or(false)
        });
        (op, st.was_maximized)
    };
    #[cfg(windows)]
    let hold = match op {
        FullscreenOp::Noop(_) => None,
        _ => w.hwnd().ok().map(|h| SizeHold::begin(windows::Win32::Foundation::HWND(h.0))),
    };
    match op {
        FullscreenOp::Noop(active) => Ok(active),
        FullscreenOp::Enter => {
            #[cfg(windows)]
            {
                use windows::Win32::Foundation::HWND;
                use windows::Win32::UI::WindowsAndMessaging::{GetWindowPlacement, WINDOWPLACEMENT};
                if let Ok(raw_hwnd) = w.hwnd() {
                    let hwnd = HWND(raw_hwnd.0);
                    let mut wp = WINDOWPLACEMENT {
                        length: std::mem::size_of::<WINDOWPLACEMENT>() as u32,
                        ..Default::default()
                    };
                    if unsafe { GetWindowPlacement(hwnd, &mut wp) }.is_ok() {
                        if let Ok(mut slot) = SAVED_WINDOW_PLACEMENT.lock() {
                            *slot = Some(wp);
                        }
                    }
                }
                // Clear WS_MAXIMIZE before tao's set_fullscreen(true): tao-0.37 leaves MAXIMIZED
                // set in WindowFlags and calls ShowWindow(SW_MAXIMIZE) over borderless fullscreen,
                // which lets DWM/taskbar clip or misalign the fullscreen window.
                if was_maximized {
                    let _ = w.unmaximize();
                }
            }
            #[cfg(not(windows))]
            let _ = was_maximized;

            w.set_fullscreen(true).map_err(|e| e.to_string())?;

            #[cfg(windows)]
            {
                use windows::Win32::Foundation::HWND;
                use windows::Win32::UI::WindowsAndMessaging::{
                    SetWindowPos, HWND_TOP, SWP_FRAMECHANGED, SWP_SHOWWINDOW,
                };
                if let (Ok(raw_hwnd), Ok(Some(mon))) = (w.hwnd(), w.current_monitor()) {
                    let hwnd = HWND(raw_hwnd.0);
                    let pos = mon.position();
                    let size = mon.size();
                    unsafe {
                        let _ = SetWindowPos(
                            hwnd,
                            Some(HWND_TOP),
                            pos.x,
                            pos.y,
                            size.width as i32,
                            size.height as i32,
                            SWP_FRAMECHANGED | SWP_SHOWWINDOW,
                        );
                    }
                }
            }

            #[cfg(windows)]
            drop(hold);
            let actual = w.is_fullscreen().unwrap_or(true);
            let _ = w.emit("abx://fullscreen-changed", actual);
            Ok(actual)
        }
        FullscreenOp::Exit { restore_maximize } => {
            w.set_fullscreen(false).map_err(|e| e.to_string())?;

            #[cfg(windows)]
            {
                use windows::Win32::Foundation::HWND;
                use windows::Win32::UI::WindowsAndMessaging::{
                    SetWindowPlacement, SetWindowPos, SWP_FRAMECHANGED, SWP_NOMOVE, SWP_NOSIZE,
                    SWP_NOZORDER, SWP_SHOWWINDOW, SW_SHOWMAXIMIZED, SW_SHOWNORMAL,
                };
                let saved = SAVED_WINDOW_PLACEMENT
                    .lock()
                    .ok()
                    .and_then(|mut slot| slot.take());
                if let Ok(raw_hwnd) = w.hwnd() {
                    let hwnd = HWND(raw_hwnd.0);
                    if let Some(mut wp) = saved {
                        wp.length = std::mem::size_of::<windows::Win32::UI::WindowsAndMessaging::WINDOWPLACEMENT>() as u32;
                        wp.showCmd = if restore_maximize {
                            SW_SHOWMAXIMIZED.0 as u32
                        } else {
                            SW_SHOWNORMAL.0 as u32
                        };
                        unsafe {
                            let _ = SetWindowPlacement(hwnd, &wp);
                        }
                    }
                }
                if restore_maximize {
                    if !w.is_maximized().unwrap_or(false) {
                        let _ = w.maximize();
                    }
                } else if w.is_maximized().unwrap_or(false) {
                    let _ = w.unmaximize();
                }
                if let Ok(raw_hwnd) = w.hwnd() {
                    let hwnd = HWND(raw_hwnd.0);
                    unsafe {
                        let _ = SetWindowPos(
                            hwnd,
                            None,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW,
                        );
                    }
                }
            }
            #[cfg(not(windows))]
            if restore_maximize && !w.is_maximized().unwrap_or(false) {
                let _ = w.maximize();
            }

            #[cfg(windows)]
            drop(hold);
            let actual = w.is_fullscreen().unwrap_or(false);
            let _ = w.emit("abx://fullscreen-changed", actual);
            Ok(actual)
        }
    }
}

#[cfg(windows)]
pub(crate) fn sync_webview_fullscreen(window: &tauri::WebviewWindow, fullscreen: bool) {
    let w = window.clone();
    let _ = window.run_on_main_thread(move || {
        let _ = apply_window_fullscreen_on_main_thread(&w, fullscreen);
    });
}

#[tauri::command]
pub(crate) async fn get_window_fullscreen(window: tauri::WebviewWindow) -> Result<bool, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let w = window.clone();
    window
        .run_on_main_thread(move || {
            // Pure read: never wipe `was_maximized` or `SAVED_WINDOW_PLACEMENT` during transient
            // window transitions, or exiting fullscreen loses the user's maximized restore state.
            let res = w.is_fullscreen().map_err(|e| e.to_string());
            let _ = tx.send(res);
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|_| "window closed before fullscreen query".to_string())?
}

#[tauri::command]
pub(crate) async fn set_window_fullscreen(window: tauri::WebviewWindow, fullscreen: bool) -> Result<bool, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let w = window.clone();
    window
        .run_on_main_thread(move || {
            let res = apply_window_fullscreen_on_main_thread(&w, fullscreen);
            let _ = tx.send(res);
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|_| "window closed during fullscreen change".to_string())?
}

#[cfg(test)]
mod fullscreen_transition_tests;
