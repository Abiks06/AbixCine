//! Windows 11 Snap Layouts on the Maximize button.
//!
//! Windows offers the layouts when the pointer rests on something that answers "this is the
//! maximize button" (HTMAXBUTTON). The app draws its own buttons inside WebView2, which can't
//! answer that, so an invisible child window sits exactly over the button and does (Windows
//! Terminal does the same). It takes the button's mouse input, so it reports hover and press back
//! for the page to draw, and maximizes on click. The page's button still serves the keyboard.

#[cfg(windows)]
mod win {
    use std::sync::atomic::{AtomicIsize, Ordering};
    use std::sync::{Mutex, OnceLock};
    use tauri::Emitter;
    use windows::core::w;
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::ScreenToClient;
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Input::KeyboardAndMouse::{TrackMouseEvent, TME_LEAVE, TME_NONCLIENT, TRACKMOUSEEVENT};
    use windows::Win32::UI::WindowsAndMessaging::*;

    const WM_NCMOUSELEAVE: u32 = 0x02A2;
    /// Top strip left to the window's resize border, as on a native title bar.
    const RESIZE_STRIP: i32 = 4;

    static OVERLAY: AtomicIsize = AtomicIsize::new(0);
    static WINDOW: OnceLock<tauri::WebviewWindow> = OnceLock::new();
    static STATE: Mutex<&'static str> = Mutex::new("");

    /// Tell the page how to draw its button; repeats are dropped.
    fn report(state: &'static str) {
        let mut cur = STATE.lock().unwrap_or_else(|e| e.into_inner());
        if *cur == state {
            return;
        }
        *cur = state;
        if let Some(w) = WINDOW.get() {
            let _ = w.emit("abx://max-button", state);
        }
    }

    unsafe extern "system" fn proc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        match msg {
            WM_NCHITTEST => {
                let maximized = unsafe { GetParent(hwnd) }.is_ok_and(|p| unsafe { IsZoomed(p) }.as_bool());
                let mut pt = POINT { x: (lp.0 & 0xffff) as i16 as i32, y: ((lp.0 >> 16) & 0xffff) as i16 as i32 };
                let _ = unsafe { ScreenToClient(hwnd, &mut pt) };
                let code = if !maximized && pt.y < RESIZE_STRIP { HTTRANSPARENT } else { HTMAXBUTTON as i32 };
                LRESULT(code as isize)
            }
            WM_NCMOUSEMOVE => {
                let mut track = TRACKMOUSEEVENT {
                    cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
                    dwFlags: TME_LEAVE | TME_NONCLIENT,
                    hwndTrack: hwnd,
                    dwHoverTime: 0,
                };
                let _ = unsafe { TrackMouseEvent(&mut track) };
                let pressed = *STATE.lock().unwrap_or_else(|e| e.into_inner()) == "press";
                if !pressed {
                    report("hover");
                }
                LRESULT(0)
            }
            WM_NCMOUSELEAVE => {
                report("");
                LRESULT(0)
            }
            // Handled here in full: the default would draw a classic caption button.
            WM_NCLBUTTONDOWN | WM_NCLBUTTONDBLCLK => {
                report("press");
                LRESULT(0)
            }
            WM_NCLBUTTONUP => {
                let pressed = *STATE.lock().unwrap_or_else(|e| e.into_inner()) == "press";
                report("");
                if pressed {
                    if let Some(w) = WINDOW.get() {
                        if !w.is_fullscreen().unwrap_or(false) {
                            let _ = if w.is_maximized().unwrap_or(false) { w.unmaximize() } else { w.maximize() };
                        }
                    }
                }
                LRESULT(0)
            }
            WM_CAPTURECHANGED | WM_CANCELMODE => {
                report("");
                LRESULT(0)
            }
            WM_DESTROY => {
                OVERLAY.store(0, Ordering::Relaxed);
                report("");
                LRESULT(0)
            }
            _ => unsafe { DefWindowProcW(hwnd, msg, wp, lp) },
        }
    }

    fn overlay(parent: HWND) -> Option<HWND> {
        let existing = OVERLAY.load(Ordering::Relaxed);
        if existing != 0 {
            return Some(HWND(existing as *mut _));
        }
        unsafe {
            let module = GetModuleHandleW(None).ok()?;
            let class = w!("AbixCineMaxButton");
            // A repeat (after a failed creation) is refused harmlessly.
            RegisterClassW(&WNDCLASSW {
                lpfnWndProc: Some(proc),
                hInstance: module.into(),
                lpszClassName: class,
                hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                ..Default::default()
            });
            let hwnd = CreateWindowExW(
                // No surface of its own, so nothing is drawn over the page's button.
                WS_EX_LAYERED | WS_EX_NOREDIRECTIONBITMAP | WS_EX_NOACTIVATE,
                class,
                w!(""),
                WS_CHILD,
                0,
                0,
                0,
                0,
                Some(parent),
                None,
                Some(module.into()),
                None,
            )
            .map_err(|e| crate::diagnostics::log(format!("snap layouts target unavailable: {e}")))
            .ok()?;
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
            OVERLAY.store(hwnd.0 as isize, Ordering::Relaxed);
            Some(hwnd)
        }
    }

    /// Main thread only: windows belong to the thread that made them.
    pub fn place(window: &tauri::WebviewWindow, rect: Option<[i32; 4]>) {
        let Ok(raw) = window.hwnd() else { return };
        let _ = WINDOW.set(window.clone());
        let Some([x, y, w, h]) = rect.filter(|r| r[2] > 0 && r[3] > 0) else {
            let existing = OVERLAY.load(Ordering::Relaxed);
            if existing != 0 {
                let _ = unsafe { ShowWindow(HWND(existing as *mut _), SW_HIDE) };
                report("");
            }
            return;
        };
        let parent = HWND(raw.0);
        let mut client = RECT::default();
        if unsafe { GetClientRect(parent, &mut client) }.is_err() {
            return;
        }
        if let Some(hwnd) = overlay(parent) {
            let _ = unsafe { SetWindowPos(hwnd, Some(HWND_TOP), x, y, w.min(client.right - x).max(0), h, SWP_NOACTIVATE | SWP_SHOWWINDOW) };
        }
    }
}

/// Put the Snap Layouts target over the page's Maximize button (x, y, width, height in physical
/// pixels), or take it away while the button is covered or gone.
#[tauri::command]
pub fn place_max_button(window: tauri::WebviewWindow, rect: Option<[i32; 4]>) {
    #[cfg(windows)]
    {
        let w = window.clone();
        let _ = window.run_on_main_thread(move || win::place(&w, rect));
    }
    #[cfg(not(windows))]
    let _ = (window, rect);
}
