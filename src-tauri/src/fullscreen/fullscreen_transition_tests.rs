use super::*;

#[test]
fn enter_and_exit_preserve_maximize_idempotently() {
    let mut st = FullscreenState::default();

    // Enter fullscreen while window is maximized -> remembers maximize without unmaximizing first.
    assert_eq!(
        plan_fullscreen_transition(&mut st, false, true, || true),
        FullscreenOp::Enter
    );
    assert!(st.active);
    assert!(st.was_maximized);

    // Second enter call while already fullscreen is a no-op and must not wipe was_maximized.
    assert_eq!(
        plan_fullscreen_transition(&mut st, true, true, || false),
        FullscreenOp::Noop(true)
    );
    assert!(st.was_maximized);

    // Exit fullscreen restores maximize once and clears was_maximized.
    assert_eq!(
        plan_fullscreen_transition(&mut st, true, false, || false),
        FullscreenOp::Exit { restore_maximize: true }
    );
    assert!(!st.active);
    assert!(!st.was_maximized);

    // Duplicate exit call (e.g. Player.leave + App route effect) is a no-op.
    assert_eq!(
        plan_fullscreen_transition(&mut st, false, false, || true),
        FullscreenOp::Noop(false)
    );

    // Enter from non-maximized window -> exit does NOT maximize.
    assert_eq!(
        plan_fullscreen_transition(&mut st, false, true, || false),
        FullscreenOp::Enter
    );
    assert_eq!(
        plan_fullscreen_transition(&mut st, true, false, || false),
        FullscreenOp::Exit { restore_maximize: false }
    );
}

/// Entering or leaving full screen moves the window several times. The page may hear of the last
/// size only: every size in between was a full layout and paint of its own.
#[cfg(windows)]
#[test]
fn a_held_window_reports_only_its_last_size() {
    use std::cell::RefCell;
    use windows::core::w;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::*;

    thread_local! { static SEEN: RefCell<Vec<(i32, i32)>> = const { RefCell::new(Vec::new()) }; }
    unsafe extern "system" fn proc(h: HWND, m: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        if m == WM_SIZE {
            SEEN.with(|s| s.borrow_mut().push(((lp.0 & 0xffff) as i32, ((lp.0 >> 16) & 0xffff) as i32)));
        }
        unsafe { DefWindowProcW(h, m, wp, lp) }
    }
    let resize = |h: HWND, cx: i32, cy: i32| unsafe {
        SetWindowPos(h, None, 0, 0, cx, cy, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOMOVE).unwrap();
    };
    unsafe {
        let hinst = GetModuleHandleW(None).unwrap();
        let class = w!("AbxSizeHoldTest");
        RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(proc), hInstance: hinst.into(), lpszClassName: class, ..Default::default() });
        let hwnd = CreateWindowExW(WINDOW_EX_STYLE(0), class, w!(""), WS_POPUP, 0, 0, 400, 300, None, None, Some(hinst.into()), None).unwrap();
        SEEN.with(|s| s.borrow_mut().clear());

        let hold = SizeHold::begin(hwnd);
        resize(hwnd, 413, 308);
        resize(hwnd, 800, 600);
        assert!(SEEN.with(|s| s.borrow().is_empty()), "nothing is reported on the way");
        drop(hold);
        assert_eq!(SEEN.with(|s| s.borrow().clone()), vec![(800, 600)]);

        // Nothing moved: nothing is made up. And afterwards sizes are heard again as usual.
        drop(SizeHold::begin(hwnd));
        resize(hwnd, 500, 400);
        assert_eq!(SEEN.with(|s| s.borrow().clone()), vec![(800, 600), (500, 400)]);
        DestroyWindow(hwnd).unwrap();
    }
}
