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
