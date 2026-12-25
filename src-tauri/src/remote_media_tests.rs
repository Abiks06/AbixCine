use super::*;

const MB: u64 = 1024 * 1024;

#[test]
fn a_long_film_never_fills_the_disk() {
    // Four-second segments at 80 Mbit/s: about 40 MB each, 72 GB for two hours.
    let film: Vec<(f64, u64)> = vec![(4.0, 40 * MB); 1800];
    let (mut held, mut kept, mut made, mut peak) = (false, 0usize, 0usize, 0u64);
    for watched in 0..1750usize {
        // Between two requests FFmpeg makes up to ten more, unless it is held.
        for _ in 0..10 {
            if !held && made < film.len() {
                made += 1;
            }
            let w = plan_window(&film[..made], (made > 0).then(|| watched.min(made - 1)), held, kept);
            assert!(w.keep_from >= kept && w.keep_from <= watched);
            (held, kept) = (w.hold, w.keep_from);
        }
        assert!(made > watched, "the viewer caught up at {watched}");
        peak = peak.max((made - kept) as u64 * 40 * MB);
    }
    assert!(peak < MIN_FREE_BYTES, "kept {} MB", peak / MB);
    assert!(kept > 1600);
}

#[test]
fn reading_pauses_far_ahead_and_resumes_before_it_runs_out() {
    let segs = vec![(4.0, MB); 100];
    // Nothing asked for yet: still bounded.
    assert!(plan_window(&segs, None, false, 0).hold);
    assert!(!plan_window(&segs[..40], None, false, 0).hold);
    assert!(!plan_window(&segs, Some(60), false, 0).hold);
    // Once held, it stays held until 90 seconds are left.
    assert!(plan_window(&segs, Some(70), true, 0).hold);
    assert!(!plan_window(&segs, Some(78), true, 0).hold);
    // Segments longer than the limits never leave the player with nothing.
    assert!(!plan_window(&[(400.0, MB), (400.0, MB)], None, false, 0).hold);
    assert_eq!(plan_window(&[(400.0, MB); 5], Some(4), false, 0).keep_from, 2);
}

#[test]
fn knows_which_seeks_need_a_new_conversion() {
    let d = [4.0; 10];
    assert!(window_covers(&d, 0, 0.0));
    assert!(window_covers(&d, 3, 12.0));
    assert!(!window_covers(&d, 3, 11.9));
    assert!(!window_covers(&d, 3, 40.0));
    assert!(!window_covers(&[], 0, 0.0));
}

#[test]
fn reads_names_and_addresses_strictly() {
    assert_eq!(segment_index("seg_00042.m4s"), Some(42));
    assert_eq!(segment_index("init.mp4"), None);
    assert_eq!(token_in_query("/p?u=abc&h=e30&s=17"), Some(17));
    assert_eq!(token_in_query("/p?u=abc&h=e30"), None);
    assert_eq!(query_of("http://abxs.localhost/p?u=aHR0&h=e30").as_deref(), Ok("u=aHR0&h=e30"));
    assert!(query_of("http://abxs.localhost/p?u=aHR0&s=9").is_err());
    assert!(query_of("https://example.com/movie.mkv").is_err());
    assert!(query_of("http://abxs.localhost/p?u=a b").is_err());
    assert_eq!(segment_durations("#EXTM3U\n#EXTINF:4.004,\nseg_00000.m4s\n#EXTINF:3.5,\nseg_00001.m4s\n"), [4.004, 3.5]);
}

#[test]
fn only_files_the_webview_opens_are_left_alone() {
    let file = |format: &str, video: &str, audio: &str| {
        serde_json::json!({
            "format": {"format_name": format},
            "streams": [{"codec_type": "video", "codec_name": video}, {"codec_type": "audio", "codec_name": audio}],
        })
    };
    assert!(plays_as_it_is(&file("matroska,webm", "h264", "aac")));
    assert!(plays_as_it_is(&file("mov,mp4,m4a,3gp,3g2,mj2", "hevc", "aac")));
    assert!(!plays_as_it_is(&file("matroska,webm", "hevc", "aac")));
    assert!(!plays_as_it_is(&file("matroska,webm", "h264", "eac3")));
    assert!(!plays_as_it_is(&file("mov,mp4,m4a,3gp,3g2,mj2", "h264", "ac3")));
    assert!(!plays_as_it_is(&file("mpegts", "h264", "aac")));
    for old in ["mpeg4", "mpeg2video", "vc1"] {
        assert!(!plays_as_it_is(&file("mov,mp4,m4a,3gp,3g2,mj2", old, "aac")), "{old}");
    }
}

/// The whole path on a real online file, through the gateway:
/// `ABX_FFMPEG=<ffmpeg.exe> ABX_REMOTE=<https url> cargo test real_online -- --ignored --nocapture`.
#[test]
#[ignore]
fn real_online_file_plays_from_the_middle_within_the_window() {
    use base64::Engine as _;
    let ffmpeg = PathBuf::from(std::env::var_os("ABX_FFMPEG").expect("ABX_FFMPEG"));
    let url = std::env::var("ABX_REMOTE").expect("ABX_REMOTE");
    let ffprobe = ffmpeg.with_file_name("ffprobe.exe");
    let _ = rustls::crypto::ring::default_provider().install_default();
    crate::gateway::start();
    let cache_dir = std::env::temp_dir().join(format!("abx-remote-{}", std::process::id()));
    std::fs::create_dir_all(&cache_dir).unwrap();
    let query = format!("u={}&h=e30", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(&url));
    let middle = std::env::var("ABX_START").ok().and_then(|s| s.parse().ok()).unwrap_or(45.0);
    for (token, start_at) in [(1u64, 0.0), (2, middle)] {
        let t = Instant::now();
        let (dir_name, offset) = start(Job {
            token,
            ffmpeg: ffmpeg.clone(),
            ffprobe: ffprobe.clone(),
            cache_dir: cache_dir.clone(),
            query: query.clone(),
            input: crate::gateway::remote_input_url(&query, token).unwrap(),
            start_at,
            audio_index: None,
            transcode_hevc: false,
        })
        .unwrap();
        println!("start_at {start_at}: ready in {:?}, offset {offset}", t.elapsed());
        assert!(offset <= start_at);
        let dir = cache_dir.join(&dir_name);
        let s = session(token).expect("running");
        // A slow host gets eight seconds; a fast one runs until it is told to pause.
        for waited in 0..50 {
            let made: f64 = segment_durations(&read_playlist(&dir)).iter().sum();
            if s.held.load(Ordering::Acquire) || (waited >= 16 && made < 60.0) {
                break;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        println!(
            "after 8 s: {} segments, {:.0} s, {} MB, held {}, done {}, error {:?}",
            segment_durations(&read_playlist(&dir)).len(),
            segment_durations(&read_playlist(&dir)).iter().sum::<f64>(),
            crate::dir_size_bytes(&dir) / MB,
            s.held.load(Ordering::Acquire),
            s.done.load(Ordering::Acquire),
            s.error.lock().unwrap()
        );
        assert!(remote_media_covers(token, start_at - offset));
        let out = crate::background_command(&ffprobe)
            .args(["-v", "error", "-allowed_extensions", "ALL", "-live_start_index", "0"])
            .args(["-show_entries", "stream=codec_name,codec_tag_string,width,height,start_time", "-of", "csv=p=0"])
            .arg(dir.join("playlist.m3u8"))
            .output()
            .unwrap();
        println!("streams:\n{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        // The picture at the start is the one the film has at `offset`.
        if let Some(film) = std::env::var_os("ABX_FILM") {
            let first = |cmd: &mut std::process::Command| {
                let out = cmd.args(["-map", "0:V:0", "-frames:v", "1", "-pix_fmt", "yuv420p", "-f", "md5", "-"]).output().unwrap();
                String::from_utf8_lossy(&out.stdout).trim().to_string()
            };
            let ours = first(crate::background_command(&ffmpeg).args(["-v", "error", "-allowed_extensions", "ALL", "-live_start_index", "0", "-i"]).arg(dir.join("playlist.m3u8")));
            let film = first(crate::background_command(&ffmpeg).args(["-v", "error", "-ss", &format!("{offset:.3}"), "-i"]).arg(film));
            assert!(ours.starts_with("MD5="));
            assert_eq!(ours, film);
        }
    }
    // On a fast server: the viewer moves on, so reading resumes and what was watched is deleted.
    if let Some(s) = session(2).filter(|s| s.held.load(Ordering::Acquire)) {
        let made = segment_durations(&read_playlist(&s.dir)).len();
        // Long enough for the server to drop the paused connection.
        std::thread::sleep(Duration::from_secs(5));
        assert!(segment_durations(&read_playlist(&s.dir)).len() <= made + 1, "still converting while paused");
        for i in (0..made).step_by(4) {
            note_requested(&s.dir_name, &segment_name(i, true));
            std::thread::sleep(Duration::from_millis(400));
        }
        std::thread::sleep(Duration::from_secs(3));
        let now = segment_durations(&read_playlist(&s.dir)).len();
        println!("moved on to {made}: {now} segments made, kept from {}, {} MB", s.kept_from.load(Ordering::Acquire), crate::dir_size_bytes(&s.dir) / MB);
        assert!(now > made, "didn't resume");
        assert!(!s.done.load(Ordering::Acquire) || s.error.lock().unwrap().is_none());
    }
    // The second one replaced the first, and stopping leaves nothing behind.
    stop_remote_media(2);
    std::thread::sleep(Duration::from_secs(2));
    assert_eq!(std::fs::read_dir(&cache_dir).unwrap().count(), 0);
    let _ = std::fs::remove_dir_all(&cache_dir);
}

/// Run by the test below in a process of its own, which is then killed.
#[cfg(windows)]
#[test]
#[ignore = "helper: started by a_conversion_ends_when_the_app_is_killed"]
// Never waited for: this process is killed with the child still running.
#[allow(clippy::zombie_processes)]
fn helper_starts_a_child_and_waits() {
    let Ok(out) = std::env::var("ABX_CHILD_PID_FILE") else { return };
    let child = std::process::Command::new("ping").args(["-n", "60", "127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap();
    end_with_app(&child);
    std::fs::write(out, child.id().to_string()).unwrap();
    std::thread::sleep(Duration::from_secs(60));
}

#[cfg(windows)]
#[test]
fn a_conversion_ends_when_the_app_is_killed() {
    let file = std::env::temp_dir().join(format!("abx-child-{}.txt", std::process::id()));
    let _ = std::fs::remove_file(&file);
    let mut app = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "remote_media::tests::helper_starts_a_child_and_waits"])
        .env("ABX_CHILD_PID_FILE", &file)
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let wait = |ok: &dyn Fn() -> bool| (0..100).any(|_| ok() || { std::thread::sleep(Duration::from_millis(100)); false });
    let pid = || std::fs::read_to_string(&file).ok().filter(|p| !p.is_empty());
    let started = wait(&|| pid().is_some());
    let pid = pid().unwrap_or_default();
    let running = || {
        let out = std::process::Command::new("tasklist").args(["/NH", "/FI", &format!("PID eq {pid}")]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).to_lowercase().contains("ping")
    };
    let ran = started && running();
    let _ = app.kill();
    let _ = app.wait();
    let _ = std::fs::remove_file(&file);
    assert!(ran, "the child never started");
    assert!(wait(&|| !running()), "the child outlived the app");
}

/// FFmpeg names the address it couldn't open, and that one holds the gateway's token.
/// Needs the bundled tools: `ABX_FFMPEG=<ffmpeg.exe> cargo test -- --ignored`.
#[test]
#[ignore]
fn a_failed_look_inside_keeps_the_gateway_address_to_itself() {
    use base64::Engine as _;
    let ffmpeg = PathBuf::from(std::env::var_os("ABX_FFMPEG").expect("ABX_FFMPEG"));
    let _ = rustls::crypto::ring::default_provider().install_default();
    crate::gateway::start();
    // The gateway refuses this PC as a target.
    let query = format!("u={}&h=e30", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode("http://127.0.0.1:1/film.mkv?key=abc"));
    let input = crate::gateway::remote_input_url(&query, 1).unwrap();
    let why = ffprobe_json(&ffmpeg.with_file_name("ffprobe.exe"), Path::new(&input), true, &["-show_format"]).unwrap_err();
    assert!(why.contains("403") && why.contains("the stream"), "{why}");
    assert!(!why.contains("127.0.0.1") && !why.contains("u="), "{why}");
}
