//! Loopback streaming gateway (PERF-07).
//!
//! The `abxs:` custom protocol answers each request with one `Vec<u8>`, so every proxied
//! segment or byte range is read completely into memory before WebView2 sees its first byte —
//! extra latency on every request and up to tens of MB per in-flight range on 4K files.
//!
//! This serves the very same proxy (`stream::handle_with`) over HTTP/1.1 on `127.0.0.1:<random
//! port>`, but media bodies are forwarded chunk by chunk as they arrive from upstream: memory
//! stays flat, the player gets the first bytes immediately, and a seek simply drops the
//! connection (and with it the upstream request). Playlists and MPDs are still buffered, since
//! they have to be rewritten.
//!
//! Access control: the listener is loopback-only, every path must start with a random
//! per-launch token (which only the app's own window learns, via [`stream_gateway`]), the Host
//! header must be the literal loopback address (no DNS rebinding), and a request carrying an
//! Origin must come from the app. Proxy targets are validated exactly as for `abxs:`.
//!
//! The frontend health-checks the gateway and keeps using `abxs:` when it isn't reachable.

use bytes::{Bytes, BytesMut};
use http_body_util::{combinators::BoxBody, BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use std::convert::Infallible;
use std::sync::OnceLock;
use tauri::http::{header, Request, Response, StatusCode};

use crate::stream::{self, Proxied};

struct Gateway {
    port: u16,
    token: String,
    /// `http://127.0.0.1:<port>/<token>`: what nested playlist URIs are rewritten to.
    base: String,
}

static GATEWAY: OnceLock<Gateway> = OnceLock::new();

type Body = BoxBody<Bytes, std::io::Error>;

pub(crate) fn random_token() -> String {
    let mut buf = [0u8; 16];
    if getrandom::getrandom(&mut buf).is_err() {
        // Practically unreachable; fall back to std's randomly seeded hasher.
        use std::hash::{BuildHasher, Hasher};
        for (i, chunk) in buf.chunks_mut(8).enumerate() {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_usize(i);
            h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
            chunk.copy_from_slice(&h.finish().to_le_bytes());
        }
    }
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// Bind the listener and start serving. Safe to call once; later calls are no-ops.
pub fn start() {
    if GATEWAY.get().is_some() {
        return;
    }
    let std_listener = match std::net::TcpListener::bind(("127.0.0.1", 0)) {
        Ok(l) => l,
        Err(e) => {
            crate::diagnostics::log(format!("stream gateway disabled: bind failed: {e}"));
            return;
        }
    };
    let port = match std_listener.local_addr() {
        Ok(a) => a.port(),
        Err(_) => return,
    };
    if std_listener.set_nonblocking(true).is_err() {
        return;
    }
    let token = random_token();
    let base = format!("http://127.0.0.1:{port}/{token}");
    if GATEWAY.set(Gateway { port, token, base }).is_err() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(std_listener) {
            Ok(l) => l,
            Err(e) => {
                crate::diagnostics::log(format!("stream gateway disabled: {e}"));
                return;
            }
        };
        serve(listener).await;
    });
}

async fn serve(listener: tokio::net::TcpListener) {
    loop {
        let (sock, peer) = match listener.accept().await {
            Ok(x) => x,
            Err(_) => {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                continue;
            }
        };
        if !peer.ip().is_loopback() {
            continue;
        }
        let _ = sock.set_nodelay(true);
        tauri::async_runtime::spawn(async move {
            let _ = hyper::server::conn::http1::Builder::new()
                .keep_alive(true)
                .serve_connection(TokioIo::new(sock), service_fn(route))
                .await;
        });
    }
}

fn plain(status: StatusCode, msg: &'static str) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain")
        .body(Full::new(Bytes::from_static(msg.as_bytes())).map_err(|e| match e {}).boxed())
        .unwrap()
}

/// Host / Origin / token checks. Returns the proxy-relative path+query (`/p?...`) when allowed.
fn authorize<'a>(path_and_query: &'a str, host: Option<&str>, origin: Option<&str>, gw: &Gateway) -> Result<&'a str, StatusCode> {
    let expected_host = format!("127.0.0.1:{}", gw.port);
    if host != Some(expected_host.as_str()) {
        return Err(StatusCode::FORBIDDEN);
    }
    if let Some(o) = origin {
        if !stream::is_allowed_app_origin(o) {
            return Err(StatusCode::FORBIDDEN);
        }
    }
    let rest = path_and_query
        .strip_prefix('/')
        .and_then(|p| p.strip_prefix(gw.token.as_str()))
        .filter(|r| r.starts_with('/'))
        .ok_or(StatusCode::NOT_FOUND)?;
    Ok(rest)
}

fn with_allowed_origin<T>(mut res: Response<T>, origin: Option<&str>) -> Response<T> {
    if let Some(o) = origin.filter(|o| stream::is_allowed_app_origin(o)) {
        if let Ok(val) = tauri::http::HeaderValue::from_str(o) {
            res.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
            res.headers_mut().insert(header::VARY, tauri::http::HeaderValue::from_static("Origin"));
            res.headers_mut().insert(
                tauri::http::HeaderName::from_static("cross-origin-resource-policy"),
                tauri::http::HeaderValue::from_static("cross-origin"),
            );
        }
    }
    res
}

async fn route(req: Request<Incoming>) -> Result<Response<Body>, Infallible> {
    let origin = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()).map(str::to_string);
    let Some(gw) = GATEWAY.get() else {
        return Ok(with_allowed_origin(plain(StatusCode::SERVICE_UNAVAILABLE, "gateway not ready"), origin.as_deref()));
    };
    let host = req.headers().get(header::HOST).and_then(|v| v.to_str().ok());
    let pq = req.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/");
    let rest = match authorize(pq, host, origin.as_deref(), gw) {
        Ok(r) => r.to_string(),
        Err(code) => return Ok(with_allowed_origin(plain(code, "forbidden"), origin.as_deref())),
    };

    if rest == "/ping" {
        let r = stream::cors_for_origin(Response::builder().status(StatusCode::NO_CONTENT), origin.as_deref())
            .body(Vec::new())
            .unwrap();
        return Ok(full(r));
    }
    if rest.starts_with("/local?") {
        let range_hdr = req.headers().get(header::RANGE).and_then(|v| v.to_str().ok()).map(str::to_string);
        let is_head = req.method() == hyper::Method::HEAD;
        if req.method() == hyper::Method::OPTIONS {
            let r = stream::cors_for_origin(Response::builder().status(StatusCode::NO_CONTENT), origin.as_deref())
                .body(Vec::new())
                .unwrap();
            return Ok(full(r));
        }
        if !is_head && req.method() != hyper::Method::GET {
            return Ok(with_allowed_origin(plain(StatusCode::METHOD_NOT_ALLOWED, "method not allowed"), origin.as_deref()));
        }
        drop(req);
        return Ok(serve_local_file(&rest, range_hdr.as_deref(), is_head, origin.as_deref()).await);
    }
    if rest.starts_with("/local-hls/") {
        let range_hdr = req.headers().get(header::RANGE).and_then(|v| v.to_str().ok()).map(str::to_string);
        let is_head = req.method() == hyper::Method::HEAD;
        if req.method() == hyper::Method::OPTIONS {
            let r = stream::cors_for_origin(Response::builder().status(StatusCode::NO_CONTENT), origin.as_deref())
                .body(Vec::new())
                .unwrap();
            return Ok(full(r));
        }
        if !is_head && req.method() != hyper::Method::GET {
            return Ok(with_allowed_origin(plain(StatusCode::METHOD_NOT_ALLOWED, "method not allowed"), origin.as_deref()));
        }
        drop(req);
        return Ok(serve_local_hls_asset(&rest, range_hdr.as_deref(), is_head, origin.as_deref()).await);
    }
    if !rest.starts_with("/p?") {
        return Ok(with_allowed_origin(plain(StatusCode::NOT_FOUND, "not found"), origin.as_deref()));
    }

    let feeds = crate::remote_media::token_in_query(&rest);
    // Same request shape the abxs: handler sees: method, Range header, proxy query.
    let mut b = Request::builder().method(req.method().clone()).uri(format!("http://127.0.0.1:{}{rest}", gw.port));
    if let Some(r) = req.headers().get(header::RANGE) {
        b = b.header(header::RANGE, r.clone());
    }
    let Ok(inner) = b.body(Vec::new()) else {
        return Ok(with_allowed_origin(plain(StatusCode::BAD_REQUEST, "bad request"), origin.as_deref()));
    };
    drop(req);

    Ok(match stream::handle_with(inner, &gw.base, true).await {
        Proxied::Full(r) => full(with_allowed_origin(r, origin.as_deref())),
        Proxied::Stream { head, prefix, rest } => {
            let first = (!prefix.is_empty()).then(|| Ok::<_, std::io::Error>(Frame::data(Bytes::from(prefix))));
            let tail = futures_util::stream::unfold(Some(rest), move |state| async move {
                let mut res = state?;
                if let Some(token) = feeds {
                    if !crate::remote_media::wait_for_room(token).await {
                        return None;
                    }
                }
                match stream::next_chunk(&mut res, stream::BODY_IDLE).await {
                    Ok(Some(c)) => Some((Ok(Frame::data(c)), Some(res))),
                    Ok(None) => None,
                    Err(msg) => {
                        crate::diagnostics::log(format!("gateway upstream body error: {msg}"));
                        Some((Err(std::io::Error::other(msg)), None))
                    }
                }
            });
            let body = StreamBody::new(futures_util::stream::iter(first).chain(tail));
            match head.body(BodyExt::boxed(body)) {
                Ok(r) => with_allowed_origin(r, origin.as_deref()),
                Err(_) => with_allowed_origin(plain(StatusCode::BAD_GATEWAY, "bad upstream headers"), origin.as_deref()),
            }
        }
    })
}

fn full(r: Response<Vec<u8>>) -> Response<Body> {
    let (parts, body) = r.into_parts();
    Response::from_parts(parts, Full::new(Bytes::from(body)).map_err(|e| match e {}).boxed())
}

use futures_util::StreamExt as _;
use std::path::{Path, PathBuf};
use tokio::io::AsyncSeekExt;

const LOCAL_CHUNK_BYTES: usize = 512 * 1024;

fn local_mime_type(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "mp4" | "m4v" | "m4s" => "video/mp4",
        "mkv" => "video/x-matroska",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "ts" => "video/mp2t",
        "avi" => "video/x-msvideo",
        "m3u8" => "application/vnd.apple.mpegurl",
        "vtt" => "text/vtt; charset=utf-8",
        "srt" | "ass" | "ssa" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Build the loopback gateway URL for a live local-HLS transmux asset, or `None` if gateway isn't running.
pub fn local_hls_url(dir_name: &str, file_name: &str) -> Option<String> {
    GATEWAY.get().map(|g| format!("{}/local-hls/{dir_name}/{file_name}", g.base))
}

/// The address FFmpeg reads an online file from: the proxy, marked with the conversion it feeds.
pub(crate) fn remote_input_url(query: &str, token: u64) -> Option<String> {
    GATEWAY.get().map(|g| format!("{}/p?{query}&s={token}", g.base))
}

/// The address FFmpeg reads an online stream from when it downloads it: the proxy sends the headers
/// and checks every address, also the ones a manifest names, and FFmpeg itself goes nowhere else.
pub(crate) fn proxied_input_url(url: &str, headers: &stream::Hdrs) -> Option<String> {
    GATEWAY.get().map(|g| format!("{}{}", g.base, stream::proxy_path(url, headers)))
}

/// FFmpeg's messages quote the address they are about: unreadable here, and it holds this launch's token.
pub(crate) fn without_proxy_urls(text: &str) -> String {
    match GATEWAY.get() {
        Some(g) => replace_urls(text, &g.base),
        None => text.to_string(),
    }
}

fn replace_urls(text: &str, base: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(base) {
        out.push_str(&rest[..at]);
        out.push_str("the stream");
        let tail = &rest[at + base.len()..];
        // The query is base64 and our own escapes, so the address ends at the first of these.
        let end = tail.find(|c: char| c.is_whitespace() || matches!(c, '\'' | '"' | ':')).unwrap_or(tail.len());
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

fn parse_local_hls_parts(rest: &str) -> Option<(&str, &str)> {
    let path_only = rest.split('?').next().unwrap_or(rest);
    let tail = path_only.strip_prefix("/local-hls/")?;
    let (dir, file) = tail.split_once('/')?;
    if file.contains('/') || file.contains('\\') || dir.contains('\\') {
        return None;
    }
    if !dir.starts_with("hls-")
        || dir.len() > 64
        || !dir.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    if file.is_empty()
        || file.len() > 64
        || file.starts_with('.')
        || file.contains("..")
        || !file.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
    {
        return None;
    }
    let ext = Path::new(file).extension().and_then(|e| e.to_str())?.to_ascii_lowercase();
    if !matches!(ext.as_str(), "m3u8" | "mp4" | "m4s" | "ts") {
        return None;
    }
    Some((dir, file))
}

/// Parse a single HTTP `Range: bytes=...` spec against `file_len`.
/// Returns `Ok(Some((start, end_inclusive)))` for a valid range, `Ok(None)` if no Range header,
/// or `Err(())` for an unsatisfiable/malformed range (HTTP 416).
fn parse_byte_range(range_header: Option<&str>, file_len: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(raw) = range_header.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if file_len == 0 {
        return Err(());
    }
    let spec = raw.strip_prefix("bytes=").ok_or(())?.split(',').next().ok_or(())?.trim();
    let (start_s, end_s) = spec.split_once('-').ok_or(())?;
    if start_s.is_empty() {
        // Suffix range: bytes=-N
        let suffix: u64 = end_s.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let start = file_len.saturating_sub(suffix);
        return Ok(Some((start, file_len - 1)));
    }
    let start: u64 = start_s.parse().map_err(|_| ())?;
    if start >= file_len {
        return Err(());
    }
    let end = if end_s.is_empty() {
        file_len - 1
    } else {
        let parsed: u64 = end_s.parse().map_err(|_| ())?;
        if parsed < start {
            return Err(());
        }
        parsed.min(file_len - 1)
    };
    Ok(Some((start, end)))
}

async fn serve_local_file(
    rest: &str,
    range_hdr: Option<&str>,
    is_head: bool,
    origin: Option<&str>,
) -> Response<Body> {
    let query = rest.split_once('?').map(|(_, q)| q).unwrap_or("");
    let raw_path = url::form_urlencoded::parse(query.as_bytes())
        .find(|(k, _)| k == "p")
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default();
    if raw_path.is_empty() {
        return with_allowed_origin(plain(StatusCode::BAD_REQUEST, "missing path"), origin);
    }
    let candidate = PathBuf::from(raw_path);
    let canonical = match tokio::task::spawn_blocking(move || crate::ensure_in_library_roots(&candidate)).await {
        Ok(Ok(p)) => p,
        _ => return with_allowed_origin(plain(StatusCode::FORBIDDEN, "forbidden path"), origin),
    };
    serve_local_canonical_file(canonical, range_hdr, is_head, origin, "no-store").await
}

async fn serve_local_hls_asset(
    rest: &str,
    range_hdr: Option<&str>,
    is_head: bool,
    origin: Option<&str>,
) -> Response<Body> {
    let Some((dir, file)) = parse_local_hls_parts(rest) else {
        return with_allowed_origin(plain(StatusCode::BAD_REQUEST, "invalid local hls path"), origin);
    };
    let Some(cache_root) = crate::local_media_cache_root() else {
        return with_allowed_origin(plain(StatusCode::NOT_FOUND, "cache not ready"), origin);
    };
    let target = cache_root.join(dir).join(file);
    crate::remote_media::note_requested(dir, file);
    if !target.starts_with(cache_root.as_ref()) {
        return with_allowed_origin(plain(StatusCode::FORBIDDEN, "forbidden path"), origin);
    }

    // FFmpeg renames playlist.m3u8 atomically via temp_file; retry once after 15 ms on brief NTFS rename lock.
    if file.ends_with(".m3u8") {
        let read_res = match tokio::fs::read(&target).await {
            Ok(b) => Ok(b),
            Err(_) => {
                tokio::time::sleep(std::time::Duration::from_millis(15)).await;
                tokio::fs::read(&target).await
            }
        };
        if let Ok(bytes) = read_res {
            if bytes.starts_with(b"#EXTM3U") {
                let res = Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
                    .header(header::CONTENT_LENGTH, bytes.len().to_string())
                    .header(header::CACHE_CONTROL, "no-store")
                    .body(
                        Full::new(if is_head { Bytes::new() } else { Bytes::from(bytes) })
                            .map_err(|e| match e {})
                            .boxed(),
                    )
                    .unwrap();
                return with_allowed_origin(res, origin);
            }
        }
        return with_allowed_origin(plain(StatusCode::NOT_FOUND, "playlist not ready"), origin);
    }

    serve_local_canonical_file(target, range_hdr, is_head, origin, "public, max-age=3600").await
}

async fn serve_local_canonical_file(
    canonical: PathBuf,
    range_hdr: Option<&str>,
    is_head: bool,
    origin: Option<&str>,
    cache_control: &'static str,
) -> Response<Body> {
    let mut file = match tokio::fs::File::open(&canonical).await {
        Ok(f) => f,
        Err(_) => return with_allowed_origin(plain(StatusCode::NOT_FOUND, "not found"), origin),
    };
    let file_len = match file.metadata().await {
        Ok(m) => m.len(),
        Err(_) => return with_allowed_origin(plain(StatusCode::INTERNAL_SERVER_ERROR, "stat failed"), origin),
    };
    let mime = local_mime_type(&canonical);

    let (status, start, len) = match parse_byte_range(range_hdr, file_len) {
        Ok(Some((s, e))) => (StatusCode::PARTIAL_CONTENT, s, e - s + 1),
        Ok(None) => (StatusCode::OK, 0, file_len),
        Err(()) => {
            let res = Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{file_len}"))
                .header(header::ACCEPT_RANGES, "bytes")
                .body(Full::new(Bytes::new()).map_err(|e| match e {}).boxed())
                .unwrap();
            return with_allowed_origin(res, origin);
        }
    };

    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, len.to_string())
        .header(header::CACHE_CONTROL, cache_control);
    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {}-{}/{}", start, start + len - 1, file_len),
        );
    }

    if is_head || len == 0 {
        let res = builder
            .body(Full::new(Bytes::new()).map_err(|e| match e {}).boxed())
            .unwrap();
        return with_allowed_origin(res, origin);
    }

    if start > 0 && file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        return with_allowed_origin(plain(StatusCode::INTERNAL_SERVER_ERROR, "seek failed"), origin);
    }

    let mut f = file.into_std().await;
    let (tx, rx) = tokio::sync::mpsc::channel::<std::io::Result<Bytes>>(4);
    tokio::task::spawn_blocking(move || {
        use std::io::{ErrorKind, Read};
        let mut remaining = len;
        while remaining > 0 {
            let mut buf = BytesMut::zeroed((remaining as usize).min(LOCAL_CHUNK_BYTES));
            match f.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    buf.truncate(n);
                    remaining -= n as u64;
                    if tx.blocking_send(Ok(buf.freeze())).is_err() {
                        break;
                    }
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => {
                    let _ = tx.blocking_send(Err(e));
                    break;
                }
            }
        }
    });
    let body_stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|r| (r.map(Frame::data), rx))
    });
    match builder.body(BodyExt::boxed(StreamBody::new(body_stream))) {
        Ok(res) => with_allowed_origin(res, origin),
        Err(_) => with_allowed_origin(plain(StatusCode::INTERNAL_SERVER_ERROR, "response error"), origin),
    }
}

/// The gateway's base URL for the main window, or `None` when it isn't running.
#[tauri::command]
pub fn stream_gateway(webview: tauri::Webview) -> Option<String> {
    // Hidden sniff windows run untrusted embed pages: they must never learn the token.
    if webview.label() != "main" {
        return None;
    }
    GATEWAY.get().map(|g| g.base.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gw() -> Gateway {
        Gateway { port: 5555, token: "ab".repeat(16), base: String::new() }
    }

    #[test]
    fn requires_token_host_and_app_origin() {
        let g = gw();
        let ok_path = format!("/{}/p?u=x", g.token);
        assert_eq!(authorize(&ok_path, Some("127.0.0.1:5555"), None, &g), Ok("/p?u=x"));
        assert_eq!(authorize(&ok_path, Some("127.0.0.1:5555"), Some(stream::app_origin()), &g), Ok("/p?u=x"));
        let alt_origin = if cfg!(debug_assertions) {
            "http://127.0.0.1:1420"
        } else {
            "https://tauri.localhost"
        };
        assert_eq!(authorize(&ok_path, Some("127.0.0.1:5555"), Some(alt_origin), &g), Ok("/p?u=x"));
        let res = with_allowed_origin(Response::builder().status(StatusCode::NO_CONTENT).body(()).unwrap(), Some(alt_origin));
        assert_eq!(res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).unwrap(), alt_origin);
        assert_eq!(authorize(&ok_path, Some("evil.example:5555"), None, &g), Err(StatusCode::FORBIDDEN));
        assert_eq!(authorize(&ok_path, None, None, &g), Err(StatusCode::FORBIDDEN));
        assert_eq!(authorize(&ok_path, Some("127.0.0.1:5555"), Some("https://evil.example"), &g), Err(StatusCode::FORBIDDEN));
        assert_eq!(authorize("/p?u=x", Some("127.0.0.1:5555"), None, &g), Err(StatusCode::NOT_FOUND));
        let wrong = format!("/{}/p?u=x", "cd".repeat(16));
        assert_eq!(authorize(&wrong, Some("127.0.0.1:5555"), None, &g), Err(StatusCode::NOT_FOUND));
        // Token must be a whole path segment.
        let glued = format!("/{}x/p", g.token);
        assert_eq!(authorize(&glued, Some("127.0.0.1:5555"), None, &g), Err(StatusCode::NOT_FOUND));
    }

    #[test]
    fn tokens_are_random_hex() {
        let (a, b) = (random_token(), random_token());
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn byte_range_parsing_handles_open_closed_suffix_and_invalid() {
        assert_eq!(parse_byte_range(None, 1000), Ok(None));
        assert_eq!(parse_byte_range(Some("bytes=0-"), 1000), Ok(Some((0, 999))));
        assert_eq!(parse_byte_range(Some("bytes=100-199"), 1000), Ok(Some((100, 199))));
        assert_eq!(parse_byte_range(Some("bytes=500-9999"), 1000), Ok(Some((500, 999))));
        assert_eq!(parse_byte_range(Some("bytes=-250"), 1000), Ok(Some((750, 999))));
        assert_eq!(parse_byte_range(Some("bytes=1000-"), 1000), Err(()));
        assert_eq!(parse_byte_range(Some("bytes=200-100"), 1000), Err(()));
        assert_eq!(parse_byte_range(Some("bytes=0-0"), 0), Err(()));
    }

    #[test]
    fn local_mime_detects_video_and_subtitle_exts() {
        assert_eq!(local_mime_type(Path::new("movie.mp4")), "video/mp4");
        assert_eq!(local_mime_type(Path::new("seg_00000.m4s")), "video/mp4");
        assert_eq!(local_mime_type(Path::new("episode.MKV")), "video/x-matroska");
        assert_eq!(local_mime_type(Path::new("clip.webm")), "video/webm");
        assert_eq!(local_mime_type(Path::new("playlist.m3u8")), "application/vnd.apple.mpegurl");
        assert_eq!(local_mime_type(Path::new("subs.vtt")), "text/vtt; charset=utf-8");
    }

    #[test]
    fn local_hls_path_validation_blocks_traversal_and_unknown_exts() {
        assert_eq!(
            parse_local_hls_parts("/local-hls/hls-0123456789abcdef/playlist.m3u8"),
            Some(("hls-0123456789abcdef", "playlist.m3u8"))
        );
        assert_eq!(
            parse_local_hls_parts("/local-hls/hls-deadbeef/seg_00001.m4s?x=1"),
            Some(("hls-deadbeef", "seg_00001.m4s"))
        );
        assert_eq!(parse_local_hls_parts("/local-hls/../secret/playlist.m3u8"), None);
        assert_eq!(parse_local_hls_parts("/local-hls/other-dir/playlist.m3u8"), None);
        assert_eq!(parse_local_hls_parts("/local-hls/hls-abc/../../etc.m3u8"), None);
        assert_eq!(parse_local_hls_parts("/local-hls/hls-abc/secret.json"), None);
    }
}
