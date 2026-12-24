#[test]
fn network_errors_name_the_host_but_never_the_url() {
    // Nothing listens on port 9 of the loopback: a connect error carrying a secret-laden URL.
    let err = tauri::async_runtime::block_on(async {
        super::client()
            .get("http://127.0.0.1:9/Videos/1/master.m3u8?api_key=SECRET123&token=sig456")
            .send()
            .await
            .unwrap_err()
    });
    assert!(err.to_string().contains("SECRET123"), "precondition: reqwest's own text has the URL");
    let text = super::net_error_text(err);
    assert!(!text.contains("SECRET123") && !text.contains("sig456") && !text.contains("master.m3u8"), "{text}");
    assert!(text.contains("127.0.0.1"), "{text}");
    assert!(text.starts_with("could not connect"), "{text}");
}

use super::*;

/// PERF-07: in streaming mode a ranged media request is passed through unbuffered (the
/// player's open-ended range goes upstream as-is), while playlists are still rewritten —
/// to the gateway's base, so nested segments stay on the gateway.
#[test]
fn streaming_mode_passes_media_through_and_rewrites_playlists_to_gateway_base() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    tauri::async_runtime::block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().unwrap();
        let total = 3 * 1024 * 1024usize; // bigger than the 8 KiB sniff window, many chunks
        let movie: Vec<u8> = (0..total).map(|i| (i % 251) as u8).collect();
        let movie_srv = movie.clone();
        let seen_range = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let seen_srv = seen_range.clone();
        tokio::spawn(async move {
            for _ in 0..3 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let movie = movie_srv.clone();
                let seen = seen_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = req.lines().next().and_then(|l| l.split_whitespace().nth(1)).unwrap_or("").to_string();
                    if path.starts_with("/movie.mp4") {
                        let range = req.lines().find_map(|l| l.strip_prefix("range: ").or_else(|| l.strip_prefix("Range: "))).unwrap_or("").to_string();
                        *seen.lock().unwrap() = range.clone();
                        let start: usize = range.trim_start_matches("bytes=").trim_end_matches('-').parse().unwrap_or(0);
                        let hdr = format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{}/{total}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",
                            total - start,
                            total - 1
                        );
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        for c in movie[start..].chunks(64 * 1024) {
                            let _ = sock.write_all(c).await;
                        }
                    } else if path.starts_with("/seg-1.jpg") {
                        // A TS segment disguised as an image, sent chunked: no Content-Length.
                        let hdr = "HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        for c in movie[..200_000].chunks(32 * 1024) {
                            let _ = sock.write_all(format!("{:x}\r\n", c.len()).as_bytes()).await;
                            let _ = sock.write_all(c).await;
                            let _ = sock.write_all(b"\r\n").await;
                        }
                        let _ = sock.write_all(b"0\r\n\r\n").await;
                    } else {
                        let body = b"#EXTM3U\n#EXTINF:6.0,\nseg0.ts\n";
                        let hdr = format!("HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                        let _ = sock.write_all(hdr.as_bytes()).await;
                        let _ = sock.write_all(body).await;
                    }
                });
            }
        });

        let mk = |u: &str, range: Option<&str>| {
            let uri = format!("http://127.0.0.1:1/p?u={}&h={}", B64.encode(u), B64.encode(b"{}"));
            let mut b = Request::builder().method("GET").uri(uri);
            if let Some(r) = range {
                b = b.header(header::RANGE, r);
            }
            b.body(Vec::new()).unwrap()
        };
        TEST_ALLOW_LOOPBACK.with(|c| c.set(true));

        let start = 1_000_000usize;
        match handle_with(mk(&format!("http://{addr}/movie.mp4"), Some(&format!("bytes={start}-"))), "http://gw/tok", true).await {
            Proxied::Stream { head, prefix, mut rest } => {
                let r = head.body(()).unwrap();
                assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
                assert_eq!(r.headers()[header::CONTENT_LENGTH], (total - start).to_string().as_str());
                assert_eq!(r.headers()[header::CONTENT_RANGE], format!("bytes {start}-{}/{total}", total - 1).as_str());
                assert!(prefix.len() < 1024 * 1024, "only a sniff prefix may be buffered, got {}", prefix.len());
                let mut got = prefix;
                while let Some(c) = rest.next().await.unwrap() {
                    got.extend_from_slice(&c);
                }
                assert!(got == movie[start..], "streamed bytes differ");
            }
            Proxied::Full(r) => panic!("expected a streamed body, got buffered {}", r.status()),
        }
        assert_eq!(*seen_range.lock().unwrap(), format!("bytes={start}-"), "open-ended range must go upstream uncapped");

        // Regression: a chunked upstream (no Content-Length) must not be announced as length 0.
        match handle_with(mk(&format!("http://{addr}/seg-1.jpg"), None), "http://gw/tok", true).await {
            Proxied::Stream { head, prefix, mut rest } => {
                let r = head.body(()).unwrap();
                assert_eq!(r.status(), StatusCode::OK);
                assert!(r.headers().get(header::CONTENT_LENGTH).is_none(), "unknown length must be left out: {:?}", r.headers());
                let mut got = prefix;
                while let Some(c) = rest.next().await.unwrap() {
                    got.extend_from_slice(&c);
                }
                assert!(got == movie[..200_000], "chunked body must pass through whole");
            }
            Proxied::Full(r) => panic!("expected a streamed body, got buffered {}", r.status()),
        }

        match handle_with(mk(&format!("http://{addr}/index.m3u8"), None), "http://gw/tok", true).await {
            Proxied::Full(r) => {
                let text = String::from_utf8(r.body().clone()).unwrap();
                assert!(text.lines().any(|l| l.starts_with("http://gw/tok/p?u=")), "segments must point at the gateway: {text}");
            }
            Proxied::Stream { .. } => panic!("playlists must be buffered and rewritten"),
        }
        TEST_ALLOW_LOOPBACK.with(|c| c.set(false));
    });
}

#[test]
fn suffix_ranges_and_templated_dash_urls_round_trip() {
    assert_eq!(parse_suffix_range("bytes=-65536"), Some(65536));
    assert_eq!(parse_suffix_range("bytes=0-10"), None);
    assert_eq!(parse_suffix_range("bytes=-0"), None);

    // `$Number$` inside a query: the base keeps its query and the tail is appended verbatim.
    let h = Hdrs::default();
    let base = url::Url::parse("https://cdn.x/dash/manifest.mpd").unwrap();
    let attr = proxied_mpd_attr("http://abxs.localhost", &base, "seg?path=/a/b/$Number$.m4s&tok=%26x", &h);
    let unxml = attr.replace("&amp;", "&");
    let q: HashMap<String, String> = unxml
        .split_once('?')
        .unwrap()
        .1
        .split('&')
        .filter_map(|kv| kv.split_once('=').map(|(k, v)| (k.to_string(), v.to_string())))
        .collect();
    let raw_base = String::from_utf8(B64.decode(&q["u"]).unwrap()).unwrap();
    let rebuilt = join_template(&raw_base, &unescape_tail(&q["t"]).replace("$Number$", "7"));
    assert_eq!(rebuilt, "https://cdn.x/dash/seg?path=/a/b/7.m4s&tok=%26x");

    // Path templates still resolve as before.
    let attr = proxied_mpd_attr("http://abxs.localhost", &base, "video/$Number$.m4s", &h);
    let unxml = attr.replace("&amp;", "&");
    let t = unxml.split("&t=").nth(1).unwrap();
    let u = unxml.split("u=").nth(1).unwrap().split('&').next().unwrap();
    let raw_base = String::from_utf8(B64.decode(u).unwrap()).unwrap();
    assert_eq!(join_template(&raw_base, &unescape_tail(t)), "https://cdn.x/dash/video/$Number$.m4s");

    // Inline and DRM keys are left untouched.
    let pl = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"data:text/plain;base64,AAAA\"\n#EXTINF:4,\nseg.ts\n";
    let out = rewrite_playlist(pl, "https://cdn.x/a/index.m3u8", &h, "http://abxs.localhost");
    assert!(out.contains("URI=\"data:text/plain;base64,AAAA\""));
}

#[test]
fn ssrf_guard_classifies_and_validates_targets() {
    use std::net::IpAddr;
    let c = |s: &str| classify_ip(s.parse::<IpAddr>().unwrap());
    assert_eq!(c("8.8.8.8"), AddrClass::Public);
    assert_eq!(c("127.0.0.1"), AddrClass::Loopback);
    assert_eq!(c("::1"), AddrClass::Loopback);
    assert_eq!(c("192.168.1.20"), AddrClass::Private);
    assert_eq!(c("100.101.0.7"), AddrClass::Private);
    assert_eq!(c("fd12::1"), AddrClass::Private);
    assert_eq!(c("169.254.169.254"), AddrClass::Forbidden);
    assert_eq!(c("fe80::1"), AddrClass::Forbidden);
    assert_eq!(c("0.0.0.0"), AddrClass::Forbidden);
    assert_eq!(c("::ffff:169.254.169.254"), AddrClass::Forbidden);
    assert!(is_vpn_or_tun_addr("100.96.0.2".parse().unwrap()));
    assert!(is_vpn_or_tun_addr("198.18.0.5".parse().unwrap()));
    assert!(is_vpn_or_tun_addr("fd01:5ca1:ab1e::1".parse().unwrap()));
    assert!(!is_vpn_or_tun_addr("192.168.1.20".parse().unwrap()));
    assert!(!is_vpn_or_tun_addr("127.0.0.1".parse().unwrap()));
    // NAT64: an ordinary public site works, an address inside the LAN stays one.
    assert_eq!(c("64:ff9b::808:808"), AddrClass::Public);
    assert_eq!(c("64:ff9b::c0a8:114"), AddrClass::Private);
    assert_eq!(c("64:ff9b::7f00:1"), AddrClass::Loopback);
    assert!(!is_vpn_or_tun_addr("64:ff9b::c0a8:114".parse().unwrap()));

    // Explicit local targets stay usable (self-hosted addons); forbidden ones never are.
    assert!(validate_http_url("http://192.168.1.20:7000/manifest.json").is_ok());
    assert!(validate_http_url("http://localhost:3000/manifest.json").is_ok());
    assert!(validate_http_url("http://169.254.169.254/latest/meta-data").is_err());
    assert!(validate_http_url("http://[fe80::1]/").is_err());
    assert!(validate_http_url("http://tauri.localhost/").is_err());
    assert!(validate_http_url("http://abxs.localhost/p?u=x").is_err());
    assert!(validate_http_url("http://0x7f000001/").map(|u| literal_class(&u)).unwrap() == Some(AddrClass::Loopback));

    // The stream proxy refuses loopback entirely, but still plays LAN media.
    assert!(validate_proxy_target("http://127.0.0.1:8080/admin").is_err());
    assert!(validate_proxy_target("http://localhost/x.m3u8").is_err());
    assert!(validate_proxy_target("http://localhost./x.m3u8").is_err());
    assert!(validate_proxy_target("http://LOCALHOST.:9000/x.m3u8").is_err());
    assert!(validate_proxy_target("http://nas.local:8096/v.m3u8").is_ok());
    assert!(validate_proxy_target("https://cdn.example.com/v.m3u8").is_ok());
}

#[test]
fn a_public_playlist_cannot_name_machines_on_the_viewers_network() {
    let h = Hdrs::default();
    let app = "http://abxs.localhost";
    let refused = proxied_seg(app, REFUSED_TARGET, &h);
    assert!(validate_proxy_target(REFUSED_TARGET).is_err());

    let smuggled = proxied_seg(app, "http://192.168.1.1/admin", &h);
    let kept = proxied_seg(app, "https://cdn.example.com/ok.ts", &h);
    let list = format!(
        "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"http://router/key\"\n#EXTINF:4,\nhttp://192.168.1.1/a.ts\n#EXTINF:4,\nhttp://localhost.:8080/b.ts\n#EXTINF:4,\n{smuggled}\n#EXTINF:4,\n{kept}\n#EXTINF:4,\nc.ts\n"
    );
    let out = rewrite_playlist(&list, "https://evil.example/x.m3u8", &h, app);
    assert_eq!(out.matches(&refused).count(), 3, "{out}");
    assert!(!out.contains(&smuggled));
    // Our own address inside a playlist is now just another URI, and the proxy never fetches itself.
    assert!(out.contains(&proxied_seg(app, &smuggled, &h)) && validate_proxy_target(&smuggled).is_err());
    assert!(out.contains(&kept));
    assert!(out.contains(&proxied_seg(app, "https://evil.example/c.ts", &h)));

    // A server at home may name itself and its neighbours.
    let home = rewrite_playlist("#EXTM3U\n#EXTINF:4,\nhttp://192.168.1.9/a.ts\n", "http://192.168.1.20:8096/x.m3u8", &h, app);
    assert!(home.contains(&proxied_seg(app, "http://192.168.1.9/a.ts", &h)));

    let mpd = "<MPD><BaseURL>http://192.168.1.1/</BaseURL><Period><SegmentTemplate media=\"http://10.0.0.1/$Number$.m4s\"/></Period></MPD>";
    let out = rewrite_mpd(mpd, "https://evil.example/x.mpd", &h, app);
    assert!(out.contains(&xml_escape(&proxied(app, REFUSED_TARGET, &h))), "{out}");
    assert!(!out.contains(&B64.encode("http://192.168.1.1/")) && !out.contains(&B64.encode("http://10.0.0.1/")), "{out}");
}

#[test]
fn ssrf_guard_blocks_public_to_local_redirect_pivots() {
    let u = |s: &str| url::Url::parse(s).unwrap();
    assert!(redirect_allowed(&u("https://cdn.example.com/a"), &u("https://other.example.org/b")).is_ok());
    assert!(redirect_allowed(&u("https://cdn.example.com/a"), &u("http://127.0.0.1:9000/")).is_err());
    assert!(redirect_allowed(&u("https://cdn.example.com/a"), &u("http://192.168.0.1/")).is_err());
    assert!(redirect_allowed(&u("https://cdn.example.com/a"), &u("http://router/")).is_err());
    assert!(redirect_allowed(&u("https://cdn.example.com/a"), &u("http://169.254.169.254/")).is_err());
    assert!(redirect_allowed(&u("https://cdn.example.com/a"), &u("file:///C:/Windows/win.ini")).is_err());
    // A LAN addon redirecting within the LAN, or out to a public CDN, is fine.
    assert!(redirect_allowed(&u("http://192.168.1.20:7000/s"), &u("http://192.168.1.20:7000/t")).is_ok());
    assert!(redirect_allowed(&u("http://192.168.1.20:7000/s"), &u("https://cdn.example.com/v")).is_ok());
}

#[test]
fn decodes_binary_request_bodies_in_both_base64_alphabets() {
    let bytes = vec![0x02u8, 0xfb, 0xff, 0x00, 0x3e, 0x80];
    assert_eq!(decode_body_b64(&B64_STD.encode(&bytes)).unwrap(), bytes);
    assert_eq!(decode_body_b64(&B64.encode(&bytes)).unwrap(), bytes);
    assert!(decode_body_b64("not base64!").is_err());
}

#[test]
fn rewrites_relative_and_attribute_uris() {
    let pl = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXT-X-CUSTOM:URI=\"a.bin\",FALLBACK,URI=\"b.bin\"\n#EXTINF:4,\nseg1.ts\nhttps://cdn.x/seg2.ts\n";
    let h = Hdrs { referer: Some("https://e.x/".into()), ..Default::default() };
    let out = rewrite_playlist(pl, "https://cdn.x/v/1080/index.m3u8", &h, "http://abxs.localhost");
    let lines: Vec<&str> = out.lines().collect();
    assert!(lines[1].starts_with("#EXT-X-KEY:METHOD=AES-128,URI=\"http://abxs.localhost/p?u="));
    assert_eq!(lines[2].matches("http://abxs.localhost/p?u=").count(), 2);
    let seg = lines[4].split("u=").nth(1).unwrap().split('&').next().unwrap();
    assert_eq!(String::from_utf8(B64.decode(seg).unwrap()).unwrap(), "https://cdn.x/v/1080/seg1.ts");
    assert!(lines[5].starts_with("http://abxs.localhost/p?u="));
}

#[test]
fn rewrites_dash_mpd_urls() {
    let mpd = r#"<?xml version="1.0"?><MPD><Period><BaseURL>tracks/</BaseURL><AdaptationSet><SegmentTemplate initialization="init.m4s" media="seg1.m4s"/></AdaptationSet></Period></MPD>"#;
    let h = Hdrs { referer: Some("https://e.x/".into()), ..Default::default() };
    let out = rewrite_mpd(mpd, "https://cdn.x/dash/manifest.mpd", &h, "http://abxs.localhost");
    assert!(out.contains("<BaseURL>http://abxs.localhost/p?u="));
    assert!(out.contains("initialization=\"http://abxs.localhost/p?u="));
    assert!(out.contains("media=\"http://abxs.localhost/p?u="));
    // XML must escape `&` as `&amp;` and never emit bare `&h=`.
    assert!(!out.contains("&h="));
    assert!(out.contains("&amp;h="));
}

#[test]
fn rewrites_dash_mpd_scoped_base_urls_and_segment_templates() {
    let mpd = r#"<?xml version="1.0"?>
<MPD>
  <Period id="p1">
    <BaseURL serviceLocation="cdn1">tracks/</BaseURL>
    <AdaptationSet mimeType="video/mp4">
      <BaseURL>video/</BaseURL>
      <SegmentTemplate initialization="init-$RepresentationID$.m4s" media="chunk-$RepresentationID$-$Number%05d$.m4s"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <BaseURL serviceLocation="audio">audio/</BaseURL>
      <SegmentTemplate initialization="init-audio.m4s?tok=1&amp;v=2" media="seg-$Time$.m4s"/>
    </AdaptationSet>
  </Period>
</MPD>"#;
    let h = Hdrs { referer: Some("https://e.x/".into()), ..Default::default() };
    let out = rewrite_mpd(mpd, "https://cdn.x/dash/manifest.mpd", &h, "http://abxs.localhost");

    // `<BaseURL serviceLocation="cdn1">` with attributes must be rewritten with XML-escaped `&amp;h=`.
    assert!(out.contains("<BaseURL serviceLocation=\"cdn1\">http://abxs.localhost/p?u="));
    assert!(!out.contains("&h="));
    assert!(!out.contains("&t="));
    // Template tokens must remain unencoded in `&amp;t=` rather than hidden inside Base64 `?u=`.
    assert!(out.contains("&amp;t=init-$RepresentationID$.m4s\""));
    assert!(out.contains("&amp;t=chunk-$RepresentationID$-$Number%05d$.m4s\""));
    assert!(out.contains("&amp;t=seg-$Time$.m4s\""));

    // Verify sibling AdaptationSet `<BaseURL>audio/</BaseURL>` resolved against `tracks/` (not `tracks/video/`)
    // and unescaped `&amp;` before Base64 encoding.
    let audio_init_u = out
        .split("<BaseURL serviceLocation=\"audio\">")
        .nth(1)
        .unwrap()
        .split("initialization=\"http://abxs.localhost/p?u=")
        .nth(1)
        .unwrap()
        .split("&amp;")
        .next()
        .unwrap();
    let decoded_audio_init = String::from_utf8(B64.decode(audio_init_u).unwrap()).unwrap();
    assert_eq!(decoded_audio_init, "https://cdn.x/dash/tracks/audio/init-audio.m4s?tok=1&v=2");
}

#[test]
fn strips_png_wrapper_from_ts() {
    let mut b = vec![0x89, 0x50, 0x4e, 0x47, 1, 2, 3];
    let mut ts = vec![0u8; 188 * 4];
    for k in 0..4 {
        ts[k * 188] = 0x47;
    }
    b.extend(&ts);
    let (unwrapped, stripped) = unwrap_disguised_segment(b, true);
    assert!(stripped);
    assert_eq!(unwrapped[0], 0x47);
}

fn ts_packets(n: usize) -> Vec<u8> {
    let mut ts = vec![0u8; TS_PACKET * n];
    for k in 0..n {
        ts[k * TS_PACKET] = 0x47;
    }
    ts
}

#[test]
fn strips_every_picture_header_used_to_disguise_ts() {
    let mut bmp = b"BM\x36\x10\0\0\0\0\0\0\x36\0\0\0\x28".to_vec();
    bmp.extend([7u8; 40]);
    for header in [
        vec![0xff, 0xd8, 0xff, 0xe0, 0, 16, b'J', b'F', b'I', b'F', 0, 1],
        b"GIF89a\x01\0\x01\0\x80\0\0".to_vec(),
        bmp,
        vec![0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0],
        b"RIFF\x24\0\0\0WEBPVP8 ".to_vec(),
    ] {
        let mut b = header.clone();
        b.extend(ts_packets(6));
        // A range answer too: these openings can't be the middle of a video.
        for whole in [true, false] {
            let (out, stripped) = unwrap_disguised_segment(b.clone(), whole);
            assert!(stripped, "{header:?}");
            assert_eq!(out, ts_packets(6));
        }
    }
}

#[test]
fn trims_plain_filler_only_from_a_whole_segment() {
    let mut padded = vec![0u8; 300];
    padded.extend(ts_packets(8));
    assert_eq!(unwrap_disguised_segment(padded.clone(), true), (ts_packets(8), true));
    // The same bytes as a slice of a bigger file belong exactly where they are.
    assert_eq!(unwrap_disguised_segment(padded.clone(), false), (padded, false));
}

#[test]
fn leaves_real_pictures_and_other_media_alone() {
    let mut jpeg = vec![0xff, 0xd8, 0xff, 0xe0];
    jpeg.extend((0..9000u32).map(|i| (i % 251) as u8));
    let mut fmp4 = vec![0, 0, 1, 0];
    fmp4.extend(b"moof");
    fmp4.extend((0..9000u32).map(|i| (i % 251) as u8));
    for body in [jpeg, fmp4.clone(), ts_packets(8), b"WEBVTT\n\n".to_vec(), vec![]] {
        assert_eq!(unwrap_disguised_segment(body.clone(), true), (body, false));
    }
    assert!(!looks_disguised(&fmp4));
}

#[test]
fn gives_up_on_a_body_that_goes_quiet() {
    tauri::async_runtime::block_on(async {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tauri::async_runtime::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut b = [0u8; 2048];
            let _ = sock.read(&mut b).await;
            let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nfirst").await;
            // The connection stays open and silent, as a half-dead CDN socket does.
            tokio::time::sleep(Duration::from_secs(30)).await;
        });
        let _ = rustls::crypto::ring::default_provider().install_default();
        let mut res = reqwest::Client::builder().no_proxy().build().unwrap().get(format!("http://{addr}/seg.ts")).send().await.unwrap();
        let idle = Duration::from_millis(300);
        assert_eq!(next_chunk(&mut res, idle).await.unwrap().unwrap().as_ref(), b"first");
        let t0 = std::time::Instant::now();
        assert_eq!(next_chunk(&mut res, idle).await.unwrap_err(), "upstream stopped sending");
        assert!(t0.elapsed() < Duration::from_secs(5));
    });
}

#[test]
fn normalizes_subtitle_content_types_for_generic_upstream_headers() {
    assert_eq!(
        resolve_proxy_content_type("https://cdn.x/subs/en.vtt?tok=1", "https://cdn.x/subs/en.vtt?tok=1", ""),
        Some("text/vtt; charset=utf-8".into())
    );
    assert_eq!(
        resolve_proxy_content_type("https://cdn.x/subs/en.srt", "https://cdn.x/subs/en.srt", "text/plain; charset=utf-8"),
        Some("application/x-subrip; charset=utf-8".into())
    );
    assert_eq!(
        resolve_proxy_content_type("https://cdn.x/subs/jp.ASS", "https://cdn.x/subs/jp.ASS", "application/octet-stream"),
        Some("text/x-ssa; charset=utf-8".into())
    );
    assert_eq!(
        resolve_proxy_content_type("https://cdn.x/redirect", "https://cdn.x/final/track.ssa?v=2", "TEXT/PLAIN"),
        Some("text/x-ssa; charset=utf-8".into())
    );
    // Preserves explicit subtitle MIME and non-subtitle generic MIME
    assert_eq!(
        resolve_proxy_content_type("https://cdn.x/subs/en.vtt", "https://cdn.x/subs/en.vtt", "text/vtt; charset=iso-8859-1"),
        Some("text/vtt; charset=iso-8859-1".into())
    );
    assert_eq!(
        resolve_proxy_content_type("https://cdn.x/video.mp4", "https://cdn.x/video.mp4", "application/octet-stream"),
        Some("application/octet-stream".into())
    );
}

#[test]
fn validates_http_fetch_bytes_scheme_cap_and_standard_base64() {
    assert!(validate_http_url("https://sub.wyzie.ru/file.srt").is_ok());
    assert!(validate_http_url("http://example.com/sub.vtt").is_ok());
    for bad in ["file:///etc/passwd", "ftp://example.com/a", "javascript:alert(1)", "abxs://localhost/p", "not a url"] {
        assert!(validate_http_url(bad).is_err(), "expected error for {bad}");
    }

    // Preserve non-UTF-8 raw bytes (Win-1252 0xe9, UTF-16LE BOM 0xff 0xfe) using standard Base64 (+, /, =)
    let raw = vec![0xff, 0xfe, 0x43, 0x00, 0xfb, 0xff, 0xbf, 0xe9];
    let res = encode_fetch_bytes(200, "https://example.com/sub.srt".into(), &raw).unwrap();
    let json = serde_json::to_value(&res).unwrap();
    assert_eq!(json["status"], 200);
    assert_eq!(json["url"], "https://example.com/sub.srt");
    assert!(json.get("bodyB64").is_some(), "expected camelCase bodyB64 field");
    assert!(json.get("body_b64").is_none());
    assert!(res.body_b64.contains('+'));
    assert!(res.body_b64.contains('/'));
    assert!(res.body_b64.ends_with('='));
    let decoded = B64_STD.decode(res.body_b64).unwrap();
    assert_eq!(decoded, raw);

    // Enforce 20 MiB cap
    let oversized = vec![0u8; MAX_FETCH_BYTES + 1];
    assert!(encode_fetch_bytes(200, "https://example.com/huge.srt".into(), &oversized).is_err());
}

#[test]
fn classifies_retryable_upstream_statuses() {
    for s in [429, 500, 502, 503, 504] {
        assert!(is_retryable_status(s), "expected status {s} to be retryable");
    }
    for s in [200, 206, 302, 400, 401, 403, 404, 410, 416] {
        assert!(!is_retryable_status(s), "expected status {s} not to be retryable");
    }
}

#[test]
fn plans_range_requests_and_synthetic_206_windows() {
    assert_eq!(parse_byte_range("bytes=0-"), Some((0, None)));
    assert_eq!(parse_byte_range("Bytes=1024-2047"), Some((1024, Some(2047))));
    assert_eq!(parse_byte_range("bytes=0-10, 20-30"), None);
    assert_eq!(parse_byte_range("bytes=500-100"), None);

    // Open-ended and oversized ranges are capped at RANGE_CHUNK for media; small ranges stay intact
    assert_eq!(
        plan_outbound_range(Some("bytes=0-"), "https://cdn.x/movie.mp4", false, false),
        (Some(format!("bytes=0-{}", RANGE_CHUNK - 1)), Some((0, RANGE_CHUNK)))
    );
    assert_eq!(
        plan_outbound_range(Some("bytes=100-50000000"), "https://cdn.x/movie.mp4", false, false),
        (Some(format!("bytes=100-{}", 100 + RANGE_CHUNK - 1)), Some((100, RANGE_CHUNK)))
    );
    assert_eq!(
        plan_outbound_range(Some("bytes=0-65535"), "https://cdn.x/movie.mp4", false, false),
        (Some("bytes=0-65535".into()), Some((0, 65536)))
    );
    // Video extensions without an incoming Range request the initial chunk
    assert_eq!(
        plan_outbound_range(None, "https://cdn.x/video.mkv?tok=1", false, false),
        (Some(format!("bytes=0-{}", RANGE_CHUNK - 1)), Some((0, RANGE_CHUNK)))
    );
    // Playlists leave Range un-capped
    assert_eq!(
        plan_outbound_range(Some("bytes=0-"), "https://cdn.x/master.m3u8", true, false),
        (Some("bytes=0-".into()), None)
    );

    // Guard triggers when upstream ignores Range and returns 200 OK, or on huge video 200 OK
    assert!(should_guard_range_200(
        StatusCode::OK,
        false,
        Some((0, RANGE_CHUNK)),
        "https://cdn.x/video.mp4",
        "https://cdn.x/video.mp4",
        "video/mp4",
        Some(2_000_000_000),
    ));
    assert!(should_guard_range_200(
        StatusCode::OK,
        false,
        None,
        "https://cdn.x/play?id=1",
        "https://cdn.x/play?id=1",
        "video/mp4",
        Some(RANGE_CHUNK * 2 + 1),
    ));
    assert!(!should_guard_range_200(
        StatusCode::PARTIAL_CONTENT,
        false,
        Some((0, RANGE_CHUNK)),
        "https://cdn.x/video.mp4",
        "https://cdn.x/video.mp4",
        "video/mp4",
        Some(RANGE_CHUNK),
    ));
    assert!(!should_guard_range_200(
        StatusCode::OK,
        true,
        None,
        "https://cdn.x/master.m3u8",
        "https://cdn.x/master.m3u8",
        "application/vnd.apple.mpegurl",
        Some(1024),
    ));

    // RangeWindow slices accurately across chunk boundaries and stops early once excess bytes appear
    let mut w = RangeWindow::new(5, 4);
    assert!(!w.push_chunk(b"012"));
    assert!(!w.push_chunk(b"3456"));
    assert!(w.push_chunk(b"789ABC"));
    let (buf, has_more) = w.into_parts();
    assert_eq!(buf, b"5678");
    assert!(has_more);

    assert_eq!(build_content_range(0, 6_291_456, Some(2_000_000_000)), "bytes 0-6291455/2000000000");
    assert_eq!(build_content_range(100, 500, None), "bytes 100-599/*");
}

#[test]
fn forwards_content_length_and_accept_ranges_cleanly_on_200_and_206() {
    // Synthetic 206 emits 206, Content-Range, Accept-Ranges: bytes, and chunk Content-Length
    let syn = build_media_response(
        StatusCode::OK,
        true,
        0,
        Some(2_000_000_000),
        None,
        None,
        Some("video/mp4".into()),
        vec![1, 2, 3, 4],
        false,
    );
    assert_eq!(syn.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(syn.headers().get(header::CONTENT_RANGE).unwrap(), "bytes 0-3/2000000000");
    assert_eq!(syn.headers().get(header::ACCEPT_RANGES).unwrap(), "bytes");
    assert_eq!(syn.headers().get(header::CONTENT_LENGTH).unwrap(), "4");

    // Normal 200 preserves Content-Length and exposes Accept-Ranges: bytes
    let ok = build_media_response(
        StatusCode::OK,
        false,
        0,
        Some(1234),
        None,
        None,
        Some("video/mp4".into()),
        vec![0; 1234],
        false,
    );
    assert_eq!(ok.status(), StatusCode::OK);
    assert_eq!(ok.headers().get(header::ACCEPT_RANGES).unwrap(), "bytes");
    assert_eq!(ok.headers().get(header::CONTENT_LENGTH).unwrap(), "1234");

    // Unwrapped PNG/WebP TS segment must NOT forward stale upstream Content-Length
    let unwrapped = build_media_response(
        StatusCode::OK,
        false,
        0,
        Some(999),
        None,
        None,
        Some("video/mp2t".into()),
        vec![0x47; 188],
        true,
    );
    assert!(unwrapped.headers().get(header::CONTENT_LENGTH).is_none());
    assert_eq!(unwrapped.headers().get(header::ACCEPT_RANGES).unwrap(), "bytes");
}

#[test]
fn only_unfinished_playlists_count_as_live() {
    assert!(is_live_playlist(b"#EXTM3U\n#EXTINF:6,\nseg1.ts\n"));
    assert!(!is_live_playlist(b"#EXTM3U\n#EXTINF:6,\nseg1.ts\n#EXT-X-ENDLIST\n"));
    assert!(!is_live_playlist(b"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n1080.m3u8\n"));
}

#[test]
fn playlist_cache_uses_60s_ttl_and_respects_expired_token_queries() {
    assert_eq!(PLAYLIST_TTL, Duration::from_secs(60));
    let now_ms = 1_750_000_000_000u64;
    let fresh_exp = 1_750_000_120u64; // +120s
    let stale_exp = 1_750_000_002u64; // +2s (within 5s buffer -> expired)

    let fresh_url = format!("https://test-cache.example.com/1/master.m3u8?exp={fresh_exp}");
    let stale_url = format!("https://test-cache.example.com/2/master.m3u8?expires={stale_exp}");
    let nested_stale_url = "https://test-cache.example.com/3/master.m3u8";

    let valid_body = b"#EXTM3U\n#EXTINF:6,\nhttps://cdn.example.com/seg1.ts\n";
    let expired_nested_body = format!(
        "#EXTM3U\n#EXTINF:6,\nhttps://cdn.example.com/seg1.ts?exp={stale_exp}\n"
    );

    let h0 = Hdrs::default();
    cache_playlist(&fresh_url, &h0, &fresh_url, valid_body);
    cache_playlist(&stale_url, &h0, &stale_url, valid_body);
    cache_playlist(nested_stale_url, &h0, nested_stale_url, expired_nested_body.as_bytes());

    assert!(cached_playlist_at(&fresh_url, &h0, now_ms).is_some());
    assert!(cached_playlist_at(&stale_url, &h0, now_ms).is_none());
    assert!(cached_playlist_at(nested_stale_url, &h0, now_ms).is_none());
    // Another page's Referer doesn't get this page's playlist.
    let other = Hdrs { referer: Some("https://other.example/".into()), ..Default::default() };
    assert!(cached_playlist_at(&fresh_url, &other, now_ms).is_none());
    assert!(is_url_token_expired_at(&format!("https://cdn.example.com/exp/{stale_exp}/master.m3u8"), now_ms));
}

#[test]
fn looks_like_hls_and_dash_inspect_path_only() {
    assert!(looks_like_hls_url("https://cdn.example/master.m3u8?token=abc"));
    assert!(looks_like_hls_url("https://cdn.example/master.m3u8#t=10"));
    assert!(looks_like_hls_url("https://cdn.example/master.m3u8/stream?x=1"));
    assert!(!looks_like_hls_url("https://cdn.example/seg.ts?ref=master.m3u8"));
    assert!(!looks_like_hls_url("https://cdn.example/seg.ts#master.m3u8"));
    assert!(!looks_like_hls_url("https://cdn.example/master.m3u8.ts"));

    assert!(looks_like_dash_url("https://cdn.example/manifest.mpd?token=1"));
    assert!(looks_like_dash_url("https://cdn.example/manifest.mpd#t=0"));
    assert!(!looks_like_dash_url("https://cdn.example/seg.m4s?src=manifest.mpd"));
    assert!(!looks_like_dash_url("https://cdn.example/seg.m4s#manifest.mpd"));
    assert!(!looks_like_dash_url("https://cdn.example/manifest.mpd.m4s"));
}

#[test]
fn rewrite_playlist_handles_bom_and_keyuri_boundary() {
    let input = "\u{feff}#EXTM3U\n\
            #EXT-X-KEY:METHOD=AES-128,KEYURI=\"https://cdn.example/raw.bin\",URI=\"key.bin\"\n\
            #EXT-X-MAP:URI=\"init.mp4\"\n\
            #EXTINF:6.0,\n\
            seg0.ts?ref=master.m3u8\n";
    let h = Hdrs {
        referer: Some("https://embed.example/".to_string()),
        ..Default::default()
    };
    let out = rewrite_playlist(input, "https://cdn.example/hls/master.m3u8", &h, "http://abxs.localhost");
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(lines[0], "#EXTM3U");
    assert!(lines[1].contains("KEYURI=\"https://cdn.example/raw.bin\""), "KEYURI must not be rewritten: {}", lines[1]);
    assert!(lines[1].contains(",URI=\"http://abxs.localhost/p?u="), "URI attr must be rewritten: {}", lines[1]);
    assert!(lines[2].starts_with("#EXT-X-MAP:URI=\"http://abxs.localhost/p?u="), "MAP URI must be rewritten: {}", lines[2]);
    assert!(lines[4].starts_with("http://abxs.localhost/p?u="), "segment URI must be rewritten: {}", lines[4]);

    // Rewriting an already-proxied playlist (e.g. if passed twice) must not double-wrap proxy URLs.
    let again = rewrite_playlist(&out, "https://cdn.example/hls/master.m3u8", &h, "http://abxs.localhost");
    let twice_wrapped = format!("{}p?u=", B64.encode("http://abxs.localhost/"));
    assert!(!again.contains(&twice_wrapped));
    assert_eq!(again, out);
}

#[test]
fn extensionless_bom_playlist_caches_and_query_m3u8_ts_is_uncorrupted() {
    use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    tauri::async_runtime::block_on(async {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local_addr");
        let playlist_hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = playlist_hits.clone();
        let raw_ts: Vec<u8> = vec![0x47, 0x40, 0x11, 0x10, 0xFF, 0xFE, 0x80, 0x00, 0x99, 0x01, 0x02];
        let ts_srv = raw_ts.clone();

        let srv = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.expect("accept");
                let hits_c = hits_srv.clone();
                let ts_c = ts_srv.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req_str = String::from_utf8_lossy(&buf[..n]);
                    let path = req_str
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("");
                    let (ctype, body): (&str, Vec<u8>) = if path.starts_with("/playlist/170060") {
                        hits_c.fetch_add(1, Ordering::SeqCst);
                        (
                            "text/plain",
                            b"\xEF\xBB\xBF#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n720p/index.m3u8?tok=1\n".to_vec(),
                        )
                    } else if path.starts_with("/seg.ts?ref=master.m3u8") {
                        ("video/mp2t", ts_c)
                    } else {
                        ("text/plain", b"not found".to_vec())
                    };
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = sock.write_all(hdr.as_bytes()).await;
                    let _ = sock.write_all(&body).await;
                });
            }
        });

        let h = Hdrs::default();
        let playlist_url = format!("http://{addr}/playlist/170060?type=video");
        let ts_url = format!("http://{addr}/seg.ts?ref=master.m3u8");

        let mk_req = |u: &str| {
            let uri = format!(
                "http://abxs.localhost/p?u={}&h={}",
                B64.encode(u),
                B64.encode(serde_json::to_vec(&h).unwrap())
            );
            Request::builder().method("GET").uri(uri).body(Vec::new()).unwrap()
        };

        TEST_ALLOW_LOOPBACK.with(|c| c.set(true));
        let r1 = handle(mk_req(&playlist_url)).await;
        assert_eq!(r1.status(), StatusCode::OK);
        assert_eq!(playlist_hits.load(Ordering::SeqCst), 1);
        let b1 = String::from_utf8(r1.body().clone()).unwrap();
        assert!(b1.starts_with("#EXTM3U\n"), "unexpected playlist body: {b1}");
        assert_eq!(b1.matches("http://abxs.localhost/p?u=").count(), 1);

        // Second request must be served from PLAYLISTS cache with zero extra upstream requests.
        let r2 = handle(mk_req(&playlist_url)).await;
        assert_eq!(r2.status(), StatusCode::OK);
        assert_eq!(playlist_hits.load(Ordering::SeqCst), 1);
        let b2 = String::from_utf8(r2.body().clone()).unwrap();
        assert_eq!(b2, b1);

        // Binary TS segment whose query string contains `.m3u8` must stay byte-identical.
        let r3 = handle(mk_req(&ts_url)).await;
        assert_eq!(r3.status(), StatusCode::OK);
        assert_eq!(r3.body(), &raw_ts);

        srv.await.unwrap();
    });
}

/// A CDN that sends part of a file and then goes quiet (`hang`) or hangs up, on every request but the
/// last of `parts`. Each entry is how many bytes that request delivers.
async fn flaky_cdn(file: Vec<u8>, parts: Vec<usize>, hang: bool, ranges: bool, asked: std::sync::Arc<std::sync::Mutex<Vec<String>>>) -> std::net::SocketAddr {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        for part in parts {
            let (mut sock, _) = listener.accept().await.unwrap();
            let (file, asked) = (file.clone(), asked.clone());
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
                let range = req.lines().find_map(|l| l.strip_prefix("range: ")).unwrap_or("").to_string();
                asked.lock().unwrap().push(range.clone());
                let start: usize = range.trim_start_matches("bytes=").split('-').next().and_then(|v| v.parse().ok()).unwrap_or(0);
                let (total, left) = (file.len(), file.len() - start);
                let head = if range.is_empty() || !ranges {
                    format!("HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {total}\r\n\r\n")
                } else {
                    format!("HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Length: {left}\r\nContent-Range: bytes {start}-{}/{total}\r\n\r\n", total - 1)
                };
                let start = if ranges { start } else { 0 };
                let _ = sock.write_all(head.as_bytes()).await;
                let _ = sock.write_all(&file[start..(start + part).min(total)]).await;
                if hang && start + part < total {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                }
            });
        }
    });
    addr
}

async fn through_gateway(addr: std::net::SocketAddr) -> Result<Vec<u8>, String> {
    let uri = format!("http://127.0.0.1:1/p?u={}&h={}&k=seg", B64.encode(format!("http://{addr}/seg-9.m4s")), B64.encode(b"{}"));
    match handle_with(Request::builder().method("GET").uri(uri).body(Vec::new()).unwrap(), "http://gw/tok", true).await {
        Proxied::Stream { prefix, mut rest, .. } => {
            let mut got = prefix;
            while let Some(c) = rest.next().await? {
                got.extend_from_slice(&c);
            }
            Ok(got)
        }
        Proxied::Full(r) => panic!("expected a streamed body, got buffered {}", r.status()),
    }
}

#[test]
fn a_segment_that_breaks_off_is_picked_up_from_that_byte() {
    tauri::async_runtime::block_on(async {
        TEST_ALLOW_LOOPBACK.with(|c| c.set(true));
        let file: Vec<u8> = (0..3_000_000usize).map(|i| (i % 251) as u8).collect();
        for hang in [false, true] {
            let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
            let addr = flaky_cdn(file.clone(), vec![700_000, 500_000, 3_000_000], hang, true, asked.clone()).await;
            let got = through_gateway(addr).await.unwrap();
            assert!(got == file, "the joined halves differ from the file (hang: {hang})");
            assert_eq!(*asked.lock().unwrap(), ["", "bytes=700000-2999999", "bytes=1200000-2999999"]);
        }
        TEST_ALLOW_LOOPBACK.with(|c| c.set(false));
    });
}

#[test]
fn a_segment_that_can_not_be_continued_fails_instead_of_starting_over() {
    tauri::async_runtime::block_on(async {
        TEST_ALLOW_LOOPBACK.with(|c| c.set(true));
        let file: Vec<u8> = (0..1_000_000usize).map(|i| (i % 251) as u8).collect();
        // It answers a request for the rest with the whole file: joining that would corrupt the picture.
        let addr = flaky_cdn(file.clone(), vec![400_000, 1_000_000], false, false, Default::default()).await;
        assert!(through_gateway(addr).await.is_err());
        // It never gets further, however often it is asked.
        let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let addr = flaky_cdn(file, vec![400_000, 0, 0, 0, 0, 0], false, true, asked.clone()).await;
        assert!(through_gateway(addr).await.is_err());
        assert_eq!(asked.lock().unwrap().len(), 1 + MAX_RESUMES as usize);
        TEST_ALLOW_LOOPBACK.with(|c| c.set(false));
    });
}
