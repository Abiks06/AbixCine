use super::*;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex};

fn make_sniffed(url: &str, kind: &'static str) -> Sniffed {
    Sniffed {
        url: url.to_string(),
        kind,
        headers: Hdrs::default(),
        subtitles: vec![],
        verified: None,
        quality: None,
    }
}

#[test]
fn captures_supported_subtitle_extensions_and_mimes() {
    assert!(is_sniffed_subtitle("https://cdn.example.com/subs/en.vtt?t=1", ""));
    assert!(is_sniffed_subtitle("https://cdn.example.com/subs/en.srt", ""));
    assert!(is_sniffed_subtitle("https://cdn.example.com/subs/jp.ASS?sig=abc", ""));
    assert!(is_sniffed_subtitle("https://cdn.example.com/subs/dialogue.ssa", ""));
    assert!(is_sniffed_subtitle("https://cdn.example.com/track?id=1", "text/vtt; charset=utf-8"));
    assert!(is_sniffed_subtitle("https://cdn.example.com/track?id=2", "text/x-ssa"));
    assert!(is_sniffed_subtitle("https://cdn.example.com/track?id=3", "application/x-subrip"));
    assert!(!is_sniffed_subtitle("https://cdn.example.com/video.mp4", "video/mp4"));
}

#[test]
fn ignores_thumbnail_sprite_and_bif_vtt_urls() {
    assert!(!is_sniffed_subtitle("https://cdn.example.com/v/123/thumbnails.vtt", "text/vtt"));
    assert!(!is_sniffed_subtitle("https://cdn.example.com/v/123/thumbs.vtt?exp=999", "text/vtt"));
    assert!(!is_sniffed_subtitle("https://cdn.example.com/v/123/sprite.vtt", ""));
    assert!(!is_sniffed_subtitle("https://cdn.example.com/v/123/storyboard.vtt", "text/vtt"));
    assert!(!is_sniffed_subtitle("https://cdn.example.com/bif/preview.vtt", "text/vtt"));
    assert!(!is_sniffed_subtitle("https://cdn.example.com/bif/track?id=1", "text/vtt"));
    // Real subtitles must still be captured
    assert!(is_sniffed_subtitle("https://cdn.example.com/subs/English.vtt", "text/vtt"));
}

#[test]
fn ranks_master_primary_hls_ahead_of_variants_and_deprioritizes_previews_and_ads() {
    assert!(is_preview_or_ad_url("https://cdn.example.com/ads/preroll.m3u8"));
    assert!(is_preview_or_ad_url("https://cdn.example.com/video/preview_720.mp4"));
    assert!(is_preview_or_ad_url("https://cdn.example.com/teaser/master.m3u8"));
    assert!(is_preview_or_ad_url("https://cdn.example.com/movie-trailer.m3u8"));
    // Words like "download", "adaptive", "shadow", "media" must NOT false-positive on "ad"
    assert!(!is_preview_or_ad_url("https://cdn.example.com/download/adaptive/shadow_media/master.m3u8"));

    let mut cands = vec![
        make_sniffed("https://cdn.example.com/trailer/master.m3u8", "hls"),
        make_sniffed("https://cdn.example.com/movie.mp4", "mp4"),
        make_sniffed("https://cdn.example.com/ads/ad1/playlist.m3u8", "hls"),
        make_sniffed("https://cdn.example.com/v/720p/chunklist.m3u8", "hls"),
        make_sniffed("https://cdn.example.com/v/index.m3u8", "hls"),
        make_sniffed("https://cdn.example.com/v/playlist.m3u8", "hls"),
        make_sniffed("https://cdn.example.com/v/master.m3u8", "hls"),
        make_sniffed("https://cdn.example.com/v/manifest.mpd", "dash"),
    ];
    sort_candidates(&mut cands);
    let urls: Vec<&str> = cands.iter().map(|c| c.url.as_str()).collect();
    assert_eq!(
        urls,
        vec![
            "https://cdn.example.com/v/master.m3u8",
            "https://cdn.example.com/v/playlist.m3u8",
            "https://cdn.example.com/v/index.m3u8",
            "https://cdn.example.com/v/720p/chunklist.m3u8",
            "https://cdn.example.com/v/manifest.mpd",
            "https://cdn.example.com/movie.mp4",
            "https://cdn.example.com/trailer/master.m3u8",
            "https://cdn.example.com/ads/ad1/playlist.m3u8",
        ]
    );
}

#[test]
fn prefers_multivariant_master_over_single_bitrate_without_extra_delay() {
    let calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let calls_ref = calls.clone();
    let chosen = tauri::async_runtime::block_on(select_verified_candidate(
        vec![
            make_sniffed("https://cdn.example.com/v/720p/playlist.m3u8", "hls"),
            make_sniffed("https://cdn.example.com/v/alt_stream.m3u8", "hls"),
            make_sniffed("https://cdn.example.com/v/backup.m3u8", "hls"),
        ],
        vec!["https://cdn.example.com/subs/en.vtt".into()],
        move |u, _h| {
            let calls_ref = calls_ref.clone();
            async move {
                calls_ref.lock().unwrap().push(u.clone());
                if u.contains("720p") {
                    Some(0)
                } else if u.contains("alt_stream") {
                    Some(1080)
                } else {
                    Some(720)
                }
            }
        },
    ))
    .unwrap();

    assert_eq!(chosen.url, "https://cdn.example.com/v/alt_stream.m3u8");
    assert_eq!(chosen.verified, Some(true));
    assert_eq!(chosen.quality, Some(1080));
    assert_eq!(chosen.subtitles, vec!["https://cdn.example.com/subs/en.vtt"]);
    // Continued past single-bitrate Some(0), then stopped immediately once q > 0 validated cleanly.
    assert_eq!(
        *calls.lock().unwrap(),
        vec![
            "https://cdn.example.com/v/720p/playlist.m3u8",
            "https://cdn.example.com/v/alt_stream.m3u8",
        ]
    );

    // When the first HLS validates with q > 0, no further HLS requests are made at all.
    let count = Arc::new(AtomicUsize::new(0));
    let count_ref = count.clone();
    let immediate = tauri::async_runtime::block_on(select_verified_candidate(
        vec![
            make_sniffed("https://cdn.example.com/v/master.m3u8", "hls"),
            make_sniffed("https://cdn.example.com/v/second_master.m3u8", "hls"),
        ],
        vec![],
        move |_u, _h| {
            let count_ref = count_ref.clone();
            async move {
                count_ref.fetch_add(1, Ordering::Relaxed);
                Some(720)
            }
        },
    ))
    .unwrap();
    assert_eq!(immediate.url, "https://cdn.example.com/v/master.m3u8");
    assert_eq!(immediate.quality, Some(720));
    assert_eq!(count.load(Ordering::Relaxed), 1);
}

#[test]
fn falls_back_cleanly_for_single_bitrate_unverified_and_non_hls_candidates() {
    // Single-bitrate verified HLS (Some(0)) still beats trailing MP4 and deprioritized preview masters.
    let calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let calls_ref = calls.clone();
    let single_hls = tauri::async_runtime::block_on(select_verified_candidate(
        vec![
            make_sniffed("https://cdn.example.com/preview/master.m3u8", "hls"),
            make_sniffed("https://cdn.example.com/v/chunklist.m3u8", "hls"),
            make_sniffed("https://cdn.example.com/v/video.mp4", "mp4"),
        ],
        vec![],
        move |u, _h| {
            let calls_ref = calls_ref.clone();
            async move {
                calls_ref.lock().unwrap().push(u.clone());
                if u.contains("preview") { Some(1080) } else { Some(0) }
            }
        },
    ))
    .unwrap();
    assert_eq!(single_hls.url, "https://cdn.example.com/v/chunklist.m3u8");
    assert_eq!(single_hls.verified, Some(true));
    assert_eq!(single_hls.quality, None);
    assert_eq!(*calls.lock().unwrap(), vec!["https://cdn.example.com/v/chunklist.m3u8"]);

    // Failed HLS verification falls back to MP4 when present, or unverified HLS when alone.
    let mp4_fallback = tauri::async_runtime::block_on(select_verified_candidate(
        vec![
            make_sniffed("https://cdn.example.com/v/bad.m3u8", "hls"),
            make_sniffed("https://cdn.example.com/v/film.mp4", "mp4"),
        ],
        vec![],
        |_u, _h| async { None },
    ))
    .unwrap();
    assert_eq!(mp4_fallback.url, "https://cdn.example.com/v/film.mp4");
    assert_eq!(mp4_fallback.verified, None);

    let hls_fallback = tauri::async_runtime::block_on(select_verified_candidate(
        vec![make_sniffed("https://cdn.example.com/v/bad.m3u8", "hls")],
        vec![],
        |_u, _h| async { None },
    ))
    .unwrap();
    assert_eq!(hls_fallback.url, "https://cdn.example.com/v/bad.m3u8");
    assert_eq!(hls_fallback.verified, Some(false));
}

#[test]
fn keeps_looking_past_sd_for_an_hd_playlist() {
    let pick = |names: &[&str]| {
        let list = names.iter().map(|n| make_sniffed(&format!("https://cdn.example.com/v/{n}"), "hls")).collect();
        tauri::async_runtime::block_on(select_verified_candidate(list, vec![], |u, _h| async move {
            Some(if u.contains("low") {
                360
            } else if u.contains("mid") {
                480
            } else if u.contains("full") {
                1080
            } else {
                0
            })
        }))
        .unwrap()
    };
    let hd = pick(&["low/master.m3u8", "mid/playlist.m3u8", "full.m3u8"]);
    assert_eq!((hd.url.as_str(), hd.quality), ("https://cdn.example.com/v/full.m3u8", Some(1080)));
    // Nothing better on the page: its best SD stream, said to be SD, not its unlabelled variant.
    let sd = pick(&["low/master.m3u8", "mid/playlist.m3u8", "chunks.m3u8"]);
    assert_eq!((sd.url.as_str(), sd.quality), ("https://cdn.example.com/v/mid/playlist.m3u8", Some(480)));
}

#[test]
fn queued_permit_acquisition_honors_cancellation_without_blocking() {
    tauri::async_runtime::block_on(async {
        let local_sem = tokio::sync::Semaphore::new(1);
        let _held = local_sem.acquire().await.unwrap();
        let (tx, mut rx) = tokio::sync::watch::channel(false);
        let cancel_task = tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            let _ = tx.send(true);
        });
        let permit = acquire_permit_or_cancel(&local_sem, Some(&mut rx)).await.unwrap();
        assert!(permit.is_none());
        let _ = cancel_task.await;
    });
}

#[test]
fn adblock_engine_blocks_ads_popunders_miners_and_anti_devtools() {
    let embed = "https://vidsrc.example.com/embed/movie/123";

    // Known ad networks & subdomains
    assert!(check_network_request("https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js", embed, "script"));
    assert!(check_network_request("https://sub.popads.net/pop.js", embed, "script"));
    assert!(check_network_request("https://a.exosrv.com/ad-provider.js", embed, "script"));
    assert!(check_network_request("https://cdn.adsterra.com/banner.js", embed, "script"));
    assert!(check_network_request("https://ukankingwithea.com/jump/next", embed, "document"));
    assert!(check_network_request("https://a.magsrv.com/native.js", embed, "script"));

    // Crypto miners
    assert!(check_network_request("https://coinhive.com/lib/coinhive.min.js", embed, "script"));
    assert!(check_network_request("https://authedmine.com/lib/authedmine.min.js", embed, "script"));
    assert!(check_network_request("https://sub.monero-miner.com/mine.js", embed, "script"));
    assert!(check_network_request("https://coinimp.com/scripts/imp.js", embed, "script"));
    assert!(check_network_request("https://cointraffic.io/js/banner.js", embed, "script"));
    assert!(check_network_request("https://webminepool.com/lib/base.js", embed, "script"));
    assert!(is_blocked_host("sub.coinhive.com"));
    assert!(!is_blocked_host("cdn.example.com"));

    // Anti-devtools / anti-adblock kits anywhere
    assert!(check_network_request("https://cdn.example.org/assets/disable-devtool.min.js", embed, "script"));
    assert!(is_blocked_url("https://cdn.example.org/assets/fuckadblock.js"));

    // Third-party popunder & VAST/VPAID tag patterns
    assert!(check_network_request("https://tracker.other.org/js/popunder.min.js", embed, "script"));
    assert!(check_network_request("https://ads.other.org/tags/vast.xml", embed, "xmlhttprequest"));
}

#[test]
fn blocked_host_hashes_are_strictly_sorted_and_rules_omit_plaintext_miner_strings() {
    assert!(
        BLOCKED_HOST_HASHES.windows(2).all(|w| w[0] < w[1]),
        "BLOCKED_HOST_HASHES must stay strictly sorted in ascending order for binary_search"
    );
    let rules_lower = CURATED_RULES.to_ascii_lowercase();
    let hosts_lower: Vec<String> = BLOCKED_HOSTS.iter().map(|h| h.to_ascii_lowercase()).collect();
    for forbidden in [
        "coinhive",
        "monero",
        "miner",
        "cryptoloot",
        "crypto-loot",
        "coinimp",
        "authedmine",
        "jsecoin",
        "cointraffic",
        "coinzilla",
    ] {
        assert!(!rules_lower.contains(forbidden), "CURATED_RULES unexpectedly contains {forbidden}");
        assert!(
            !hosts_lower.iter().any(|h| h.contains(forbidden)),
            "BLOCKED_HOSTS unexpectedly contains {forbidden}"
        );
    }
}

#[test]
fn adblock_engine_allows_video_streams_segments_subtitles_and_local_origins() {
    let embed = "https://vidsrc.example.com/embed/movie/123";

    // Video streams & segments must never be blocked
    assert!(!check_network_request("https://cdn.example.com/hls/master.m3u8", embed, "xmlhttprequest"));
    assert!(!check_network_request("https://cdn.example.com/hls/720p/seg-001.ts", embed, "xmlhttprequest"));
    assert!(!check_network_request("https://cdn.example.com/dash/manifest.mpd", embed, "xmlhttprequest"));
    assert!(!check_network_request("https://cdn.example.com/video/movie_1080p.mp4", embed, "media"));
    assert!(!check_network_request("https://cdn.example.com/download/adaptive/shadow_media/master.m3u8", embed, "xmlhttprequest"));
    assert!(!check_network_request("https://cdn.example.com/subs/English.vtt", embed, "other"));

    // Localhost, proxy & Tauri origins must always be exempt
    assert!(!check_network_request("http://abxs.localhost/p?u=https%3A%2F%2Fcdn.example.com%2Fmaster.m3u8", "http://localhost:1420/", "xmlhttprequest"));
    assert!(!check_network_request("http://localhost:1420/assets/index.js", "http://localhost:1420/", "script"));
    assert!(!check_network_request("http://tauri.localhost/index.html", "", "document"));
    assert!(!check_network_request("http://asset.localhost/poster.jpg", "http://tauri.localhost/", "image"));
    assert!(!is_blocked_url("http://abxs.localhost/p?url=https%3A%2F%2Fdoubleclick.net%2Ftest"));
    assert!(!is_blocked_url("about:blank"));
}

#[test]
fn cosmetic_and_scriptlet_injection_skips_local_origins_and_sanitizes_embeds() {
    assert!(build_cosmetic_injection_js("http://localhost:1420/").is_none());
    assert!(build_cosmetic_injection_js("http://tauri.localhost/index.html").is_none());
    assert!(build_cosmetic_injection_js("http://abxs.localhost/p?u=1").is_none());
    assert!(build_scriptlet_injection_js("http://localhost:1420/").is_none());
    assert!(build_cosmetic_injection_js("about:blank").is_none());

    let js = build_cosmetic_injection_js("https://vidsrc.to/embed/123")
        .expect("embed page should receive cosmetic & scriptlet injection");
    assert!(js.contains("data-abx-shield"));
    assert!(js.contains("display: none !important"));
    assert!(js.contains(".ad-overlay"));
    assert!(js.contains("abxNoWoiF"));
    assert!(js.contains("abxSetConstant"));
    // Must never hide video or common player containers
    assert!(!js.contains(".plyr"));
    assert!(!js.contains(".vjs-"));

    let early_js = build_scriptlet_injection_js("https://vidsrc.to/embed/123")
        .expect("embed page should receive early scriptlet injection");
    assert!(early_js.contains("abxNoWoiF"));
    assert!(early_js.contains("abxSetConstant"));

    // Generic cosmetic hide rules also apply to unlisted embed origins
    let generic_js = build_cosmetic_injection_js("https://player.example.org/e/1")
        .expect("generic embed should receive cosmetic CSS hide rules");
    assert!(generic_js.contains("data-abx-shield"));
    assert!(generic_js.contains(".ad-overlay"));
}

#[test]
fn custom_supplementary_rules_can_extend_engine() {
    let custom = build_engine(Some("||evil-custom-rotator.example^\n"));
    assert!(check_network_request_with_engine(
        &custom,
        "https://sub.evil-custom-rotator.example/pop.js",
        "https://vidsrc.example.com/embed/1",
        "script",
        "get",
    ));
    assert!(!check_network_request_with_engine(
        &custom,
        "http://abxs.localhost/p?u=https%3A%2F%2Fevil-custom-rotator.example%2F",
        "http://localhost:1420/",
        "xmlhttprequest",
        "get",
    ));
}

#[test]
fn the_downloaded_list_can_only_block_hosts() {
    let list = "[Adblock Plus 1.1]\r\n! note\r\n||new-ads.example^\r\n  ||more-ads.example^  \n\
        @@||doubleclick.net^\n||doubleclick.net^$badfilter\n||com^\n||.com^\n||cdn.example^$redirect=noop.js\n\
        ##video\nvidsrc.example##+js(nowoif)\n#@#.ad-overlay\n*\n/movie/\n";
    assert_eq!(host_blocks_only(list), "||new-ads.example^\n||more-ads.example^\n");

    let engine = build_engine(Some(list));
    let blocked = |url: &str| check_network_request_with_engine(&engine, url, "https://vidsrc.example/embed/1", "script", "get");
    assert!(blocked("https://x.new-ads.example/a.js"));
    assert!(blocked("https://ad.doubleclick.net/a.js"), "our own blocks stay");
    assert!(!blocked("https://cdn.site.com/movie/player.js"));
}

#[test]
fn primary_media_candidate_check_ignores_ads_and_previews() {
    let ad = Sniffed {
        url: "https://cdn.example.com/preroll/promo/master.m3u8".into(),
        kind: "hls",
        headers: Hdrs::default(),
        subtitles: vec![],
        verified: None,
        quality: None,
    };
    let preview = Sniffed {
        url: "https://preview.example.com/clip.mp4".into(),
        kind: "mp4",
        headers: Hdrs::default(),
        subtitles: vec![],
        verified: None,
        quality: None,
    };
    let feature = Sniffed {
        url: "https://cdn.example.com/stream/170060/master.m3u8".into(),
        kind: "hls",
        headers: Hdrs::default(),
        subtitles: vec![],
        verified: None,
        quality: None,
    };
    assert!(!has_primary_media_candidate(&[]));
    assert!(!has_primary_media_candidate(&[ad.clone(), preview.clone()]));
    assert!(has_primary_media_candidate(&[ad, preview, feature]));
}

#[test]
fn manifest_request_and_response_classification_cover_txt_and_extensionless_playlists() {
    assert_eq!(classify_manifest_request_uri("https://cdn.example/hls/master.m3u8?tok=1"), Some("hls"));
    assert_eq!(classify_manifest_request_uri("https://cdn.example/hls/master.txt?tok=1"), Some("hls"));
    assert_eq!(classify_manifest_request_uri("https://vixsrc.to/playlist/170060?type=video"), Some("hls"));
    assert_eq!(classify_manifest_request_uri("https://cdn.example/dash/manifest.mpd?id=1"), Some("dash"));
    assert_eq!(classify_manifest_request_uri("https://cdn.example/seg.ts?ref=master.m3u8"), None);
    assert_eq!(classify_manifest_request_uri("https://cdn.example/ads/preroll/master.m3u8"), None);

    assert_eq!(
        classify_response_media("https://vixsrc.to/playlist/170060?type=video", "application/vnd.apple.mpegurl"),
        Some("hls")
    );
    assert_eq!(
        classify_response_media("https://cdn.example/stream/master.txt?k=1", "application/x-mpegurl"),
        Some("hls")
    );
    assert_eq!(
        classify_response_media("https://cdn.example/stream/master.txt?k=1", "text/plain; charset=utf-8"),
        Some("hls")
    );
    assert_eq!(
        classify_response_media("https://vixsrc.to/playlist/170060?type=video", "text/html; charset=utf-8"),
        None
    );
    assert_eq!(
        classify_response_media("https://cdn.example/seg.ts?ref=master.m3u8", "video/mp2t"),
        None
    );
}

#[test]
fn merge_captured_headers_replaces_opaque_response_headers() {
    let resp = Hdrs {
        referer: Some("about:blank".into()),
        origin: Some("null".into()),
        ua: None,
    };
    let req = Hdrs {
        referer: Some("https://embed.vidrift.net/embed/movie/123".into()),
        origin: Some("https://embed.vidrift.net".into()),
        ua: Some("Mozilla/5.0".into()),
    };
    let merged = merge_captured_headers(resp, Some(&req));
    assert_eq!(merged.referer.as_deref(), Some("https://embed.vidrift.net/embed/movie/123"));
    assert_eq!(merged.origin.as_deref(), Some("https://embed.vidrift.net"));
    assert_eq!(merged.ua.as_deref(), Some("Mozilla/5.0"));
}

#[test]
fn player_hook_and_nudge_scripts_include_iframe_spoof_and_selectors() {
    let hook = build_player_hook_script(None);
    assert!(hook.contains("window.self !== window.top"));
    assert!(hook.contains("https://www.themoviedb.org/"));
    assert!(hook.contains("'top'"));
    assert!(hook.contains("'parent'"));
    assert!(hook.contains("'frameElement'"));
    assert!(hook.contains("'referrer'"));
    assert!(hook.contains("'ancestorOrigins'"));
    assert!(hook.contains("closed: false"));

    for sel in [
        ".jw-icon-display",
        ".vjs-big-play-button",
        ".plyr__control--overlaid",
        ".art-state",
        "[aria-label*=\"Play\" i]",
        "[class*=\"play-btn\" i]",
        "#player",
        "'video'",
    ] {
        assert!(NUDGE_JS.contains(sel), "NUDGE_JS missing selector {sel}");
    }
    assert!(!NUDGE_JS.contains("window.open = () => null"));
}
