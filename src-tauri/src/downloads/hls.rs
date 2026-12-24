//! Reading HLS playlists, and writing the local one FFmpeg joins the segments from.

use super::*;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HlsVariant {
    pub uri: String,
    pub bandwidth: u64,
    pub height: Option<u32>,
    pub audio_group: Option<String>,
    #[serde(default)]
    pub subtitles_group: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HlsSubtitleRendition {
    pub group_id: String,
    pub uri: String,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub is_default: bool,
    #[serde(default)]
    pub autoselect: bool,
    #[serde(default)]
    pub forced: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HlsAudioRendition {
    pub group_id: String,
    pub uri: String,
    pub language: Option<String>,
    pub is_default: bool,
    pub autoselect: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HlsKeySpec {
    pub method: String,
    pub uri: Option<String>,
    pub iv: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HlsSegment {
    pub index: usize,
    pub uri: String,
    pub duration: f64,
    pub byte_range: Option<(u64, u64)>,
    pub discontinuity: bool,
    pub key: Option<HlsKeySpec>,
    pub map_uri: Option<String>,
    /// Where the init part sits when it shares its file with the video: (offset, length).
    #[serde(default)]
    pub map_range: Option<(u64, u64)>,
}

impl HlsSegment {
    /// Names one init part: several can sit in the same file.
    pub(super) fn map_key(&self) -> Option<String> {
        let uri = self.map_uri.as_ref()?;
        Some(match self.map_range {
            Some((off, len)) => format!("{uri}#bytes={off}+{len}"),
            None => uri.clone(),
        })
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HlsMediaPlaylist {
    pub target_duration: u32,
    pub media_sequence: u64,
    pub segments: Vec<HlsSegment>,
}

pub(super) fn parse_attr_list(raw: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i < len {
        while i < len && matches!(bytes[i], b' ' | b'\t' | b',') {
            i += 1;
        }
        let key_start = i;
        while i < len && bytes[i] != b'=' && bytes[i] != b',' {
            i += 1;
        }
        if i >= len || bytes[i] != b'=' {
            continue;
        }
        let key = raw[key_start..i].trim().to_ascii_uppercase();
        i += 1; // skip '='
        let val = if i < len && bytes[i] == b'"' {
            i += 1;
            let start = i;
            while i < len && bytes[i] != b'"' {
                i += 1;
            }
            let s = raw[start..i].to_string();
            if i < len {
                i += 1;
            }
            s
        } else {
            let start = i;
            while i < len && bytes[i] != b',' {
                i += 1;
            }
            raw[start..i].trim().to_string()
        };
        if !key.is_empty() {
            map.insert(key, val);
        }
    }
    map
}

pub(super) fn infer_height_from_hint(name_attr: Option<&str>, uri: &str) -> Option<u32> {
    // Strip query string / fragment so CDN tokens (e.g. `?k=v4k9a`) never false-match resolutions.
    let clean_uri = uri.split(['?', '#']).next().unwrap_or(uri);
    let hay = format!("{} {}", name_attr.unwrap_or(""), clean_uri).to_ascii_lowercase();
    let tokens: Vec<&str> = hay
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    // Pass 1: explicit resolution tokens (e.g. "2160p", "4k", "1080p", "720p", "480p", "360p").
    for (needle, h) in [
        ("2160p", 2160),
        ("4k", 2160),
        ("uhd", 2160),
        ("1440p", 1440),
        ("1080p", 1080),
        ("720p", 720),
        ("640p", 640),
        ("576p", 576),
        ("480p", 480),
        ("360p", 360),
    ] {
        if tokens.contains(&needle) {
            return Some(h);
        }
    }
    // Pass 2: bare numeric tokens ("2160", "1080", "720", "480", "360") as whole path/name tokens.
    for (needle, h) in [
        ("2160", 2160),
        ("1440", 1440),
        ("1080", 1080),
        ("720", 720),
        ("480", 480),
        ("360", 360),
    ] {
        if tokens.contains(&needle) {
            return Some(h);
        }
    }
    None
}

pub(super) fn is_audio_only_stream_inf(attrs: &HashMap<String, String>) -> bool {
    if attrs.contains_key("RESOLUTION") {
        return false;
    }
    let Some(codecs) = attrs.get("CODECS") else {
        return false;
    };
    let parts: Vec<String> = codecs
        .split(',')
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        return false;
    }
    let has_video = parts.iter().any(|c| {
        c.starts_with("avc")
            || c.starts_with("hvc")
            || c.starts_with("hev")
            || c.starts_with("av01")
            || c.starts_with("vp09")
            || c.starts_with("vp8")
            || c.starts_with("vp9")
            || c.starts_with("dvh")
            || c.starts_with("mp4v")
    });
    let has_audio = parts.iter().any(|c| {
        c.starts_with("mp4a")
            || c.starts_with("ac-3")
            || c.starts_with("ec-3")
            || c.starts_with("opus")
            || c.starts_with("flac")
            || c.starts_with("vorbis")
    });
    has_audio && !has_video
}

/// A master playlist's variants, audio renditions and subtitle renditions.
pub(crate) type MasterPlaylist = (Vec<HlsVariant>, Vec<HlsAudioRendition>, Vec<HlsSubtitleRendition>);

pub(crate) fn parse_master_playlist_full(
    text: &str,
    base_url: &str,
) -> Result<MasterPlaylist, String> {
    let base = url::Url::parse(base_url).map_err(|e| format!("Invalid master playlist URL: {e}"))?;
    let mut variants = Vec::new();
    let mut audios = Vec::new();
    let mut subtitles = Vec::new();
    let mut pending_inf: Option<HashMap<String, String>> = None;

    for raw_line in text.lines() {
        let line = raw_line.trim().trim_start_matches('\u{feff}').trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA:") {
            let attrs = parse_attr_list(rest);
            let media_type = attrs.get("TYPE").map(String::as_str);
            if media_type == Some("AUDIO") {
                if let (Some(group_id), Some(uri)) = (attrs.get("GROUP-ID"), attrs.get("URI")) {
                    if !uri.trim().is_empty() {
                        audios.push(HlsAudioRendition {
                            group_id: group_id.clone(),
                            uri: stream::resolve(&base, uri),
                            language: attrs.get("LANGUAGE").cloned(),
                            is_default: attrs.get("DEFAULT").map(String::as_str) == Some("YES"),
                            autoselect: attrs.get("AUTOSELECT").map(String::as_str) == Some("YES"),
                        });
                    }
                }
            } else if media_type == Some("SUBTITLES") {
                if let (Some(group_id), Some(uri)) = (attrs.get("GROUP-ID"), attrs.get("URI")) {
                    if !uri.trim().is_empty() {
                        subtitles.push(HlsSubtitleRendition {
                            group_id: group_id.clone(),
                            uri: stream::resolve(&base, uri),
                            language: attrs.get("LANGUAGE").cloned(),
                            name: attrs.get("NAME").cloned(),
                            is_default: attrs.get("DEFAULT").map(String::as_str) == Some("YES"),
                            autoselect: attrs.get("AUTOSELECT").map(String::as_str) == Some("YES"),
                            forced: attrs.get("FORCED").map(String::as_str) == Some("YES"),
                        });
                    }
                }
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            pending_inf = Some(parse_attr_list(rest));
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if let Some(attrs) = pending_inf.take() {
            if is_audio_only_stream_inf(&attrs) {
                continue;
            }
            let bandwidth = attrs
                .get("BANDWIDTH")
                .or_else(|| attrs.get("AVERAGE-BANDWIDTH"))
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            let height = attrs
                .get("RESOLUTION")
                .and_then(|r| {
                    let mut parts = r.split(['x', 'X']);
                    let w = parts.next().and_then(|s| s.trim().parse::<u32>().ok());
                    let h = parts.next().and_then(|s| s.trim().parse::<u32>().ok());
                    normalize_video_resolution(w, h).or(h)
                })
                .or_else(|| infer_height_from_hint(attrs.get("NAME").map(String::as_str), line));
            let audio_group = attrs.get("AUDIO").cloned();
            let subtitles_group = attrs.get("SUBTITLES").cloned();
            variants.push(HlsVariant {
                uri: stream::resolve(&base, line),
                bandwidth,
                height,
                audio_group,
                subtitles_group,
            });
        }
    }

    Ok((variants, audios, subtitles))
}

#[cfg(test)]
pub(crate) fn parse_master_playlist(text: &str, base_url: &str) -> Result<(Vec<HlsVariant>, Vec<HlsAudioRendition>), String> {
    let (variants, audios, _) = parse_master_playlist_full(text, base_url)?;
    Ok((variants, audios))
}

pub(crate) fn select_hls_variant(variants: &[HlsVariant], preferred_quality: Option<u32>) -> Option<&HlsVariant> {
    if variants.is_empty() {
        return None;
    }
    let pref = preferred_quality.filter(|&q| q > 0);
    if let Some(cap) = pref {
        let within: Vec<&HlsVariant> = variants
            .iter()
            .filter(|v| v.height.is_some_and(|h| h <= cap))
            .collect();
        if let Some(best) = within
            .into_iter()
            .max_by_key(|v| (v.height.unwrap_or(0), v.bandwidth))
        {
            // If `best` is strictly below `cap` (e.g. 480p) while an untagged variant has much
            // higher bandwidth (e.g. untagged 1080p rendition), prefer the untagged higher-bitrate
            // variant rather than locking onto SD.
            let best_h = best.height.unwrap_or(0);
            if best_h < cap {
                if let Some(untagged_hi) = variants
                    .iter()
                    .filter(|v| v.height.is_none() && v.bandwidth > best.bandwidth.saturating_mul(3) / 2)
                    .max_by_key(|v| v.bandwidth)
                {
                    return Some(untagged_hi);
                }
            }
            return Some(best);
        }
        // When all tagged variants exceed the user's cap, pick the closest one above it rather than jumping to 4K.
        if let Some(closest_above) = variants
            .iter()
            .filter(|v| v.height.is_some())
            .min_by_key(|v| (v.height.unwrap_or(u32::MAX), std::cmp::Reverse(v.bandwidth)))
        {
            return Some(closest_above);
        }
        // Bandwidth-only master playlist (no RESOLUTION tags at all): honor lower quality caps
        // using realistic bitrate tiers instead of blindly grabbing max bitrate.
        let bw_cap: Option<u64> = if cap <= 360 {
            Some(900_000)
        } else if cap <= 480 {
            Some(1_600_000)
        } else if cap <= 720 {
            Some(3_800_000)
        } else if cap <= 1080 {
            Some(8_500_000)
        } else {
            None
        };
        if let Some(max_bw) = bw_cap {
            if let Some(best_bw) = variants
                .iter()
                .filter(|v| v.bandwidth > 0 && v.bandwidth <= max_bw)
                .max_by_key(|v| v.bandwidth)
            {
                return Some(best_bw);
            }
            if let Some(lowest_bw) = variants
                .iter()
                .filter(|v| v.bandwidth > 0)
                .min_by_key(|v| v.bandwidth)
            {
                return Some(lowest_bw);
            }
        }
    }
    variants
        .iter()
        .max_by_key(|v| (v.height.unwrap_or(0), v.bandwidth))
}

pub(crate) fn normalize_video_resolution(width: Option<u32>, height: Option<u32>) -> Option<u32> {
    let w = width.unwrap_or(0);
    let h = height.unwrap_or(0);
    // A frame wider than 16:9 whose height is exactly a standard height is that resolution:
    // 2582x1080 or 2560x1080 is 1080p stretched wide, not 1440p. (Scope 1440p is 2560x1072, so
    // the width rule below still catches real wide masters.) Without this, two encodes of the
    // same 1080p episode were labelled 1080p and 1440p, and a season read as mixed.
    if h > 0 && u64::from(w) * 9 > u64::from(h) * 16 {
        for std_h in [2160u32, 1440, 1080, 720, 480] {
            if h.abs_diff(std_h) * 1000 <= std_h * 5 {
                return Some(std_h);
            }
        }
    }
    if w >= 3800 || h >= 2000 {
        return Some(2160);
    }
    if w >= 2500 || h >= 1400 {
        return Some(1440);
    }
    if w >= 1880 || h >= 1040 {
        return Some(1080);
    }
    if w >= 1240 || h >= 700 {
        return Some(720);
    }
    if h >= 560 {
        return Some(h);
    }
    if w >= 820 || h >= 460 {
        return Some(480);
    }
    if h >= 240 {
        return Some(h);
    }
    None
}

pub(super) fn select_audio_rendition<'a>(
    audios: &'a [HlsAudioRendition],
    group_id: Option<&str>,
    preferred_audio: Option<&str>,
) -> Option<&'a HlsAudioRendition> {
    let g = group_id?;
    let pool: Vec<&HlsAudioRendition> = audios.iter().filter(|a| a.group_id == g).collect();
    if pool.is_empty() {
        return None;
    }
    if let Some(want) = preferred_audio {
        let want_langs = if want.eq_ignore_ascii_case("dub") {
            ["en", "eng", "english"].as_slice()
        } else {
            ["ja", "jp", "jpn", "japanese"].as_slice()
        };
        if let Some(found) = pool.iter().copied().find(|a| {
            a.language
                .as_deref()
                .is_some_and(|l| want_langs.iter().any(|w| l.eq_ignore_ascii_case(w)))
        }) {
            return Some(found);
        }
    }
    pool.iter()
        .copied()
        .find(|a| a.is_default)
        .or_else(|| pool.iter().copied().find(|a| a.autoselect))
        .or_else(|| pool.first().copied())
}

pub(super) fn parse_byte_range(raw: &str, prev_end: u64) -> Option<(u64, u64)> {
    let mut parts = raw.trim().splitn(2, '@');
    let len = parts.next()?.trim().parse::<u64>().ok()?;
    if len == 0 {
        return None;
    }
    let offset = match parts.next() {
        Some(off) => off.trim().parse::<u64>().ok()?,
        None => prev_end,
    };
    Some((offset, len))
}

pub(crate) fn parse_media_playlist(text: &str, base_url: &str) -> Result<HlsMediaPlaylist, String> {
    let base = url::Url::parse(base_url).map_err(|e| format!("Invalid playlist URL: {e}"))?;
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    if !trimmed.starts_with("#EXTM3U") {
        return Err("Upstream did not return a valid HLS playlist".into());
    }

    let mut target_duration = 6u32;
    let mut media_sequence = 0u64;
    let mut current_key: Option<HlsKeySpec> = None;
    let mut current_map: Option<String> = None;
    let mut current_map_range: Option<(u64, u64)> = None;
    let mut pending_dur: Option<f64> = None;
    let mut pending_range: Option<(u64, u64)> = None;
    let mut prev_range_end = 0u64;
    let mut discontinuity = false;
    let mut segments = Vec::new();

    for raw_line in trimmed.lines() {
        let line = raw_line.trim().trim_start_matches('\u{feff}').trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-TARGETDURATION:") {
            if let Ok(d) = rest.trim().parse::<f64>() {
                target_duration = d.ceil().max(1.0) as u32;
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            if let Ok(seq) = rest.trim().parse::<u64>() {
                media_sequence = seq;
            }
            continue;
        }
        if line.starts_with("#EXT-X-SESSION-KEY:") || line.starts_with("#EXT-X-KEY:") {
            let rest = line.split_once(':').map(|(_, r)| r).unwrap_or("");
            let attrs = parse_attr_list(rest);
            let method = attrs
                .get("METHOD")
                .map(|m| m.trim().to_ascii_uppercase())
                .unwrap_or_default();
            let keyformat = attrs
                .get("KEYFORMAT")
                .map(|k| k.to_ascii_lowercase())
                .unwrap_or_default();
            let key_uri = attrs.get("URI").map(String::as_str).unwrap_or("");

            if method.starts_with("SAMPLE-AES")
                || keyformat.contains("widevine")
                || keyformat.contains("playready")
                || key_uri.to_ascii_lowercase().starts_with("skd:")
            {
                return Err("DRM-protected stream cannot be downloaded".into());
            }

            if line.starts_with("#EXT-X-KEY:") {
                if method == "NONE" || method.is_empty() {
                    current_key = None;
                } else if method == "AES-128" {
                    let resolved = if key_uri.is_empty() {
                        None
                    } else {
                        Some(stream::resolve(&base, key_uri))
                    };
                    current_key = Some(HlsKeySpec {
                        method,
                        uri: resolved,
                        iv: attrs.get("IV").cloned(),
                    });
                } else {
                    return Err(format!("Unsupported HLS encryption method: {method}"));
                }
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MAP:") {
            let attrs = parse_attr_list(rest);
            if let Some(uri) = attrs.get("URI") {
                current_map = Some(stream::resolve(&base, uri));
                current_map_range = attrs.get("BYTERANGE").and_then(|r| parse_byte_range(r, 0));
            }
            continue;
        }
        if line == "#EXT-X-DISCONTINUITY" {
            discontinuity = true;
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            let dur_str = rest.split(',').next().unwrap_or("0").trim();
            pending_dur = dur_str.parse::<f64>().ok().filter(|d| d.is_finite() && *d >= 0.0);
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            if let Some((off, len)) = parse_byte_range(rest, prev_range_end) {
                pending_range = Some((off, len));
                prev_range_end = off.saturating_add(len);
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }

        if let Some(dur) = pending_dur.take() {
            let idx = segments.len();
            segments.push(HlsSegment {
                index: idx,
                uri: stream::resolve(&base, line),
                duration: dur,
                byte_range: pending_range.take(),
                discontinuity,
                key: current_key.clone(),
                map_uri: current_map.clone(),
                map_range: current_map_range,
            });
            discontinuity = false;
        }
    }

    if segments.is_empty() {
        return Err("HLS playlist contains no playable segments".into());
    }

    Ok(HlsMediaPlaylist {
        target_duration,
        media_sequence,
        segments,
    })
}

pub(crate) fn segment_ext(uri: &str) -> &'static str {
    let path = uri.split(['?', '#']).next().unwrap_or("").to_ascii_lowercase();
    if path.ends_with(".m4s") {
        "m4s"
    } else if path.ends_with(".mp4") {
        "mp4"
    } else if path.ends_with(".aac") {
        "aac"
    } else {
        "ts"
    }
}

pub(crate) fn build_local_m3u8(
    playlist: &HlsMediaPlaylist,
    prefix: &str,
    map_files: &HashMap<String, String>,
    key_files: &HashMap<String, String>,
) -> String {
    let mut out = String::with_capacity(playlist.segments.len() * 64 + 128);
    out.push_str("#EXTM3U\n");
    out.push_str("#EXT-X-VERSION:6\n");
    out.push_str(&format!("#EXT-X-TARGETDURATION:{}\n", playlist.target_duration.max(1)));
    out.push_str(&format!("#EXT-X-MEDIA-SEQUENCE:{}\n", playlist.media_sequence));

    // The outer `None` is "nothing said yet": after a break the key has to be stated again, even "no key".
    let mut active_key: Option<Option<(Option<String>, Option<String>)>> = Some(None);
    let mut active_map: Option<String> = None;

    for seg in &playlist.segments {
        if seg.discontinuity {
            out.push_str("#EXT-X-DISCONTINUITY\n");
            active_key = None;
            active_map = None;
        }

        let desired_key = seg.key.as_ref().map(|k| {
            let local_uri = k
                .uri
                .as_ref()
                .and_then(|u| key_files.get(u))
                .cloned();
            (local_uri, k.iv.clone())
        });
        if active_key.as_ref() != Some(&desired_key) {
            match &desired_key {
                None => out.push_str("#EXT-X-KEY:METHOD=NONE\n"),
                Some((Some(uri), iv)) => {
                    if let Some(iv_val) = iv {
                        out.push_str(&format!("#EXT-X-KEY:METHOD=AES-128,URI=\"{uri}\",IV={iv_val}\n"));
                    } else {
                        out.push_str(&format!("#EXT-X-KEY:METHOD=AES-128,URI=\"{uri}\"\n"));
                    }
                }
                Some((None, _)) => out.push_str("#EXT-X-KEY:METHOD=NONE\n"),
            }
            active_key = Some(desired_key);
        }

        let desired_map = seg.map_key().and_then(|k| map_files.get(&k)).cloned();
        if desired_map != active_map {
            if let Some(ref map_file) = desired_map {
                out.push_str(&format!("#EXT-X-MAP:URI=\"{map_file}\"\n"));
            }
            active_map = desired_map;
        }

        out.push_str(&format!("#EXTINF:{:.6},\n", seg.duration));
        let ext = segment_ext(&seg.uri);
        out.push_str(&format!("{prefix}_{:06}.{ext}\n", seg.index));
    }
    out.push_str("#EXT-X-ENDLIST\n");
    out
}
