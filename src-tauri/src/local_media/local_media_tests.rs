use super::*;

fn probe(streams: &[(&str, &str)]) -> serde_json::Value {
    serde_json::json!({
        "streams": streams.iter().enumerate().map(|(index, (kind, codec))| {
            serde_json::json!({"index": index, "codec_type": kind, "codec_name": codec})
        }).collect::<Vec<_>>()
    })
}

#[test]
fn converts_audio_codecs_not_supported_by_the_webview_container() {
    assert!(media_needs_audio_conversion(
        Path::new("Film.mp4"),
        &probe(&[("video", "h264"), ("audio", "ac3")]),
    ));
    assert!(media_needs_audio_conversion(
        Path::new("Film.mkv"),
        &probe(&[("video", "h264"), ("audio", "eac3")]),
    ));
    assert!(media_needs_audio_conversion(
        Path::new("Film.mkv"),
        &probe(&[("video", "h264"), ("audio", "dts")]),
    ));
    assert!(media_needs_audio_conversion(
        Path::new("Film.mkv"),
        &probe(&[("video", "mpeg4"), ("audio", "aac")]),
    ));
}

#[test]
fn leaves_supported_mp4_mkv_and_webm_media_alone_including_cover_art_and_surround_aac() {
    assert!(!media_needs_audio_conversion(
        Path::new("Film.mp4"),
        &probe(&[("video", "h264"), ("audio", "aac")]),
    ));
    assert!(!media_needs_audio_conversion(
        Path::new("Film.mkv"),
        &probe(&[("video", "h264"), ("audio", "aac")]),
    ));
    assert!(!media_needs_audio_conversion(
        Path::new("Film.mkv"),
        &probe(&[("video", "hevc"), ("audio", "aac")]),
    ));
    assert!(!media_needs_audio_conversion(
        Path::new("Film.mkv"),
        &probe(&[("video", "vp9"), ("audio", "opus")]),
    ));
    assert!(!media_needs_audio_conversion(
        Path::new("Clip.webm"),
        &probe(&[("video", "vp9"), ("audio", "opus")]),
    ));
    // MKVs with embedded JPEG cover art (`attached_pic: 1`) must NOT trigger remux.
    let mkv_with_cover = serde_json::json!({
        "streams": [
            { "index": 0, "codec_type": "video", "codec_name": "h264" },
            { "index": 1, "codec_type": "audio", "codec_name": "aac", "channels": 2 },
            { "index": 2, "codec_type": "video", "codec_name": "mjpeg", "disposition": { "attached_pic": 1 } }
        ]
    });
    assert!(!media_needs_audio_conversion(Path::new("Show.mkv"), &mkv_with_cover));
    // Multichannel AAC/Opus plays natively in Chromium/WebView2 without watch-time conversion.
    let surround_aac = serde_json::json!({
        "streams": [
            { "index": 0, "codec_type": "video", "codec_name": "h264" },
            { "index": 1, "codec_type": "audio", "codec_name": "aac", "channels": 6 }
        ]
    });
    assert!(mp4_audio_compatible(&surround_aac));
    assert!(!media_needs_audio_conversion(Path::new("Film.mp4"), &surround_aac));
    assert!(!media_needs_audio_conversion(Path::new("Film.mkv"), &surround_aac));
    assert!(audio_downmix_filter(Some(6)).is_some_and(|f| f.contains("pan=stereo")));
    assert!(audio_downmix_filter(Some(2)).is_none());
}

#[test]
fn hls_playlist_helpers_sum_durations_and_detect_endlist() {
    let partial = "#EXTM3U\n#EXT-X-VERSION:7\n#EXTINF:4.004,\nseg_00000.m4s\n#EXTINF:3.996,\nseg_00001.m4s\n";
    assert!(!hls_playlist_complete(partial));
    assert_eq!(hls_playlist_segment_count(partial), 2);
    assert!((hls_playlist_duration(partial) - 8.0).abs() < 0.01);
    let done = format!("{partial}#EXT-X-ENDLIST\n");
    assert!(hls_playlist_complete(&done));
}

#[test]
fn keeps_text_subtitle_streams_and_skips_bitmap_subtitles() {
    let streams = serde_json::json!({
        "streams": [
            {"index": 2, "codec_type": "subtitle", "codec_name": "subrip"},
            {"index": 3, "codec_type": "subtitle", "codec_name": "hdmv_pgs_subtitle"},
            {"index": 4, "codec_type": "subtitle", "codec_name": "ass"}
        ]
    });
    assert_eq!(compatible_subtitle_indices(&streams), vec![2, 4]);
}

#[test]
fn lists_audio_tracks_and_picks_the_chosen_codec() {
    let audio_only = serde_json::json!({ "streams": [
        { "index": 1, "codec_name": "eac3", "channels": 6, "tags": { "language": "jpn", "title": "Japanese 5.1" }, "disposition": { "default": 1 } },
        { "index": 2, "codec_name": "aac", "channels": 2, "tags": { "language": "eng" }, "disposition": { "default": 0 } },
        { "index": 3, "codec_name": "aac", "tags": { "language": "und" } }
    ]});
    let tracks = parse_local_audio_tracks(&audio_only);
    assert_eq!(tracks.len(), 3);
    assert_eq!(tracks[0].index, 0);
    assert!(tracks[0].is_default);
    assert_eq!(tracks[0].channels, Some(6));
    assert_eq!(tracks[1].language.as_deref(), Some("eng"));
    assert_eq!(tracks[2].language, None); // "und" means unknown

    let full = serde_json::json!({ "streams": [
        { "index": 0, "codec_type": "video", "codec_name": "h264" },
        { "index": 1, "codec_type": "audio", "codec_name": "eac3" },
        { "index": 2, "codec_type": "subtitle", "codec_name": "ass" },
        { "index": 3, "codec_type": "audio", "codec_name": "aac" }
    ]});
    assert_eq!(audio_stream_count(&full), 2);
    assert_eq!(nth_audio_codec(&full, 0).as_deref(), Some("eac3"));
    assert_eq!(nth_audio_codec(&full, 1).as_deref(), Some("aac"));
    assert_eq!(nth_audio_codec(&full, 2), None);
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(label: &str) -> Self {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("abixcine-test-{label}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn classifies_text_and_bitmap_subtitle_codecs() {
    for codec in ["subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text", "ASS", "WebVTT"] {
        assert!(is_text_sub_codec(codec), "expected text codec for {codec}");
    }
    for codec in ["hdmv_pgs_subtitle", "dvd_subtitle", "dvb_subtitle", "xsub", ""] {
        assert!(!is_text_sub_codec(codec), "expected non-text codec for {codec}");
    }
    assert_eq!(extracted_sub_format_and_codec("ass"), ("ass", "ass"));
    assert_eq!(extracted_sub_format_and_codec("SSA"), ("ass", "ass"));
    assert_eq!(extracted_sub_format_and_codec("subrip"), ("vtt", "webvtt"));
    assert_eq!(extracted_sub_format_and_codec("mov_text"), ("vtt", "webvtt"));
}

#[test]
fn parses_ffprobe_chapters_in_order_and_drops_bad_ones() {
    let probe = serde_json::json!({
        "chapters": [
            { "start_time": "90.5", "end_time": "180.0", "tags": { "title": " Opening " } },
            { "start_time": "0.000000", "end_time": "90.500000", "tags": { "title": "Prologue" } },
            { "start_time": "180.0", "end_time": "180.0", "tags": { "title": "Empty" } },
            { "start_time": "nope", "end_time": "200.0" },
            { "start_time": "180.0", "end_time": "1400.0", "tags": { "title": "" } }
        ]
    });
    let got = super::parse_local_chapters(&probe);
    assert_eq!(
        got,
        vec![
            super::LocalChapter { start_sec: 0.0, end_sec: 90.5, title: Some("Prologue".into()) },
            super::LocalChapter { start_sec: 90.5, end_sec: 180.0, title: Some("Opening".into()) },
            super::LocalChapter { start_sec: 180.0, end_sec: 1400.0, title: None },
        ]
    );
    assert!(super::parse_local_chapters(&serde_json::json!({ "format": {} })).is_empty());
}

#[test]
fn parses_ffprobe_subtitles_metadata_and_flags() {
    let payload = serde_json::json!({
        "streams": [
            {
                "index": 2,
                "codec_type": "subtitle",
                "codec_name": "ass",
                "tags": { "LANGUAGE": "jpn", "Title": "Dialogue" },
                "disposition": { "default": 1, "forced": 0, "hearing_impaired": 0 }
            },
            {
                "index": 3,
                "codec_type": "subtitle",
                "codec_name": "subrip",
                "tags": { "language": "eng", "title": "English (SDH)" },
                "disposition": { "default": 0, "forced": 1, "hearing_impaired": 1 }
            },
            {
                "index": 4,
                "codec_type": "subtitle",
                "codec_name": "hdmv_pgs_subtitle",
                "tags": { "language": "eng" }
            }
        ]
    });
    let parsed = parse_ffprobe_subtitles(&payload);
    assert_eq!(parsed.len(), 3);
    assert_eq!(
        parsed[0],
        EmbeddedSubtitle {
            index: 2,
            codec: "ass".into(),
            lang: Some("jpn".into()),
            title: Some("Dialogue".into()),
            is_default: true,
            is_forced: false,
            is_hearing_impaired: false,
            is_text: true,
        }
    );
    assert!(parsed[1].is_forced && parsed[1].is_hearing_impaired && parsed[1].is_text);
    assert!(!parsed[2].is_text);
}

#[test]
fn matches_sidecar_subtitles_including_ass_ssa_and_subs_subfolders() {
    let root = TempDirGuard::new("sidecars");
    let movie_dir = root.0.join("Movie (2010)");
    let movie_subs = movie_dir.join("Subs");
    std::fs::create_dir_all(&movie_subs).unwrap();
    std::fs::write(movie_dir.join("Movie (2010).mkv"), b"vid").unwrap();
    std::fs::write(movie_dir.join("Movie (2010).en.ass"), b"ass").unwrap();
    std::fs::write(movie_subs.join("English.srt"), b"srt").unwrap();

    let show_dir = root.0.join("Show");
    let show_subs = show_dir.join("Subtitles");
    let ep1_nested = show_subs.join("Show - 1");
    std::fs::create_dir_all(&ep1_nested).unwrap();
    std::fs::write(show_dir.join("Show - 1.mkv"), b"v1").unwrap();
    std::fs::write(show_dir.join("Show - 10.mkv"), b"v10").unwrap();
    std::fs::write(show_dir.join("Show - 1.forced.srt"), b"f1").unwrap();
    std::fs::write(show_subs.join("Show - 1.ja.ssa"), b"s1").unwrap();
    std::fs::write(show_subs.join("Show - 10.en.ass"), b"s10").unwrap();
    std::fs::write(ep1_nested.join("2_English.vtt"), b"vtt1").unwrap();

    // Anime Sub/ folder holding actual videos must NOT be treated as sidecar subfolder for parent video
    let anime_dir = root.0.join("Anime");
    let anime_sub_dir = anime_dir.join("Sub");
    std::fs::create_dir_all(&anime_sub_dir).unwrap();
    std::fs::write(anime_dir.join("Trailer.mp4"), b"trailer").unwrap();
    std::fs::write(anime_sub_dir.join("Ep01.mkv"), b"ep1").unwrap();
    std::fs::write(anime_sub_dir.join("Ep01.ass"), b"ep1sub").unwrap();

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    walk(&root.0, &mut out, &mut seen, 0);

    let movie = out.iter().find(|f| f.name == "Movie (2010)").unwrap();
    assert_eq!(movie.subs.len(), 2);
    assert!(movie.subs.iter().any(|s| s.ends_with("Movie (2010).en.ass")));
    assert!(movie.subs.iter().any(|s| s.ends_with("English.srt")));

    let ep1 = out.iter().find(|f| f.name == "Show - 1").unwrap();
    assert_eq!(ep1.subs.len(), 3);
    assert!(ep1.subs.iter().any(|s| s.ends_with("Show - 1.forced.srt")));
    assert!(ep1.subs.iter().any(|s| s.ends_with("Show - 1.ja.ssa")));
    assert!(ep1.subs.iter().any(|s| s.ends_with("2_English.vtt")));
    assert!(!ep1.subs.iter().any(|s| s.contains("Show - 10")));

    let ep10 = out.iter().find(|f| f.name == "Show - 10").unwrap();
    assert_eq!(ep10.subs.len(), 1);
    assert!(ep10.subs[0].ends_with("Show - 10.en.ass"));

    let trailer = out.iter().find(|f| f.name == "Trailer").unwrap();
    assert!(trailer.subs.is_empty());

    let anime_ep1 = out.iter().find(|f| f.name == "Ep01").unwrap();
    assert_eq!(anime_ep1.subs.len(), 1);
    assert!(anime_ep1.subs[0].ends_with("Ep01.ass"));
}

#[test]
fn validates_sidecar_filenames_and_library_root_confinement() {
    for bad in [
        "",
        "   ",
        "../evil.srt",
        "..\\evil.srt",
        "sub/file.srt",
        "sub\\file.vtt",
        "..",
        ".",
        "movie..srt",
        "movie.srt\0.txt",
        "movie.exe",
        "movie.txt",
        "C:movie.srt",
        "CON.srt",
        "movie.srt.",
    ] {
        assert!(validate_sidecar_filename(bad).is_err(), "expected error for {bad:?}");
    }
    for good in ["Movie.en.srt", "Movie.forced.vtt", "Anime.ja.ASS", "Show.ssa"] {
        assert!(validate_sidecar_filename(good).is_ok(), "expected ok for {good:?}");
    }

    let root = TempDirGuard::new("save-sidecar-root");
    let outside = TempDirGuard::new("save-sidecar-outside");
    let canonical_root = std::fs::canonicalize(&root.0).unwrap();
    let video = root.0.join("Film.mkv");
    let outside_video = outside.0.join("Outside.mkv");
    std::fs::write(&video, b"mkv").unwrap();
    std::fs::write(&outside_video, b"mkv").unwrap();

    let saved = save_sidecar_subtitle_in_roots(
        &video,
        "Film.en.ass",
        "[Script Info]\n",
        std::slice::from_ref(&canonical_root),
    )
    .unwrap();
    assert_eq!(std::fs::read_to_string(&saved).unwrap(), "[Script Info]\n");

    // Outside LIBRARY_ROOTS rejected
    assert!(save_sidecar_subtitle_in_roots(
        &outside_video,
        "Outside.en.srt",
        "1\n",
        std::slice::from_ref(&canonical_root),
    )
    .is_err());

    // Stripped Windows root (matching register_downloads_root) is accepted alongside canonical paths
    let stripped_root = strip_verbatim_prefix(canonical_root.clone());
    let saved2 = save_sidecar_subtitle_in_roots(
        &video,
        "Film.fr.srt",
        "1\n",
        &[stripped_root],
    )
    .unwrap();
    assert!(saved2.ends_with("Film.fr.srt"));

    // Oversized > 10 MiB rejected
    let too_big = "a".repeat(MAX_SAVED_SUB_BYTES + 1);
    assert!(save_sidecar_subtitle_in_roots(&video, "Film.en.srt", &too_big, &[canonical_root]).is_err());
}

#[test]
fn prunes_oldest_local_media_cache_files_when_over_budget() {
    let dir = TempDirGuard::new("local-media-prune");
    let f1 = dir.0.join("old.mp4");
    let f2 = dir.0.join("mid.mp4");
    let f3 = dir.0.join("new.mp4");
    std::fs::write(&f1, vec![1u8; 60]).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(25));
    std::fs::write(&f2, vec![2u8; 60]).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(25));
    std::fs::write(&f3, vec![3u8; 60]).unwrap();

    prune_local_media_cache(&dir.0, 120, std::slice::from_ref(&f1));
    assert!(f1.is_file(), "preserved file should not be evicted");
    assert!(!f2.is_file(), "oldest non-preserved file should be evicted");
    assert!(f3.is_file(), "newest file should remain under budget");
}

#[test]
fn prunes_converted_copies_nobody_watched_for_a_month() {
    let dir = TempDirGuard::new("local-media-age");
    let entry = |name: &str, days: u64| {
        let path = dir.0.join(name);
        if name.starts_with("hls-") {
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(path.join("seg_00000.ts"), b"x").unwrap();
        } else {
            std::fs::write(&path, b"x").unwrap();
        }
        let then = std::time::SystemTime::now() - std::time::Duration::from_secs(days * 24 * 3600);
        let mut opts = std::fs::OpenOptions::new();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            opts.access_mode(0x100).custom_flags(0x0200_0000);
        }
        #[cfg(not(windows))]
        opts.read(true);
        opts.open(&path).unwrap().set_modified(then).unwrap();
        path
    };
    let (old, old_dir) = (entry("old.mp4", 31), entry("hls-old", 31));
    let recent = entry("recent.mp4", 29);
    let playing = entry("playing.mp4", 90);
    // Made long ago, but watched just now.
    let (rewatched, rewatched_dir) = (entry("rewatched.mp4", 90), entry("hls-rewatched", 90));
    mark_cache_used(&rewatched);
    mark_cache_used(&rewatched_dir);
    mark_cache_used(&dir.0.join("not-made-yet.mp4"));

    prune_local_media_cache(&dir.0, u64::MAX, std::slice::from_ref(&playing));
    assert!(!old.exists() && !old_dir.exists(), "unwatched for over 30 days");
    assert!(recent.exists() && playing.exists());
    assert!(rewatched.exists() && rewatched_dir.exists());
    assert!(!dir.0.join("not-made-yet.mp4").exists());
}

#[test]
fn resolves_media_tools_from_bundle_then_path() {
    let root = TempDirGuard::new("tool-res");
    let bundle = root.0.join("bundle");
    let path_dir = root.0.join("path");
    std::fs::create_dir_all(&bundle).unwrap();
    std::fs::create_dir_all(&path_dir).unwrap();
    let bin = platform_tool_name("ffprobe");
    let path_tool = path_dir.join(&bin);
    std::fs::write(&path_tool, b"path").unwrap();

    let resolved_from_path =
        resolve_tool_in_dirs_and_path(&bin, std::slice::from_ref(&bundle), Some(path_dir.as_os_str()));
    assert_eq!(resolved_from_path.as_deref(), Some(path_tool.as_path()));

    let bundled_tool = bundle.join(&bin);
    std::fs::write(&bundled_tool, b"bundle").unwrap();
    let resolved_from_bundle =
        resolve_tool_in_dirs_and_path(&bin, &[bundle], Some(path_dir.as_os_str()));
    assert_eq!(resolved_from_bundle.as_deref(), Some(bundled_tool.as_path()));
}

// One test for all of the pre-warm slot rules: they share process-wide slots.
#[test]
fn prewarm_slot_handover_stop_and_cache_protection() {
    let root = TempDirGuard::new("prewarm-slot");
    let a = root.0.join("hls-aaaa");
    let b = root.0.join("hls-bbbb");
    let entry = |dir: &PathBuf, done: bool| LocalPrewarm {
        dir: dir.clone(),
        pid: 0,
        use_fmp4: true,
        done: Arc::new(AtomicBool::new(done)),
        error: Arc::new(Mutex::new(None)),
    };
    let prep = || *local_prepare_pid_slot().lock().unwrap_or_else(|e| e.into_inner());

    // Adoption: only its own running folder, registered as the prepare in flight in one step.
    *local_prepare_pid_slot().lock().unwrap() = None;
    *local_prewarm_slot() = Some(entry(&a, false));
    assert!(adopt_local_prewarm(&b, Some(7)).is_none(), "another episode's folder");
    assert_eq!(prep(), None);
    let taken = adopt_local_prewarm(&a, Some(7)).expect("its own running pre-warm");
    assert_eq!(taken.dir, a);
    assert_eq!(prep(), Some((7, 0)), "registered before the slot lock is released");
    assert!(local_prewarm_slot().is_none(), "adoption takes it out of the slot");
    *local_prepare_pid_slot().lock().unwrap() = None;

    *local_prewarm_slot() = Some(entry(&a, true));
    assert!(adopt_local_prewarm(&a, Some(8)).is_none(), "already exited");
    assert_eq!(prep(), None);

    // Pruning keeps the live pre-warm's folder and what playback reads.
    *local_prewarm_slot() = Some(entry(&a, false));
    *PLAYBACK_CACHE_PATH.lock().unwrap() = Some(b.clone());
    let kept = protected_cache_paths(vec![]);
    assert!(kept.contains(&a) && kept.contains(&b));
    *PLAYBACK_CACHE_PATH.lock().unwrap() = None;

    // A conversion that fails takes its protection back; one that worked keeps it; and a late
    // failure never clears what a newer prepare claimed, even for the same folder.
    let reads = || PLAYBACK_CACHE_PATH.lock().unwrap().clone();
    drop(PlaybackCacheClaim(Some(set_playback_cache_path(Some(a.clone())))));
    assert_eq!(reads(), None);
    PlaybackCacheClaim(Some(set_playback_cache_path(Some(a.clone())))).keep();
    assert_eq!(reads(), Some(a.clone()));
    let old = PlaybackCacheClaim(Some(set_playback_cache_path(Some(a.clone()))));
    set_playback_cache_path(Some(a.clone()));
    drop(old);
    assert_eq!(reads(), Some(a.clone()));
    set_playback_cache_path(None);

    // Stop waits for the exit, then drops the unfinished folder, and leaves the slot empty.
    std::fs::create_dir_all(&a).unwrap();
    std::fs::write(a.join("playlist.m3u8"), "#EXTM3U\n#EXTINF:4.0,\nseg_00000.m4s\n").unwrap();
    let live = entry(&a, false);
    let exit = Arc::clone(&live.done);
    *local_prewarm_slot() = Some(live);
    let exiting = std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(60));
        exit.store(true, Ordering::Release);
    });
    assert!(stop_local_prewarm().is_ok());
    exiting.join().unwrap();
    assert!(local_prewarm_slot().is_none());
    assert!(!a.exists(), "unfinished folder removed once FFmpeg has exited");

    // A finished folder is kept: it's a cache hit for Next.
    std::fs::create_dir_all(&b).unwrap();
    std::fs::write(b.join("playlist.m3u8"), "#EXTM3U\n#EXTINF:4.0,\nseg_00000.m4s\n#EXT-X-ENDLIST\n").unwrap();
    *local_prewarm_slot() = Some(entry(&b, true));
    assert!(stop_local_prewarm().is_ok());
    assert!(b.join("playlist.m3u8").is_file());
    assert!(stop_local_prewarm().is_ok());
}

#[cfg(windows)]
#[test]
fn disk_free_bytes_reads_the_drive_and_rejects_bad_paths() {
    let tmp = std::env::temp_dir();
    assert!(free_bytes_at(&tmp).unwrap() > 0);
    assert!(free_bytes_at(Path::new(r"Q:\no\such\drive")).is_err());
    let root = Path::new(r"D:\Media\AbixCine");
    assert_eq!(downloads_root_for(r"d:/media/abixcine/", Some(root)).unwrap(), root);
    assert_eq!(downloads_root_for(r"D:\Media\AbixCine\Show", Some(root)).unwrap(), root);
    for bad in ["", "relative\\dir", "D:\\Media\\AbixCine2", r"\\evil\share", "D:\\Media\\Abix\0Cine"] {
        assert!(downloads_root_for(bad, Some(root)).is_err(), "{bad:?}");
    }
    assert!(downloads_root_for(r"D:\Media\AbixCine", None).is_err());
}

#[test]
fn prewarm_and_playback_build_the_same_hls_command() {
    let args = |progress: bool, seek: f64| {
        let (cmd, fmp4) = local_hls_command(
            Path::new("ffmpeg"),
            Path::new("."),
            Path::new("ep.mkv"),
            &[],
            seek,
            None,
            false,
            false,
            Some(6),
            Some("hevc"),
            None,
            progress,
        );
        let list: Vec<String> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        (list, fmp4)
    };
    let (playback, fmp4) = args(true, 0.0);
    let (warm, _) = args(false, 0.0);
    assert!(fmp4);
    assert_eq!(playback.last().map(String::as_str), Some("playlist.m3u8"));
    assert_eq!(warm.last().map(String::as_str), Some("playlist.m3u8"));
    assert!(playback.windows(2).any(|w| w == ["-progress", "pipe:1"]));
    assert!(!warm.iter().any(|a| a == "-progress"));
    let without_progress: Vec<&String> = playback.iter().filter(|a| *a != "-progress" && *a != "pipe:1").collect();
    assert_eq!(without_progress, warm.iter().collect::<Vec<_>>());
    assert!(warm.windows(2).any(|w| w == ["-tag:v", "hvc1"]));
    assert!(warm.windows(2).any(|w| w == ["-c:a", "aac"]));
    assert!(!warm.iter().any(|a| a == "-ss"));
    let (seeked, _) = args(true, 61.5);
    // Just past the key frame it is meant to start at (see `local_hls_command`).
    assert!(seeked.windows(2).any(|w| w == ["-ss", "61.700"]));
}

#[test]
fn invalidates_extracted_subtitle_cache_key_and_enforces_size_cap() {
    let p = Path::new("/media/movie.mkv");
    let k1 = extracted_sub_cache_key(p, 1000, 12345, 2, "ass");
    assert_ne!(k1, extracted_sub_cache_key(p, 1001, 12345, 2, "ass"));
    assert_ne!(k1, extracted_sub_cache_key(p, 1000, 12346, 2, "ass"));
    assert_ne!(k1, extracted_sub_cache_key(p, 1000, 12345, 3, "ass"));
    assert_ne!(k1, extracted_sub_cache_key(p, 1000, 12345, 2, "vtt"));

    let root = TempDirGuard::new("cap-test");
    let ok_file = root.0.join("ok.vtt");
    std::fs::write(&ok_file, "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n").unwrap();
    assert!(read_text_capped(&ok_file, 1024).is_ok());

    let big_file = root.0.join("big.vtt");
    std::fs::write(&big_file, vec![b'a'; 200]).unwrap();
    assert!(read_text_capped(&big_file, 100).is_err());
}

#[test]
fn computes_standard_opensubtitles_64bit_hash_and_enforces_library_roots() {
    let root = TempDirGuard::new("oshash-root");
    let outside = TempDirGuard::new("oshash-outside");
    let canonical_root = std::fs::canonicalize(&root.0).unwrap();

    // Reject files smaller than 64 KiB
    let tiny = root.0.join("tiny.mkv");
    std::fs::write(&tiny, vec![0u8; OSHASH_CHUNK_BYTES - 1]).unwrap();
    assert!(compute_oshash_in_roots(&tiny, std::slice::from_ref(&canonical_root)).is_err());

    // Reject files outside LIBRARY_ROOTS
    let outside_vid = outside.0.join("outside.mkv");
    std::fs::write(&outside_vid, vec![0u8; OSHASH_CHUNK_BYTES]).unwrap();
    assert!(compute_oshash_in_roots(&outside_vid, std::slice::from_ref(&canonical_root)).is_err());

    // Exact 64 KiB file: head and tail overlap completely -> file_size + 2 * sum(64 KiB)
    let exact_64k = root.0.join("exact64k.mkv");
    let mut data_64k = Vec::with_capacity(OSHASH_CHUNK_BYTES);
    for i in 0..(OSHASH_CHUNK_BYTES / 8) {
        data_64k.extend_from_slice(&(i as u64 + 1).to_le_bytes());
    }
    std::fs::write(&exact_64k, &data_64k).unwrap();
    let sum_64k: u64 = (1..=(OSHASH_CHUNK_BYTES as u64 / 8)).fold(0u64, u64::wrapping_add);
    let expected_64k = (OSHASH_CHUNK_BYTES as u64)
        .wrapping_add(sum_64k)
        .wrapping_add(sum_64k);
    assert_eq!(
        compute_oshash_in_roots(&exact_64k, std::slice::from_ref(&canonical_root)).unwrap(),
        format!("{expected_64k:016x}")
    );

    // Non-overlapping head & tail (> 128 KiB) with wrapping overflow arithmetic
    let big_vid = root.0.join("movie.mkv");
    let total_size = OSHASH_CHUNK_BYTES * 2 + 123;
    let mut data_big = vec![0u8; total_size];
    // Put 0x0102030405060708 in first 8 bytes of head and 0xffffffffffffffff in last 8 bytes of tail
    let head_val: u64 = 0x0102_0304_0506_0708;
    let tail_val: u64 = u64::MAX;
    data_big[..8].copy_from_slice(&head_val.to_le_bytes());
    data_big[total_size - 8..].copy_from_slice(&tail_val.to_le_bytes());
    std::fs::write(&big_vid, &data_big).unwrap();
    let expected_big = (total_size as u64).wrapping_add(head_val).wrapping_add(tail_val);
    let got_big = compute_oshash_in_roots(&big_vid, &[canonical_root]).unwrap();
    assert_eq!(got_big.len(), 16);
    assert_eq!(got_big, format!("{expected_big:016x}"));
}

#[test]
fn only_registered_processes_are_ended() {
    // Waits for its input, which stays open, so it runs until it is ended.
    let start = || {
        let mut cmd = background_command(Path::new(if cfg!(windows) { "cmd" } else { "cat" }));
        cmd.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().unwrap()
    };
    let mut child = start();
    let pid = child.id();
    // Not registered (as a pid is after its process exited): left alone.
    terminate_pid(pid);
    std::thread::sleep(std::time::Duration::from_millis(150));
    assert!(child.try_wait().unwrap().is_none(), "ended a process it didn't know");

    let guard = ActivePidGuard::new(&child);
    assert!(active_media().contains_key(&pid));
    if cfg!(windows) {
        terminate_pid(pid);
        assert!(!child.wait().unwrap().success());
    } else {
        let _ = child.kill();
        let _ = child.wait();
    }
    drop(guard);
    assert!(!active_media().contains_key(&pid));
}

#[test]
fn parse_local_audio_tracks_filters_non_audio_when_codec_type_present() {
    let combined = serde_json::json!({
        "streams": [
            { "index": 0, "codec_type": "video", "codec_name": "h264" },
            { "index": 1, "codec_type": "audio", "codec_name": "eac3", "channels": 6, "tags": { "language": "jpn" }, "disposition": { "default": 1 } },
            { "index": 2, "codec_type": "subtitle", "codec_name": "ass" },
            { "index": 3, "codec_type": "audio", "codec_name": "aac", "channels": 2, "tags": { "language": "eng" }, "disposition": { "default": 0 } }
        ]
    });
    let tracks = parse_local_audio_tracks(&combined);
    assert_eq!(tracks.len(), 2);
    assert_eq!(tracks[0].index, 0);
    assert_eq!(tracks[0].codec, "eac3");
    assert!(tracks[0].is_default);
    assert_eq!(tracks[1].index, 1);
    assert_eq!(tracks[1].codec, "aac");
}

#[test]
fn ffprobe_cache_evicts_lru_over_capacity() {
    let mut cache = Vec::new();
    let k1 = (PathBuf::from("a.mkv"), 10, 1);
    let k2 = (PathBuf::from("b.mkv"), 20, 2);
    let k3 = (PathBuf::from("c.mkv"), 30, 3);
    ffprobe_cache_insert_into(&mut cache, k1.clone(), serde_json::json!({"id": 1}), 2);
    ffprobe_cache_insert_into(&mut cache, k2.clone(), serde_json::json!({"id": 2}), 2);
    // Touch k1 so k2 becomes the LRU entry.
    assert_eq!(ffprobe_cache_get_from(&mut cache, &k1), Some(serde_json::json!({"id": 1})));
    ffprobe_cache_insert_into(&mut cache, k3.clone(), serde_json::json!({"id": 3}), 2);
    assert_eq!(ffprobe_cache_get_from(&mut cache, &k2), None);
    assert_eq!(ffprobe_cache_get_from(&mut cache, &k1), Some(serde_json::json!({"id": 1})));
    assert_eq!(ffprobe_cache_get_from(&mut cache, &k3), Some(serde_json::json!({"id": 3})));
}
