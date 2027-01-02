use super::*;

fn sample_req(kind: &str, is_film: bool) -> DownloadStartReq {
    DownloadStartReq {
        root: "D:/Vault".into(),
        media_key: "tmdb:tv:95396".into(),
        canonical_key: "tmdb:tv:95396".into(),
        title: "Severance: Part / One?".into(),
        media_kind: kind.into(),
        is_film,
        year: Some(2022),
        season: Some(1),
        episode: Some(2),
        episode_title: Some("Half Loop".into()),
        audio: Some("sub".into()),
        quality: Some(1080),
        provider_id: "vidlink-direct".into(),
        provider_name: "VidLink".into(),
        url: "https://cdn.example/master.m3u8".into(),
        kind: "hls".into(),
        headers: Hdrs::default(),
        preferred_quality: Some(1080),
        preferred_format: Some("mp4".into()),
        quality_policy: None,
        subtitles: Vec::new(),
        preferred_sub_langs: Vec::new(),
        fallbacks: Vec::new(),
        replace_existing: false,
        picked: false,
        poster_url: None,
        backdrop_url: None,
        logo_url: None,
        media_snapshot: serde_json::json!({}),
    }
}

#[test]
fn sanitizes_forbidden_and_reserved_filenames() {
    assert_eq!(sanitize_component("Dune: Part Two / <4K>?"), "Dune Part Two 4K");
    assert_eq!(sanitize_component("...   "), "Untitled");
    assert_eq!(sanitize_component("CON"), "_CON");
    assert_eq!(sanitize_component("nul.mp4"), "_nul.mp4");
    assert_eq!(sanitize_component("Title."), "Title");
    assert!(sanitize_component(&"é".repeat(80)).len() <= 110);
}

#[test]
fn resolves_sorted_subfolders_for_movies_series_and_anime() {
    let root = Path::new("C:/AbixDownloads");

    let movie = DownloadStartReq {
        title: "Dune: Part Two".into(),
        year: Some(2024),
        season: None,
        episode: None,
        episode_title: None,
        ..sample_req("movie", true)
    };
    let (m_dir, m_file) = resolve_target_paths(root, &movie, "mp4");
    assert_eq!(m_dir, root.join("Movies").join("Dune Part Two (2024)"));
    assert_eq!(m_file, m_dir.join("Dune Part Two (2024) [1080p].mp4"));

    let series = sample_req("tv", false);
    let (s_dir, s_file) = resolve_target_paths(root, &series, "mp4");
    assert_eq!(
        s_dir,
        root.join("Series").join("Severance Part One (2022)").join("Season 01")
    );
    assert_eq!(s_file, s_dir.join("Severance Part One - S01E02 - Half Loop [1080p].mp4"));

    let anime = DownloadStartReq {
        title: "Frieren".into(),
        year: Some(2023),
        season: Some(1),
        episode: Some(5),
        episode_title: Some("Episode 5".into()),
        audio: Some("dub".into()),
        quality: Some(720),
        ..sample_req("anime", false)
    };
    let (a_dir, a_file) = resolve_target_paths(root, &anime, "mkv");
    assert_eq!(a_dir, root.join("Anime").join("Frieren (2023)").join("Season 01"));
    assert_eq!(a_file, a_dir.join("Frieren - S01E05 [Dub] [720p].mkv"));
}

#[test]
fn parses_master_playlist_and_picks_preferred_quality_and_audio() {
    let master = r#"#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="jpn",DEFAULT=YES,URI="audio_jpn.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="eng",AUTOSELECT=YES,URI="audio_eng.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,AUDIO="aud"
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,AUDIO="aud"
1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=9500000,RESOLUTION=3840x2160,AUDIO="aud"
2160p/index.m3u8
"#;
    let (variants, audios) =
        parse_master_playlist(master, "https://cdn.example/show/master.m3u8").unwrap();
    assert_eq!(variants.len(), 3);
    assert_eq!(audios.len(), 2);

    let v1080 = select_hls_variant(&variants, Some(1080)).unwrap();
    assert_eq!(v1080.height, Some(1080));
    assert_eq!(v1080.uri, "https://cdn.example/show/1080p/index.m3u8");

    let dub = select_audio_rendition(&audios, v1080.audio_group.as_deref(), Some("dub")).unwrap();
    assert_eq!(dub.uri, "https://cdn.example/show/audio_eng.m3u8");
}

#[test]
fn parses_media_playlist_with_map_aes128_byterange_and_rejects_drm() {
    let media = r#"#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/k1",IV=0x0000000000000000000000000000000a
#EXTINF:5.5,
#EXT-X-BYTERANGE:1000@0
seg1.m4s
#EXTINF:4.25,
#EXT-X-BYTERANGE:1200
seg2.m4s
#EXT-X-ENDLIST
"#;
    let pl = parse_media_playlist(media, "https://cdn.example/hls/v.m3u8").unwrap();
    assert_eq!(pl.target_duration, 6);
    assert_eq!(pl.media_sequence, 10);
    assert_eq!(pl.segments.len(), 2);
    assert_eq!(pl.segments[0].byte_range, Some((0, 1000)));
    assert_eq!(pl.segments[1].byte_range, Some((1000, 1200)));
    assert_eq!(pl.segments[0].map_uri.as_deref(), Some("https://cdn.example/hls/init.mp4"));

    let mut maps = HashMap::new();
    maps.insert("https://cdn.example/hls/init.mp4".into(), "vinit_0.mp4".into());
    let mut keys = HashMap::new();
    keys.insert("https://keys.example/k1".into(), "vkey_0.key".into());
    let rewritten = build_local_m3u8(&pl, "vseg", &maps, &keys);
    assert!(rewritten.contains("#EXT-X-MAP:URI=\"vinit_0.mp4\""));
    assert!(rewritten.contains("#EXT-X-KEY:METHOD=AES-128,URI=\"vkey_0.key\""));
    assert!(rewritten.contains("vseg_000000.m4s"));
    assert!(rewritten.contains("vseg_000001.m4s"));
    assert!(rewritten.contains("#EXT-X-ENDLIST"));

    let drm = "#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://fairplay\"\n#EXTINF:4,\nseg.ts\n";
    assert!(parse_media_playlist(drm, "https://cdn.example/drm.m3u8").is_err());
}

#[test]
fn confines_index_deletion_inside_downloads_root() {
    let base = std::env::temp_dir().join(format!("abx-dl-confinement-{}", std::process::id()));
    let root = base.join("root");
    let outside = base.join("outside.mp4");
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(&outside, b"keep").unwrap();

    assert!(ensure_path_inside_root(&outside, &root).is_err());
    assert_eq!(std::fs::read(&outside).unwrap(), b"keep");
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn a_slow_finish_is_not_a_stuck_one() {
    let mut watch = StallWatch::new();
    let t0 = watch.since;
    let at = |s: u64| t0 + Duration::from_secs(s);
    // An hour of steady disk work with nothing reported is fine.
    for minute in 1..=60u64 {
        assert!(!watch.stalled_at(minute * 500 * 1024 * 1024, at(minute * 60)));
    }
    // Progress lines alone (a few hundred bytes) don't count as work.
    let done = 60 * 500 * 1024 * 1024;
    assert!(!watch.stalled_at(done + 400, at(3600 + 119)));
    assert!(watch.stalled_at(done + 900, at(3600 + 121)));
}

#[test]
fn showing_a_download_selects_its_file_and_never_makes_a_folder_of_it() {
    let root = std::env::temp_dir().join(format!("abx-show-{}", std::process::id()));
    let season = root.join("Series").join("Show").join("Season 01");
    std::fs::create_dir_all(&season).unwrap();
    let file = season.join("Show - S01E01.mkv");
    std::fs::write(&file, b"x").unwrap();
    assert_eq!(place_to_show(&file, Some(&root)).unwrap(), (file.clone(), true));
    assert_eq!(place_to_show(&season, Some(&root)).unwrap(), (season.clone(), false));

    // Deleted outside the app: its folder is shown, and no "Show - S01E01.mkv" folder appears.
    std::fs::remove_file(&file).unwrap();
    assert_eq!(place_to_show(&file, Some(&root)).unwrap(), (season.clone(), false));
    assert!(!file.exists());
    std::fs::remove_dir_all(root.join("Series")).unwrap();
    assert_eq!(place_to_show(&file, Some(&root)).unwrap(), (root.clone(), false));

    // The chosen downloads folder, before the first download made it.
    let fresh = root.join("Fresh");
    assert_eq!(place_to_show(&fresh, None).unwrap(), (fresh.clone(), false));
    assert!(fresh.is_dir());
    assert!(place_to_show(Path::new("relative"), None).is_err());
    let _ = std::fs::remove_dir_all(&root);
}

/// Needs the bundled tools: `ABX_FFMPEG=<ffmpeg.exe> cargo test -- --ignored`.
#[test]
#[ignore]
fn a_dash_download_runs_through_the_gateway() {
    let ffmpeg = PathBuf::from(std::env::var_os("ABX_FFMPEG").expect("ABX_FFMPEG"));
    let ffprobe = ffmpeg.with_file_name(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
    let dir = std::env::temp_dir().join(format!("abx-dash-gw-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    assert!(crate::background_command(&ffmpeg)
        .current_dir(&dir)
        .args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=24:d=6", "-f", "lavfi", "-i", "sine=d=6", "-pix_fmt", "yuv420p", "-c:v", "libopenh264", "-b:v", "1M", "-c:a", "aac", "-g", "24", "-seg_duration", "1", "-f", "dash", "film.mpd"])
        .status()
        .unwrap()
        .success());
    let files = dir.clone();
    let bare = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let bare_c = bare.clone();
    let server = TestServer::start(0, move |req| {
        // The host wants its page named on every request, the segments too.
        if !req.to_ascii_lowercase().contains("referer: https://page.example/") {
            bare_c.fetch_add(1, Ordering::Relaxed);
            return b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();
        }
        let name = req.split_whitespace().nth(1).unwrap_or("/").trim_start_matches('/');
        let Ok(body) = std::fs::read(files.join(name)) else {
            return b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec();
        };
        let mut res = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
        res.extend(body);
        res
    });
    stream::TEST_LOOPBACK_PORT.store(server.port, Ordering::Relaxed);
    crate::gateway::start();
    let hdrs = Hdrs { referer: Some("https://page.example/".into()), ..Hdrs::default() };
    let at = |name: &str, h: &Hdrs| crate::gateway::proxied_input_url(&format!("http://127.0.0.1:{}/{name}", server.port), h).unwrap();

    let input = at("film.mpd", &hdrs);
    let (videos, audio, secs) = probe_dash_streams(&ffprobe, &input).unwrap();
    assert_eq!(videos[0].1, Some(360));
    assert!(audio.is_some() && secs.is_some_and(|s| (s - 6.0).abs() < 0.5), "{audio:?} {secs:?}");
    let off = AtomicBool::new(false);
    let out = dir.join("film.mp4");
    let done = run_dash_ffmpeg(&ffmpeg, &input, videos[0].0, audio, "mp4", &out, secs, &off, &off, &off, |_, _| {});
    assert!(done.is_ok());
    let saved = probe_media_with_ffprobe(&ffprobe, &out);
    assert!(saved.is_some() && out.metadata().unwrap().len() > 100_000);
    assert_eq!(bare.load(Ordering::Relaxed), 0);

    // What the host answers still reaches us, without the gateway's address.
    let refused = probe_dash_streams(&ffprobe, &at("film.mpd", &Hdrs::default())).unwrap_err();
    assert!(refused.contains("403") && !refused.contains("127.0.0.1"), "{refused}");

    // A direct file is measured the same way.
    let clip = format!("http://127.0.0.1:{}/film.mp4", server.port);
    let height = probe_remote_video_height(&ffprobe, &clip, &hdrs, &off, &off, &off);
    assert!(matches!(height, Ok(Some(360))));
    stream::TEST_LOOPBACK_PORT.store(0, Ordering::Relaxed);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Needs the bundled tools, like the test below.
#[test]
#[ignore]
fn a_dash_download_keeps_to_the_limit_and_still_stops_at_once() {
    let ffmpeg = PathBuf::from(std::env::var_os("ABX_FFMPEG").expect("ABX_FFMPEG"));
    let dir = std::env::temp_dir().join(format!("abx-dash-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    assert!(crate::background_command(&ffmpeg)
        .current_dir(&dir)
        .args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24:d=20", "-pix_fmt", "yuv420p", "-c:v", "libopenh264", "-b:v", "3M", "-g", "24", "-seg_duration", "1", "-f", "dash", "film.mpd"])
        .status()
        .unwrap()
        .success());
    // A server that needs a moment for each piece: read from disk, it would be over in one gulp.
    let files = dir.clone();
    let server = TestServer::start(0, move |req| {
        std::thread::sleep(Duration::from_millis(60));
        let name = req.split_whitespace().nth(1).unwrap_or("/").trim_start_matches('/');
        let body = std::fs::read(files.join(name)).unwrap_or_default();
        let mut res = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
        res.extend(body);
        res
    });
    let url = format!("http://127.0.0.1:{}/film.mpd", server.port);
    let off = AtomicBool::new(false);
    let out = dir.join("film.mp4");
    let run = |pause: &AtomicBool| {
        let t = Instant::now();
        let done = run_dash_ffmpeg(&ffmpeg, &url, 0, None, "mp4", &out, Some(20.0), &off, &off, pause, |_, _| {});
        (done, t.elapsed())
    };

    let (done, free) = run(&off);
    assert!(done.is_ok());
    let size = out.metadata().unwrap().len();

    // Slow enough to need about six seconds.
    crate::pace::download_pace(size / 6);
    let (done, slow) = run(&off);
    assert!(done.is_ok());
    assert!(out.metadata().unwrap().len().abs_diff(size) < 1024, "the held copy is whole");
    assert!(slow > free + Duration::from_secs(2), "free {free:?}, limited {slow:?}");

    // Far too slow to finish: held for good, until the viewer pauses it.
    crate::pace::download_pace(size / 600);
    let pause = AtomicBool::new(false);
    let (done, took) = std::thread::scope(|sc| {
        sc.spawn(|| {
            std::thread::sleep(Duration::from_secs(2));
            pause.store(true, Ordering::Relaxed);
        });
        run(&pause)
    });
    crate::pace::download_pace(0);
    assert!(matches!(done, Err(JobStop::Paused)));
    assert!(took >= Duration::from_secs(2) && took < Duration::from_secs(12), "{took:?}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Needs the bundled tools: `ABX_FFMPEG=<ffmpeg.exe> cargo test -- --ignored`.
#[test]
#[ignore]
fn hevc_is_saved_to_mp4_with_the_tag_apple_players_need() {
    let ffmpeg = PathBuf::from(std::env::var_os("ABX_FFMPEG").expect("ABX_FFMPEG"));
    let dir = std::env::temp_dir().join(format!("abx-hvc1-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let off = AtomicBool::new(false);
    for (codec, want) in [("libkvazaar", "hvc1"), ("libopenh264", "avc1")] {
        let (src, dst) = (dir.join(format!("{codec}.mkv")), dir.join(format!("{codec}.mp4")));
        assert!(crate::background_command(&ffmpeg)
            .args(["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=24:d=1", "-pix_fmt", "yuv420p", "-c:v", codec])
            .arg(&src)
            .status()
            .unwrap()
            .success());
        assert_eq!(remux_direct_file(&ffmpeg, &src, &dst, "mp4", &off, &off, &off).ok(), Some(true));
        let out = crate::background_command(&ffmpeg.with_file_name("ffprobe.exe"))
            .args(["-v", "error", "-show_entries", "stream=codec_tag_string", "-of", "csv=p=0"])
            .arg(&dst)
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), want);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn deserializes_phase1_index_without_art_fields() {
    let raw = serde_json::json!({
        "items": [{
            "id": "dl_1",
            "mediaKey": "tmdb:movie:693134",
            "canonicalKey": "tmdb:movie:693134",
            "title": "Dune: Part Two",
            "mediaKind": "movie",
            "isFilm": true,
            "providerId": "vidlink-direct",
            "providerName": "VidLink",
            "filePath": "C:/Downloads/Movies/Dune.mp4",
            "fileSize": 1024,
            "downloadedAt": 1700000000000u64
        }]
    });
    let store: IndexStore = serde_json::from_value(raw).unwrap();
    assert_eq!(store.items.len(), 1);
    assert_eq!(store.items[0].poster_path, None);
    assert_eq!(store.items[0].backdrop_path, None);
    assert_eq!(store.items[0].logo_path, None);
}

#[test]
fn older_downloads_get_only_the_pictures_they_lack() {
    let mut items = index_with(&["a", "b", "c"]).items;
    items[0].poster_path = Some("own.jpg".into());
    items[2].poster_path = Some("other.jpg".into());
    let art = SavedArt { poster: Some("p.jpg".into()), backdrop: None, logo: Some("l.png".into()) };
    let ids = ["a".to_string(), "b".to_string()];
    assert_eq!(art.fill(&mut items, &ids), 2);
    let of = |it: &DownloadedEntry| (it.poster_path.clone(), it.backdrop_path.clone(), it.logo_path.clone());
    assert_eq!(of(&items[0]), (Some("own.jpg".into()), None, Some("l.png".into())));
    assert_eq!(of(&items[1]), (Some("p.jpg".into()), None, Some("l.png".into())));
    assert_eq!(of(&items[2]), (Some("other.jpg".into()), None, None), "another title");
    // Nothing new to say: the list isn't saved again.
    assert_eq!(art.fill(&mut items, &ids), 0);
}

#[test]
fn a_picture_is_saved_as_what_it_is() {
    assert_eq!(infer_image_ext("https://x/t/p/w500/logo.png", Some("image/png")), "png");
    assert_eq!(infer_image_ext("https://x/t/p/w500/logo.svg", Some("image/svg+xml")), "svg");
    assert_eq!(infer_image_ext("https://x/t/p/w500/logo.svg?v=1", None), "svg");
    assert_eq!(infer_image_ext("https://x/t/p/w500/poster.jpg", Some("image/jpeg")), "jpg");
}

#[test]
fn cleans_up_orphaned_artwork_only_when_no_other_entry_references_it() {
    let base = std::env::temp_dir().join(format!("abx-art-cleanup-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let art = art_dir(&base);
    std::fs::create_dir_all(&art).unwrap();
    let poster_file = art.join("show_poster.jpg");
    let shared_backdrop = art.join("show_backdrop.jpg");
    std::fs::write(&poster_file, b"poster").unwrap();
    std::fs::write(&shared_backdrop, b"backdrop").unwrap();

    let mk = |id: &str, poster: Option<&PathBuf>| DownloadedEntry {
        id: id.into(),
        media_key: "tmdb:tv:1".into(),
        canonical_key: "tmdb:tv:1".into(),
        title: "Show".into(),
        media_kind: "tv".into(),
        is_film: false,
        year: None,
        season: Some(1),
        episode: Some(1),
        episode_title: None,
        audio: None,
        quality: Some(1080),
        quality_verified: true,
        requested_quality: None,
        video_codec: Some("H.264".into()),
        container: Some("mp4".into()),
        web_ready: true,
        audio_codec: Some("aac".into()),
        audio_channels: Some(2),
        provider_id: "vidlink".into(),
        provider_name: "VidLink".into(),
        file_path: base.join(format!("{id}.mp4")).to_string_lossy().into_owned(),
        file_size: 100,
        subtitle_paths: Vec::new(),
        poster_path: poster.map(|p| p.to_string_lossy().into_owned()),
        backdrop_path: Some(shared_backdrop.to_string_lossy().into_owned()),
        logo_path: None,
        downloaded_at: 1,
        media_snapshot: serde_json::json!({}),
        missing: false,
    };

    let lettering = art.join("show_logo.png");
    std::fs::write(&lettering, b"logo").unwrap();
    let mut ep1 = mk("ep1", Some(&poster_file));
    ep1.logo_path = Some(lettering.to_string_lossy().into_owned());
    let mut ep2 = mk("ep2", None);
    ep2.logo_path = ep1.logo_path.clone();

    // Removing ep1 deletes unreferenced poster_file, keeps shared_backdrop referenced by ep2.
    remove_orphaned_artwork(&base, std::slice::from_ref(&ep2), &ep1);
    assert!(!poster_file.exists());
    assert!(shared_backdrop.exists() && lettering.exists());

    // Removing ep2 deletes the now-orphaned shared_backdrop.
    remove_orphaned_artwork(&base, &[], &ep2);
    assert!(!shared_backdrop.exists() && !lettering.exists());

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn select_hls_variant_respects_preferred_cap_and_closest_above_fallback() {
    let variants = vec![
        HlsVariant {
            uri: "https://cdn.example/480.m3u8".into(),
            bandwidth: 900_000,
            height: Some(480),
            audio_group: None,
            subtitles_group: None,
        },
        HlsVariant {
            uri: "https://cdn.example/720.m3u8".into(),
            bandwidth: 2_200_000,
            height: Some(720),
            audio_group: None,
            subtitles_group: None,
        },
        HlsVariant {
            uri: "https://cdn.example/1080.m3u8".into(),
            bandwidth: 5_000_000,
            height: Some(1080),
            audio_group: None,
            subtitles_group: None,
        },
        HlsVariant {
            uri: "https://cdn.example/2160.m3u8".into(),
            bandwidth: 14_000_000,
            height: Some(2160),
            audio_group: None,
            subtitles_group: None,
        },
    ];

    assert_eq!(
        select_hls_variant(&variants, Some(720)).and_then(|v| v.height),
        Some(720)
    );
    assert_eq!(
        select_hls_variant(&variants, Some(1080)).and_then(|v| v.height),
        Some(1080)
    );
    assert_eq!(
        select_hls_variant(&variants, Some(2160)).and_then(|v| v.height),
        Some(2160)
    );

    let high_only = &variants[2..]; // 1080p and 2160p only
    assert_eq!(
        select_hls_variant(high_only, Some(720)).and_then(|v| v.height),
        Some(1080)
    );
}

#[test]
fn normalizes_cinemascope_resolutions_and_friendly_codecs() {
    assert_eq!(normalize_video_resolution(Some(1920), Some(804)), Some(1080));
    assert_eq!(normalize_video_resolution(Some(2582), Some(1080)), Some(1080));
    assert_eq!(normalize_video_resolution(Some(2560), Some(1080)), Some(1080));
    assert_eq!(normalize_video_resolution(Some(2560), Some(1072)), Some(1440));
    assert_eq!(normalize_video_resolution(Some(1918), Some(802)), Some(1080));
    assert_eq!(normalize_video_resolution(Some(1280), Some(534)), Some(720));
    assert_eq!(normalize_video_resolution(Some(3840), Some(1608)), Some(2160));
    assert_eq!(normalize_video_resolution(Some(854), Some(480)), Some(480));
    assert_eq!(normalize_video_resolution(Some(100), Some(100)), None);

    assert_eq!(friendly_video_codec("h264").as_deref(), Some("H.264"));
    assert_eq!(friendly_video_codec("hevc").as_deref(), Some("HEVC"));
    assert_eq!(friendly_video_codec("av1").as_deref(), Some("AV1"));
    assert_eq!(friendly_video_codec("vp9").as_deref(), Some("VP9"));
}

#[test]
fn rejects_html_text_content_types_and_detects_local_fatal_errors() {
    assert!(is_invalid_video_content_type(Some("text/html; charset=utf-8")));
    assert!(is_invalid_video_content_type(Some("application/json")));
    assert!(!is_invalid_video_content_type(Some("video/mp2t")));
    assert!(!is_invalid_video_content_type(Some("application/octet-stream")));
    assert!(!is_invalid_video_content_type(None));

    assert!(is_local_fatal_error("Disk write error: No space left on device"));
    assert!(is_local_fatal_error("Access is denied (os error 5)"));
    assert!(!is_local_fatal_error("HTTP 502 Bad Gateway"));
    assert!(!is_local_fatal_error("Stream stalled while downloading"));
}

#[test]
fn advance_job_to_next_fallback_skips_same_provider_and_invalid_urls() {
    let mut job = DownloadJob {
        id: "dl_test".into(),
        root: "C:/Downloads".into(),
        media_key: "tmdb:movie:1".into(),
        canonical_key: "tmdb:movie:1".into(),
        title: "Test Movie".into(),
        media_kind: "movie".into(),
        is_film: true,
        year: Some(2024),
        season: None,
        episode: None,
        episode_title: None,
        audio: None,
        quality: Some(1080),
        resolved_quality: Some(1080),
        quality_verified: true,
        requested_quality: None,
        video_codec: Some("H.264".into()),
        container: None,
        provider_id: "p1".into(),
        provider_name: "Server One".into(),
        url: "https://cdn1.example/v.m3u8".into(),
        kind: "hls".into(),
        headers: Hdrs::default(),
        preferred_quality: Some(1080),
        preferred_format: Some("mp4".into()),
        quality_policy: None,
        allow_below_target: false,
        available_quality: None,
        subtitles: Vec::new(),
        preferred_sub_langs: Vec::new(),
        picked: false,
        fallbacks: vec![
            DownloadFallbackSource {
                provider_id: "p1".into(),
                provider_name: "Server One Dup".into(),
                url: "https://cdn1b.example/v.m3u8".into(),
                kind: "hls".into(),
                headers: Hdrs::default(),
                quality: Some(1080),
                subtitles: Vec::new(),
            },
            DownloadFallbackSource {
                provider_id: "p2".into(),
                provider_name: "Bad URL".into(),
                url: "http://169.254.169.254/latest/meta-data".into(),
                kind: "mp4".into(),
                headers: Hdrs::default(),
                quality: Some(720),
                subtitles: Vec::new(),
            },
            DownloadFallbackSource {
                provider_id: "p2b".into(),
                provider_name: "File Scheme".into(),
                url: "file:///C:/secret.mp4".into(),
                kind: "mp4".into(),
                headers: Hdrs::default(),
                quality: Some(720),
                subtitles: Vec::new(),
            },
            DownloadFallbackSource {
                provider_id: "p3".into(),
                provider_name: "Server Three".into(),
                url: "https://cdn3.example/video.mp4".into(),
                kind: "mp4".into(),
                headers: Hdrs::default(),
                quality: Some(720),
                subtitles: Vec::new(),
            },
        ],
        tried_providers: Vec::new(),
        tried_urls: Vec::new(),
        failover_notes: Vec::new(),
        attempt_index: 1,
        total_sources: 3,
        poster_url: None,
        backdrop_url: None,
        logo_url: None,
        status: DownloadStatus::Downloading,
        stage: None,
        bytes_downloaded: 1234,
        total_bytes: Some(5000),
        segments_done: Some(3),
        segments_total: Some(10),
        speed_bps: 100,
        eta_sec: Some(20),
        percent: 30.0,
        file_path: None,
        finished: None,
        error: Some("HTTP 403".into()),
        created_at: 1,
        updated_at: 2,
        media_snapshot: serde_json::json!({}),
    };

    let switched = advance_job_to_next_fallback(&mut job, "HTTP 403");
    assert_eq!(switched, Some(("Server One".into(), "Server Three".into())));
    assert_eq!(job.provider_id, "p3");
    assert_eq!(job.url, "https://cdn3.example/video.mp4");
    assert_eq!(job.attempt_index, 2);
    assert_eq!(job.bytes_downloaded, 0);
    assert!(!job.quality_verified);
    assert_eq!(job.failover_notes, vec!["Server One: HTTP 403".to_string()]);
    assert_eq!(advance_job_to_next_fallback(&mut job, "Timeout"), None);
}

#[test]
fn deserializes_legacy_queue_store_without_failover_fields() {
    let raw = serde_json::json!({
        "jobs": [{
            "id": "dl_legacy",
            "root": "C:/Downloads",
            "mediaKey": "tmdb:movie:2",
            "canonicalKey": "tmdb:movie:2",
            "title": "Legacy Film",
            "mediaKind": "movie",
            "isFilm": true,
            "providerId": "vidlink",
            "providerName": "VidLink",
            "url": "https://cdn.example/master.m3u8",
            "kind": "hls",
            "status": "paused",
            "bytesDownloaded": 500,
            "speedBps": 0,
            "percent": 10.0,
            "createdAt": 100,
            "updatedAt": 200
        }]
    });
    let store: QueueStore = serde_json::from_value(raw).unwrap();
    assert_eq!(store.jobs.len(), 1);
    assert_eq!(store.jobs[0].attempt_index, 1);
    assert_eq!(store.jobs[0].total_sources, 1);
    assert!(store.jobs[0].fallbacks.is_empty());
    assert!(!store.jobs[0].quality_verified);
}

#[test]
fn validates_migration_targets_and_rewrites_prefixes() {
    assert_eq!(
        validate_migration_target(Path::new(r"\\?\C:\Downloads\Abix"), Path::new(r"C:/Downloads/Abix/")),
        Ok(false)
    );
    assert!(validate_migration_target(Path::new(r"C:\Downloads"), Path::new(r"C:\Downloads\Nested")).is_err());
    assert!(validate_migration_target(Path::new(r"C:\Downloads\Sub"), Path::new(r"C:\Downloads")).is_err());
    assert_eq!(
        validate_migration_target(Path::new(r"C:\Downloads"), Path::new(r"D:\Media\AbixCine")),
        Ok(true)
    );
    // Sibling folders sharing prefix must not be rejected as nested
    assert_eq!(
        validate_migration_target(Path::new(r"C:\Downloads"), Path::new(r"C:\Downloads2")),
        Ok(true)
    );

    let rewritten = rewrite_root_prefix(
        r"\\?\C:\Users\Demo\Videos\AbixCine Downloads\Series\Andor (2022)\Season 01\ep1.mp4",
        Path::new(r"C:\Users\Demo\Videos\AbixCine Downloads"),
        Path::new(r"E:\Vault"),
    );
    assert_eq!(
        PathBuf::from(&rewritten),
        PathBuf::from(r"E:\Vault\Series\Andor (2022)\Season 01\ep1.mp4")
    );
}

#[test]
fn move_path_recursive_migrates_files_and_cleans_source_dirs() {
    let base = std::env::temp_dir().join(format!("abixcine_migrate_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let old_dir = base.join("old");
    let new_dir = base.join("new");
    let ep_dir = old_dir.join("Series").join("Andor (2022)").join("Season 01");
    std::fs::create_dir_all(&ep_dir).unwrap();
    let src_file = ep_dir.join("Andor - S01E01.mp4");
    std::fs::write(&src_file, b"video-bytes-12345").unwrap();

    let count = move_path_recursive(&old_dir.join("Series"), &new_dir.join("Series"), &mut Vec::new()).unwrap();
    assert_eq!(count, 1);
    assert!(!src_file.exists());
    let dst_file = new_dir.join("Series").join("Andor (2022)").join("Season 01").join("Andor - S01E01.mp4");
    assert_eq!(std::fs::read(dst_file).unwrap(), b"video-bytes-12345");
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn bulk_pause_and_scoped_cancel_all_clear_matching_jobs() {
    let base = std::env::temp_dir().join(format!("abixcine_bulk_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();

    let mk_job = |id: &str, ckey: &str, season: u32, ep: u32, status: DownloadStatus| {
        let mut req = sample_req("hls", false);
        req.root = base.to_string_lossy().into_owned();
        req.canonical_key = ckey.into();
        req.media_key = ckey.into();
        req.season = Some(season);
        req.episode = Some(ep);
        DownloadJob {
            id: id.into(),
            root: req.root,
            media_key: req.media_key,
            canonical_key: req.canonical_key,
            title: "Test".into(),
            media_kind: "tv".into(),
            is_film: false,
            year: Some(2024),
            season: Some(season),
            episode: Some(ep),
            episode_title: None,
            audio: None,
            quality: Some(1080),
            resolved_quality: None,
            quality_verified: false,
            requested_quality: None,
            video_codec: None,
            container: None,
            provider_id: "p1".into(),
            provider_name: "P1".into(),
            url: "https://cdn.example/v.m3u8".into(),
            kind: "hls".into(),
            headers: Hdrs::default(),
            preferred_quality: Some(1080),
            preferred_format: Some("mp4".into()),
            quality_policy: None,
            allow_below_target: false,
            available_quality: None,
            subtitles: Vec::new(),
            preferred_sub_langs: Vec::new(),
            picked: false,
            fallbacks: Vec::new(),
            tried_providers: Vec::new(),
            tried_urls: Vec::new(),
            failover_notes: Vec::new(),
            attempt_index: 1,
            total_sources: 1,
            poster_url: None,
            backdrop_url: None,
            logo_url: None,
            status,
            stage: None,
            bytes_downloaded: 0,
            total_bytes: None,
            segments_done: None,
            segments_total: None,
            speed_bps: 100,
            eta_sec: Some(5),
            percent: 25.0,
            file_path: None,
            finished: None,
            error: None,
            created_at: 1,
            updated_at: 1,
            media_snapshot: serde_json::json!({}),
        }
    };

    let j1 = mk_job("j_s1e1", "tmdb:tv:1", 1, 1, DownloadStatus::Downloading);
    let (ep_folder, ep_target) = resolve_target_paths(&base, &start_req_from_job(&j1), "mp4");
    std::fs::create_dir_all(&ep_folder).unwrap();
    let part_path = ep_folder.join(format!(
        ".{}.abxpart",
        ep_target.file_name().unwrap().to_string_lossy()
    ));
    std::fs::write(&part_path, b"partial-bytes").unwrap();

    let mut g = ManagerState {
        root: Some(base.clone()),
        jobs: vec![
            j1,
            mk_job("j_s1e2", "tmdb:tv:1", 1, 2, DownloadStatus::Queued),
            mk_job("j_s2e1", "tmdb:tv:1", 2, 1, DownloadStatus::Downloading),
            mk_job("j_done", "tmdb:tv:1", 1, 3, DownloadStatus::Completed),
        ],
        ..Default::default()
    };
    g.queue.push_back("j_s1e2".into());

    // Pause ONLY Season 1 -> pauses j_s1e1 & j_s1e2 while S2 stays Downloading
    let paused_s1 = g.pause_all_locked(Some("tmdb:tv:1"), Some(1));
    assert_eq!(paused_s1.len(), 2);
    assert_eq!(g.jobs[0].status, DownloadStatus::Paused);
    assert_eq!(g.jobs[1].status, DownloadStatus::Paused);
    assert_eq!(g.jobs[2].status, DownloadStatus::Downloading);

    // Resume ONLY Season 1 -> re-queues j_s1e1 & j_s1e2 cleanly
    let (resumed_s1, should_pump) = g.resume_all_locked(Some("tmdb:tv:1"), Some(1));
    assert!(should_pump);
    assert_eq!(resumed_s1.len(), 2);
    assert_eq!(g.queue.len(), 2);

    // Global pause pauses everything non-completed (now including S2)
    let paused_all = g.pause_all_locked(None, None);
    assert_eq!(paused_all.len(), 3);
    assert_eq!(g.jobs[2].status, DownloadStatus::Paused);

    // Cancel only Season 1 of tmdb:tv:1 -> removes j_s1e1 and j_s1e2, preserves S2 and Completed
    let (to_clean_s1, _) = g.cancel_all_locked(Some("tmdb:tv:1"), Some(1));
    for job in &to_clean_s1 {
        cleanup_job_artifacts(job);
    }
    assert!(!part_path.exists());
    let ids: Vec<_> = g.jobs.iter().map(|j| j.id.as_str()).collect();
    assert_eq!(ids, vec!["j_s2e1", "j_done"]);

    // Cancel remaining unscoped -> clears j_s2e1, preserves Completed
    let (to_clean_all, _) = g.cancel_all_locked(None, None);
    for job in &to_clean_all {
        cleanup_job_artifacts(job);
    }
    let ids_final: Vec<_> = g.jobs.iter().map(|j| j.id.as_str()).collect();
    assert_eq!(ids_final, vec!["j_done"]);
    let _ = std::fs::remove_dir_all(&base);
}

#[cfg(windows)]
#[test]
fn remove_keeps_the_entry_when_the_file_is_in_use() {
    use std::os::windows::fs::OpenOptionsExt;
    let base = std::env::temp_dir().join(format!("abixcine_remove_locked_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let dir = base.join("Series").join("Show").join("Season 01");
    std::fs::create_dir_all(&dir).unwrap();
    let ep = dir.join("Show - S01E01.mp4");
    std::fs::write(&ep, b"ep1").unwrap();
    let entry = DownloadedEntry {
        id: "dl_1".into(),
        media_key: "anilist:1".into(),
        canonical_key: "anilist:1".into(),
        title: "Show".into(),
        media_kind: "anime".into(),
        is_film: false,
        year: None,
        season: Some(1),
        episode: Some(1),
        episode_title: None,
        audio: Some("sub".into()),
        quality: None,
        quality_verified: false,
        requested_quality: None,
        video_codec: None,
        container: None,
        web_ready: true,
        audio_codec: None,
        audio_channels: None,
        provider_id: "p".into(),
        provider_name: "P".into(),
        file_path: ep.to_string_lossy().into_owned(),
        file_size: 3,
        subtitle_paths: Vec::new(),
        poster_path: None,
        backdrop_path: None,
        logo_path: None,
        downloaded_at: 1,
        media_snapshot: serde_json::json!({}),
        missing: false,
    };
    let state = StateLock(Mutex::new(ManagerState {
        root: Some(base.clone()),
        items: vec![entry.clone()],
        ..Default::default()
    }));
    let items = || state.lock().items.len();

    // Open with no sharing, as a player holding the file would: the delete fails.
    let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(&ep).unwrap();
    assert!(remove_entry_in(&state, "dl_1", true).is_err());
    assert_eq!(items(), 1, "the entry stays while its file is on disk");
    assert!(ep.exists());
    drop(lock);

    assert!(remove_entry_in(&state, "dl_1", true).is_ok());
    assert_eq!(items(), 0);
    assert!(!ep.exists());
    assert!(!dir.exists(), "emptied season folder pruned");

    // A file already gone counts as deleted.
    state.lock().items = vec![entry];
    assert!(remove_entry_in(&state, "dl_1", true).is_ok());
    assert_eq!(items(), 0);
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn files_deleted_outside_the_app_are_marked_missing_not_forgotten() {
    let base = std::env::temp_dir().join(format!("abixcine_reconcile_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let ep_dir = base.join("Series").join("Andor (2022)").join("Season 01");
    std::fs::create_dir_all(&ep_dir).unwrap();
    let ep1 = ep_dir.join("Andor - S01E01.mp4");
    let ep2 = ep_dir.join("Andor - S01E02.mp4");
    let sub1 = ep_dir.join("Andor - S01E01.en.vtt");
    std::fs::write(&ep1, b"ep1").unwrap();
    std::fs::write(&ep2, b"ep2").unwrap();
    std::fs::write(&sub1, b"WEBVTT").unwrap();

    let mk_entry = |id: &str, ep: u32, path: &Path, subs: Vec<String>| DownloadedEntry {
        id: id.into(),
        media_key: "tmdb:tv:100".into(),
        canonical_key: "tmdb:tv:100".into(),
        title: "Andor".into(),
        media_kind: "tv".into(),
        is_film: false,
        year: Some(2022),
        season: Some(1),
        episode: Some(ep),
        episode_title: None,
        audio: None,
        quality: Some(1080),
        quality_verified: true,
        requested_quality: None,
        video_codec: Some("H.264".into()),
        container: Some("mp4".into()),
        web_ready: true,
        audio_codec: Some("aac".into()),
        audio_channels: Some(2),
        provider_id: "p1".into(),
        provider_name: "P1".into(),
        file_path: path.to_string_lossy().into_owned(),
        file_size: 3,
        subtitle_paths: subs,
        poster_path: None,
        backdrop_path: None,
        logo_path: None,
        downloaded_at: 1000,
        media_snapshot: serde_json::json!({}),
        missing: false,
    };

    let mgr = DownloadManager::new();
    {
        let mut g = mgr.state.lock();
        g.root = Some(base.clone());
        g.items = vec![
            mk_entry("dl_1", 1, &ep1, vec![sub1.to_string_lossy().into_owned()]),
            mk_entry("dl_2", 2, &ep2, Vec::new()),
        ];
    }

    // The viewer deletes ep2 and sub1 in File Explorer: the episode is marked, not forgotten.
    std::fs::remove_file(&ep2).unwrap();
    std::fs::remove_file(&sub1).unwrap();
    let snap = mgr.reconcile_snapshot();
    assert_eq!(snap.root_missing, Some(false));
    assert_eq!(snap.items.iter().map(|it| (it.id.as_str(), it.missing)).collect::<Vec<_>>(), [("dl_1", false), ("dl_2", true)]);
    assert!(snap.items[0].subtitle_paths.is_empty());

    // Put back, it is simply there again.
    std::fs::write(&ep2, b"ep2").unwrap();
    assert!(mgr.reconcile_snapshot().items.iter().all(|it| !it.missing));

    // Moved to another folder inside the downloads folder, tidying finds the same file again.
    let elsewhere = base.join("Sorted by me");
    std::fs::create_dir_all(&elsewhere).unwrap();
    std::fs::rename(&ep2, elsewhere.join(ep2.file_name().unwrap())).unwrap();
    let mut items = mgr.reconcile_snapshot().items;
    assert!(items[1].missing);
    let (_, adopted) = organize_vault_root(&base, &mut items, &mut [], None);
    assert_eq!((adopted, items.len()), (0, 2));
    assert!(!items[1].missing && Path::new(&items[1].file_path).is_file());

    // The whole folder gone (an unplugged drive): nothing is said about its files.
    let before: Vec<bool> = mgr.snapshot().items.iter().map(|it| it.missing).collect();
    std::fs::remove_dir_all(&base).unwrap();
    let snap = mgr.reconcile_snapshot();
    assert_eq!(snap.root_missing, Some(true));
    assert_eq!(snap.items.iter().map(|it| it.missing).collect::<Vec<_>>(), before);
}

#[test]
fn reads_messy_names_without_inventing_anything() {
    let root = Path::new(r"C:\Vault");
    let read = |p: &str| parse_vault_filename(&root.join(p), root);

    let f = read(r"Dune.Part.Two.2024.1080p.WEB-DL.x264-GROUP.mkv");
    assert_eq!((f.title.as_str(), f.year, f.is_film, f.quality, f.media_kind.as_str()), ("Dune Part Two", Some(2024), true, Some(1080), "movie"));

    let e = read(r"[SubsPlease] Sousou no Frieren - 05 (1080p) [A1B2C3D4].mkv");
    assert_eq!((e.title.as_str(), e.season, e.episode, e.is_film, e.media_kind.as_str()), ("Sousou no Frieren", None, Some(5), false, "anime"));

    // A film kept in the Anime folder is a film.
    let f = read(r"Anime\A Silent Voice (2016)\A Silent Voice (2016) [1080p].mkv");
    assert_eq!((f.title.as_str(), f.year, f.is_film, f.media_kind.as_str()), ("A Silent Voice", Some(2016), true, "anime"));
    // One with nothing to go by isn't called a film, or given an episode number.
    let u = read(r"Anime\Creditless Opening.mkv");
    assert_eq!((u.title.as_str(), u.is_film, u.episode), ("Creditless Opening", false, None));

    // Two audio tracks don't make a film anime, and "Individual" doesn't mean dual audio.
    assert_eq!(read(r"Movies\RRR (2022) [Dual Audio] [1080p].mkv").media_kind, "movie");
    assert_eq!(read(r"The Individual (2020).mkv").media_kind, "movie");

    // Numbered files in a season's folder.
    let e = read(r"Fargo\Season 2\07 - Did You Do This.mkv");
    assert_eq!((e.title.as_str(), e.season, e.episode, e.episode_title.as_deref()), ("Fargo", Some(2), Some(7), Some("Did You Do This")));
    let e = read(r"Series\Severance (2022)\Season 01\Severance - S01E02 - Half Loop [1080p].mkv");
    assert_eq!((e.title.as_str(), e.year, e.episode_title.as_deref()), ("Severance", Some(2022), Some("Half Loop")));
    // The year in an episode's name isn't the show's.
    assert_eq!(read(r"Show - S01E03 - 1984 [1080p].mkv").year, None);
}

#[test]
fn a_file_with_no_episode_number_keeps_its_name_and_place() {
    let base = std::env::temp_dir().join(format!("abx_org_unnumbered_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let folder = base.join("Anime").join("Frieren").join("Season 01");
    std::fs::create_dir_all(&folder).unwrap();
    let file = folder.join("Creditless Opening.mkv");
    std::fs::write(&file, b"video").unwrap();
    let mut items = Vec::new();
    let (moved, adopted) = organize_vault_root(&base, &mut items, &mut [], None);
    assert_eq!((moved, adopted), (0, 1));
    assert!(file.is_file(), "it used to be renamed to S01E01");
    assert_eq!((items[0].season, items[0].episode), (Some(1), None));
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn files_put_in_the_folder_are_listed_where_they_are_once_they_have_arrived() {
    let base = std::env::temp_dir().join(format!("abx_adopt_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();
    let file = base.join("Heat.1995.1080p.BluRay.mkv");
    std::fs::write(&file, b"video").unwrap();
    let mut items = Vec::new();
    assert_eq!(adopt_found_files(&base, &mut items, &[], None, true), 0, "still being copied, perhaps");
    let earlier = SystemTime::now() - Duration::from_secs(120);
    std::fs::File::options().write(true).open(&file).unwrap().set_modified(earlier).unwrap();
    assert_eq!(adopt_found_files(&base, &mut items, &[], None, true), 1);
    assert_eq!((items[0].title.as_str(), items[0].year), ("Heat", Some(1995)));
    assert!(file.is_file());
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn the_catalogue_names_a_file_and_can_be_overruled() {
    let root = Path::new(r"C:\Vault");
    let file = r"C:\Vault\Anime\Frieren\Season 01\Frieren - S01E05 [1080p].mkv";
    let mut items = index_with(&["found", "ours"]).items;
    items[0].provider_id = "local-vault".into();
    items[0].file_path = file.into();
    items[0].canonical_key = "local:anime:frieren".into();
    items[1].provider_id = "vix".into();
    let ours = items[1].canonical_key.clone();
    let known: TitleIdentity = serde_json::from_value(serde_json::json!({
        "canonicalKey": "anilist:154587", "mediaKey": "anilist:154587", "title": "Frieren: Beyond Journey's End",
        "mediaKind": "anime", "isFilm": false, "year": 2023, "mediaSnapshot": { "title": "Frieren" },
    }))
    .unwrap();
    let ids = ["found".to_string(), "ours".to_string()];
    // Only files found in the folder: a download already knows what it is.
    assert_eq!(set_identity(root, &mut items, &ids, Some(&known), SavedArt { poster: Some("p.jpg".into()), ..Default::default() }), 1);
    assert_eq!((items[0].canonical_key.as_str(), items[0].year, items[0].poster_path.as_deref()), ("anilist:154587", Some(2023), Some("p.jpg")));
    assert_eq!(items[1].canonical_key, ours);
    // Opening the folder again doesn't put the made-up name back.
    assert_eq!(normalize_local_vault_entries(root, &mut items), 0);
    // "Not this title": back to what the name says.
    assert_eq!(set_identity(root, &mut items, &ids, None, SavedArt::default()), 1);
    assert_eq!((items[0].canonical_key.as_str(), items[0].title.as_str(), items[0].episode), ("local:anime:frieren", "Frieren", Some(5)));
    assert!(items[0].poster_path.is_none());
}

#[test]
fn master_playlist_normalizes_cinemascope_and_infers_untagged_uri_quality() {
    let m3u8 = "#EXTM3U\n\
            #EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1138x640\n\
            low.m3u8\n\
            #EXT-X-STREAM-INF:BANDWIDTH=5200000,RESOLUTION=1920x804\n\
            cinemascope.m3u8\n\
            #EXT-X-STREAM-INF:BANDWIDTH=2600000\n\
            stream_720p.m3u8\n";
    let (variants, _) = parse_master_playlist(m3u8, "https://cdn.example/master.m3u8").unwrap();
    assert_eq!(variants[0].height, Some(640));
    assert_eq!(variants[1].height, Some(1080));
    assert_eq!(variants[2].height, Some(720));
    assert_eq!(select_hls_variant(&variants, Some(1080)).and_then(|v| v.height), Some(1080));
    assert_eq!(select_hls_variant(&variants, Some(720)).and_then(|v| v.height), Some(720));
}

#[test]
fn parses_master_playlist_subtitle_renditions_and_groups() {
    let master = r#"#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="eng",DEFAULT=YES,AUTOSELECT=YES,URI="subs/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Signs & Songs",LANGUAGE="eng",FORCED=YES,URI="subs/en_forced.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,SUBTITLES="subs"
1080p/index.m3u8
"#;
    let (variants, _audios, subs) =
        parse_master_playlist_full(master, "https://cdn.example/master.m3u8").unwrap();
    assert_eq!(variants[0].subtitles_group.as_deref(), Some("subs"));
    assert_eq!(subs.len(), 2);
    assert_eq!(subs[0].group_id, "subs");
    assert_eq!(subs[0].language.as_deref(), Some("eng"));
    assert_eq!(subs[0].uri, "https://cdn.example/subs/en.m3u8");
    assert!(subs[0].is_default && subs[0].autoselect && !subs[0].forced);
    assert!(subs[1].forced);
}

#[test]
fn stitches_vtt_segments_and_deduplicates_boundary_cues() {
    let seg1 = "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nFirst line\n\n00:00:04.000 --> 00:00:06.000\nBoundary cue";
    let seg2 = "\u{feff}WEBVTT\nKind: captions\nLanguage: en\n\n00:00:04.000 --> 00:00:06.000\nBoundary cue\n\n00:00:07.000 --> 00:00:09.000\nNext line";
    let merged = stitch_vtt_segments(&[seg1.to_string(), seg2.to_string()]);
    assert!(merged.starts_with("WEBVTT\n\n"));
    assert_eq!(merged.matches("WEBVTT").count(), 1);
    assert_eq!(merged.matches("X-TIMESTAMP-MAP").count(), 0);
    assert_eq!(merged.matches("Boundary cue").count(), 1);
    assert!(merged.contains("First line"));
    assert!(merged.contains("Next line"));
}

#[test]
fn rejects_html_error_pages_and_infers_subtitle_extension() {
    assert!(looks_like_html_error(b"<!DOCTYPE html><html><title>403 Forbidden</title></html>"));
    assert!(looks_like_html_error(b"\xef\xbb\xbf  <html><body>Blocked</body></html>"));
    assert!(!looks_like_html_error(b"WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello"));
    assert_eq!(infer_ext_from_content(b"WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi", "srt"), "vtt");
    assert_eq!(infer_ext_from_content(b"[Script Info]\nTitle: Anime\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Yo", "vtt"), "ass");
    assert_eq!(infer_ext_from_content(b"1\n00:00:01,000 --> 00:00:02,000\nHi", "vtt"), "srt");
}

#[test]
fn writes_inline_content_subtitles_and_preserves_across_failover() {
    let dir = std::env::temp_dir().join(format!("abixcine_sub_inline_test_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let video = dir.join("Show - S01E01 [1080p].mp4");
    std::fs::write(&video, b"fake-video").unwrap();

    let inline_sub = DownloadSubtitleReq {
        lang: "en".into(),
        label: "English (Online)".into(),
        url: "https://subs.example/en.srt".into(),
        format: Some("srt".into()),
        headers: None,
        is_forced: Some(false),
        is_hearing_impaired: Some(false),
        content: Some("1\n00:00:01,000 --> 00:00:03,000\nInline offline subtitle\n".into()),
    };

    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let written = rt.block_on(download_sidecar_subtitles(
        &video,
        std::slice::from_ref(&inline_sub),
        &[],
        &Hdrs::default(),
        &["en".into()],
    ));
    assert_eq!(written.len(), 1);
    assert!(written[0].ends_with(".en.srt"));
    assert!(std::fs::read_to_string(&written[0]).unwrap().contains("Inline offline subtitle"));

    let merged = merge_subtitles_for_failover(&[inline_sub], Vec::new());
    assert_eq!(merged.len(), 1);
    assert!(merged[0].content.is_some());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn discovers_sidecars_in_same_folder_and_subs_subfolder() {
    let dir = std::env::temp_dir().join(format!("abixcine_discover_subs_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let subs_dir = dir.join("Subs");
    std::fs::create_dir_all(&subs_dir).unwrap();
    let video = dir.join("Dune Part Two (2024) [1080p].mkv");
    let matching_sidecar = dir.join("Dune Part Two (2024) [1080p].en.ass");
    let subfolder_sidecar = subs_dir.join("English.srt");
    std::fs::write(&video, b"vid").unwrap();
    std::fs::write(&matching_sidecar, b"[Script Info]\n").unwrap();
    std::fs::write(&subfolder_sidecar, b"1\n00:00:01,000 --> 00:00:02,000\nHi\n").unwrap();

    let found = discover_sidecars_for_video(&video);
    assert_eq!(found.len(), 2);
    assert!(found.iter().any(|p| p.ends_with("Dune Part Two (2024) [1080p].en.ass")));
    assert!(found.iter().any(|p| p.ends_with("English.srt")));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn normalizes_preferred_format_and_selects_dash_video_stream_by_cap() {
    assert_eq!(normalize_preferred_format(Some("mkv")), "mkv");
    assert_eq!(normalize_preferred_format(Some("MKV")), "mkv");
    assert_eq!(normalize_preferred_format(Some("matroska")), "mkv");
    assert_eq!(normalize_preferred_format(Some("mp4")), "mp4");
    assert_eq!(normalize_preferred_format(None), "mp4");
    assert_eq!(container_from_path(Path::new("C:/Vault/movie.MKV")), "mkv");
    assert_eq!(container_from_path(Path::new("C:/Vault/movie.mp4")), "mp4");

    let streams = vec![
        (0usize, Some(480u32), 800_000u64),
        (1, Some(720), 2_200_000),
        (2, Some(1080), 4_800_000),
        (3, Some(2160), 14_000_000),
    ];
    assert_eq!(select_ffprobe_video_stream(&streams, Some(720)), Some((1, Some(720))));
    assert_eq!(select_ffprobe_video_stream(&streams, Some(1080)), Some((2, Some(1080))));
    assert_eq!(select_ffprobe_video_stream(&streams, Some(360)), Some((0, Some(480))));
    assert_eq!(select_ffprobe_video_stream(&streams, None), Some((3, Some(2160))));
}

#[test]
fn quality_consistency_guards_prevent_token_false_positives_and_overshoot() {
    // CDN token with "4k" must never override explicit "480p" path.
    assert_eq!(
        infer_height_from_hint(None, "https://cdn.example/v4k9a/480p.m3u8?tok=1080abc"),
        Some(480)
    );
    assert_eq!(
        infer_height_from_hint(Some("1080p HD"), "https://cdn.example/stream.m3u8"),
        Some(1080)
    );
    // Bandwidth-only HLS honors 480p / 720p cap instead of picking max bandwidth.
    let bw_only = vec![
        HlsVariant { uri: "low.m3u8".into(), bandwidth: 950_000, height: None, audio_group: None, subtitles_group: None },
        HlsVariant { uri: "mid.m3u8".into(), bandwidth: 2_800_000, height: None, audio_group: None, subtitles_group: None },
        HlsVariant { uri: "hi.m3u8".into(), bandwidth: 7_500_000, height: None, audio_group: None, subtitles_group: None },
    ];
    assert_eq!(select_hls_variant(&bw_only, Some(480)).unwrap().uri, "low.m3u8");
    assert_eq!(select_hls_variant(&bw_only, Some(720)).unwrap().uri, "mid.m3u8");
    assert_eq!(select_hls_variant(&bw_only, Some(1080)).unwrap().uri, "hi.m3u8");

    // Untagged high-bitrate rendition beats a lone 480p tag when user wants 1080p.
    let mixed = vec![
        HlsVariant { uri: "sd.m3u8".into(), bandwidth: 800_000, height: Some(480), audio_group: None, subtitles_group: None },
        HlsVariant { uri: "hd.m3u8".into(), bandwidth: 4_800_000, height: None, audio_group: None, subtitles_group: None },
    ];
    assert_eq!(select_hls_variant(&mixed, Some(1080)).unwrap().uri, "hd.m3u8");

    // Closer quality helper prefers <= target highest, else lowest > target.
    assert!(is_closer_quality_to_target(720, 480, 1080));
    assert!(is_closer_quality_to_target(720, 1080, 720));
    assert!(is_closer_quality_to_target(1080, 2160, 720));
}

#[test]
fn finds_episode_markers_in_common_release_names() {
    let m = |t: &str| find_episode_marker(t, true, true).map(|m| (m.season, m.episode));
    assert_eq!(m("Silo - S03E07 - Radio [1080p]"), Some((Some(3), 7)));
    assert_eq!(m("S01 E02 - Witch Hat Atelier [Sub] [1080p]"), Some((Some(1), 2)));
    assert_eq!(m("show.s1.e12.720p"), Some((Some(1), 12)));
    assert_eq!(m("Tanya The Evil S02 - 10 [Sub]"), Some((Some(2), 10)));
    assert_eq!(m("Tanya The Evil S2 - 11"), Some((Some(2), 11)));
    assert_eq!(m("Fleabag 1x02"), Some((Some(1), 2)));
    assert_eq!(m("EP09"), Some((None, 9)));
    assert_eq!(m("Frieren - 12 [Sub]"), Some((None, 12)));
    assert_eq!(m("Dune Part Two (2024) [1080p]"), None);
    assert_eq!(m("Blade Runner - 2049"), None);
    assert_eq!(find_episode_marker("Star Wars Episode 1", false, false), None);
}

#[test]
fn rereads_old_adoptions_and_groups_local_shows_under_one_key() {
    let root = Path::new(r"C:\Vault");
    let mk = |path: &str, title: &str, kind: &str| DownloadedEntry {
        id: format!("adopted_{title}"),
        media_key: format!("local:adopted_{title}"),
        canonical_key: format!("local:adopted_{title}"),
        title: title.into(),
        media_kind: kind.into(),
        is_film: true,
        year: None,
        season: None,
        episode: None,
        episode_title: None,
        audio: None,
        quality: None,
        quality_verified: false,
        requested_quality: None,
        video_codec: None,
        container: None,
        web_ready: true,
        audio_codec: None,
        audio_channels: None,
        provider_id: "local-vault".into(),
        provider_name: "Local Vault".into(),
        file_path: path.into(),
        file_size: 0,
        subtitle_paths: vec![],
        poster_path: None,
        backdrop_path: None,
        logo_path: None,
        downloaded_at: 0,
        media_snapshot: serde_json::json!({}),
        missing: false,
    };
    let mut items = vec![
        mk(r"C:\Vault\Movies\S01 E02 - Witch Hat Atelier\S01 E02 - Witch Hat Atelier [Sub] [1080p].mkv", "S01 E02 - Witch Hat Atelier", "anime"),
        mk(r"C:\Vault\Movies\S01 E03 - Witch Hat Atelier\S01 E03 - Witch Hat Atelier [Sub] [1080p].mkv", "S01 E03 - Witch Hat Atelier", "anime"),
        mk(r"C:\Vault\Movies\Tanya The Evil S02 - 10\Tanya The Evil S02 - 10 [Sub] [1080p].mkv", "Tanya The Evil S02 - 10", "anime"),
        mk(r"C:\Vault\Movies\Tanya The Evil S2 - 11\Tanya The Evil S2 - 11 [Sub] [1080p].mkv", "Tanya The Evil S2 - 11", "anime"),
        mk(r"C:\Vault\Movies\What Is Chernobyl (2019)\What Is Chernobyl (2019) [1080p].mkv", "What Is Chernobyl", "movie"),
    ];
    assert!(normalize_local_vault_entries(root, &mut items) > 0);
    assert_eq!(items[0].title, "Witch Hat Atelier");
    assert_eq!((items[0].season, items[0].episode, items[0].is_film), (Some(1), Some(2), false));
    assert_eq!(items[0].canonical_key, items[1].canonical_key);
    assert_eq!(items[0].canonical_key, "local:anime:witch-hat-atelier");
    assert_eq!(items[2].title, "Tanya The Evil");
    assert_eq!((items[3].season, items[3].episode), (Some(2), Some(11)));
    assert_eq!(items[2].canonical_key, items[3].canonical_key);
    assert!(items[4].is_film);
    assert_eq!(items[4].episode, None);
    // Idempotent.
    assert_eq!(normalize_local_vault_entries(root, &mut items), 0);
}

#[test]
fn parses_vault_filenames_and_organizes_stray_files_into_canonical_dirs() {
    let base = std::env::temp_dir().join(format!("abx_org_vault_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();

    let stray_movie = base.join("Dune Part Two (2024) [1080p].mp4");
    let stray_ep = base.join("Severance - S01E02 [720p].mkv");
    let stray_sub = base.join("Severance - S01E02 [720p].en.srt");
    std::fs::write(&stray_movie, b"moviebytes").unwrap();
    std::fs::write(&stray_ep, b"epbytes").unwrap();
    std::fs::write(&stray_sub, b"1\n00:00:01,000 --> 00:00:02,000\nSub\n").unwrap();

    let parsed_ep = parse_vault_filename(&stray_ep, &base);
    assert_eq!(parsed_ep.title, "Severance");
    assert_eq!(parsed_ep.season, Some(1));
    assert_eq!(parsed_ep.episode, Some(2));
    assert!(!parsed_ep.is_film);

    let mut items = Vec::new();
    let mut jobs = Vec::new();
    let (moved, adopted) = organize_vault_root(&base, &mut items, &mut jobs, None);
    assert_eq!(adopted, 2);
    assert!(moved >= 3);

    let canon_movie = base.join("Movies").join("Dune Part Two (2024)").join("Dune Part Two (2024) [1080p].mp4");
    let canon_ep = base.join("Series").join("Severance").join("Season 01").join("Severance - S01E02 [720p].mkv");
    let canon_sub = base.join("Series").join("Severance").join("Season 01").join("Severance - S01E02 [720p].en.srt");
    assert!(canon_movie.is_file());
    assert!(canon_ep.is_file());
    assert!(canon_sub.is_file());

    // Second pass should be a clean idempotent no-op.
    let (moved2, adopted2) = organize_vault_root(&base, &mut items, &mut jobs, None);
    assert_eq!(moved2, 0);
    assert_eq!(adopted2, 0);

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn is_media_web_ready_checks_container_codecs_and_channels() {
    assert!(is_media_web_ready("mp4", Some("h264"), Some("aac"), Some(2)));
    assert!(is_media_web_ready("mp4", Some("vp9"), Some("mp3"), Some(2)));
    assert!(is_media_web_ready("mp4", Some("h264"), Some("aac"), Some(6)));
    assert!(is_media_web_ready("mp4", Some("hevc"), Some("aac"), Some(2)));
    assert!(is_media_web_ready("mkv", Some("h264"), Some("aac"), Some(2)));
    assert!(is_media_web_ready("mkv", Some("vp9"), Some("opus"), Some(6)));
    assert!(!is_media_web_ready("mp4", Some("h264"), Some("ac3"), Some(2)));
    assert!(!is_media_web_ready("mkv", Some("h264"), Some("eac3"), Some(6)));
    assert!(!is_media_web_ready("mkv", Some("h264"), Some("dts"), Some(6)));
    assert!(!is_media_web_ready("avi", Some("h264"), Some("aac"), Some(2)));
}

#[test]
fn normalizes_quality_policy_and_serializes_awaiting_quality_status() {
    assert_eq!(normalize_quality_policy(None), "ask");
    assert_eq!(normalize_quality_policy(Some("unknown")), "ask");
    assert_eq!(normalize_quality_policy(Some("ASK")), "ask");
    assert_eq!(normalize_quality_policy(Some("strict")), "strict");
    assert_eq!(normalize_quality_policy(Some("best")), "best");
    assert_eq!(serde_json::to_string(&DownloadStatus::AwaitingQuality).unwrap(), "\"awaitingQuality\"");
}

#[test]
fn preserves_hls_segments_across_volatile_token_refreshes() {
    let old = HlsWorkState {
        video_playlist_url: "https://cdn.example/show/1080p/index.m3u8?exp=100&sig=abc".into(),
        audio_playlist_url: None,
        video: HlsMediaPlaylist {
            target_duration: 6,
            media_sequence: 0,
            segments: vec![
                HlsSegment {
                    index: 0,
                    uri: "https://cdn.example/s0.ts".into(),
                    duration: 6.0,
                    byte_range: None,
                    discontinuity: false,
                    map_uri: None,
                    map_range: None,
                    key: None,
                },
                HlsSegment {
                    index: 1,
                    uri: "https://cdn.example/s1.ts".into(),
                    duration: 6.0,
                    byte_range: None,
                    discontinuity: false,
                    map_uri: None,
                    map_range: None,
                    key: None,
                },
            ],
        },
        audio: None,
        selected_height: Some(1080),
        selected_bandwidth: None,
        available_heights: vec![1080],
        preferred_quality: Some(1080),
        subtitles: Vec::new(),
    };
    assert!(!should_purge_hls_segments_on_refresh(
        &old,
        2,
        Some(1080),
        "https://cdn.example/show/1080p/index.m3u8?exp=200&sig=def"
    ));
    assert!(should_purge_hls_segments_on_refresh(
        &old,
        2,
        Some(720),
        "https://cdn.example/show/720p/index.m3u8?exp=200&sig=def"
    ));
    assert!(should_purge_hls_segments_on_refresh(
        &old,
        3,
        Some(1080),
        "https://cdn.example/show/1080p/index.m3u8?exp=200&sig=def"
    ));
}
fn quality_job(policy: &str, target: u32) -> DownloadJob {
    serde_json::from_value(serde_json::json!({
        "id": "dl_q", "root": "C:/Downloads", "mediaKey": "anilist:1", "canonicalKey": "anilist:1",
        "title": "Show", "mediaKind": "tv", "isFilm": false, "season": 1, "episode": 3,
        "providerId": "p1", "providerName": "Server One", "url": "https://cdn.example/v.m3u8",
        "kind": "hls", "preferredQuality": target, "qualityPolicy": policy,
        "status": "queued", "bytesDownloaded": 0, "speedBps": 0, "percent": 0.0,
        "createdAt": 1, "updatedAt": 1
    }))
    .expect("job json")
}

#[test]
fn a_different_resolution_is_never_taken_silently_unless_policy_is_best() {
    // Lower than asked: held ("ask"), failed ("strict"), accepted ("best").
    assert!(should_reject_quality_mismatch(&quality_job("ask", 1080), 720, 1080));
    assert!(should_reject_quality_mismatch(&quality_job("strict", 1080), 720, 1080));
    assert!(!should_reject_quality_mismatch(&quality_job("best", 1080), 720, 1080));
    // Higher than asked: the same rule. A 720p season must not come out partly 1080p.
    assert!(should_reject_quality_mismatch(&quality_job("ask", 720), 1080, 720));
    assert!(should_reject_quality_mismatch(&quality_job("strict", 720), 1080, 720));
    assert!(!should_reject_quality_mismatch(&quality_job("best", 720), 1080, 720));
    // The exact resolution is always accepted.
    assert!(!should_reject_quality_mismatch(&quality_job("ask", 720), 720, 720));
    // "best" looks at the other servers first, except when the viewer picked this one.
    let mut job = quality_job("best", 1080);
    job.fallbacks = vec![DownloadFallbackSource { quality: Some(1080), ..backup("https://cdn.example/b.mp4") }];
    assert!(should_reject_quality_mismatch(&job, 720, 1080));
    job.picked = true;
    assert!(!should_reject_quality_mismatch(&job, 720, 1080));
    job.quality_policy = Some("ask".into());
    assert!(should_reject_quality_mismatch(&job, 720, 1080));
}

#[test]
fn requested_quality_survives_and_older_jobs_fall_back_to_the_target() {
    let job = quality_job("ask", 1080);
    assert_eq!(job.requested_quality, None, "older saved jobs have no requestedQuality");
    assert_eq!(DownloadJobView::from(&job).requested_quality, Some(1080));

    let mut approved = job.clone();
    approved.requested_quality = Some(1080);
    approved.preferred_quality = Some(720); // user approved the lower quality
    let v = DownloadJobView::from(&approved);
    assert_eq!(v.requested_quality, Some(1080));
    assert_eq!(v.preferred_quality, Some(720));
}

fn store_dir(name: &str) -> PathBuf {
    let base = std::env::temp_dir().join(format!("abixcine_{name}_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(meta_dir(&base)).unwrap();
    base
}

fn index_with(ids: &[&str]) -> IndexStore {
    let items = ids
        .iter()
        .map(|id| {
            serde_json::from_value(serde_json::json!({
                "id": id, "mediaKey": "tmdb:movie:1", "canonicalKey": "tmdb:movie:1", "title": "T",
                "mediaKind": "movie", "isFilm": true, "providerId": "p", "providerName": "P",
                "filePath": format!("C:/V/{id}.mp4"), "fileSize": 1, "downloadedAt": 1
            }))
            .unwrap()
        })
        .collect();
    IndexStore { items }
}

fn ids(store: &IndexStore) -> Vec<&str> {
    store.items.iter().map(|i| i.id.as_str()).collect()
}

/// Contents of the files that were set aside.
fn set_aside(root: &Path) -> Vec<Vec<u8>> {
    std::fs::read_dir(meta_dir(root))
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().contains(".damaged-"))
        .map(|e| std::fs::read(e.path()).unwrap())
        .collect()
}

#[test]
fn a_missing_index_is_a_first_run() {
    let root = store_dir("store_missing");
    let (idx, origin) = load_index(&root).unwrap();
    assert!(idx.items.is_empty());
    assert_eq!(origin, StoreOrigin::Current);
    assert_eq!(store_notice(StoreOrigin::Current, origin), None);
    assert!(set_aside(&root).is_empty());
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_damaged_index_loads_its_backup_and_is_set_aside() {
    let root = store_dir("store_damaged");
    let path = index_path(&root);
    save_store(&path, &index_with(&["a"])).unwrap();
    save_store(&path, &index_with(&["a", "b"])).unwrap();
    assert_eq!(ids(&load_index(&root).unwrap().0), ["a", "b"]);

    // What a power cut leaves behind: the right length, all zeros.
    std::fs::write(&path, [0u8; 64]).unwrap();
    let (idx, origin) = load_index(&root).unwrap();
    assert_eq!(ids(&idx), ["a"], "the version before the last save");
    assert_eq!(origin, StoreOrigin::Backup);
    assert!(store_notice(StoreOrigin::Current, origin).is_some());
    assert_eq!(set_aside(&root), [vec![0u8; 64]]);

    // The save that follows start-up must not turn the damaged file into the backup.
    save_store(&path, &idx).unwrap();
    assert_eq!(ids(&load_index(&root).unwrap().0), ["a"]);
    assert!(matches!(read_store::<IndexStore>(&store_backup_path(&path)), StoreRead::Ok(_)));
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_damaged_index_without_a_backup_is_kept_aside() {
    let root = store_dir("store_lost");
    let path = index_path(&root);
    std::fs::write(&path, b"{\"items\":[{\"id\":").unwrap();
    std::fs::write(store_backup_path(&path), b"").unwrap();
    let (idx, origin) = load_index(&root).unwrap();
    assert!(idx.items.is_empty());
    assert_eq!(origin, StoreOrigin::Lost);
    save_store(&path, &idx).unwrap();
    save_store(&path, &idx).unwrap();
    let mut kept = set_aside(&root);
    kept.sort();
    assert_eq!(kept, [b"".to_vec(), b"{\"items\":[{\"id\":".to_vec()]);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn an_older_copy_never_replaces_a_newer_one() {
    let root = store_dir("store_order");
    let path = index_path(&root);
    let (first, second) = (next_store_order(), next_store_order());
    save_store_copy(&path, &index_with(&["a", "b"]), second).unwrap();
    save_store_copy(&path, &index_with(&["a"]), first).unwrap();
    assert_eq!(ids(&load_index(&root).unwrap().0), ["a", "b"]);
    let _ = std::fs::remove_dir_all(&root);
}

/// The disk is waited for after the lock is released, and unlocking returns only once it is done.
#[test]
fn a_slow_disk_does_not_hold_the_state_lock() {
    let root = store_dir("store_unlock");
    let state = Arc::new(StateLock(Mutex::new(ManagerState { root: Some(root.clone()), ..Default::default() })));
    // Whoever holds this makes every save wait, as a slow drive would.
    let disk = STORE_SAVED.lock().unwrap_or_else(|e| e.into_inner());
    let saver = std::thread::spawn({
        let state = state.clone();
        move || {
            let mut g = state.lock();
            g.items = index_with(&["a"]).items;
            g.save_on_unlock();
        }
    });
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn({
        let state = state.clone();
        move || loop {
            if !state.lock().items.is_empty() {
                let _ = tx.send(());
                return;
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    });
    let seen = rx.recv_timeout(Duration::from_secs(10));
    let still_saving = !saver.is_finished();
    drop(disk);
    saver.join().unwrap();
    assert!(seen.is_ok(), "the state stayed locked while the list was being saved");
    assert!(still_saving, "unlocking must wait for the save");
    assert_eq!(ids(&load_index(&root).unwrap().0), ["a"]);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_late_save_does_not_bring_back_a_moved_list() {
    let root = store_dir("store_moved");
    let path = index_path(&root);
    save_store(&path, &index_with(&["a"])).unwrap();
    let late = next_store_order();
    remove_store(&path);
    save_store_copy(&path, &index_with(&["a"]), late).unwrap();
    assert!(!path.exists() && !store_backup_path(&path).exists());
    // Moving back there later saves as usual.
    save_store(&path, &index_with(&["b"])).unwrap();
    assert_eq!(ids(&load_index(&root).unwrap().0), ["b"]);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn saving_the_same_again_keeps_the_backup_useful() {
    let root = store_dir("store_same");
    let path = index_path(&root);
    save_store(&path, &index_with(&["a"])).unwrap();
    save_store(&path, &index_with(&["a", "b"])).unwrap();
    save_store(&path, &index_with(&["a", "b"])).unwrap();
    let StoreRead::Ok(backup) = read_store::<IndexStore>(&store_backup_path(&path)) else { panic!("no backup") };
    assert_eq!(ids(&backup), ["a"]);
    // Damaged since: the same contents are written again.
    std::fs::write(&path, b"").unwrap();
    save_store(&path, &index_with(&["a", "b"])).unwrap();
    assert_eq!(ids(&load_index(&root).unwrap().0), ["a", "b"]);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_save_cut_short_between_its_renames_loads_the_backup() {
    let root = store_dir("store_between");
    let path = index_path(&root);
    save_store(&path, &index_with(&["a"])).unwrap();
    std::fs::rename(&path, store_backup_path(&path)).unwrap();
    let (idx, origin) = load_index(&root).unwrap();
    assert_eq!((ids(&idx), origin), (vec!["a"], StoreOrigin::Backup));
    let _ = std::fs::remove_dir_all(&root);
}

/// A list another program holds open may be perfectly fine: loading fails, and nothing changes.
#[cfg(windows)]
#[test]
fn an_index_in_use_is_left_alone() {
    use std::os::windows::fs::OpenOptionsExt;
    let root = store_dir("store_locked");
    let path = index_path(&root);
    save_store(&path, &index_with(&["a"])).unwrap();
    for with_backup in [false, true] {
        if with_backup {
            save_store(&path, &index_with(&["a", "b"])).unwrap();
        }
        let before = std::fs::read(&path).unwrap();
        let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
        assert!(load_index(&root).unwrap_err().starts_with("The download list can't be read"));
        drop(lock);
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert!(set_aside(&root).is_empty());
    }
    assert_eq!(ids(&load_index(&root).unwrap().0), ["a", "b"]);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn saving_from_many_threads_leaves_a_whole_file() {
    let root = store_dir("store_threads");
    let path = index_path(&root);
    std::thread::scope(|sc| {
        for t in 0..4 {
            let path = &path;
            sc.spawn(move || {
                let many: Vec<String> = (0..(t + 1) * 20).map(|n| format!("{t}-{n}")).collect();
                let refs: Vec<&str> = many.iter().map(String::as_str).collect();
                for _ in 0..10 {
                    save_store(path, &index_with(&refs)).unwrap();
                }
            });
        }
    });
    for p in [path.clone(), store_backup_path(&path)] {
        assert!(matches!(read_store::<IndexStore>(&p), StoreRead::Ok(_)), "{}", p.display());
    }
    let _ = std::fs::remove_dir_all(&root);
}

fn staged(id: &str, status: DownloadStatus, stage: &str) -> DownloadJob {
    DownloadJob { id: id.into(), status, stage: Some(stage.into()), ..quality_job("best", 1080) }
}

#[test]
fn a_folder_move_keeps_finished_files_and_what_changed_meanwhile() {
    let (old, new) = (Path::new("C:/Old"), Path::new("D:/New"));
    let mut arrived = staged("arrived", DownloadStatus::Paused, MOVE_PAUSE_STAGE);
    arrived.root = "C:/Old".into();
    arrived.finished = Some(FinishedFile { path: "C:/Old/Movies/.film.mp4.abxpart".into(), subtitles: Vec::new() });
    let mut g = ManagerState {
        root: Some(old.into()),
        // "added" was put in the queue while the files moved.
        jobs: vec![staged("added", DownloadStatus::Queued, "Queued"), arrived],
        queue: ["added".to_string()].into(),
        ..Default::default()
    };
    g.finish_move_locked(old, new, Vec::new(), vec![staged("arrived", DownloadStatus::Failed, "Old copy"), staged("there", DownloadStatus::Failed, "Failed")]);
    assert_eq!(g.jobs.iter().map(|j| j.id.as_str()).collect::<Vec<_>>(), ["added", "arrived", "there"]);
    assert_eq!(g.queue, ["added"]);
    assert!(g.jobs[..2].iter().all(|j| Path::new(&j.root) == new));
    let kept = &g.jobs[1].finished.as_ref().unwrap().path;
    assert_eq!(Path::new(kept), new.join("Movies/.film.mp4.abxpart"));
}

#[test]
fn nothing_starts_while_the_folder_moves() {
    let mgr = Arc::new(DownloadManager::new());
    {
        let mut g = mgr.state.lock();
        g.moving = true;
        g.queue.push_back("later".into());
    }
    mgr.pump();
    assert_eq!(mgr.state.lock().queue.len(), 1);
    drop(MoveHold(&mgr));
    let g = mgr.state.lock();
    assert!(!g.moving && g.queue.is_empty());
}

#[test]
fn only_jobs_the_app_interrupted_resume_and_only_once() {
    let mut g = ManagerState {
        // Newest first, as `enqueue` keeps them.
        jobs: vec![
            staged("ep3", DownloadStatus::Paused, RESTART_PAUSE_STAGE),
            staged("viewer", DownloadStatus::Paused, "Paused"),
            staged("viewer_finishing", DownloadStatus::Paused, "Paused (awaiting finish)"),
            staged("moved", DownloadStatus::Paused, MOVE_PAUSE_STAGE),
            staged("failed", DownloadStatus::Failed, "Failed"),
            staged("asking", DownloadStatus::AwaitingQuality, "No 4K found"),
            staged("done", DownloadStatus::Completed, "Saved offline"),
            staged("ep2", DownloadStatus::Paused, RESTART_PAUSE_STAGE),
            staged("ep1", DownloadStatus::Paused, RESTART_PAUSE_STAGE),
        ],
        ..Default::default()
    };

    // Smart Offline asks for one of its own first...
    let (views, pump) = g.resume_interrupted_locked(Some(&["ep2".into(), "viewer".into()]));
    assert_eq!(views.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(), ["ep2"]);
    assert!(pump);
    // ...then the start-up resume takes the rest, oldest first, and leaves that one alone.
    let (views, _) = g.resume_interrupted_locked(None);
    assert_eq!(views.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(), ["ep1", "moved", "ep3"]);
    assert_eq!(g.queue, ["ep2", "ep1", "moved", "ep3"]);
    let (views, pump) = g.resume_interrupted_locked(None);
    assert!(views.is_empty() && !pump);
    assert_eq!(g.queue.len(), 4);
    assert_eq!(g.jobs[1].status, DownloadStatus::Paused);
    assert_eq!(g.jobs[1].stage.as_deref(), Some("Paused"));
}

#[test]
fn closing_the_app_keeps_the_viewers_own_pauses() {
    let mut g = ManagerState {
        jobs: vec![
            staged("running", DownloadStatus::Downloading, "Downloading file…"),
            staged("waiting", DownloadStatus::Queued, "Queued"),
            staged("viewer", DownloadStatus::Paused, "Paused"),
            staged("viewer_stopping", DownloadStatus::Remuxing, "Remuxing container…"),
        ],
        ..Default::default()
    };
    let (running, stopping) = (JobSignals::default(), JobSignals::default());
    stopping.signal_pause();
    g.active.insert("running".into(), running.clone());
    g.active.insert("viewer_stopping".into(), stopping.clone());

    // The window's close and destroy events both end up here.
    g.pause_for_exit_locked();
    g.jobs[0].status = DownloadStatus::Remuxing;
    g.pause_for_exit_locked();

    let stages: Vec<_> = g.jobs.iter().map(|j| (j.status, j.stage.as_deref().unwrap())).collect();
    assert_eq!(
        stages,
        [
            (DownloadStatus::Paused, RESTART_PAUSE_STAGE),
            (DownloadStatus::Paused, RESTART_PAUSE_STAGE),
            (DownloadStatus::Paused, "Paused"),
            (DownloadStatus::Paused, "Paused"),
        ]
    );
    // What each worker writes when it stops agrees.
    assert_eq!(running.paused_stage("Paused"), RESTART_PAUSE_STAGE);
    assert_eq!(stopping.paused_stage("Paused"), "Paused");
    // Running again clears it.
    running.signal_resume_pending();
    running.signal_pause();
    assert_eq!(running.paused_stage("Paused"), "Paused");
}

#[test]
fn an_expired_link_is_not_glued_to_the_saved_part() {
    const GB: u64 = 1 << 30;
    // The same file goes on.
    assert!(!resumed_link_changed(GB, GB / 2, 206, Some(GB)));
    assert!(!resumed_link_changed(GB, GB / 2, 206, None));
    // A different file, or one shorter than what we already have.
    assert!(resumed_link_changed(GB, GB / 2, 206, Some(3_000_000)));
    assert!(resumed_link_changed(GB, GB / 2, 416, None));
    assert!(resumed_link_changed(GB, GB / 2, 200, Some(3_000_000)));
    // No partial answers: it starts over. All of it already saved: the old 416 path handles it.
    assert!(!resumed_link_changed(GB, GB / 2, 200, Some(GB)));
    assert!(!resumed_link_changed(GB, GB, 416, None));
    // Refusals have their own handling.
    assert!(!resumed_link_changed(GB, GB / 2, 403, Some(120)));
}

/* ---- downloads against a local server ---- */

fn header<'a>(request: &'a str, name: &str) -> Option<&'a str> {
    request.lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        k.eq_ignore_ascii_case(name).then(|| v.trim())
    })
}

#[test]
fn an_oversized_reply_is_dropped_while_it_arrives() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let server = TestServer::start(0, |req| {
        let mut res = if req.starts_with("GET /told ") {
            b"HTTP/1.1 200 OK\r\nContent-Length: 3000000\r\nConnection: close\r\n\r\n".to_vec()
        } else {
            // No length: it just keeps coming.
            b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".to_vec()
        };
        res.extend(vec![b'x'; 3_000_000]);
        res
    });
    tauri::async_runtime::block_on(async {
        for (path, max, fits) in [("told", 1024 * 1024, false), ("untold", 1024 * 1024, false), ("told", 3_000_000, true), ("untold", 3_000_000, true)] {
            let res = reqwest::get(format!("http://127.0.0.1:{}/{path}", server.port)).await.unwrap();
            let got = stream::body_up_to(res, max).await;
            assert_eq!(got.as_ref().is_ok_and(|b| b.len() == 3_000_000), fits, "{path} {max}");
            assert_eq!(got.is_err(), !fits, "{path} {max}");
        }
    });
}

/// Answers each request with the bytes `answer` makes of it, then closes. Stops when dropped.
struct TestServer {
    port: u16,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl TestServer {
    fn start(port: u16, answer: impl Fn(&str) -> Vec<u8> + Send + 'static) -> Self {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind(("127.0.0.1", port)).unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_c = stop.clone();
        let thread = std::thread::spawn(move || {
            while !stop_c.load(Ordering::Relaxed) {
                let Ok((mut sock, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(3));
                    continue;
                };
                let _ = sock.set_nonblocking(false);
                let _ = sock.set_read_timeout(Some(Duration::from_secs(2)));
                let mut req = Vec::new();
                let mut buf = [0u8; 2048];
                while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                    match sock.read(&mut buf) {
                        Ok(n) if n > 0 => req.extend_from_slice(&buf[..n]),
                        _ => break,
                    }
                }
                let _ = sock.write_all(&answer(&String::from_utf8_lossy(&req)));
                let _ = sock.shutdown(std::net::Shutdown::Write);
                // Read what is left, or Windows resets the connection before the answer arrives.
                while matches!(sock.read(&mut buf), Ok(n) if n > 0) {}
            }
        });
        Self { port, stop, thread: Some(thread) }
    }

    fn url(&self) -> String {
        format!("http://127.0.0.1:{}/film.mp4", self.port)
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn film(len: usize) -> Vec<u8> {
    (0..len).map(|i| (i * 7 + i / 251) as u8).collect()
}

/// `body` from the byte the request asks for, but only `most` bytes of it before the line drops.
fn serve(request: &str, body: &[u8], most: usize) -> Vec<u8> {
    let from = header(request, "range")
        .and_then(|r| r.strip_prefix("bytes=")?.split('-').next()?.parse::<usize>().ok());
    let start = from.unwrap_or(0);
    let head = match from {
        Some(f) => format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {f}-{}/{}\r\nContent-Length: {}\r\n",
            body.len() - 1,
            body.len(),
            body.len() - f
        ),
        None => format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n", body.len()),
    };
    let mut out = format!("{head}Content-Type: video/mp4\r\nConnection: close\r\n\r\n").into_bytes();
    if !request.starts_with("HEAD") {
        out.extend_from_slice(&body[start..(start + most).min(body.len())]);
    }
    out
}

fn temp_root(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("abx-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn film_job(root: &Path, url: String) -> DownloadJob {
    DownloadJob {
        root: root.to_string_lossy().into_owned(),
        url,
        kind: "mp4".into(),
        title: "Film".into(),
        media_kind: "movie".into(),
        is_film: true,
        season: None,
        episode: None,
        quality: None,
        preferred_quality: None,
        requested_quality: None,
        preferred_format: Some("mp4".into()),
        bytes_downloaded: 0,
        total_bytes: None,
        fallbacks: Vec::new(),
        subtitles: Vec::new(),
        tried_providers: Vec::new(),
        tried_urls: Vec::new(),
        finished: None,
        file_path: None,
        ..quality_job("best", 1080)
    }
}

/// Runs `job` to its end and returns what became of it.
fn run_to_end(job: DownloadJob) -> (DownloadManager, DownloadJob) {
    let mgr = DownloadManager::new();
    {
        let mut g = mgr.state.lock();
        g.root = Some(PathBuf::from(&job.root));
        g.jobs.push(job.clone());
    }
    let id = job.id.clone();
    tauri::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(20), mgr.run_job(job, JobSignals::default())).await.expect("the download ends")
    });
    let after = mgr.state.lock().jobs.iter().find(|j| j.id == id).cloned().unwrap();
    (mgr, after)
}

#[test]
fn a_connection_that_keeps_dropping_still_gets_the_whole_file() {
    let root = temp_root("drops");
    let body = film(900_000);
    let served = body.clone();
    let server = TestServer::start(0, move |req| serve(req, &served, 300_000));
    let (_, job) = run_to_end(film_job(&root, server.url()));
    assert_eq!(job.status, DownloadStatus::Completed, "{:?}", job.error);
    assert_eq!(std::fs::read(job.file_path.unwrap()).unwrap(), body);
    let _ = std::fs::remove_dir_all(&root);
}

fn backup(url: &str) -> DownloadFallbackSource {
    DownloadFallbackSource {
        provider_id: "backup".into(),
        provider_name: "Backup".into(),
        url: url.into(),
        kind: "mp4".into(),
        headers: Hdrs::default(),
        quality: None,
        subtitles: Vec::new(),
    }
}

#[test]
fn losing_the_internet_waits_and_keeps_the_server_and_the_data() {
    let root = temp_root("outage");
    let body = film(900_000);
    let served = body.clone();
    let lost_at = Mutex::new(None::<Instant>);
    let ranges = Arc::new(Mutex::new(Vec::<String>::new()));
    let ranges_c = ranges.clone();
    let server = TestServer::start(0, move |req| {
        let mut lost_at = lost_at.lock().unwrap();
        match *lost_at {
            None => {
                *lost_at = Some(Instant::now());
                serve(req, &served, 400_000)
            }
            // No answer at all, to anything.
            Some(t) if t.elapsed() < Duration::from_millis(900) => Vec::new(),
            Some(_) => {
                if !req.starts_with("HEAD") {
                    ranges_c.lock().unwrap().push(header(req, "range").unwrap_or("").to_string());
                }
                serve(req, &served, usize::MAX / 2)
            }
        }
    });
    let mut job = film_job(&root, server.url());
    // Would take over, and start from zero, if the outage counted against the server.
    job.fallbacks = vec![backup("http://127.0.0.1:9/other.mp4")];
    let (_, job) = run_to_end(job);
    assert_eq!(job.status, DownloadStatus::Completed, "{:?}", job.error);
    assert_ne!(job.provider_id, "backup");
    assert_eq!(*ranges.lock().unwrap(), ["bytes=400000-"]);
    assert_eq!(std::fs::read(job.file_path.unwrap()).unwrap(), body);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_link_that_expires_halfway_is_not_glued_to_the_film() {
    let root = temp_root("expired");
    let (body, clip) = (film(900_000), film(120_000));
    let (served, first) = (body.clone(), AtomicBool::new(true));
    let server = TestServer::start(0, move |req| {
        if first.swap(false, Ordering::Relaxed) {
            serve(req, &served, 400_000)
        } else if req.contains("/backup.mp4") {
            serve(req, &served, usize::MAX / 2)
        } else {
            // From now on the link leads to a short "expired" clip.
            let whole = req.replace("range", "x-ignored").replace("Range", "x-ignored");
            serve(&whole, &clip, usize::MAX / 2)
        }
    });
    let mut job = film_job(&root, server.url());
    job.fallbacks = vec![backup(&format!("http://127.0.0.1:{}/backup.mp4", server.port))];
    let (_, job) = run_to_end(job);
    assert_eq!(job.status, DownloadStatus::Completed, "{:?}", job.error);
    assert_eq!(job.provider_id, "backup");
    assert_eq!(std::fs::read(job.file_path.unwrap()).unwrap(), body);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_dead_server_is_left_for_the_backup() {
    let root = temp_root("dead");
    let body = film(200_000);
    let served = body.clone();
    let server = TestServer::start(0, move |req| {
        if req.contains("/backup.mp4") { serve(req, &served, usize::MAX / 2) } else { Vec::new() }
    });
    let mut job = film_job(&root, server.url());
    job.fallbacks = vec![backup(&format!("http://127.0.0.1:{}/backup.mp4", server.port))];
    let (_, job) = run_to_end(job);
    assert_eq!(job.status, DownloadStatus::Completed, "{:?}", job.error);
    assert_eq!(job.provider_id, "backup");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn closing_the_app_in_the_finishing_steps_does_not_download_again() {
    let root = temp_root("finishing");
    let body = film(200_000);
    let saved = root.join("Movies").join("Film").join("Film.mp4");
    std::fs::create_dir_all(saved.parent().unwrap()).unwrap();
    std::fs::write(&saved, &body).unwrap();
    // Nothing answers here: asking for the film again would fail.
    let mut job = film_job(&root, "http://127.0.0.1:9/film.mp4".into());
    job.finished = Some(FinishedFile { path: saved.to_string_lossy().into_owned(), subtitles: Vec::new() });
    // It survives being saved to disk and read back.
    let job: DownloadJob = serde_json::from_str(&serde_json::to_string(&job).unwrap()).unwrap();
    let (mgr, job) = run_to_end(job);
    assert_eq!(job.status, DownloadStatus::Completed, "{:?}", job.error);
    assert_eq!(job.finished, None);
    // Clearing the finished job from the list must not touch the film.
    cleanup_job_artifacts(&job);
    assert_eq!(std::fs::read(&mgr.state.lock().items[0].file_path).unwrap(), body);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn resuming_finds_the_part_file_whatever_type_the_first_run_learned() {
    let root = temp_root("mkvpart");
    let body = film(300_000);
    let served = body.clone();
    let ranges = Arc::new(Mutex::new(Vec::<String>::new()));
    let ranges_c = ranges.clone();
    let server = TestServer::start(0, move |req| {
        ranges_c.lock().unwrap().push(header(req, "range").unwrap_or("").to_string());
        serve(req, &served, usize::MAX / 2)
    });
    let mut job = film_job(&root, format!("http://127.0.0.1:{}/get?id=1", server.port));
    job.preferred_format = Some("mkv".into());
    let (_, target) = resolve_target_paths(&root, &start_req_from_job(&job), "mkv");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    let part = target.with_file_name(format!(".{}.abxpart", target.file_name().unwrap().to_str().unwrap()));
    std::fs::write(&part, &body[..100_000]).unwrap();
    job.total_bytes = Some(body.len() as u64);
    let (_, job) = run_to_end(job);
    assert_eq!(job.status, DownloadStatus::Completed, "{:?}", job.error);
    assert_eq!(*ranges.lock().unwrap(), ["bytes=100000-"]);
    assert_eq!(std::fs::read(&target).unwrap(), body);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_part_is_cut_out_when_the_server_sends_the_whole_file() {
    let root = temp_root("wholefile");
    let body = film(200_000);
    let served = body.clone();
    let server = TestServer::start(0, move |req| {
        let whole = req.replace("range", "x-ignored").replace("Range", "x-ignored");
        serve(&whole, &served, usize::MAX / 2)
    });
    let dest = root.join("vinit_0.mp4");
    let got = tauri::async_runtime::block_on(download_single_segment(
        &server.url(),
        Some((1_000, 70_000)),
        &dest,
        &Hdrs::default(),
        &JobSignals::default(),
    ));
    assert_eq!(got.ok(), Some(70_000));
    assert_eq!(std::fs::read(&dest).unwrap(), body[1_000..71_000]);
    let _ = std::fs::remove_dir_all(&root);
}

fn piece(url: &str, dest: &Path) -> Result<u64, String> {
    tauri::async_runtime::block_on(download_single_segment(url, None, dest, &Hdrs::default(), &JobSignals::default()))
        .map_err(|e| match e {
            JobStop::Failed(msg) => msg,
            _ => "stopped".into(),
        })
}

fn labelled(label: &str, body: &[u8]) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: {label}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
    out.extend_from_slice(body);
    out
}

/// Seen on real servers: ".ts" pieces sent as a Qt language file, a script or a stylesheet.
#[test]
fn video_under_a_text_label_is_kept_and_a_page_is_not() {
    let root = temp_root("labels");
    let mut ts = film(40_000);
    ts[..4].copy_from_slice(&[0x47, 0x40, 0x11, 0x10]);
    let served = ts.clone();
    let server = TestServer::start(0, move |req| {
        let path = req.split(' ').nth(1).unwrap_or("").to_string();
        match path.as_str() {
            "/linguist" => labelled("text/vnd.trolltech.linguist; charset=utf-8", &served),
            "/script" => labelled("text/javascript", &served),
            "/key" => labelled("text/plain", b"0123456789abcdef"),
            _ => labelled("text/plain", &b"Too many people are watching, try again in a while. ".repeat(4)),
        }
    });
    let at = |path: &str| format!("http://127.0.0.1:{}{path}", server.port);
    let dest = root.join("vseg_0.ts");
    for path in ["/linguist", "/script"] {
        assert_eq!(piece(&at(path), &dest), Ok(40_000), "{path}");
        assert_eq!(std::fs::read(&dest).unwrap(), ts);
    }
    assert_eq!(piece(&at("/key"), &root.join("vkey_0.key")), Ok(16));
    assert_eq!(piece(&at("/busy"), &root.join("x.ts")).unwrap_err(), "Server returned text/plain instead of a media segment");

    // The same for a film that is one file.
    let whole = film_job(&root, at("/linguist"));
    let (_, job) = run_to_end(DownloadJob { url: at("/script"), ..whole });
    assert_eq!(job.status, DownloadStatus::Failed, "too small to be a film");
    assert!(job.error.unwrap().contains("too small"), "but not taken for a page");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_large_piece_on_a_slow_line_is_waited_for_while_it_keeps_coming() {
    use std::io::{Read, Write};
    let root = temp_root("slowpiece");
    let body = film(60_000);
    let served = body.clone();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://127.0.0.1:{}/s.ts", listener.local_addr().unwrap().port());
    let asked = Arc::new(AtomicUsize::new(0));
    let asked_c = asked.clone();
    std::thread::spawn(move || {
        for sock in listener.incoming() {
            let Ok(mut sock) = sock else { return };
            asked_c.fetch_add(1, Ordering::Relaxed);
            let _ = sock.read(&mut [0u8; 2048]);
            let _ = write!(sock, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: video/mp2t\r\n\r\n", served.len());
            for part in served.chunks(5_000) {
                std::thread::sleep(SEGMENT_WAIT / 4);
                let _ = sock.write_all(part);
            }
        }
    });
    let dest = root.join("vseg_0.ts");
    assert_eq!(piece(&url, &dest), Ok(60_000), "three times as long as an answer may take to begin");
    assert_eq!(asked.load(Ordering::Relaxed), 1);
    assert_eq!(std::fs::read(&dest).unwrap(), body);
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_file_is_known_by_its_bytes_not_its_name() {
    let root = temp_root("container");
    let mut mkv = film(80_000);
    mkv[..4].copy_from_slice(&[0x1a, 0x45, 0xdf, 0xa3]);
    let mut mp4 = film(80_000);
    mp4[4..12].copy_from_slice(b"ftypisom");
    let mut ts = film(80_000);
    (ts[0], ts[188]) = (0x47, 0x47);
    let (mkv_c, mp4_c, ts_c) = (mkv.clone(), mp4.clone(), ts.clone());
    let server = TestServer::start(0, move |req| match req.split(' ').nth(1).unwrap_or("") {
        "/really-mkv.mp4" => serve(req, &mkv_c, usize::MAX / 2),
        "/really-ts.mp4" => serve(req, &ts_c, usize::MAX / 2),
        _ => serve(req, &mp4_c, usize::MAX / 2),
    });
    let get = |path: &str, format: &str| {
        let mut job = film_job(&root, format!("http://127.0.0.1:{}{path}", server.port));
        job.preferred_format = Some(format.into());
        run_to_end(job).1
    };
    // Converting needs the app itself, which a test doesn't have: asking for it is what counts.
    for (path, format, from) in [("/really-mkv.mp4", "mp4", "MKV"), ("/really-ts.mp4", "mp4", "TS"), ("/really-mp4.mkv", "mkv", "MP4")] {
        let error = get(path, format).error.unwrap_or_default();
        assert!(error.contains(&format!("convert downloaded {from} file")), "{path}: {error}");
    }
    for (path, format, bytes) in [("/really-mkv.mp4", "mkv", &mkv), ("/really-mp4.mkv", "mp4", &mp4)] {
        let mgr_job = get(path, format);
        assert_eq!(mgr_job.status, DownloadStatus::Completed, "{:?}", mgr_job.error);
        let file = PathBuf::from(mgr_job.file_path.unwrap());
        assert_eq!(file.extension().unwrap(), format);
        assert_eq!(&std::fs::read(&file).unwrap(), bytes);
    }
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn the_format_can_change_until_the_file_is_made() {
    let mgr = DownloadManager::new();
    let job = quality_job("ask", 1080);
    let id = job.id.clone();
    mgr.state.lock().jobs.push(job.clone());
    assert_eq!(mgr.set_format(&id, "mkv").unwrap().preferred_format.as_deref(), Some("mkv"));
    assert_eq!(mgr.wanted_format(&job), "mkv", "also for a download that began before the change");
    mgr.state.lock().jobs[0].status = DownloadStatus::Remuxing;
    assert_eq!(mgr.set_format(&id, "mp4").unwrap().preferred_format.as_deref(), Some("mkv"));
}

#[test]
fn asking_again_in_another_size_replaces_the_size_asked_for() {
    for (new_request, want) in [(true, 720), (false, 2160)] {
        let mut job = quality_job("ask", 2160);
        job.requested_quality = Some(2160);
        let source = fallback_from_job(&job, None);
        let sw = PendingSourceSwitch {
            source,
            extra_fallbacks: Vec::new(),
            preferred_quality: Some(720),
            preferred_format: Some("mkv".into()),
            quality_policy: None,
            new_request,
            picked: false,
        };
        DownloadManager::apply_source_switch_to_job(&mut job, sw);
        assert_eq!((job.requested_quality, job.preferred_quality), (Some(want), Some(720)));
        assert_eq!(job.preferred_format.as_deref(), Some("mkv"));
    }
}

#[test]
fn a_server_that_never_answers_is_left_at_once_for_one_as_good() {
    for (other_quality, asked_times) in [(2160, 1), (1080, 1 + SAME_SERVER_RETRIES as usize)] {
        let root = temp_root(&format!("silent{other_quality}"));
        let ts = film(50_000);
        let asked = Arc::new(AtomicUsize::new(0));
        let asked_c = asked.clone();
        // Closes the connection without a word.
        let dead = TestServer::start(0, move |req| {
            // The question whether the internet works is a HEAD.
            if req.starts_with("GET") {
                asked_c.fetch_add(1, Ordering::SeqCst);
            }
            Vec::new()
        });
        let good = TestServer::start(0, move |req| match req.split(' ').nth(1).unwrap_or("") {
            "/v.m3u8" => labelled(
                "application/vnd.apple.mpegurl",
                b"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n0.ts\n#EXT-X-ENDLIST\n",
            ),
            _ => labelled("video/mp2t", &ts),
        });
        let mut job = film_job(&root, format!("http://127.0.0.1:{}/v.m3u8", dead.port));
        job.kind = "hls".into();
        job.quality = Some(2160);
        job.preferred_quality = Some(2160);
        job.fallbacks = vec![DownloadFallbackSource {
            provider_id: "other".into(),
            provider_name: "Other".into(),
            url: format!("http://127.0.0.1:{}/v.m3u8", good.port),
            kind: "hls".into(),
            headers: Hdrs::default(),
            quality: Some(other_quality),
            subtitles: Vec::new(),
        }];
        let (_, job) = run_to_end(job);
        assert_eq!(job.provider_id, "other");
        assert_eq!(asked.load(Ordering::SeqCst), asked_times, "with a {other_quality}p server left");
        let _ = std::fs::remove_dir_all(&root);
    }
}

/// A playlist with one piece, and that piece.
fn one_piece(req: &str, ts: &[u8]) -> Vec<u8> {
    match req.split(' ').nth(1).unwrap_or("") {
        "/v.m3u8" => labelled(
            "application/vnd.apple.mpegurl",
            b"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n0.ts\n#EXT-X-ENDLIST\n",
        ),
        _ => labelled("video/mp2t", ts),
    }
}

/// The server the viewer picked, and another one that works and has the same size.
fn picked_job(root: &Path, picked_port: u16, other_port: u16) -> DownloadJob {
    DownloadJob {
        kind: "hls".into(),
        picked: true,
        quality: Some(1080),
        preferred_quality: Some(1080),
        quality_policy: Some("ask".into()),
        fallbacks: vec![DownloadFallbackSource {
            kind: "hls".into(),
            quality: Some(1080),
            ..backup(&format!("http://127.0.0.1:{other_port}/v.m3u8"))
        }],
        ..film_job(root, format!("http://127.0.0.1:{picked_port}/v.m3u8"))
    }
}

#[test]
fn the_server_the_viewer_picked_is_tried_again_and_never_left() {
    const REFUSED: &[u8] = b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    const CUT_SHORT: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 500\r\nConnection: close\r\n\r\n#EXTM3U";
    const BUSY: &[u8] = b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    let again = 1 + SAME_SERVER_RETRIES as usize;
    for (name, answer, tries, why) in [
        ("silent", &b""[..], again, "Failed to fetch playlist"),
        ("cut", CUT_SHORT, again, "Failed reading playlist"),
        ("busy", BUSY, again, "Playlist HTTP 503"),
        // It said no: asking the same thing again changes nothing.
        ("refused", REFUSED, 1, "Playlist HTTP 403"),
    ] {
        let root = temp_root(&format!("picked-{name}"));
        let count = |answer: Vec<u8>| {
            let n = Arc::new(AtomicUsize::new(0));
            let n_c = n.clone();
            let server = TestServer::start(0, move |req| {
                if req.starts_with("GET") {
                    n_c.fetch_add(1, Ordering::SeqCst);
                }
                answer.clone()
            });
            (server, n)
        };
        // The other one answers, which also says that the internet works.
        let ((mine, asked), (other, other_asked)) = (count(answer.to_vec()), count(labelled("video/mp2t", b"")));
        let (_, job) = run_to_end(picked_job(&root, mine.port, other.port));
        assert_eq!((job.status, job.provider_id.as_str()), (DownloadStatus::Failed, "p1"), "{name}");
        assert!(job.error.as_deref().unwrap_or("").starts_with(why), "{name}: {:?}", job.error);
        assert!(!job.error.as_deref().unwrap_or("").contains("v.m3u8"), "no links: {:?}", job.error);
        assert_eq!(asked.load(Ordering::SeqCst), tries, "{name}");
        assert_eq!(other_asked.load(Ordering::SeqCst), 0, "{name}: the other server isn't used unasked");
        assert_eq!(job.fallbacks.len(), 1, "{name}: it is still there to go to");
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[test]
fn a_picked_server_that_comes_back_goes_on() {
    let root = temp_root("picked-back");
    let ts = film(50_000);
    let asked = AtomicUsize::new(0);
    let mine = TestServer::start(0, move |req| {
        if req.contains("/v.m3u8") && req.starts_with("GET") && asked.fetch_add(1, Ordering::SeqCst) < SAME_SERVER_RETRIES as usize {
            return Vec::new();
        }
        one_piece(req, &ts)
    });
    let other = TestServer::start(0, |_| Vec::new());
    let (_, job) = run_to_end(picked_job(&root, mine.port, other.port));
    // Joining the pieces needs the app itself, which a test doesn't have: getting there means all came.
    assert_eq!(job.error.as_deref(), Some("App handle unavailable for remux"));
    assert_eq!(job.provider_id, "p1");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn a_server_chosen_as_the_download_stops_is_still_used() {
    for (status, used) in [
        (DownloadStatus::Failed, true),
        (DownloadStatus::AwaitingQuality, true),
        (DownloadStatus::Completed, false),
    ] {
        let mgr = DownloadManager::new();
        let job = DownloadJob { picked: true, status, ..quality_job("ask", 1080) };
        let id = job.id.clone();
        let sw = PendingSourceSwitch {
            source: backup("https://cdn.example/c.mp4"),
            extra_fallbacks: Vec::new(),
            preferred_quality: None,
            preferred_format: None,
            quality_policy: None,
            new_request: false,
            picked: false,
        };
        let sig = JobSignals::default();
        {
            let mut g = mgr.state.lock();
            g.jobs.push(job);
            g.active.insert(id.clone(), sig.clone());
            g.pending_replace.insert(id.clone(), sw);
        }
        mgr.end_run(&id, &sig);
        let g = mgr.state.lock();
        assert!(g.active.is_empty() && g.pending_replace.is_empty());
        assert_eq!(g.queue.contains(&id), used);
        assert_eq!(g.jobs[0].url == "https://cdn.example/c.mp4", used);
        assert_eq!(g.jobs[0].status, if used { DownloadStatus::Queued } else { status });
    }
}

#[test]
fn clearing_the_failed_downloads_can_leave_some() {
    let mgr = DownloadManager::new();
    for id in ["a", "b", "c"] {
        let status = if id == "c" { DownloadStatus::Paused } else { DownloadStatus::Failed };
        mgr.state.lock().jobs.push(DownloadJob { id: id.into(), status, ..quality_job("ask", 1080) });
    }
    let left = |snap: DownloadSnapshot| snap.jobs.iter().map(|j| j.id.clone()).collect::<Vec<_>>();
    assert_eq!(left(mgr.clear_failed(Some(&["a".into(), "c".into()]))), ["b", "c"]);
    assert_eq!(left(mgr.clear_failed(None)), ["c"]);
}

#[test]
fn another_server_the_viewer_agreed_to_may_be_left_again() {
    let mut job = quality_job("ask", 1080);
    job.picked = true;
    job.fallbacks = vec![backup("https://cdn.example/b.mp4")];
    assert_eq!(advance_job_to_next_fallback(&mut job, "Playlist HTTP 403"), None);
    assert_eq!((job.provider_id.as_str(), job.failover_notes.len()), ("p1", 0));
    let sw = PendingSourceSwitch {
        source: backup("https://cdn.example/c.mp4"),
        extra_fallbacks: vec![DownloadFallbackSource { provider_id: "third".into(), ..backup("https://cdn.example/d.mp4") }],
        preferred_quality: None,
        preferred_format: None,
        quality_policy: None,
        new_request: false,
        picked: false,
    };
    DownloadManager::apply_source_switch_to_job(&mut job, sw);
    assert!(advance_job_to_next_fallback(&mut job, "Playlist HTTP 403").is_some());
    assert_eq!(job.provider_id, "third");
}

#[test]
fn a_server_that_is_busy_for_a_moment_keeps_the_download() {
    let root = temp_root("busy");
    let ts = film(50_000);
    let asked = Arc::new(Mutex::new(HashMap::<String, u32>::new()));
    let asked_c = asked.clone();
    let server = TestServer::start(0, move |req| {
        let path = req.split(' ').nth(1).unwrap_or("").to_string();
        let nth = {
            let mut m = asked_c.lock().unwrap();
            let n = m.entry(path.clone()).or_insert(0);
            *n += 1;
            *n
        };
        match path.as_str() {
            "/v.m3u8" => labelled(
                "application/vnd.apple.mpegurl",
                b"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=AES-128,URI=\"k\"\n#EXTINF:4,\n0.ts\n#EXTINF:4,\n1.ts\n#EXTINF:4,\n2.ts\n#EXT-X-ENDLIST\n",
            ),
            "/k" => labelled("application/octet-stream", &[7u8; 16]),
            // Longer than the tries one piece gets.
            "/2.ts" if nth <= SEGMENT_MAX_ATTEMPTS as u32 + 1 => {
                b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
            }
            _ => labelled("video/mp2t", &ts),
        }
    });
    let mut job = film_job(&root, format!("http://127.0.0.1:{}/v.m3u8", server.port));
    job.kind = "hls".into();
    let (_, job) = run_to_end(job);
    // Joining the pieces needs the app itself, which a test doesn't have: getting there means all came.
    assert_eq!(job.error.as_deref(), Some("App handle unavailable for remux"));
    let asked = asked.lock().unwrap();
    assert_eq!((asked["/0.ts"], asked["/1.ts"]), (1, 1), "what was saved is kept");
    let _ = std::fs::remove_dir_all(&root);
}

#[test]
fn init_parts_inside_the_video_file_keep_their_range_and_clear_parts_say_so() {
    let text = "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI=\"all.mp4\",BYTERANGE=\"720@0\"\n#EXT-X-KEY:METHOD=AES-128,URI=\"k\"\n#EXTINF:4,\n#EXT-X-BYTERANGE:1000@720\nall.mp4\n#EXT-X-DISCONTINUITY\n#EXT-X-KEY:METHOD=NONE\n#EXT-X-MAP:URI=\"all.mp4\",BYTERANGE=\"700@9000\"\n#EXTINF:4,\n#EXT-X-BYTERANGE:1000@9700\nall.mp4\n#EXT-X-ENDLIST\n";
    let pl = parse_media_playlist(text, "https://cdn.example/v.m3u8").unwrap();
    assert_eq!(pl.segments[0].map_range, Some((0, 720)));
    assert_eq!(pl.segments[1].map_range, Some((9000, 700)));
    let maps: HashMap<String, String> =
        pl.segments.iter().enumerate().map(|(i, s)| (s.map_key().unwrap(), format!("vinit_{i}.mp4"))).collect();
    assert_eq!(maps.len(), 2, "two init parts in one file are two files here");
    let keys = HashMap::from([("https://cdn.example/k".to_string(), "vkey_0.key".to_string())]);
    let local = build_local_m3u8(&pl, "vseg", &maps, &keys);
    let after_break = local.split("#EXT-X-DISCONTINUITY").nth(1).unwrap();
    assert!(after_break.contains("#EXT-X-KEY:METHOD=NONE"), "{local}");
    assert!(after_break.contains("vinit_1.mp4"), "{local}");
    // A playlist without keys doesn't mention them.
    let plain = parse_media_playlist("#EXTM3U\n#EXTINF:4,\na.ts\n", "https://cdn.example/v.m3u8").unwrap();
    assert!(!build_local_m3u8(&plain, "vseg", &HashMap::new(), &HashMap::new()).contains("EXT-X-KEY"));
}

#[test]
fn long_titles_keep_the_episode_number_and_the_tags() {
    let root = Path::new("C:/D");
    for title in ["\u{3042}".repeat(60), "A very long light novel title that goes on and on ".repeat(4)] {
        let mut names = HashSet::new();
        for ep in [1, 2] {
            for audio in ["sub", "dub"] {
                let mut req = start_req_from_job(&quality_job("best", 1080));
                req.media_kind = "anime".into();
                req.title = title.clone();
                req.episode = Some(ep);
                req.episode_title = Some("The one where the name is long as well, of course".into());
                req.audio = Some(audio.into());
                req.quality = Some(1080);
                let (_, path) = resolve_target_paths(root, &req, "mkv");
                let name = path.file_stem().unwrap().to_str().unwrap().to_string();
                assert!(name.contains(&format!("S01E{ep:02}")) && name.ends_with("[1080p]"), "{name}");
                assert!(name.len() <= MAX_NAME_BYTES, "{name}");
                names.insert(name);
            }
        }
        assert_eq!(names.len(), 4);
    }
    // A film's year and tags stay too.
    let mut req = start_req_from_job(&quality_job("best", 1080));
    (req.is_film, req.media_kind, req.title, req.year, req.quality) =
        (true, "movie".into(), "Word ".repeat(40), Some(1999), Some(720));
    let (_, path) = resolve_target_paths(root, &req, "mp4");
    assert!(path.to_string_lossy().contains("(1999)"), "{path:?}");
    // Ordinary names are what they always were.
    (req.is_film, req.media_kind, req.title, req.episode_title) = (false, "tv".into(), "Show".into(), Some("Ash".into()));
    let (_, path) = resolve_target_paths(root, &req, "mp4");
    assert_eq!(path.file_name().unwrap().to_str(), Some("Show - S01E03 - Ash [720p].mp4"));
}

#[test]
fn a_full_or_missing_drive_is_recognised_in_any_language() {
    for full in ["There is not enough space on the disk. (os error 112)", "Der Datentr\u{e4}ger ist voll (os error 112)"] {
        assert!(is_local_fatal_error(full));
        assert!(shown_error(full.into()).starts_with("Disk full"));
    }
    assert!(is_local_fatal_error("The system cannot find the path specified. (os error 3)"));
    assert!(!is_local_fatal_error("connection reset (os error 10054)"));
    assert_eq!(shown_error("HTTP 502".into()), "HTTP 502");
}

#[test]
fn one_server_gets_new_chances_only_while_data_keeps_coming() {
    let mut tries = SameServerTries::default();
    assert!(tries.again(0) && tries.again(0));
    assert!(!tries.again(1000));
    assert!(tries.again(FRESH_PROGRESS_BYTES + 1000));
    // Starting over from zero is not progress.
    assert!(tries.again(0));
    assert!(!tries.again(FRESH_PROGRESS_BYTES));
}

#[test]
fn a_folder_move_that_fails_puts_everything_back() {
    let base = temp_root("undo");
    let (old, new) = (base.join("old"), base.join("new"));
    std::fs::create_dir_all(old.join("Series/A")).unwrap();
    std::fs::create_dir_all(new.join("Series/A")).unwrap();
    std::fs::write(old.join("Series/A/1.mp4"), b"one").unwrap();
    std::fs::write(new.join("Series/A/mine.mp4"), b"was here before").unwrap();
    let mut moved = Vec::new();
    assert_eq!(move_path_recursive(&old.join("Series"), &new.join("Series"), &mut moved), Ok(1));
    assert!(!old.join("Series/A/1.mp4").exists());
    undo_moves(&moved);
    assert_eq!(std::fs::read(old.join("Series/A/1.mp4")).unwrap(), b"one");
    assert!(new.join("Series/A/mine.mp4").is_file() && !old.join("Series/A/mine.mp4").exists());
    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn tidying_keeps_what_happened_meanwhile() {
    let entry = |id: &str, path: &str| {
        let mut e = index_with(&[id]).items.remove(0);
        e.file_path = path.into();
        e
    };
    let before: HashSet<String> = ["a", "gone"].map(String::from).into();
    // Meanwhile "gone" was deleted, "new" finished downloading and one job is in its last steps.
    let live = [entry("new", "C:/V/new.mp4"), entry("a", "C:/V/a.mp4")];
    let mut finishing = quality_job("best", 1080);
    finishing.finished = Some(FinishedFile { path: "C:/V/last.mp4".into(), subtitles: Vec::new() });
    let tidied = vec![
        entry("a", "C:/V/A/a.mp4"),
        entry("gone", "C:/V/gone.mp4"),
        entry("adopted_1", "C:/V/new.mp4"),
        entry("adopted_2", "C:/V/last.mp4"),
        entry("adopted_3", "C:/V/own.mp4"),
    ];
    let merged = merge_tidied(&live, &[finishing], &before, tidied);
    let got: Vec<(&str, &str)> = merged.iter().map(|e| (e.id.as_str(), e.file_path.as_str())).collect();
    assert_eq!(got, [("new", "C:/V/new.mp4"), ("a", "C:/V/A/a.mp4"), ("adopted_3", "C:/V/own.mp4")]);
}

#[test]
fn saving_an_episode_again_removes_only_our_older_copy() {
    let root = temp_root("again");
    let entry = |id: &str, name: &str| {
        let mut e = index_with(&[id]).items.remove(0);
        e.file_path = root.join(name).to_string_lossy().into_owned();
        std::fs::write(root.join(name), b"x").unwrap();
        e
    };
    let (mut old, mut new) = (entry("old", "Film [720p].mp4"), entry("new", "Film [1080p].mp4"));
    for (e, sub) in [(&mut old, "Film [720p].en.srt"), (&mut new, "Film [1080p].en.srt")] {
        std::fs::write(root.join(sub), b"s").unwrap();
        e.subtitle_paths = vec![root.join(sub).to_string_lossy().into_owned()];
    }
    assert!(is_superseded_by(&old, &new) && !is_superseded_by(&new, &new));
    let mut own = old.clone();
    own.provider_id = "local-vault".into();
    assert!(!is_superseded_by(&own, &new), "the viewer's own file");
    remove_superseded_files(&root, &old, std::slice::from_ref(&new));
    let mut left: Vec<String> =
        std::fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    left.sort();
    assert_eq!(left, ["Film [1080p].en.srt", "Film [1080p].mp4"]);
    let _ = std::fs::remove_dir_all(&root);
}

/// The server names its subtitles' languages, and the name becomes part of a file name.
#[test]
fn a_subtitle_language_never_leads_out_of_the_films_folder() {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let names = ["x\\..\\..\\escaped", "y/../../escaped", "C:\\escaped", "..", "en-US"];
    std::thread::spawn(move || {
        for _ in 0..names.len() {
            let (mut s, _) = listener.accept().unwrap();
            let _ = s.read(&mut [0u8; 2048]);
            let body = "WEBVTT\n\n00:01.000 --> 00:02.000\nHello\n";
            let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
        }
    });
    let outer = std::env::temp_dir().join(format!("abx-sub-lang-{}", std::process::id()));
    let folder = outer.join("Film");
    std::fs::create_dir_all(&folder).unwrap();
    let subs: Vec<HlsSubtitleRendition> = names
        .iter()
        .enumerate()
        .map(|(i, lang)| HlsSubtitleRendition {
            group_id: "s".into(),
            uri: format!("http://127.0.0.1:{port}/{i}.vtt"),
            language: Some((*lang).into()),
            name: None,
            is_default: false,
            autoselect: false,
            forced: false,
        })
        .collect();
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let saved = rt.block_on(download_sidecar_subtitles(&folder.join("film.mp4"), &[], &subs, &Hdrs::default(), &[]));

    let outside: Vec<_> = std::fs::read_dir(&outer).unwrap().flatten().map(|e| e.file_name()).filter(|n| n != "Film").collect();
    let inside = std::fs::read_dir(&folder).unwrap().flatten().filter(|e| e.path().is_file()).count();
    let _ = std::fs::remove_dir_all(&outer);
    assert_eq!(outside, Vec::<std::ffi::OsString>::new());
    assert_eq!((saved.len(), inside), (names.len(), names.len()));
    assert!(saved.iter().any(|p| p.ends_with("film.en.vtt")), "{saved:?}");
}
