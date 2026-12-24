use super::*;

#[test]
fn only_pq_and_hlg_count_as_hdr() {
    let asked = PROBE_ENTRIES.split(':').find_map(|p| p.strip_prefix("stream=")).unwrap();
    for field in ["codec_type", "width", "color_transfer", "color_primaries", "color_space"] {
        assert!(asked.split(',').any(|f| f == field), "ffprobe isn't asked for {field}");
    }
    let probe = |transfer: &str| {
        serde_json::json!({"streams": [
            {"codec_type": "video", "width": 600, "color_transfer": "smpte2084", "disposition": {"attached_pic": 1}},
            {"codec_type": "video", "width": 3840, "color_transfer": transfer},
        ]})
    };
    assert_eq!(hdr_info(&probe("smpte2084")).map(|h| h.width), Some(3840));
    assert_eq!(hdr_info(&probe("arib-std-b67")).map(|h| h.width), Some(3840));
    assert_eq!(hdr_info(&probe("bt709")), None);
    assert_eq!(hdr_info(&serde_json::json!({"streams": [{"codec_type": "video", "width": 1920}]})), None);
}

#[test]
fn hdr_is_scaled_down_and_fills_color_tags_safely() {
    let info = |width: u64, primaries: Option<&str>, space: Option<&str>| HdrInfo {
        width,
        transfer: "smpte2084".into(),
        primaries: primaries.map(str::to_string),
        space: space.map(str::to_string),
    };
    let uhd_gpu = hdr_to_sdr_filter(&info(3840, None, None), true);
    assert!(uhd_gpu.contains("scale=1920:-2"));
    assert!(uhd_gpu.starts_with("setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,"));
    let hd_gpu = hdr_to_sdr_filter(&info(1920, None, None), true);
    assert!(hd_gpu.contains("scale=trunc(iw/2)*2:trunc(ih/2)*2"));
    let fhd_cpu = hdr_to_sdr_filter(&info(1920, Some("bt2020"), Some("bt2020nc")), false);
    assert!(fhd_cpu.contains("scale=1280:-2"));
    assert!(fhd_cpu.contains("zscale"));
    let hd_cpu = hdr_to_sdr_filter(&info(1280, None, Some("bt2020c")), false);
    assert!(hd_cpu.starts_with("setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,"));
    assert!(hd_cpu.contains("scale=trunc(iw/2)*2:trunc(ih/2)*2"));
    assert!(!info(1920, None, Some("bt2020c")).supports_opencl());
    assert!(info(1920, None, None).supports_opencl());

    // The converted picture is labelled as what it is, after every other filter.
    let args = h264_encode_args(Path::new("no-such-ffmpeg"), Some(&info(1920, None, Some("bt2020c"))));
    assert!(args[1].ends_with("setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709"));
    assert!(!h264_encode_args(Path::new("no-such-ffmpeg"), None)[1].contains("setparams"));
}
