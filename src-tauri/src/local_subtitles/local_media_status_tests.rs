use super::*;

#[test]
fn reports_missing_empty_outside_and_ok() {
    let root = std::env::temp_dir().join(format!("abx-lms-{}", std::process::id()));
    let inside = root.join("lib");
    let outside = root.join("elsewhere");
    std::fs::create_dir_all(&inside).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    let roots = vec![std::fs::canonicalize(&inside).unwrap()];

    let missing = inside.join("nope.mkv");
    assert_eq!(local_media_status_sync(&missing, &roots).reason.as_deref(), Some("missing"));

    let empty = inside.join("empty.mkv");
    std::fs::write(&empty, b"").unwrap();
    assert_eq!(local_media_status_sync(&empty, &roots).reason.as_deref(), Some("empty"));

    let stray = outside.join("film.mkv");
    std::fs::write(&stray, b"data").unwrap();
    assert_eq!(local_media_status_sync(&stray, &roots).reason.as_deref(), Some("outside-library"));

    let good = inside.join("film.mkv");
    std::fs::write(&good, b"data").unwrap();
    let st = local_media_status_sync(&good, &roots);
    assert!(st.ok);
    assert_eq!(st.size, 4);

    let _ = std::fs::remove_dir_all(&root);
}
