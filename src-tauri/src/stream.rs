//! Stream proxy and HTTP helper.
//!
//! Video hosts usually refuse requests that don't carry the embed page's Referer/Origin,
//! and a webview can't set those headers itself. Everything AbixCine plays directly goes
//! through the `abxs:` scheme instead: Rust fetches the URL with the right headers, and for
//! HLS playlists rewrites every nested URI (variants, segments, keys, subtitles) so those
//! come back through the proxy too. The webview only ever talks to a same-machine origin,
//! so there are no CORS or mixed-content problems and no third-party page is ever loaded.

use base64::{engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64}, Engine};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::OnceLock, time::Duration};
use tauri::http::{header, Request, Response, StatusCode};

pub const UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/// The proxy as the webview addresses it (WebView2 maps custom schemes to http://<scheme>.localhost).
pub const PROXY_BASE: &str = if cfg!(windows) { "http://abxs.localhost" } else { "abxs://localhost" };

/// Upper bound for one proxied byte range of a progressive file, so an open-ended
/// `Range: bytes=N-` doesn't make us buffer a whole movie.
const RANGE_CHUNK: u64 = 6 * 1024 * 1024;
/// Maximum byte offset we are willing to discard from a `200 OK` body if upstream ignores `Range`.
const MAX_RANGE_SKIP: u64 = RANGE_CHUNK * 4;
/// The most a single non-windowed proxied response may buffer (segments and manifests are far smaller).
const MAX_BUFFERED_BODY: usize = (RANGE_CHUNK * 4) as usize;

/// Playlists fetched while verifying a capture, kept briefly so the player's first request is
/// answered instantly (the slow part on a new host is the connection, which is now warm too).
/// key -> (stored at, content type, body)
type PlaylistCache = HashMap<String, (std::time::Instant, String, Vec<u8>)>;
static PLAYLISTS: std::sync::Mutex<Option<PlaylistCache>> = std::sync::Mutex::new(None);
const PLAYLIST_TTL: Duration = Duration::from_secs(60);
/// A live playlist is out of date as soon as its next segment exists.
const LIVE_PLAYLIST_TTL: Duration = Duration::from_secs(2);
const EXP_BUFFER_MS: u64 = 5_000;

fn parse_epoch_ms(raw: &str) -> Option<u64> {
    let s = raw.trim();
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let ms = match s.len() {
        10 => s.parse::<u64>().ok()?.checked_mul(1000)?,
        13 => s.parse::<u64>().ok()?,
        _ => return None,
    };
    // Plausible token window: 2020-01-01 to 2100-01-01
    (1_577_836_800_000..=4_102_444_800_000).contains(&ms).then_some(ms)
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn is_url_token_expired_at(raw_url: &str, now_ms: u64) -> bool {
    let Ok(u) = url::Url::parse(raw_url) else {
        return false;
    };
    for (k, v) in u.query_pairs() {
        let kl = k.to_ascii_lowercase();
        if matches!(
            kl.as_str(),
            "exp" | "expires" | "e" | "token_exp" | "validto" | "endtime" | "etime" | "until"
        ) {
            if let Some(exp_ms) = parse_epoch_ms(&v) {
                if exp_ms <= now_ms.saturating_add(EXP_BUFFER_MS) {
                    return true;
                }
            }
        }
    }
    let path = u.path().to_ascii_lowercase();
    for key in ["exp", "expires", "validto"] {
        for sep in ['=', '/'] {
            let needle = format!("{key}{sep}");
            let mut scan = path.as_str();
            while let Some(pos) = scan.find(&needle) {
                let preceded_ok = pos == 0 || matches!(scan.as_bytes()[pos - 1], b'/' | b'=' | b';');
                let after = &scan[pos + needle.len()..];
                if preceded_ok {
                    let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
                    if let Some(exp_ms) = parse_epoch_ms(&digits) {
                        let rest_ok = after[digits.len()..]
                            .chars()
                            .next()
                            .is_none_or(|c| matches!(c, '/' | ';' | '&'));
                        if rest_ok && exp_ms <= now_ms.saturating_add(EXP_BUFFER_MS) {
                            return true;
                        }
                    }
                }
                scan = after;
            }
        }
    }
    false
}

pub(crate) fn find_next_uri_attr(s: &str) -> Option<usize> {
    let mut offset = 0;
    while let Some(rel) = s[offset..].find("URI=\"") {
        let idx = offset + rel;
        if idx == 0 || matches!(s.as_bytes()[idx - 1], b':' | b',' | b' ' | b'\t') {
            return Some(idx);
        }
        offset = idx + 5;
    }
    None
}

fn playlist_body_has_expired_token(body: &[u8], base_url: &str, now_ms: u64) -> bool {
    let Ok(base) = url::Url::parse(base_url) else {
        return false;
    };
    let text = String::from_utf8_lossy(body);
    if !text.trim_start_matches('\u{feff}').trim_start().starts_with("#EXTM3U") {
        return false;
    }
    for line in text.lines() {
        let l = line.trim().trim_start_matches('\u{feff}').trim();
        if l.is_empty() {
            continue;
        }
        if l.starts_with('#') {
            let mut rest = l;
            while let Some(i) = find_next_uri_attr(rest) {
                let after = &rest[i + 5..];
                let Some(end) = after.find('"') else {
                    break;
                };
                let resolved = resolve(&base, &after[..end]);
                if is_url_token_expired_at(&resolved, now_ms) {
                    return true;
                }
                rest = &after[end + 1..];
            }
        } else {
            let resolved = resolve(&base, l);
            if is_url_token_expired_at(&resolved, now_ms) {
                return true;
            }
        }
    }
    false
}

/// A cached playlist is only reused for a request with the same Referer/Origin: hosts that bind
/// tokens to the embedding page answer differently per page. (UA is left out: callers normalise it
/// differently, and a miss only costs one refetch.)
fn playlist_key(url: &str, h: &Hdrs) -> String {
    format!(
        "{url}\u{1}{}\u{1}{}",
        h.referer.as_deref().unwrap_or(""),
        h.origin.as_deref().unwrap_or("")
    )
}

fn cached_playlist(url: &str, h: &Hdrs) -> Option<(String, Vec<u8>)> {
    cached_playlist_at(url, h, now_epoch_ms())
}

fn cached_playlist_at(url: &str, h: &Hdrs, now_ms: u64) -> Option<(String, Vec<u8>)> {
    let key = playlist_key(url, h);
    let forget = || {
        if let Ok(mut g) = PLAYLISTS.lock() {
            if let Some(map) = g.as_mut() {
                map.remove(&key);
            }
        }
    };
    if is_url_token_expired_at(url, now_ms) {
        forget();
        return None;
    }
    // Copy out under the lock, then scan the body for expired tokens without holding it: that
    // scan parses every line and used to stall every other proxied request meanwhile.
    let (at, final_url, body) = {
        let g = PLAYLISTS.lock().ok()?;
        let (at, final_url, body) = g.as_ref()?.get(&key)?;
        (*at, final_url.clone(), body.clone())
    };
    let ttl = if is_live_playlist(&body) { LIVE_PLAYLIST_TTL } else { PLAYLIST_TTL };
    let expired = at.elapsed() >= ttl
        || is_url_token_expired_at(&final_url, now_ms)
        || playlist_body_has_expired_token(&body, &final_url, now_ms);
    if expired {
        forget();
        return None;
    }
    Some((final_url, body))
}

/// Segments with no end marker: more are coming, and the player asks again to learn of them.
fn is_live_playlist(body: &[u8]) -> bool {
    let text = String::from_utf8_lossy(body);
    text.contains("#EXTINF") && !text.contains("#EXT-X-ENDLIST") && !text.contains("#EXT-X-PLAYLIST-TYPE:VOD")
}

const MAX_PLAYLIST_CACHE: usize = 64;

fn url_path_lower(url: &str) -> String {
    if let Ok(u) = url::Url::parse(url) {
        return u.path().to_ascii_lowercase();
    }
    url.split(['?', '#'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
}

pub(crate) fn looks_like_hls_url(url: &str) -> bool {
    let path = url_path_lower(url);
    path.ends_with(".m3u8") || path.contains(".m3u8/")
}

pub(crate) fn looks_like_dash_url(url: &str) -> bool {
    let path = url_path_lower(url);
    path.ends_with(".mpd") || path.contains(".mpd/")
}

fn looks_like_segment_url(url: &str) -> bool {
    let path = url_path_lower(url);
    matches!(path.rsplit('.').next(), Some("ts" | "m4s" | "m4a" | "cmfv" | "cmfa" | "aac" | "key"))
}

pub(crate) fn is_extm3u_bytes(body: &[u8]) -> bool {
    let stripped = body.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(body);
    let idx = stripped.iter().position(|b| !b.is_ascii_whitespace());
    idx.is_some_and(|i| stripped[i..].starts_with(b"#EXTM3U"))
}

fn looks_like_binary_media_path(url: &str) -> bool {
    let path = url_path_lower(url);
    matches!(
        path.rsplit('.').next(),
        Some("ts" | "m4s" | "mp4" | "m4v" | "m4a" | "aac" | "mp3" | "webm" | "mkv" | "avi" | "mov" | "vtt" | "srt" | "ass")
    ) && !path.ends_with(".m3u8")
        && !path.ends_with(".mpd")
}

fn looks_like_html_doc(text: &str) -> bool {
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    let lower = trimmed[..floor_char_boundary(trimmed, 2048)].to_ascii_lowercase();
    lower.contains("<!doctype")
        || lower.contains("<html")
        || lower.contains("<script")
        || lower.contains("cf-browser-verification")
        || lower.contains("captcha")
}

fn cache_playlist(url: &str, h: &Hdrs, final_url: &str, body: &[u8]) {
    let url = playlist_key(url, h);
    let url = url.as_str();
    if let Ok(mut g) = PLAYLISTS.lock() {
        let map = g.get_or_insert_with(HashMap::new);
        map.retain(|_, (at, _, _)| at.elapsed() < PLAYLIST_TTL);
        if map.len() >= MAX_PLAYLIST_CACHE && !map.contains_key(url) {
            if let Some(oldest_key) = map
                .iter()
                .max_by_key(|(_, (at, _, _))| at.elapsed())
                .map(|(k, _)| k.clone())
            {
                map.remove(&oldest_key);
            }
        }
        map.insert(url.to_string(), (std::time::Instant::now(), final_url.to_string(), body.to_vec()));
    }
}

pub(crate) fn is_retryable_status(status: u16) -> bool {
    matches!(status, 429 | 500 | 502 | 503 | 504)
}

/// The largest index <= `max` that falls on a char boundary, so a byte window over untrusted
/// text can never split a multi-byte character (which panics).
pub(crate) fn floor_char_boundary(s: &str, max: usize) -> usize {
    if max >= s.len() {
        return s.len();
    }
    let mut i = max;
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn is_valid_m3u8_body(text: &str) -> bool {
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    if !trimmed.starts_with("#EXTM3U") || looks_like_html_doc(trimmed) {
        return false;
    }
    let has_tag = trimmed.contains("#EXT-X-STREAM-INF") || trimmed.contains("#EXTINF");
    let has_uri = trimmed.lines().map(str::trim).any(|l| !l.is_empty() && !l.starts_with('#') && !l.starts_with('<'));
    has_tag && has_uri
}

/// Fetch and check a captured HLS playlist from Rust: Some(top resolution or 0) when it's a real
/// playlist, None when the host refuses or answers with something else.
pub async fn verify_playlist(url: &str, h: &Hdrs) -> Option<u32> {
    for attempt in 0..2 {
        let res = apply(client().get(url), h).timeout(Duration::from_secs(10)).send().await.ok()?;
        let status = res.status().as_u16();
        if is_retryable_status(status) && attempt == 0 {
            tokio::time::sleep(Duration::from_millis(1200)).await;
            continue;
        }
        if !res.status().is_success() {
            return None;
        }
        // Only a plain 200 is a whole playlist worth replaying to the player.
        let cacheable = res.status() == reqwest::StatusCode::OK;
        let final_url = res.url().to_string();
        let body = body_up_to(res, MAX_FETCH_BYTES).await.ok()?;
        let text = String::from_utf8_lossy(&body);
        if !is_valid_m3u8_body(&text) {
            return None;
        }
        if cacheable {
            cache_playlist(url, h, &final_url, &body);
        }
        let top = text
            .match_indices("RESOLUTION=")
            .filter_map(|(i, _)| text[i + 11..].split([',', '\n', '\r']).next())
            .filter_map(|r| {
                let mut parts = r.split(['x', 'X']);
                let w = parts.next().and_then(|s| s.trim().parse::<u32>().ok());
                let h = parts.next().and_then(|s| s.trim().parse::<u32>().ok());
                crate::downloads::normalize_video_resolution(w, h).or(h)
            })
            .max()
            .unwrap_or(0);
        return Some(top);
    }
    None
}

/// A reply's whole body, or an error once it passes `max` bytes. Read in chunks: a server that leaves
/// out its length, or lies about it, can't make us hold more than that.
pub(crate) async fn body_up_to(mut res: reqwest::Response, max: usize) -> Result<Vec<u8>, String> {
    let too_large = || format!("Response body exceeds {} MiB limit", max / (1024 * 1024));
    let told = res.content_length().unwrap_or(0);
    if told > max as u64 {
        return Err(too_large());
    }
    let mut buf = Vec::with_capacity(told as usize);
    while let Some(chunk) = res.chunk().await.map_err(net_error_text)? {
        if buf.len() + chunk.len() > max {
            return Err(too_large());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

pub fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
        reqwest::Client::builder()
            .user_agent(UA)
            .pool_max_idle_per_host(16)
            .pool_idle_timeout(Duration::from_secs(30))
            .tcp_keepalive(Duration::from_secs(30))
            // An HTTP/2 connection that died silently (sleep, a network change) is noticed and
            // replaced, rather than handed to every request until each one times out.
            .http2_keep_alive_interval(Duration::from_secs(15))
            .http2_keep_alive_timeout(Duration::from_secs(8))
            .connect_timeout(Duration::from_secs(10))
            // A stalled socket gives up quickly; open-ended progressive media streams must not
            // have a total request lifetime cap (per-request timeouts are applied on short fetches).
            .read_timeout(Duration::from_secs(20))
            // Every hop is re-checked against the same rules as the first URL (see the SSRF guard).
            .redirect(reqwest::redirect::Policy::custom(|attempt| {
                if attempt.previous().len() >= 8 {
                    return attempt.error("too many redirects");
                }
                let verdict = match attempt.previous().first() {
                    Some(first) => redirect_allowed(first, attempt.url()),
                    None => check_target_host(attempt.url()).map_err(|_| "redirect to a blocked address"),
                };
                match verdict {
                    Ok(()) => attempt.follow(),
                    Err(why) => attempt.error(why),
                }
            }))
            // Public names may not resolve into the LAN, on the first request or any redirect hop.
            .dns_resolver(GuardedResolver)
            // No transparent decompression: some media hosts label raw bytes as gzip, and
            // video gains nothing from it anyway.
            .build()
            .expect("http client")
    })
}

/// Headers a stream host expects, captured from the page that played it.
#[derive(Serialize, Deserialize, Clone, Default, Debug)]
pub struct Hdrs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub referer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ua: Option<String>,
}

fn origin_of(uri: &str) -> Option<String> {
    let u = url::Url::parse(uri).ok()?;
    let host = u.host_str()?;
    match u.port() {
        Some(port) => Some(format!("{}://{}:{}", u.scheme(), host, port)),
        None => Some(format!("{}://{}", u.scheme(), host)),
    }
}

pub(crate) fn apply(mut rb: reqwest::RequestBuilder, h: &Hdrs) -> reqwest::RequestBuilder {
    let referer = h.referer.as_deref().filter(|s| !s.is_empty());
    if let Some(r) = referer {
        rb = rb.header(header::REFERER, r);
    }
    let derived_origin = referer.and_then(origin_of);
    if let Some(o) = h.origin.as_deref().filter(|s| !s.is_empty()).or(derived_origin.as_deref()) {
        rb = rb.header(header::ORIGIN, o);
    }
    rb.header(header::USER_AGENT, h.ua.as_deref().filter(|s| !s.is_empty()).unwrap_or(UA))
}

/// Path + query of the proxy URL for a stream.
pub fn proxy_path(url: &str, h: &Hdrs) -> String {
    proxied("", url, h)
}

fn proxied(base: &str, url: &str, h: &Hdrs) -> String {
    let hj = serde_json::to_vec(h).unwrap_or_default();
    format!("{base}/p?u={}&h={}", B64.encode(url), B64.encode(hj))
}

fn proxied_seg(base: &str, url: &str, h: &Hdrs) -> String {
    format!("{}&k=seg", proxied(base, url, h))
}

fn xml_unescape(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    s.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Proxy a DASH attribute URL while preserving any unexpanded `$...$` template identifiers
/// (`$Number$`, `$Time$`, `$RepresentationID$`, `$Bandwidth$`) outside Base64 so the client
/// DASH player can substitute them at runtime, and XML-escaping `&` as `&amp;`.
fn proxied_mpd_attr(base: &str, effective_base: &url::Url, val: &str, h: &Hdrs) -> String {
    let unescaped = xml_unescape(val.trim());
    let Some(dollar_idx) = unescaped.find('$') else {
        return xml_escape(&proxied_seg(base, &resolve(effective_base, &unescaped), h));
    };
    // A template inside the query (`seg?path=/a/b/$Number$.m4s`) must not be split at a `/` of the
    // query: the base would lose its query when the proxy re-joins it. Split right at the `$` instead;
    // the proxy then appends the tail verbatim (see `join_template`).
    let query_idx = unescaped.find('?').filter(|&q| q < dollar_idx);
    let (base_str, tail) = match (query_idx, unescaped[..dollar_idx].rfind('/')) {
        (Some(_), _) => (resolve(effective_base, &unescaped[..dollar_idx]), &unescaped[dollar_idx..]),
        (None, Some(slash_idx)) => (resolve(effective_base, &unescaped[..=slash_idx]), &unescaped[slash_idx + 1..]),
        (None, None) => (effective_base.to_string(), unescaped.as_str()),
    };
    let hj = serde_json::to_vec(h).unwrap_or_default();
    let tail_escaped = escape_tail(tail);
    xml_escape(&format!("{base}/p?u={}&h={}&k=seg&t={tail_escaped}", B64.encode(base_str), B64.encode(hj)))
}

/// Escape a template tail for the `t=` parameter: `%` (so a literal `%26` in a token survives the
/// round trip), `&` and `#`. Text inside `$...$` identifiers is left alone: the DASH player must
/// still see `$Number%05d$` verbatim to substitute it.
fn escape_tail(tail: &str) -> String {
    let mut out = String::with_capacity(tail.len() + 8);
    let mut in_ident = false;
    for ch in tail.chars() {
        match ch {
            '$' => {
                in_ident = !in_ident;
                out.push(ch);
            }
            '%' if !in_ident => out.push_str("%25"),
            '&' if !in_ident => out.push_str("%26"),
            '#' if !in_ident => out.push_str("%23"),
            _ => out.push(ch),
        }
    }
    out
}

fn unescape_tail(t: &str) -> String {
    t.replace("%26", "&").replace("%23", "#").replace("%25", "%")
}

/// Rebuild a templated DASH URL: a base that carries a query gets the tail appended verbatim
/// (joining would drop the query); otherwise the tail resolves against the base as a URL.
fn join_template(raw_base: &str, tail: &str) -> String {
    if raw_base.contains('?') {
        return format!("{raw_base}{tail}");
    }
    url::Url::parse(raw_base)
        .ok()
        .map(|b| resolve(&b, tail))
        .unwrap_or_else(|| format!("{raw_base}{tail}"))
}

/// Inline or DRM key URIs are not fetchable through the proxy: leave them as they are.
fn is_unproxyable_uri(uri: &str) -> bool {
    let lower = uri.trim_start().get(..6).unwrap_or(uri).to_ascii_lowercase();
    lower.starts_with("data:") || lower.starts_with("skd:") || lower.starts_with("blob:")
}

/// Stands in for an address a playlist had no business naming. Every fetch refuses it.
const REFUSED_TARGET: &str = "http://0.0.0.0/refused";

/// An address named by a playlist or manifest. One from a public site may not name a machine on the
/// viewer's own network, just as it may not redirect there (`redirect_allowed`).
pub(crate) fn resolve(base_url: &url::Url, reference: &str) -> String {
    match base_url.join(reference.trim()) {
        Ok(u) if !targets_local_network(base_url) && targets_local_network(&u) => REFUSED_TARGET.to_string(),
        Ok(u) => u.to_string(),
        Err(_) => reference.trim().to_string(),
    }
}

fn is_already_proxied_uri(uri: &str, base: &str) -> bool {
    uri.starts_with("http://abxs.localhost")
        || uri.starts_with("abxs://localhost")
        || (!base.is_empty() && uri.starts_with(base))
}

/// A URI that already goes through the proxy and can stay as it is. A public playlist can write such
/// an address itself, so what it asks the proxy for is held to the same rule as any other URI.
fn keeps_proxied_uri(uri: &str, base: &str, parent: &url::Url) -> bool {
    if !is_already_proxied_uri(uri, base) {
        return false;
    }
    if targets_local_network(parent) {
        return true;
    }
    uri.split_once('?')
        .and_then(|(_, q)| q.split('&').find_map(|kv| kv.strip_prefix("u=")))
        .and_then(|u| B64.decode(u).ok())
        .and_then(|b| String::from_utf8(b).ok())
        .and_then(|t| url::Url::parse(&t).ok())
        .is_some_and(|t| !targets_local_network(&t))
}

/// Point every URI in a playlist back at the proxy, with the same headers.
fn rewrite_playlist(text: &str, playlist_url: &str, h: &Hdrs, base: &str) -> String {
    let Ok(pu) = url::Url::parse(playlist_url) else { return text.to_string() };
    let mut out = String::with_capacity(text.len() + 1024);
    for line in text.lines() {
        let l = line.trim().trim_start_matches('\u{feff}').trim();
        if l.is_empty() {
            out.push('\n');
            continue;
        }
        if l.starts_with('#') {
            // URI="..." attributes: keys, media renditions, I-frame playlists, maps (may appear more than once per line).
            let mut rest = l;
            while let Some(i) = find_next_uri_attr(rest) {
                let start = i + 5;
                out.push_str(&rest[..start]);
                let after_prefix = &rest[start..];
                if let Some(len) = after_prefix.find('"') {
                    let uri = &after_prefix[..len];
                    if uri.is_empty()
                        || keeps_proxied_uri(uri, base, &pu)
                        || is_unproxyable_uri(uri)
                    {
                        out.push_str(uri);
                    } else {
                        let p = proxied_seg(base, &resolve(&pu, uri), h);
                        out.push_str(&p);
                    }
                    out.push('"');
                    rest = &after_prefix[len + 1..];
                } else {
                    rest = after_prefix;
                    break;
                }
            }
            out.push_str(rest);
        } else if keeps_proxied_uri(l, base, &pu) {
            out.push_str(l);
        } else {
            out.push_str(&proxied_seg(base, &resolve(&pu, l), h));
        }
        out.push('\n');
    }
    out
}

fn rewrite_mpd_tag_attrs(tag_str: &str, effective_base: &url::Url, h: &Hdrs, base: &str) -> String {
    let mut current = tag_str.to_string();
    for attr in ["initialization=\"", "media=\"", "sourceURL=\""] {
        if !current.contains(attr) {
            continue;
        }
        let mut next_out = String::with_capacity(current.len() + 256);
        let mut scan = current.as_str();
        while let Some(pos) = scan.find(attr) {
            let start = pos + attr.len();
            next_out.push_str(&scan[..start]);
            let after_attr = &scan[start..];
            if let Some(end) = after_attr.find('"') {
                let val = after_attr[..end].trim();
                if !val.is_empty() && !keeps_proxied_uri(val, base, effective_base) {
                    next_out.push_str(&proxied_mpd_attr(base, effective_base, val, h));
                } else {
                    next_out.push_str(val);
                }
                next_out.push('"');
                scan = &after_attr[end + 1..];
            } else {
                scan = after_attr;
                break;
            }
        }
        next_out.push_str(scan);
        current = next_out;
    }
    current
}

fn tag_matches(tag_str: &str, prefix: &str) -> bool {
    let Some(after) = tag_str.strip_prefix(prefix) else { return false };
    matches!(after.as_bytes().first(), Some(b'>' | b'/' | b' ' | b'\t' | b'\r' | b'\n'))
}

/// Point `<BaseURL>` elements and segment attributes (`initialization`, `media`, `sourceURL`) in a
/// DASH `.mpd` manifest back at the proxy, resolving relative URLs against `manifest_url` with proper
/// `<MPD>` / `<Period>` / `<AdaptationSet>` / `<Representation>` hierarchy scoping and preserving
/// unexpanded `<SegmentTemplate>` tokens (`$Number$`, `$Time$`, `$RepresentationID$`, `$Bandwidth$`).
fn rewrite_mpd(text: &str, manifest_url: &str, h: &Hdrs, base: &str) -> String {
    let Ok(root_base) = url::Url::parse(manifest_url) else {
        return text.to_string();
    };
    struct MpdScope {
        tag: &'static str,
        parent_base: url::Url,
        active_base: url::Url,
        has_base_url: bool,
    }
    let mut stack = vec![MpdScope {
        tag: "MPD",
        parent_base: root_base.clone(),
        active_base: root_base,
        has_base_url: false,
    }];
    let mut out = String::with_capacity(text.len() + 1024);
    let mut rest = text;

    while let Some(lt) = rest.find('<') {
        out.push_str(&rest[..lt]);
        rest = &rest[lt..];

        if rest.starts_with("<!--") {
            if let Some(end) = rest.find("-->") {
                out.push_str(&rest[..end + 3]);
                rest = &rest[end + 3..];
                continue;
            }
        }
        if rest.starts_with("<![CDATA[") {
            if let Some(end) = rest.find("]]>") {
                out.push_str(&rest[..end + 3]);
                rest = &rest[end + 3..];
                continue;
            }
        }

        let Some(gt) = rest.find('>') else {
            out.push_str(rest);
            return out;
        };
        let tag_str = &rest[..=gt];

        // Closing scope tags: pop matching hierarchy level.
        for scope_tag in ["Period", "AdaptationSet", "Representation"] {
            if let Some(after) = tag_str.strip_prefix("</").and_then(|s| s.strip_prefix(scope_tag)) {
                if after.trim_end_matches('>').trim().is_empty()
                    && tag_str.ends_with('>')
                    && stack.len() > 1
                    && stack.last().map(|s| s.tag) == Some(scope_tag)
                {
                    stack.pop();
                }
            }
        }

        // `<BaseURL>` or `<BaseURL ...>` elements.
        if tag_matches(tag_str, "<BaseURL") {
            out.push_str(tag_str);
            rest = &rest[gt + 1..];
            if tag_str.ends_with("/>") {
                continue;
            }
            if let Some(close) = rest.find("</BaseURL>") {
                let inner = rest[..close].trim();
                if !inner.is_empty() && !keeps_proxied_uri(inner, base, &stack.last().unwrap().parent_base) {
                    let unescaped = xml_unescape(inner);
                    let scope = stack.last_mut().unwrap();
                    let resolved = resolve(&scope.parent_base, &unescaped);
                    if !scope.has_base_url {
                        if let Ok(next_base) = url::Url::parse(&resolved) {
                            scope.active_base = next_base;
                            scope.has_base_url = true;
                        }
                    }
                    out.push_str(&xml_escape(&proxied(base, &resolved, h)));
                } else {
                    out.push_str(inner);
                }
                out.push_str("</BaseURL>");
                rest = &rest[close + "</BaseURL>".len()..];
            }
            continue;
        }

        // Opening scope tags: push child scope inheriting current active_base.
        for scope_tag in ["Period", "AdaptationSet", "Representation"] {
            let open_prefix = match scope_tag {
                "Period" => "<Period",
                "AdaptationSet" => "<AdaptationSet",
                _ => "<Representation",
            };
            if tag_matches(tag_str, open_prefix) && !tag_str.ends_with("/>") {
                let cur = stack.last().unwrap().active_base.clone();
                stack.push(MpdScope {
                    tag: scope_tag,
                    parent_base: cur.clone(),
                    active_base: cur,
                    has_base_url: false,
                });
                break;
            }
        }

        let effective_base = &stack.last().unwrap().active_base;
        out.push_str(&rewrite_mpd_tag_attrs(tag_str, effective_base, h, base));
        rest = &rest[gt + 1..];
    }
    out.push_str(rest);
    out
}

/// The only page that should read proxied media: AbixCine's own window.
pub(crate) fn app_origin() -> &'static str {
    if cfg!(debug_assertions) {
        "http://localhost:1420"
    } else if cfg!(windows) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    }
}

/// Origins accepted by the loopback gateway & echoed back in `Access-Control-Allow-Origin`.
pub(crate) fn is_allowed_app_origin(origin: &str) -> bool {
    if cfg!(debug_assertions) {
        matches!(origin, "http://localhost:1420" | "http://127.0.0.1:1420")
    } else if cfg!(windows) {
        matches!(origin, "http://tauri.localhost" | "https://tauri.localhost")
    } else {
        matches!(origin, "tauri://localhost" | "https://tauri.localhost")
    }
}

pub(crate) fn cors_for_origin(b: tauri::http::response::Builder, origin: Option<&str>) -> tauri::http::response::Builder {
    let allow = origin
        .filter(|o| is_allowed_app_origin(o))
        .unwrap_or_else(|| app_origin());
    b.header("Access-Control-Allow-Origin", allow)
        .header("Vary", "Origin")
        .header("Access-Control-Allow-Headers", "*")
        .header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        // The loopback gateway (gateway.rs) is a private-network target for Chromium.
        .header("Access-Control-Allow-Private-Network", "true")
        .header("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges")
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .header("Timing-Allow-Origin", "*")
        // Whatever upstream sends, it is media to us: never sniffed into a document, never run.
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "default-src 'none'; sandbox")
}

fn cors(b: tauri::http::response::Builder) -> tauri::http::response::Builder {
    cors_for_origin(b, None)
}

/// Content types a browser would render or execute. The proxy forwards bytes for a media
/// A network error as text for the webview, without the request URL.
///
/// `reqwest::Error`'s own text ends in `for url (...)`, and those URLs carry Jellyfin API keys and
/// signed CDN tokens. The text reaches the player's error card, server notes and (through the
/// renderer's unhandled-rejection hook) startup.log on disk, so it names the host and what went
/// wrong, never the full address.
pub(crate) fn net_error_text(e: reqwest::Error) -> String {
    let what = if e.is_timeout() {
        "timed out"
    } else if e.is_connect() {
        "could not connect"
    } else if e.is_redirect() {
        "too many redirects"
    } else if e.is_body() || e.is_decode() {
        "connection dropped mid-response"
    } else {
        "network error"
    };
    let host = e.url().and_then(|u| u.host_str()).map(str::to_owned);
    let detail = e.without_url().to_string();
    match host {
        Some(h) => format!("{what} ({h}): {detail}"),
        None => format!("{what}: {detail}"),
    }
}

/// player; served as one of these, an upstream page would run with the proxy's origin.
fn is_active_document_type(ct: &str) -> bool {
    let base = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    matches!(
        base.as_str(),
        "text/html" | "application/xhtml+xml" | "image/svg+xml" | "application/javascript" | "text/javascript" | "application/ecmascript" | "text/xml" | "application/xml"
    )
}

fn fail(code: StatusCode, msg: &str) -> Response<Vec<u8>> {
    cors(Response::builder().status(code))
        .header(header::CONTENT_TYPE, "text/plain")
        .body(msg.as_bytes().to_vec())
        .unwrap()
}

fn query(uri: &tauri::http::Uri) -> HashMap<String, String> {
    uri.query()
        .unwrap_or("")
        .split('&')
        .filter_map(|kv| kv.strip_prefix("amp;").unwrap_or(kv).split_once('='))
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn subtitle_mime_for_path(url: &str) -> Option<&'static str> {
    let path = url.split(['?', '#']).next().unwrap_or("").to_ascii_lowercase();
    if path.ends_with(".vtt") {
        Some("text/vtt; charset=utf-8")
    } else if path.ends_with(".srt") {
        Some("application/x-subrip; charset=utf-8")
    } else if path.ends_with(".ass") || path.ends_with(".ssa") {
        Some("text/x-ssa; charset=utf-8")
    } else {
        None
    }
}

fn resolve_proxy_content_type(target: &str, final_url: &str, upstream_ctype: &str) -> Option<String> {
    let essence = upstream_ctype
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let is_generic = essence.is_empty()
        || essence == "text/plain"
        || essence == "application/octet-stream";
    if is_generic {
        if let Some(sub_mime) = subtitle_mime_for_path(final_url).or_else(|| subtitle_mime_for_path(target)) {
            return Some(sub_mime.to_string());
        }
    }
    (!upstream_ctype.trim().is_empty()).then(|| upstream_ctype.trim().to_string())
}

const MPD_SNIFF_WINDOW: usize = 8192;

fn is_video_extension(target: &str) -> bool {
    let path = target.split(['?', '#']).next().unwrap_or("").to_ascii_lowercase();
    [".mp4", ".mkv", ".webm", ".m4v", ".mov"]
        .iter()
        .any(|e| path.ends_with(e))
}

/// `bytes=-N`: the last N bytes (MP4 demuxers read the index at the end of a file this way).
pub(crate) fn parse_suffix_range(header: &str) -> Option<u64> {
    let trimmed = header.trim();
    if !trimmed.as_bytes().get(..6).is_some_and(|b| b.eq_ignore_ascii_case(b"bytes=")) {
        return None;
    }
    let spec = trimmed[6..].trim();
    let n = spec.strip_prefix('-')?.trim().parse::<u64>().ok()?;
    (n > 0 && !spec.contains(',')).then_some(n)
}

pub(crate) fn parse_byte_range(header: &str) -> Option<(u64, Option<u64>)> {
    let trimmed = header.trim();
    // Compared as bytes: slicing the str at 6 panicked when a multi-byte character straddled it.
    if !trimmed.as_bytes().get(..6).is_some_and(|b| b.eq_ignore_ascii_case(b"bytes=")) {
        return None;
    }
    let spec = trimmed[6..].trim();
    if spec.contains(',') {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    let start = start_s.trim().parse::<u64>().ok()?;
    let end_s = end_s.trim();
    if end_s.is_empty() {
        return Some((start, None));
    }
    let end = end_s.parse::<u64>().ok()?;
    (end >= start).then_some((start, Some(end)))
}

pub(crate) fn plan_outbound_range(
    raw_range: Option<&str>,
    target: &str,
    looks_playlist: bool,
    looks_dash: bool,
) -> (Option<String>, Option<(u64, u64)>) {
    if let Some(r) = raw_range {
        if !looks_playlist && !looks_dash {
            if let Some((start, opt_end)) = parse_byte_range(r) {
                let max_len = match opt_end {
                    Some(end) => end.saturating_sub(start).saturating_add(1).min(RANGE_CHUNK),
                    None => RANGE_CHUNK,
                };
                let capped_end = start.saturating_add(max_len.saturating_sub(1));
                return (Some(format!("bytes={start}-{capped_end}")), Some((start, max_len)));
            }
        }
        return (Some(r.to_string()), None);
    }
    // A progressive file asked for without a range: answer with the first chunk (206),
    // never the whole movie in one buffered response.
    if is_video_extension(target) {
        return (Some(format!("bytes=0-{}", RANGE_CHUNK - 1)), Some((0, RANGE_CHUNK)));
    }
    (None, None)
}

pub(crate) fn build_content_range(start: u64, len: usize, total: Option<u64>) -> String {
    let end = start.saturating_add(len as u64).saturating_sub(1);
    match total {
        Some(t) => format!("bytes {start}-{end}/{t}"),
        None => format!("bytes {start}-{end}/*"),
    }
}

pub(crate) struct RangeWindow {
    skip_remaining: u64,
    max_bytes: usize,
    buf: Vec<u8>,
    has_more: bool,
}

impl RangeWindow {
    pub(crate) fn new(start: u64, max_bytes: usize) -> Self {
        Self {
            skip_remaining: start,
            max_bytes,
            buf: Vec::with_capacity(max_bytes.min(512 * 1024)),
            has_more: false,
        }
    }

    pub(crate) fn len(&self) -> usize {
        self.buf.len()
    }

    pub(crate) fn is_full(&self) -> bool {
        self.buf.len() >= self.max_bytes
    }

    pub(crate) fn mark_has_more(&mut self) {
        self.has_more = true;
    }

    pub(crate) fn push_chunk(&mut self, mut slice: &[u8]) -> bool {
        if self.skip_remaining > 0 {
            let skip = self.skip_remaining.min(slice.len() as u64) as usize;
            self.skip_remaining -= skip as u64;
            slice = &slice[skip..];
            if slice.is_empty() {
                return false;
            }
        }
        let avail = self.max_bytes.saturating_sub(self.buf.len());
        if avail > 0 {
            let take = avail.min(slice.len());
            self.buf.extend_from_slice(&slice[..take]);
            slice = &slice[take..];
        }
        if !slice.is_empty() {
            self.has_more = true;
            return true;
        }
        false
    }

    pub(crate) fn into_parts(self) -> (Vec<u8>, bool) {
        (self.buf, self.has_more)
    }
}

pub(crate) fn should_guard_range_200(
    upstream_status: StatusCode,
    is_manifest_hint: bool,
    requested_range: Option<(u64, u64)>,
    target: &str,
    final_url: &str,
    ctype: &str,
    upstream_cl: Option<u64>,
) -> bool {
    if upstream_status != StatusCode::OK || is_manifest_hint {
        return false;
    }
    if requested_range.is_some() {
        return true;
    }
    let ctype_lower = ctype.to_ascii_lowercase();
    let is_video = is_video_extension(target)
        || is_video_extension(final_url)
        || ctype_lower.starts_with("video/");
    is_video && upstream_cl.is_none_or(|n| n > RANGE_CHUNK * 2)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_media_response(
    upstream_status: StatusCode,
    synthetically_chunked: bool,
    chunk_start: u64,
    upstream_cl: Option<u64>,
    upstream_crange: Option<&str>,
    upstream_accept_ranges: Option<&str>,
    resolved_ctype: Option<String>,
    body: Vec<u8>,
    was_unwrapped: bool,
) -> Response<Vec<u8>> {
    let len = body.len();
    media_head(
        upstream_status,
        synthetically_chunked,
        chunk_start,
        upstream_cl,
        upstream_crange,
        upstream_accept_ranges,
        resolved_ctype,
        Some(len),
        was_unwrapped,
    )
    .body(body)
    .unwrap()
}

/// Status and headers of a proxied media response. `body_len` is the buffered body's size, or
/// `None` for a streamed body: then only upstream's own Content-Length is forwarded, and without
/// one the gateway answers chunked (a guessed length of 0 would truncate the body to nothing).
#[allow(clippy::too_many_arguments)]
pub(crate) fn media_head(
    upstream_status: StatusCode,
    synthetically_chunked: bool,
    chunk_start: u64,
    upstream_cl: Option<u64>,
    upstream_crange: Option<&str>,
    upstream_accept_ranges: Option<&str>,
    resolved_ctype: Option<String>,
    body_len: Option<usize>,
    was_unwrapped: bool,
) -> tauri::http::response::Builder {
    let known_len = body_len.unwrap_or(0);
    let out_status = if synthetically_chunked {
        StatusCode::PARTIAL_CONTENT
    } else {
        upstream_status
    };
    let mut b = cors(Response::builder().status(out_status));
    if let Some(ct) = resolved_ctype {
        b = b.header(header::CONTENT_TYPE, ct);
    }
    if synthetically_chunked {
        if !was_unwrapped && known_len > 0 {
            b = b.header(header::CONTENT_RANGE, build_content_range(chunk_start, known_len, upstream_cl));
        }
        b = b.header(header::ACCEPT_RANGES, "bytes");
        if !was_unwrapped {
            b = b.header(header::CONTENT_LENGTH, known_len.to_string());
        }
    } else {
        if !was_unwrapped {
            if let Some(cr) = upstream_crange {
                b = b.header(header::CONTENT_RANGE, cr);
            }
        }
        if out_status == StatusCode::OK || out_status == StatusCode::PARTIAL_CONTENT {
            let accepts_bytes = out_status == StatusCode::PARTIAL_CONTENT
                || upstream_crange.is_some()
                || !upstream_accept_ranges.is_some_and(|v| v.eq_ignore_ascii_case("none"));
            if accepts_bytes {
                b = b.header(header::ACCEPT_RANGES, "bytes");
            }
            if !was_unwrapped {
                if let Some(len) = upstream_cl.or(body_len.map(|n| n as u64)) {
                    b = b.header(header::CONTENT_LENGTH, len.to_string());
                }
            }
        }
    }
    b
}

impl From<Response<Vec<u8>>> for Proxied {
    fn from(r: Response<Vec<u8>>) -> Self {
        Proxied::Full(r)
    }
}

/// A proxied response: fully buffered, or headers plus a live upstream body (gateway only).
pub(crate) enum Proxied {
    Full(Response<Vec<u8>>),
    Stream {
        head: tauri::http::response::Builder,
        /// Bytes already read from upstream to classify the body (possibly de-disguised).
        prefix: Vec<u8>,
        rest: MediaBody,
    },
}

/// Longest silence before a body that can be picked up where it stopped is asked for again.
const RESUME_IDLE: Duration = Duration::from_secs(3);
/// New requests in a row that brought nothing useful before the body is given up.
const MAX_RESUMES: u32 = 3;
/// This much since the last break, and the next one counts as a new problem.
const RESUME_PROGRESS: u64 = 1024 * 1024;

/// What it takes to ask for the rest of a body that broke off.
struct Resume {
    url: String,
    headers: Hdrs,
    /// Position in the whole file of the next byte to come.
    at: u64,
    /// Position just past the last byte this response holds.
    end: u64,
    /// Size of the whole file, when the server told.
    total: Option<u64>,
    /// The file's version, so two halves of different files are never joined.
    etag: Option<String>,
    tries: u32,
    since: u64,
}

/// A media body on its way to the player. When a server goes quiet or hangs up in the middle, the
/// rest is asked for from that byte: the player never notices, where it used to wait out the silence
/// and then load the whole segment again. At 10 MB for four seconds of 4K, that emptied the buffer.
pub(crate) struct MediaBody {
    res: reqwest::Response,
    resume: Option<Box<Resume>>,
}

impl MediaBody {
    /// `read` bytes were taken from `res` already.
    fn new(res: reqwest::Response, url: &str, headers: &Hdrs, read: u64) -> Self {
        let resume = resume_span(&res).map(|(start, end, total)| Box::new(Resume {
            url: url.to_string(),
            headers: headers.clone(),
            at: start + read,
            end,
            total,
            etag: strong_etag(&res),
            tries: 0,
            since: 0,
        }));
        Self { res, resume }
    }

    /// The next piece, or `None` at the end.
    pub(crate) async fn next(&mut self) -> Result<Option<bytes::Bytes>, String> {
        loop {
            let idle = if self.resume.is_some() { RESUME_IDLE } else { BODY_IDLE };
            let got = next_chunk(&mut self.res, idle).await;
            let Some(r) = self.resume.as_mut() else { return got };
            match got {
                Ok(Some(c)) => {
                    r.at += c.len() as u64;
                    r.since += c.len() as u64;
                    if r.since >= RESUME_PROGRESS {
                        r.tries = 0;
                    }
                    return Ok(Some(c));
                }
                Ok(None) if r.at >= r.end => return Ok(None),
                Err(_) if r.at >= r.end => return Ok(None),
                broke => {
                    let why = broke.err().unwrap_or_else(|| "ended early".into());
                    loop {
                        if r.tries >= MAX_RESUMES {
                            return Err(why);
                        }
                        r.tries += 1;
                        r.since = 0;
                        if let Some(res) = r.reopen().await? {
                            self.res = res;
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(300 * u64::from(r.tries))).await;
                    }
                }
            }
        }
    }
}

impl Resume {
    /// The rest of the file from `at`. `None`: not now. An error: this server can't do it.
    async fn reopen(&self) -> Result<Option<reqwest::Response>, String> {
        let mut rb = apply(client().get(&self.url), &self.headers).header(header::RANGE, format!("bytes={}-{}", self.at, self.end - 1));
        if let Some(tag) = &self.etag {
            rb = rb.header(header::IF_RANGE, tag.as_str());
        }
        let res = match tokio::time::timeout(Duration::from_secs(6), rb.send()).await {
            Ok(Ok(res)) => res,
            _ => return Ok(None),
        };
        if is_retryable_status(res.status().as_u16()) {
            return Ok(None);
        }
        match resume_span(&res) {
            Some((start, _, total)) if res.status() == StatusCode::PARTIAL_CONTENT && start == self.at && (total.is_none() || self.total.is_none() || total == self.total) => Ok(Some(res)),
            _ => Err("upstream broke off and can't continue".into()),
        }
    }
}

/// Which bytes of the file a response holds: start, end (past the last) and the file's size.
/// `None` when it doesn't say, or says it can't be asked for a part.
fn resume_span(res: &reqwest::Response) -> Option<(u64, u64, Option<u64>)> {
    let text = |name: header::HeaderName| res.headers().get(name).and_then(|v| v.to_str().ok()).map(str::trim);
    if text(header::CONTENT_ENCODING).is_some_and(|v| !v.eq_ignore_ascii_case("identity")) {
        return None;
    }
    match res.status() {
        StatusCode::PARTIAL_CONTENT => {
            let (range, total) = text(header::CONTENT_RANGE)?.strip_prefix("bytes ")?.split_once('/')?;
            let (start, last) = range.split_once('-')?;
            let (start, end) = (start.trim().parse::<u64>().ok()?, last.trim().parse::<u64>().ok()?.checked_add(1)?);
            (end > start).then(|| (start, end, total.trim().parse().ok()))
        }
        StatusCode::OK if !text(header::ACCEPT_RANGES).is_some_and(|v| v.eq_ignore_ascii_case("none")) => {
            let len = text(header::CONTENT_LENGTH)?.parse::<u64>().ok().filter(|n| *n > 0)?;
            Some((0, len, Some(len)))
        }
        _ => None,
    }
}

/// Only a strong tag promises the same bytes.
fn strong_etag(res: &reqwest::Response) -> Option<String> {
    let tag = res.headers().get(header::ETAG)?.to_str().ok()?.trim();
    (tag.starts_with('"') && tag.len() > 2).then(|| tag.to_string())
}

/// Whether a (start of a) response body is an HLS playlist or DASH manifest that must be rewritten.
fn body_is_manifest(body: &[u8], target: &str, ctype_lower: &str, looks_playlist: bool, looks_dash: bool) -> bool {
    let magic_m3u8 = is_extm3u_bytes(body);
    if magic_m3u8 || (!looks_like_binary_media_path(target) && (looks_playlist || ctype_lower.contains("mpegurl"))) {
        return true;
    }
    let non_binary_media = !ctype_lower.starts_with("video/") && !ctype_lower.starts_with("audio/") && !looks_like_binary_media_path(target);
    non_binary_media
        && (looks_dash || ctype_lower.contains("dash+xml") || String::from_utf8_lossy(&body[..body.len().min(MPD_SNIFF_WINDOW)]).contains("<MPD"))
}

/// Outbound range for the streaming gateway: the player's own range goes upstream unchanged
/// (nothing is buffered, so an open-ended `bytes=N-` is fine); the window is only kept for the
/// rare upstream that ignores `Range`, which still takes the capped, buffered path.
pub(crate) fn plan_outbound_range_streaming(raw_range: Option<&str>, looks_playlist: bool, looks_dash: bool) -> (Option<String>, Option<(u64, u64)>) {
    let Some(r) = raw_range else { return (None, None) };
    if looks_playlist || looks_dash {
        return (Some(r.to_string()), None);
    }
    let window = parse_byte_range(r).map(|(start, end)| {
        let len = end.map(|e| e.saturating_sub(start).saturating_add(1)).unwrap_or(RANGE_CHUNK);
        (start, len.min(RANGE_CHUNK))
    });
    (Some(r.to_string()), window)
}

pub async fn handle(req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    match handle_with(req, PROXY_BASE, false).await {
        Proxied::Full(r) => r,
        // Never produced when `streaming` is false.
        Proxied::Stream { .. } => fail(StatusCode::INTERNAL_SERVER_ERROR, "unexpected stream"),
    }
}

/// The proxy behind both transports. `base` is what nested playlist URIs are rewritten to;
/// with `streaming`, media bodies are handed back unread ([`Proxied::Stream`]) instead of being
/// collected into memory first (the `abxs:` custom protocol can only return a whole `Vec<u8>`).
pub(crate) async fn handle_with(req: Request<Vec<u8>>, base: &str, streaming: bool) -> Proxied {
    if req.method() == tauri::http::Method::OPTIONS {
        return cors(Response::builder().status(StatusCode::NO_CONTENT)).body(Vec::new()).unwrap().into();
    }
    let q = query(req.uri());
    let Some(raw_target) = q.get("u").and_then(|u| B64.decode(u).ok()).and_then(|b| String::from_utf8(b).ok()) else {
        let raw = q.get("u").cloned().unwrap_or_default();
        let why = B64.decode(&raw).err().map(|e| e.to_string()).unwrap_or_else(|| "not utf-8".into());
        return fail(StatusCode::BAD_REQUEST, &format!("missing url (len {} uri len {}: {why})", raw.len(), req.uri().to_string().len())).into();
    };
    let target = match q.get("t").filter(|t| !t.is_empty()) {
        Some(t) => join_template(&raw_target, &unescape_tail(t)),
        None => raw_target,
    };
    match validate_proxy_target(&target) {
        // `abxs:` answers every frame in the window, so an embedded page could use it to reach the
        // viewer's network. The gateway (`streaming`) needs no such check: only the app knows its token.
        Ok(u) if !streaming && is_local_target(&u) && !loopback_allowed_for_tests(&u) && !asked_by_app(req.headers()) => {
            return fail(StatusCode::FORBIDDEN, "Blocked local address").into();
        }
        Ok(_) => {}
        Err(e) => return fail(StatusCode::FORBIDDEN, &e).into(),
    }
    let h: Hdrs = q
        .get("h")
        .and_then(|v| B64.decode(v).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    // Where the webview can reach us. The request URI can't tell us: on Windows wry hands the
    // handler `abxs://localhost/...` even though the page requested `http://abxs.localhost/...`,
    // and a playlist pointing at abxs:// would be unloadable there.

    let looks_playlist = looks_like_hls_url(&target);
    let looks_dash = looks_like_dash_url(&target);
    if let Some((final_url, body)) = cached_playlist(&target, &h) {
        let text = String::from_utf8_lossy(&body);
        let head = &text[..floor_char_boundary(&text, MPD_SNIFF_WINDOW)];
        if looks_dash || (!is_extm3u_bytes(&body) && head.contains("<MPD")) {
            let out = rewrite_mpd(&text, &final_url, &h, base);
            return cors(Response::builder().status(200))
                .header(header::CONTENT_TYPE, "application/dash+xml")
                .header(header::CACHE_CONTROL, "no-cache")
                .body(out.into_bytes())
                .unwrap().into();
        }
        let out = rewrite_playlist(&text, &final_url, &h, base);
        return cors(Response::builder().status(200))
            .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
            .header(header::CACHE_CONTROL, "no-cache")
            .body(out.into_bytes())
            .unwrap().into();
    }

    // A HEAD probe asks for the headers only. It used to be sent upstream as a GET, which
    // downloaded (and returned) a whole chunk of media just to learn its length.
    if req.method() == tauri::http::Method::HEAD {
        return match apply(client().head(&target), &h).timeout(Duration::from_secs(20)).send().await {
            Ok(r) => {
                let mut b = cors(Response::builder().status(r.status().as_u16()));
                for name in [header::CONTENT_LENGTH, header::ACCEPT_RANGES, header::CONTENT_RANGE] {
                    if let Some(v) = r.headers().get(&name).and_then(|v| v.to_str().ok()) {
                        b = b.header(name, v);
                    }
                }
                let ct = r.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("");
                if !ct.is_empty() {
                    b = b.header(header::CONTENT_TYPE, if is_active_document_type(ct) { "application/octet-stream" } else { ct });
                }
                b.body(Vec::new()).unwrap()
            }
            Err(e) => fail(StatusCode::BAD_GATEWAY, &net_error_text(e)),
        }.into();
    }
    if req.method() != tauri::http::Method::GET {
        return fail(StatusCode::METHOD_NOT_ALLOWED, "method not allowed").into();
    }

    let raw_range = req.headers().get(header::RANGE).and_then(|v| v.to_str().ok());
    let (outbound_range, mut requested_range) = if streaming {
        plan_outbound_range_streaming(raw_range, looks_playlist, looks_dash)
    } else {
        plan_outbound_range(raw_range, &target, looks_playlist, looks_dash)
    };
    let suffix_len = raw_range.and_then(parse_suffix_range);
    let can_retry = req.method() == tauri::http::Method::GET;

    let is_seg_or_manifest = looks_playlist
        || looks_dash
        || q.get("k").is_some_and(|v| v == "seg")
        || looks_like_segment_url(&target);
    let mut res_opt = None;
    for attempt in 0..2 {
        let mut rb = apply(client().get(&target), &h);
        if !streaming {
            rb = rb.timeout(Duration::from_secs(45));
        }
        if let Some(ref rng) = outbound_range {
            rb = rb.header(header::RANGE, rng.as_str());
        }
        let send_res = if is_seg_or_manifest {
            let cap = Duration::from_secs(if attempt == 0 { 6 } else { 7 });
            tokio::time::timeout(cap, rb.send()).await.map_err(|_| ())
        } else {
            Ok(rb.send().await)
        };
        match send_res {
            Ok(Ok(r)) => {
                if can_retry && attempt == 0 && is_retryable_status(r.status().as_u16()) {
                    drop(r);
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    continue;
                }
                res_opt = Some(r);
                break;
            }
            Ok(Err(e)) => {
                if can_retry && attempt == 0 {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    continue;
                }
                let code = if e.is_timeout() { StatusCode::GATEWAY_TIMEOUT } else { StatusCode::BAD_GATEWAY };
                return fail(code, &net_error_text(e)).into();
            }
            Err(()) => {
                if can_retry && attempt == 0 {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    continue;
                }
                return fail(StatusCode::GATEWAY_TIMEOUT, "upstream headers timed out").into();
            }
        }
    }
    let mut res = match res_opt {
        Some(r) => r,
        None => return fail(StatusCode::BAD_GATEWAY, "upstream retry exhausted").into(),
    };

    let status = res.status();
    let ctype = res.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let crange = res
        .headers()
        .get(header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let upstream_cl = res
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());
    let upstream_accept_ranges = res
        .headers()
        .get(header::ACCEPT_RANGES)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string());
    let final_url = res.url().to_string();

    // A suffix range the upstream ignored (200 with the whole file): serve the tail it asked for,
    // which the guard below can only do when the size is known. Without this the guard answered
    // with the start of the file, which a demuxer looking for the index can't use.
    if let (Some(n), true, Some(total)) = (suffix_len, status == StatusCode::OK, upstream_cl) {
        if requested_range.is_none() {
            let start = total.saturating_sub(n);
            requested_range = Some((start, n.min(total).min(RANGE_CHUNK)));
        }
    }

    let ctype_lower = ctype.to_ascii_lowercase();
    // The response is the file from its first byte. A slice out of the middle of a .ts file also
    // starts between packets, and trimming that would corrupt it.
    let whole_body = status == StatusCode::OK && raw_range.is_none();
    // The player asked for everything from the start, and a host without range support sends just
    // that: pass it on as it comes. Cut into windows, the film would end where skipping gets too long.
    let whole_from_start = streaming
        && status == StatusCode::OK
        && raw_range.and_then(parse_byte_range) == Some((0, None));
    let upstream_accept_ranges = if whole_from_start { Some("none".to_string()) } else { upstream_accept_ranges };
    let is_manifest_hint = looks_playlist
        || looks_dash
        || ctype_lower.contains("mpegurl")
        || ctype_lower.contains("dash+xml");

    let (body, synthetically_chunked, chunk_start) = if should_guard_range_200(
        status,
        is_manifest_hint,
        requested_range,
        &target,
        &final_url,
        &ctype,
        upstream_cl,
    ) && !(streaming && requested_range.is_none())
        && !whole_from_start
    {
        let (start, max_len) = requested_range.unwrap_or((0, RANGE_CHUNK));
        if let Some(total) = upstream_cl {
            if start >= total {
                return cors(Response::builder().status(StatusCode::RANGE_NOT_SATISFIABLE))
                    .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                    .header(header::ACCEPT_RANGES, "bytes")
                    .body(Vec::new())
                    .unwrap().into();
            }
        }
        if start > MAX_RANGE_SKIP {
            return fail(StatusCode::BAD_GATEWAY, "upstream ignored Range for large offset").into();
        }
        let mut window = RangeWindow::new(start, max_len as usize);
        while let Some(chunk) = match next_chunk(&mut res, BODY_IDLE).await {
            Ok(c) => c,
            Err(e) => return fail(StatusCode::BAD_GATEWAY, &e).into(),
        } {
            if window.push_chunk(&chunk) {
                break;
            }
            if window.is_full() {
                if let Some(total) = upstream_cl {
                    if start.saturating_add(window.len() as u64) >= total {
                        break;
                    }
                    window.mark_has_more();
                    break;
                }
            }
        }
        drop(res);
        let (buf, has_more) = window.into_parts();
        if buf.is_empty() && start > 0 {
            return cors(Response::builder().status(StatusCode::RANGE_NOT_SATISFIABLE))
                .header(header::CONTENT_RANGE, "bytes */*")
                .header(header::ACCEPT_RANGES, "bytes")
                .body(Vec::new())
                .unwrap().into();
        }
        let chunked = (has_more || start > 0) && !buf.is_empty();
        (buf, chunked, start)
    } else {
        // Read against a cap: an extensionless video labelled octet-stream slips past the guard
        // above, and buffering it whole could take gigabytes of RAM.
        let initial_cap = if streaming && status.is_success() {
            MPD_SNIFF_WINDOW
        } else {
            upstream_cl.map(|n| n.min(MAX_BUFFERED_BODY as u64) as usize).unwrap_or(0)
        };
        let mut buf: Vec<u8> = Vec::with_capacity(initial_cap);
        let mut overflow = false;
        let mut eof = false;
        // Streaming gateway: read just enough to tell a manifest (rewritten, so buffered) from
        // media bytes, then hand the rest of the upstream body straight to the player.
        if streaming && status.is_success() {
            while buf.len() < MPD_SNIFF_WINDOW {
                match next_chunk(&mut res, BODY_IDLE).await {
                    Ok(Some(c)) => buf.extend_from_slice(&c),
                    Ok(None) => {
                        eof = true;
                        break;
                    }
                    Err(e) => return fail(StatusCode::BAD_GATEWAY, &e).into(),
                }
            }
            // Disguised TS segments are small and need up to 64 KiB scanned: buffered path.
            let disguised = looks_disguised(&buf) || (whole_body && has_junk_before_ts(&buf));
            if !eof && !disguised && !body_is_manifest(&buf, &target, &ctype_lower, looks_playlist, looks_dash) {
                let resolved_ctype = resolve_proxy_content_type(&target, &final_url, &ctype)
                    .map(|ct| if is_active_document_type(&ct) { "application/octet-stream".to_string() } else { ct });
                let head = media_head(
                    status,
                    false,
                    0,
                    upstream_cl,
                    crange.as_deref(),
                    upstream_accept_ranges.as_deref(),
                    resolved_ctype,
                    None,
                    false,
                );
                let rest = MediaBody::new(res, &target, &h, buf.len() as u64);
                return Proxied::Stream { head, prefix: buf, rest };
            }
        }
        // The rest of the body, unless the sniff above already reached its end.
        if !eof {
            if let Some(cl) = upstream_cl {
                let want = cl.min(MAX_BUFFERED_BODY as u64) as usize;
                if want > buf.len() {
                    buf.reserve(want - buf.len());
                }
            }
        }
        while !eof {
            match next_chunk(&mut res, BODY_IDLE).await {
                Ok(Some(c)) => {
                    if buf.len() + c.len() > MAX_BUFFERED_BODY {
                        let take = MAX_BUFFERED_BODY - buf.len();
                        buf.extend_from_slice(&c[..take]);
                        overflow = true;
                        break;
                    }
                    buf.extend_from_slice(&c);
                }
                Ok(None) => eof = true,
                Err(e) => return fail(StatusCode::BAD_GATEWAY, &e).into(),
            }
        }
        drop(res);
        if overflow {
            if status != StatusCode::OK || is_manifest_hint {
                return fail(StatusCode::BAD_GATEWAY, "upstream body too large to proxy").into();
            }
            // Same contract as the guard: the first window as a 206, the player asks for the rest.
            buf.truncate(RANGE_CHUNK as usize);
            (buf, true, 0)
        } else {
            (buf, false, 0)
        }
    };

    if !synthetically_chunked && status.is_success() {
        let magic_m3u8 = is_extm3u_bytes(&body);
        let is_playlist = magic_m3u8 || (!looks_like_binary_media_path(&target) && (looks_playlist || ctype_lower.contains("mpegurl")));
        if is_playlist {
            let text = String::from_utf8_lossy(&body);
            if magic_m3u8 && status == StatusCode::OK && !looks_like_html_doc(&text) {
                cache_playlist(&target, &h, &final_url, &body);
            }
            let out = rewrite_playlist(&text, &final_url, &h, base);
            return cors(Response::builder().status(status.as_u16()))
                .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
                .header(header::CACHE_CONTROL, "no-cache")
                .body(out.into_bytes())
                .unwrap().into();
        }
        let non_binary_media = !ctype_lower.starts_with("video/")
            && !ctype_lower.starts_with("audio/")
            && !looks_like_binary_media_path(&target);
        let is_dash = non_binary_media
            && (looks_dash
                || ctype_lower.contains("dash+xml")
                || {
                    let head = String::from_utf8_lossy(&body[..body.len().min(MPD_SNIFF_WINDOW)]);
                    head.contains("<MPD")
                });
        if is_dash {
            let text = String::from_utf8_lossy(&body);
            if status == StatusCode::OK && !looks_like_html_doc(&text) && text.contains("<MPD") {
                cache_playlist(&target, &h, &final_url, &body);
            }
            let out = rewrite_mpd(&text, &final_url, &h, base);
            return cors(Response::builder().status(status.as_u16()))
                .header(header::CONTENT_TYPE, "application/dash+xml")
                .header(header::CACHE_CONTROL, "no-cache")
                .body(out.into_bytes())
                .unwrap().into();
        }
    }

    // Some hosts disguise MPEG-TS segments: strip the image header or padding before the first packet.
    let (body, was_unwrapped) = unwrap_disguised_segment(body, whole_body && !synthetically_chunked);
    let resolved_ctype = if status.is_success() {
        resolve_proxy_content_type(&target, &final_url, &ctype)
    } else {
        (!ctype.trim().is_empty()).then(|| ctype.trim().to_string())
    }
    // Segments are often mislabelled text/html by CDNs: keep the bytes, drop the label.
    .map(|ct| if is_active_document_type(&ct) { "application/octet-stream".to_string() } else { ct });
    build_media_response(
        status,
        synthetically_chunked,
        chunk_start,
        upstream_cl,
        crange.as_deref(),
        upstream_accept_ranges.as_deref(),
        resolved_ctype,
        body,
        was_unwrapped,
    ).into()
}

/// Longest silence allowed between two pieces of a media body. A CDN that goes quiet mid-segment
/// rarely comes back, and the player asks again as soon as the request fails.
pub(crate) const BODY_IDLE: Duration = Duration::from_secs(8);

/// The next piece of an upstream body, or an error once nothing has arrived for `idle`. The wait
/// only counts while we are asking: a paused player that stops reading never trips it.
pub(crate) async fn next_chunk(res: &mut reqwest::Response, idle: Duration) -> Result<Option<bytes::Bytes>, String> {
    match tokio::time::timeout(idle, res.chunk()).await {
        Ok(r) => r.map_err(net_error_text),
        Err(_) => Err("upstream stopped sending".into()),
    }
}

/// Does the body open like a picture (PNG, WebP, JPEG, GIF, BMP or ICO)?
fn looks_disguised(body: &[u8]) -> bool {
    body.starts_with(&[0x89, 0x50, 0x4e, 0x47])
        || body.starts_with(&[0xff, 0xd8, 0xff])
        || body.starts_with(b"GIF8")
        || (body.len() > 12 && &body[0..4] == b"RIFF" && &body[8..12] == b"WEBP")
        // "BM" alone is two letters of anything: a real header also has four reserved zero bytes.
        || (body.len() > 14 && body.starts_with(b"BM") && body[6..10] == [0; 4])
        // An MP4 box of 256 bytes starts with the same four bytes, followed by its name in letters.
        || (body.len() > 8 && body.starts_with(&[0, 0, 1, 0]) && !body[4..8].iter().all(u8::is_ascii_alphanumeric))
}

const TS_PACKET: usize = 188;
/// How many packets in a row have to line up before the start of a stream is believed.
const TS_RUN: usize = 5;

/// Where MPEG-TS starts: the first sync byte that repeats every packet. Fewer than `TS_RUN` packets
/// are accepted only when the body ends there, and never fewer than three.
fn ts_start(body: &[u8]) -> Option<usize> {
    let limit = body.len().saturating_sub(TS_PACKET * 2).min(64 * 1024);
    (0..limit).find(|&i| (0..TS_RUN).all(|k| body.get(i + k * TS_PACKET).map_or(k >= 3, |b| *b == 0x47)))
}

/// Filler in front of a TS stream with no picture header to give it away.
fn has_junk_before_ts(body: &[u8]) -> bool {
    body.first().is_some_and(|b| *b != 0x47)
        && ts_start(body).is_some_and(|i| i > 0 && body.len() > i + TS_PACKET * (TS_RUN - 1))
}

/// Drop whatever a host put in front of a TS segment. `whole`: the body starts at the file's first
/// byte, so plain filler may be trimmed too.
fn unwrap_disguised_segment(body: Vec<u8>, whole: bool) -> (Vec<u8>, bool) {
    if !looks_disguised(&body) && !(whole && has_junk_before_ts(&body)) {
        return (body, false);
    }
    match ts_start(&body) {
        Some(i) if i > 0 => (body[i..].to_vec(), true),
        _ => (body, false),
    }
}

const MAX_FETCH_BYTES: usize = 20 * 1024 * 1024;

#[derive(Serialize)]
pub struct FetchResult {
    status: u16,
    url: String,
    body: String,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FetchBytesResult {
    status: u16,
    url: String,
    body_b64: String,
}

/* ------------------------------------------------------------------ */
/* Outbound request guard (SSRF)                                       */
/* ------------------------------------------------------------------ */
//
// Policy, applied to the first URL, every redirect hop and every DNS answer:
// - Never: link-local (incl. the 169.254.169.254 cloud-metadata address), unspecified, multicast,
//   broadcast, and the app's own `*.localhost` WebView hosts.
// - Loopback / private only when asked for explicitly: the URL names a private IP, `localhost`, or
//   a LAN-style name (`nas.local`, `mybox`). Self-hosted Stremio addons depend on this.
// - No pivots: a public site can't redirect into the LAN, and a public domain can't resolve to a
//   private address (DNS rebinding).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AddrClass {
    Public,
    Private,
    Loopback,
    Forbidden,
}

fn classify_v4(v4: std::net::Ipv4Addr) -> AddrClass {
    let o = v4.octets();
    if v4.is_loopback() {
        AddrClass::Loopback
    } else if v4.is_unspecified() || v4.is_link_local() || v4.is_broadcast() || v4.is_multicast() || o[0] == 0 {
        AddrClass::Forbidden
    } else if v4.is_private() || (o[0] == 100 && (o[1] & 0xc0) == 64) {
        // RFC 1918 plus CGNAT 100.64.0.0/10 (Tailscale and friends).
        AddrClass::Private
    } else {
        AddrClass::Public
    }
}

pub(crate) fn classify_ip(ip: std::net::IpAddr) -> AddrClass {
    match ip {
        std::net::IpAddr::V4(v4) => classify_v4(v4),
        std::net::IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return classify_v4(v4);
            }
            let segs = v6.segments();
            // NAT64 (64:ff9b::/96) carries an IPv4 address in its last 32 bits: judge that one.
            if segs[..6] == [0x0064, 0xff9b, 0, 0, 0, 0] {
                let o = v6.octets();
                return classify_v4(std::net::Ipv4Addr::new(o[12], o[13], o[14], o[15]));
            }
            let seg0 = segs[0];
            if v6.is_loopback() {
                AddrClass::Loopback
            } else if v6.is_unspecified() || v6.is_multicast() || (seg0 & 0xffc0) == 0xfe80 {
                AddrClass::Forbidden
            } else if (seg0 & 0xfe00) == 0xfc00 {
                AddrClass::Private
            } else {
                AddrClass::Public
            }
        }
    }
}

/// A name someone types for a machine on their own network.
fn is_local_name(host: &str) -> bool {
    let h = host.trim_end_matches('.').to_ascii_lowercase();
    h == "localhost"
        || !h.contains('.')
        || h.ends_with(".local")
        || h.ends_with(".lan")
        || h.ends_with(".home.arpa")
        || h.ends_with(".internal")
}

/// The WebView's own scheme hosts (`tauri.`, `abxs.`, `asset.localhost`): never a fetch target.
fn is_app_internal_name(host: &str) -> bool {
    host.trim_end_matches('.').to_ascii_lowercase().ends_with(".localhost")
}

/// The address class a URL names directly (an IP literal or a local name), if any.
fn literal_class(u: &url::Url) -> Option<AddrClass> {
    match u.host()? {
        url::Host::Ipv4(ip) => Some(classify_v4(ip)),
        url::Host::Ipv6(ip) => Some(classify_ip(std::net::IpAddr::V6(ip))),
        // "localhost." (the absolute form) is this PC just the same.
        url::Host::Domain(d) if d.trim_end_matches('.').eq_ignore_ascii_case("localhost") => Some(AddrClass::Loopback),
        url::Host::Domain(d) if is_local_name(d) => Some(AddrClass::Private),
        url::Host::Domain(_) => None,
    }
}

/// Points into the user's own machine or network (by literal address or LAN-style name).
fn targets_local_network(u: &url::Url) -> bool {
    matches!(literal_class(u), Some(AddrClass::Private | AddrClass::Loopback))
}

/// The app's own hosts inside the WebView. No server answers there: Tauri does.
const APP_HOSTS: [&str; 4] = ["tauri.localhost", "abxs.localhost", "asset.localhost", "ipc.localhost"];

/// This PC or the network it is on, as named by the address itself. A public name that resolves to a
/// local address isn't seen here.
pub(crate) fn is_local_target(u: &url::Url) -> bool {
    match u.host() {
        // The browser takes every other `*.localhost` to be this PC.
        Some(url::Host::Domain(d)) if is_app_internal_name(d) => u.port().is_some() || !APP_HOSTS.contains(&d),
        _ => literal_class(u).is_some_and(|c| c != AddrClass::Public),
    }
}

/// Did the app's own page send this? The browser sets both headers, and a page can only leave them out.
fn asked_by_app(headers: &tauri::http::HeaderMap) -> bool {
    let get = |name| headers.get(name).and_then(|v: &tauri::http::HeaderValue| v.to_str().ok());
    get(header::ORIGIN).or_else(|| get(header::REFERER)).is_some_and(is_app_page)
}

/// `url` (or an origin) is the app's own page.
pub(crate) fn is_app_page(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| is_allowed_app_origin(&u.origin().ascii_serialization()) || is_allowed_app_origin(url))
}

pub(crate) fn check_target_host(u: &url::Url) -> Result<(), String> {
    match u.host() {
        None => Err("URL has no host".into()),
        Some(url::Host::Domain(d)) if is_app_internal_name(d) => Err(format!("Blocked internal host: {d}")),
        _ if literal_class(u) == Some(AddrClass::Forbidden) => Err("Blocked address (link-local, unspecified or multicast)".into()),
        _ => Ok(()),
    }
}

/// May a redirect go from `from` to `to`? Same rules as the first URL, plus no public → local pivot.
pub(crate) fn redirect_allowed(from: &url::Url, to: &url::Url) -> Result<(), &'static str> {
    if !matches!(to.scheme(), "http" | "https") {
        return Err("redirect to a non-http(s) URL");
    }
    if check_target_host(to).is_err() {
        return Err("redirect to a blocked address");
    }
    if !targets_local_network(from) && targets_local_network(to) {
        return Err("redirect from a public site into the local network");
    }
    Ok(())
}

/// Virtual tunnel and CGNAT DNS ranges returned by local VPN / DNS adapters (e.g. Cloudflare WARP,
/// Tailscale, Clash/Sing-box Fake-IP) when resolving ordinary public domains. NAT64 answers are
/// judged by the IPv4 address inside them (see `classify_ip`).
pub(crate) fn is_vpn_or_tun_addr(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => {
            let o = v4.octets();
            (o[0] == 100 && (o[1] & 0xc0) == 64) || (o[0] == 198 && (o[1] & 0xfe) == 18)
        }
        std::net::IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_vpn_or_tun_addr(std::net::IpAddr::V4(v4));
            }
            let segs = v6.segments();
            (segs[0] & 0xfe00) == 0xfc00
        }
    }
}

/// DNS with the rebinding guard: a public name may only resolve to public addresses (plus
/// CGNAT/TUN/ULA addresses mapped by local VPN resolvers); LAN-style names may also resolve to
/// private/loopback ones. Forbidden ranges are never returned.
pub(crate) struct GuardedResolver;

impl reqwest::dns::Resolve for GuardedResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_string();
        Box::pin(async move {
            let local = is_local_name(&host);
            let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await?
                .filter(|a| match classify_ip(a.ip()) {
                    AddrClass::Public => true,
                    AddrClass::Private => local || is_vpn_or_tun_addr(a.ip()),
                    AddrClass::Loopback => local,
                    AddrClass::Forbidden => false,
                })
                .collect();
            if addrs.is_empty() {
                return Err(format!("{host} resolves only to blocked addresses").into());
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

pub(crate) fn validate_http_url(raw_url: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw_url).map_err(|e| format!("Invalid URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => return Err(format!("Unsupported URL scheme: {other}")),
    }
    check_target_host(&parsed)?;
    Ok(parsed)
}

#[cfg(test)]
thread_local! {
    // Proxy tests run a mock upstream on 127.0.0.1; they opt in per thread.
    static TEST_ALLOW_LOOPBACK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// A test server on this PC that the gateway (which answers on other threads) may reach.
#[cfg(test)]
pub(crate) static TEST_LOOPBACK_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

fn loopback_allowed_for_tests(_target: &url::Url) -> bool {
    #[cfg(test)]
    {
        let port = TEST_LOOPBACK_PORT.load(std::sync::atomic::Ordering::Relaxed);
        if port != 0 && _target.port() == Some(port) {
            return true;
        }
        // The converter's ignored test may be pointed at a server on this PC (see remote_media_tests).
        TEST_ALLOW_LOOPBACK.with(|c| c.get()) || std::env::var("ABX_REMOTE").is_ok_and(|u| u.starts_with("http://127.0.0.1"))
    }
    #[cfg(not(test))]
    {
        false
    }
}

/// The stream proxy plays remote media only. Loopback is refused outright: nothing the player
/// streams lives there (local files use the asset protocol, torrents are played directly), so a
/// `localhost` URL arriving from an extractor's response is never legitimate.
fn validate_proxy_target(raw_url: &str) -> Result<url::Url, String> {
    let parsed = validate_http_url(raw_url)?;
    if literal_class(&parsed) == Some(AddrClass::Loopback) && !loopback_allowed_for_tests(&parsed) {
        return Err("Blocked loopback stream target".into());
    }
    Ok(parsed)
}

fn build_http_request(
    url: &str,
    headers: Option<HashMap<String, String>>,
    method: Option<String>,
    body: Option<Vec<u8>>,
) -> Result<reqwest::RequestBuilder, String> {
    let m = reqwest::Method::from_bytes(method.as_deref().unwrap_or("GET").as_bytes()).map_err(|e| e.to_string())?;
    let mut rb = client()
        .request(m, url)
        .timeout(Duration::from_secs(30))
        .header(header::USER_AGENT, UA);
    for (k, v) in headers.unwrap_or_default() {
        rb = rb.header(k, v);
    }
    if let Some(b) = body {
        rb = rb.body(b);
    }
    Ok(rb)
}

/// Decode a request body sent from JS as standard or URL-safe Base64 (padding optional).
fn decode_body_b64(b: &str) -> Result<Vec<u8>, String> {
    let trimmed = b.trim().trim_end_matches('=');
    let normalized: String = trimmed.chars().map(|c| match c { '+' => '-', '/' => '_', c => c }).collect();
    if normalized.len() > MAX_FETCH_BYTES {
        return Err("Request body too large".into());
    }
    B64.decode(normalized.as_bytes()).map_err(|e| format!("Invalid base64 request body: {e}"))
}

fn encode_fetch_bytes(status: u16, url: String, bytes: &[u8]) -> Result<FetchBytesResult, String> {
    if bytes.len() > MAX_FETCH_BYTES {
        return Err(format!("Response body exceeds {} MiB limit", MAX_FETCH_BYTES / (1024 * 1024)));
    }
    Ok(FetchBytesResult {
        status,
        url,
        body_b64: B64_STD.encode(bytes),
    })
}

/// Fetch a page or API as text from Rust (no CORS, any Referer). Used by direct providers.
#[tauri::command]
pub async fn http_fetch(
    url: String,
    headers: Option<HashMap<String, String>>,
    method: Option<String>,
    body: Option<String>,
) -> Result<FetchResult, String> {
    validate_http_url(&url)?;
    let rb = build_http_request(&url, headers, method, body.map(String::into_bytes))?;
    let res = rb.send().await.map_err(net_error_text)?;
    let status = res.status().as_u16();
    let url = res.url().to_string();
    let buf = body_up_to(res, MAX_FETCH_BYTES).await?;
    let body = String::from_utf8_lossy(&buf).into_owned();
    Ok(FetchResult { status, url, body })
}

/// Fetch a remote resource as raw bytes (standard Base64 encoded, 20 MiB cap) so non-UTF-8
/// payloads such as Windows-1252 or UTF-16 subtitles are never lossily decoded before JS sees them.
/// `body_b64` (standard or URL-safe Base64) sends a binary request body; it wins over `body`.
#[tauri::command]
pub async fn http_fetch_bytes(
    url: String,
    headers: Option<HashMap<String, String>>,
    method: Option<String>,
    body: Option<String>,
    body_b64: Option<String>,
) -> Result<FetchBytesResult, String> {
    let parsed = validate_http_url(&url)?;
    let raw_body = match body_b64 {
        Some(b) => Some(decode_body_b64(&b)?),
        None => body.map(String::into_bytes),
    };
    let rb = build_http_request(parsed.as_str(), headers, method, raw_body)?;
    let res = rb.send().await.map_err(net_error_text)?;
    validate_http_url(res.url().as_str())?;
    let status = res.status().as_u16();
    let final_url = res.url().to_string();
    let buf = body_up_to(res, MAX_FETCH_BYTES).await?;
    encode_fetch_bytes(status, final_url, &buf)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod hardening_tests;
