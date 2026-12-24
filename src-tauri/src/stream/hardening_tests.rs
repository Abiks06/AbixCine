use super::*;

#[test]
fn byte_windows_never_split_a_character() {
    // "é" is two bytes; put its second byte exactly on each window edge.
    let mut s = "#EXTM3U\n".to_string();
    while s.len() < 2047 {
        s.push('a');
    }
    s.push('é');
    s.push_str("\n#EXTINF:1,\nseg.ts\n");
    assert!(!s.is_char_boundary(2048));
    assert!(is_valid_m3u8_body(&s));
    assert_eq!(floor_char_boundary(&s, 2048), 2047);
    assert_eq!(floor_char_boundary("abc", 10), 3);
}

#[test]
fn range_header_with_multibyte_prefix_is_rejected_not_a_panic() {
    assert_eq!(parse_byte_range("bytéé=0-1"), None);
    assert_eq!(parse_byte_range("BYTES=5-"), Some((5, None)));
    assert_eq!(parse_byte_range("bytes=2-9"), Some((2, Some(9))));
}

#[test]
fn active_documents_are_recognised() {
    assert!(is_active_document_type("text/html; charset=utf-8"));
    assert!(is_active_document_type("image/svg+xml"));
    assert!(!is_active_document_type("video/mp2t"));
    assert!(!is_active_document_type("application/vnd.apple.mpegurl"));
}

#[test]
fn allowed_app_origins_and_gateway_non_wrapping() {
    assert!(is_allowed_app_origin(app_origin()));
    assert!(!is_allowed_app_origin("https://evil.example"));
    if cfg!(debug_assertions) {
        assert!(is_allowed_app_origin("http://127.0.0.1:1420"));
    } else {
        assert!(is_allowed_app_origin("https://tauri.localhost"));
    }

    let gw_base = "http://127.0.0.1:45678/0123456789abcdef0123456789abcdef";
    let m3u8 = format!("#EXTM3U\n#EXTINF:6,\n{gw_base}/p?u=abc\nseg.ts\n");
    let h = Hdrs::default();
    let rewritten = rewrite_playlist(&m3u8, "https://cdn.example/hls/master.m3u8", &h, gw_base);
    let twice = rewrite_playlist(&rewritten, "https://cdn.example/hls/master.m3u8", &h, gw_base);
    assert_eq!(twice, rewritten);

    let mpd = "<MPD><Period><AdaptationSet><Representation><BaseURL>https://cdn.example/dash/</BaseURL><SegmentTemplate initialization=\"init.mp4\" media=\"seg-$Number$.m4s\"/></Representation></AdaptationSet></Period></MPD>";
    let r1 = rewrite_mpd(mpd, "https://cdn.example/dash/manifest.mpd", &h, gw_base);
    let r2 = rewrite_mpd(&r1, "https://cdn.example/dash/manifest.mpd", &h, gw_base);
    assert_eq!(r2, r1);
}

#[test]
fn only_the_app_reaches_local_addresses_through_abxs() {
    tauri::async_runtime::block_on(async {
        let ask = |target: &str, headers: &[(&str, &str)]| {
            let mut b = Request::builder().method("GET").uri(format!("http://abxs.localhost{}", proxy_path(target, &Hdrs::default())));
            for (k, v) in headers {
                b = b.header(*k, *v);
            }
            b.body(Vec::new()).unwrap()
        };
        // An embedded page, one that hides who it is, and one that claims to be a local file.
        for headers in [&[("Origin", "https://embed.example")][..], &[("Referer", "https://embed.example/e/1")], &[("Origin", "null")], &[]] {
            for target in ["http://192.168.1.1/reboot", "http://nas.local/x", "http://[fd00::1]/"] {
                assert_eq!(handle(ask(target, headers)).await.status(), StatusCode::FORBIDDEN, "{target} {headers:?}");
            }
        }
        let page = format!("{}/", app_origin());
        for headers in [&[("Origin", app_origin())][..], &[("Referer", page.as_str())]] {
            assert!(asked_by_app(ask("http://192.168.1.1/", headers).headers()), "{headers:?}");
        }
    });
}
