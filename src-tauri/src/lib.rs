use serde::Serialize;
mod alive;
mod diagnostics;
mod downloads;
mod gateway;
mod keep_awake;
mod library_db;
mod pace;
mod remote_media;
mod snap;
mod shield;
mod stream;
mod torrent;
mod trickplay;
mod processes;
mod library_scan;
mod local_media;
mod local_subtitles;
mod fullscreen;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{Emitter, Manager};

use processes::*;
use library_scan::*;
use local_media::*;
#[cfg(test)]
use local_subtitles::*;
use fullscreen::*;

static LIBRARY_ROOTS: OnceLock<Mutex<Vec<PathBuf>>> = OnceLock::new();
static DOWNLOADS_ROOT: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new();

/// Lexical form for comparing Windows paths: no verbatim prefix, backslashes, lower case, no
/// trailing separator. Touches nothing on disk (so an untrusted UNC path is never contacted).
fn path_compare_key(p: &str) -> String {
    let s = p.strip_prefix(r"\\?\").unwrap_or(p).replace('/', "\\").to_lowercase();
    s.trim_end_matches('\\').to_string()
}

/// `path` names the registered downloads folder (or a folder inside it): returns that folder.
fn downloads_root_for(path: &str, root: Option<&Path>) -> Result<PathBuf, String> {
    if path.is_empty() || path.contains('\0') || !Path::new(path).is_absolute() {
        return Err("Not a usable folder path".into());
    }
    let root = root.ok_or("The downloads folder isn't set up yet")?;
    let (want, have) = (path_compare_key(path), path_compare_key(&root.to_string_lossy()));
    if want != have && !want.starts_with(&format!("{have}\\")) {
        return Err("Free space is only checked for the downloads folder".into());
    }
    Ok(root.to_path_buf())
}

fn free_bytes_at(dir: &Path) -> Result<u64, String> {
    #[cfg(windows)]
    {
        use windows::core::HSTRING;
        use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
        let mut free: u64 = 0;
        unsafe { GetDiskFreeSpaceExW(&HSTRING::from(dir.as_os_str()), Some(&mut free), None, None) }
            .map_err(|e| e.to_string())?;
        Ok(free)
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        Err("Free space is only checked on Windows".into())
    }
}

#[tauri::command]
async fn disk_free_bytes(path: String) -> Result<u64, String> {
    let root = DOWNLOADS_ROOT
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let dir = downloads_root_for(&path, root.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || free_bytes_at(&dir))
        .await
        .map_err(|e| e.to_string())?
}

impl Drop for ActivePidGuard {
    fn drop(&mut self) {
        active_media().remove(&self.0);
    }
}

pub(crate) fn strip_verbatim_prefix(p: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let s = p.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    p
}

/// The downloads folder in use, once one was opened.
pub(crate) fn downloads_root() -> Option<PathBuf> {
    DOWNLOADS_ROOT.get()?.lock().ok()?.clone()
}

pub(crate) fn register_downloads_root(app: &tauri::AppHandle, dir: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Could not create downloads folder: {e}"))?;
    let canonical = std::fs::canonicalize(dir).map_err(|e| e.to_string())?;
    app.asset_protocol_scope()
        .allow_directory(&canonical, true)
        .map_err(|e| e.to_string())?;
    let clean = strip_verbatim_prefix(canonical);
    let _ = app.asset_protocol_scope().allow_directory(&clean, true);
    *DOWNLOADS_ROOT
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map_err(|e| e.to_string())? = Some(clean.clone());
    Ok(clean)
}

fn ensure_in_allowed_roots(path: &Path, allowed_roots: &[PathBuf]) -> Result<PathBuf, String> {
    let canonical = strip_verbatim_prefix(std::fs::canonicalize(path).map_err(|e| e.to_string())?);
    if !canonical.is_file()
        || !allowed_roots
            .iter()
            .any(|root| canonical.starts_with(strip_verbatim_prefix(root.clone())))
    {
        return Err("The requested file is not inside a selected library folder".into());
    }
    Ok(canonical)
}

fn all_allowed_roots() -> Result<Vec<PathBuf>, String> {
    let mut allowed_roots = LIBRARY_ROOTS
        .get_or_init(|| Mutex::new(Vec::new()))
        .lock()
        .map_err(|e| e.to_string())?
        .clone();
    if let Some(dl_root) = DOWNLOADS_ROOT
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map_err(|e| e.to_string())?
        .clone()
    {
        if !allowed_roots.contains(&dl_root) {
            allowed_roots.push(dl_root);
        }
    }
    if let Some(cache_root) = LOCAL_MEDIA_CACHE_ROOT.get() {
        let cache_pb = cache_root.as_ref().clone();
        if !allowed_roots.contains(&cache_pb) {
            allowed_roots.push(cache_pb);
        }
    }
    Ok(allowed_roots)
}

pub(crate) fn ensure_in_library_roots(path: &Path) -> Result<PathBuf, String> {
    let allowed_roots = all_allowed_roots()?;
    ensure_in_allowed_roots(path, &allowed_roots)
}

const OSHASH_CHUNK_BYTES: usize = 64 * 1024;

/// Compute the standard OpenSubtitles 64-bit file hash:
/// `file_size + sum_u64_le(first 64 KiB) + sum_u64_le(last 64 KiB)` (wrapping 64-bit arithmetic),
/// formatted as 16 lowercase hex characters.
fn compute_oshash_from_path(canonical: &Path) -> Result<String, String> {
    use std::io::{Read, Seek, SeekFrom};

    let mut file = std::fs::File::open(canonical).map_err(|e| e.to_string())?;
    let file_size = file.metadata().map_err(|e| e.to_string())?.len();
    if file_size < OSHASH_CHUNK_BYTES as u64 {
        return Err("File is smaller than 64 KiB; cannot compute OpenSubtitles hash".into());
    }

    let sum_chunk = |buf: &[u8]| -> u64 {
        buf.as_chunks::<8>().0.iter().fold(0u64, |acc, chunk| {
            acc.wrapping_add(u64::from_le_bytes([
                chunk[0], chunk[1], chunk[2], chunk[3], chunk[4], chunk[5], chunk[6], chunk[7],
            ]))
        })
    };

    let mut buf = vec![0u8; OSHASH_CHUNK_BYTES];
    file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    let head_sum = sum_chunk(&buf);

    file.seek(SeekFrom::Start(file_size - OSHASH_CHUNK_BYTES as u64))
        .map_err(|e| e.to_string())?;
    file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    let tail_sum = sum_chunk(&buf);

    let hash = file_size.wrapping_add(head_sum).wrapping_add(tail_sum);
    Ok(format!("{hash:016x}"))
}

#[cfg(test)]
fn compute_oshash_in_roots(path: &Path, allowed_roots: &[PathBuf]) -> Result<String, String> {
    let canonical = ensure_in_allowed_roots(path, allowed_roots)?;
    compute_oshash_from_path(&canonical)
}

#[derive(serde::Serialize)]
struct OsHashResult {
    hash: String,
    /// OpenSubtitles matches on hash *and* size; the size is free here (the hash is built from it).
    size: u64,
}

#[tauri::command]
async fn compute_oshash(path: String) -> Result<OsHashResult, String> {
    let path = PathBuf::from(&path);
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = ensure_in_library_roots(&path)?;
        let hash = compute_oshash_from_path(&canonical)?;
        let size = std::fs::metadata(&canonical).map_err(|e| e.to_string())?.len();
        Ok(OsHashResult { hash, size })
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn dir_size_bytes(dir: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(dir) else { return 0 };
    entries
        .flatten()
        .filter_map(|e| e.metadata().ok())
        .filter(|m| m.is_file())
        .map(|m| m.len())
        .fold(0u64, u64::saturating_add)
}

#[cfg(debug_assertions)]
fn urlencoding_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Test-harness environment switches (`ABX_SNIFF_TEST`, `ABX_JS_TEST`, ...) only exist in debug
/// builds: in a release build they are always unset, so nothing on the machine can drive the app.
pub(crate) fn debug_env_var(name: &str) -> Option<std::ffi::OsString> {
    if cfg!(debug_assertions) {
        std::env::var_os(name)
    } else {
        None
    }
}

// Its callers are debug-only test hooks, so release builds never use it.
#[cfg_attr(not(debug_assertions), allow(dead_code))]
pub(crate) fn debug_env_string(name: &str) -> Result<String, std::env::VarError> {
    if cfg!(debug_assertions) {
        std::env::var(name)
    } else {
        Err(std::env::VarError::NotPresent)
    }
}

fn cleanup_before_exit(app: &tauri::AppHandle) {
    downloads::pause_all_on_exit();
    shield::close_all_sniff_windows(app);
    // Only processes AbixCine started, rather than `taskkill /F /IM`.
    for process in active_media().values() {
        terminate_child(process);
    }
}

#[tauri::command]
fn prepare_for_update_exit(app: tauri::AppHandle) {
    // The updater ends the process itself once the installer starts, past Tauri's exit events.
    diagnostics::log("exiting for update");
    alive::leaving("update");
    cleanup_before_exit(&app);
}

/// The portable zip carries `portable.txt` beside the program (see release.yml). The installer would
/// put a second copy elsewhere and leave this one old, so such a copy is sent to the new zip instead.
#[tauri::command]
fn is_portable() -> bool {
    std::env::current_exe().is_ok_and(|exe| exe.with_file_name("portable.txt").is_file())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut context = tauri::generate_context!();
    // Before anything else: panic hook, startup.log, safe-graphics decision (see diagnostics.rs).
    let startup = diagnostics::init(&context.config().identifier);
    #[cfg(windows)]
    diagnostics::require_webview();
    // One argument string for every webview (WebView2 shares a browser per data folder); in safe
    // graphics mode it also turns GPU compositing off.
    for w in context.config_mut().app.windows.iter_mut() {
        w.additional_browser_args = Some(diagnostics::browser_args().to_string());
    }
    if startup.safe_mode {
        diagnostics::log(format!("webview args: {}", diagnostics::browser_args()));
    }
    let mut builder = tauri::Builder::default();
    // A second launch (e.g. from the Start menu while it's open) focuses the existing window.
    // The debug sniff harness runs alongside an installed copy, so it skips this.
    if debug_env_var("ABX_SNIFF_TEST").is_none() && debug_env_var("ABX_JS_TEST").is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            diagnostics::second_launch();
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            } else {
                diagnostics::log("second launch found no main window: exiting");
                app.exit(0);
            }
        }));
    }
    let result = builder
        .on_window_event(|window, event| {
            if window.label() == "main"
                && matches!(
                    event,
                    tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
                )
            {
                // Every way the app ends is written to startup.log, so a quiet exit in a user's
                // session can be told apart from a crash.
                diagnostics::log(match event {
                    tauri::WindowEvent::Destroyed => "main window destroyed: exiting",
                    _ => "main window close requested",
                });
                let app = window.app_handle().clone();
                cleanup_before_exit(&app);
                if matches!(event, tauri::WindowEvent::Destroyed) {
                    alive::leaving("closing");
                    app.exit(0);
                }
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Direct streams play through this scheme (see stream.rs).
        .register_asynchronous_uri_scheme_protocol("abxs", |ctx, req, responder| {
            // Only the app's own window may use the proxy. Hidden `sniff-*` windows run untrusted
            // embed pages, which must not be able to fetch through it.
            if ctx.webview_label() != "main" {
                responder.respond(
                    tauri::http::Response::builder()
                        .status(tauri::http::StatusCode::FORBIDDEN)
                        .body(Vec::new())
                        .unwrap(),
                );
                return;
            }
            tauri::async_runtime::spawn(async move { responder.respond(stream::handle(req).await) });
        })
        .setup(|app| {
            diagnostics::log("setup");
            diagnostics::running();
            // Zero-copy loopback transport for proxied streams (gateway.rs); abxs: stays as fallback.
            gateway::start();
            torrent::clear_leftovers(app.handle());
            if let Ok(cache) = app.path().app_cache_dir() {
                let previews = cache.join("trickplay");
                std::thread::spawn(move || trickplay::init(previews));
                let dir = cache.join("local-media");
                register_local_media_cache_root(&dir);
                std::thread::spawn(move || {
                    sweep_partials(&dir);
                    prune_local_media_cache(&dir, LOCAL_MEDIA_CACHE_CAP_BYTES, &protected_cache_paths(Vec::new()));
                });
            }
            // Ad, tracker and pop-up shield on the main window, covering every embedded frame.
            if let Some(w) = app.get_webview_window("main") {
                let w_fs = w.clone();
                let _ = w.with_webview(move |pw| {
                    shield::install(&pw, true, None);
                    shield::install_fullscreen_sync(&pw, w_fs);
                    alive::watch_webview(&pw);
                });
            }
            // Debug harness: ABX_JS_TEST="<js expression returning a promise of a string>" runs in the
            // main window once the app has loaded; the result is written to the URL hash and printed.
            #[cfg(debug_assertions)]
            if let Ok(js) = debug_env_string("ABX_JS_TEST") {
                let h = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(6)).await;
                    if let Some(w) = h.get_webview_window("main") {
                        let wrapped = format!("Promise.resolve().then(async () => {{ return String(await ({js})); }}).catch(e => 'ERR ' + (e && e.stack || e)).then(r => history.replaceState(null, '', '#RESULT=' + encodeURIComponent(r)))");
                        // Re-run until the page is up and the hooks exist (dev server may still be compiling).
                        let wrapped = format!("if (window.__abx && !window.__abxRan) {{ window.__abxRan = 1; {wrapped}; }}");
                        for i in 0..120 {
                            if i % 3 == 0 {
                                let _ = w.eval(&wrapped);
                            }
                            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                            if debug_env_var("ABX_JS_VERBOSE").is_some() {
                                println!("JSURL {:?}", w.url().map(|u| u.to_string()));
                            }
                            if let Some(f) = w.url().ok().and_then(|u| u.fragment().map(|f| f.to_string())) {
                                if let Some(r) = f.strip_prefix("RESULT=") {
                                    println!("JSRESULT {}", urlencoding_decode(r));
                                    break;
                                }
                            }
                        }
                    }
                    h.exit(0);
                });
            }
            // Debug harness: ABX_SNIFF_TEST="url|url" sniffs each URL, prints the result, exits.
            #[cfg(debug_assertions)]
            if let Ok(list) = debug_env_string("ABX_SNIFF_TEST") {
                let h = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    // ABX_SNIFF_PARALLEL: run them all at once, like the app's race does.
                    if std::env::var_os("ABX_SNIFF_PARALLEL").is_some() {
                        let t = std::time::Instant::now();
                        let jobs: Vec<_> = list
                            .split('|')
                            .map(|u| {
                                let (h, u) = (h.clone(), u.to_string());
                                tauri::async_runtime::spawn(async move {
                                    let r = shield::sniff_media(h, u.clone(), Some(12_000), None).await.ok().flatten();
                                    (u, r.is_some())
                                })
                            })
                            .collect();
                        for j in jobs {
                            if let Ok((u, ok)) = j.await {
                                println!("SNIFF {u} found={ok} at {}ms", t.elapsed().as_millis());
                            }
                        }
                        h.exit(0);
                        return;
                    }
                    for u in list.split('|') {
                        let t = std::time::Instant::now();
                        let r = shield::sniff_media(h.clone(), u.to_string(), Some(16_000), None).await;
                        let found = r.ok().flatten();
                        println!("SNIFF {} {}ms {:?}", u, t.elapsed().as_millis(), found.as_ref().map(|s| (s.kind, &s.url[..s.url.len().min(80)])));
                        // Push the stream through the real proxy: playlist, then one nested hop, then bytes.
                        if let Some(s) = found {
                            let mut next = stream::proxy_path(&s.url, &s.headers);
                            for hop in 0..3 {
                                let req = tauri::http::Request::builder().uri(format!("http://abxs.localhost{next}")).body(Vec::new()).unwrap();
                                let res = stream::handle(req).await;
                                let body = res.body();
                                let text = String::from_utf8_lossy(&body[..body.len().min(4000)]).to_string();
                                println!("  hop{hop} status={} bytes={} head={:?}", res.status(), body.len(), text.chars().take(40).collect::<String>());
                                if std::env::var_os("ABX_DUMP").is_some() && text.starts_with("#EXTM3U") {
                                    for l in text.lines().take(14) { println!("    | {}", &l[..l.len().min(150)]); }
                                }
                                let full = String::from_utf8_lossy(body).to_string();
                                match full.lines().find(|l| l.starts_with("http://abxs.localhost/p?")) {
                                    Some(l) => next = l.trim_start_matches("http://abxs.localhost").to_string(),
                                    None => break,
                                }
                            }
                        }
                    }
                    // The webview itself must be able to read the proxy scheme (that's what hls.js does).
                    if let (Some(w), Ok(u)) = (h.get_webview_window("main"), debug_env_string("ABX_WEBVIEW_TEST")) {
                        if let Ok(Some(s)) = shield::sniff_media(h.clone(), u, Some(16_000), None).await {
                            let p = stream::proxy_path(&s.url, &s.headers);
                            let js = format!("fetch('http://abxs.localhost{p}').then(r=>r.text().then(t=>history.replaceState(null,'','#WV-'+r.status+'-'+t.length+'-'+encodeURIComponent(t.slice(0,7))))).catch(e=>history.replaceState(null,'','#WVERR-'+encodeURIComponent(String(e))))");
                            let _ = w.eval(&js);
                            tokio::time::sleep(std::time::Duration::from_secs(6)).await;
                            println!("SNIFF webview {:?}", w.url().map(|u| u.fragment().map(|f| f.to_string())));
                        }
                    }
                    println!("SNIFF blocked={}", shield::shield_stats());
                    h.exit(0);
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            library_scan::scan_library,
            local_media::prepare_local_media,
            local_media::cancel_local_prepare,
            remote_media::probe_remote_media,
            remote_media::start_remote_media,
            remote_media::remote_media_covers,
            remote_media::stop_remote_media,
            local_media::prewarm_local_media,
            local_media::cancel_local_prewarm,
            disk_free_bytes,
            local_media::media_cache_usage,
            local_media::clear_media_cache,
            local_media::probe_local_audio,
            local_media::probe_local_chapters,
            trickplay::trickplay_start,
            trickplay::trickplay_sheet,
            trickplay::trickplay_stop,
            local_subtitles::probe_local_subtitles,
            local_subtitles::local_media_status,
            local_subtitles::extract_local_subtitle,
            local_subtitles::save_sidecar_subtitle,
            compute_oshash,
            stream::http_fetch,
            stream::http_fetch_bytes,
            shield::sniff_media,
            shield::cancel_sniff,
            shield::shield_stats,
            shield::open_external,
            torrent::torrent_is_supported,
            torrent::torrent_start_stream,
            torrent::torrent_status,
            torrent::torrent_stop,
            downloads::download_default_dir,
            downloads::download_init_root,
            downloads::download_migrate_root,
            downloads::download_start,
            pace::download_pace,
            library_db::library_copy_put,
            library_db::library_copy_load,
            snap::place_max_button,
            downloads::download_pause,
            downloads::download_set_format,
            downloads::download_pause_all,
            downloads::download_resume,
            downloads::download_resume_all,
            downloads::download_resume_interrupted,
            downloads::download_switch_source,
            downloads::download_cancel,
            downloads::download_cancel_all,
            downloads::download_resolve_quality,
            downloads::download_remove,
            downloads::download_clear_failed,
            downloads::download_list,
            downloads::download_open_folder,
            downloads::download_organize_vault,
            downloads::download_set_identity,
            downloads::download_fill_art,
            prepare_for_update_exit,
            is_portable,
            fullscreen::get_window_fullscreen,
            fullscreen::set_window_fullscreen,
            diagnostics::app_ready,
            alive::playback_stopped,
            gateway::stream_gateway,
            diagnostics::reset_safe_mode,
            diagnostics::enable_safe_mode,
            diagnostics::reveal_log,
            diagnostics::log_frontend_error
        ])
        .build(context)
        .map(|app| {
            app.run(|_app, event| match event {
                tauri::RunEvent::ExitRequested { code, .. } => diagnostics::log(format!("exit requested (code {code:?})")),
                // Also when Windows ends the session (sign-out, restart): then it comes alone.
                tauri::RunEvent::Exit => {
                    diagnostics::log("exit");
                    alive::finish();
                }
                _ => {}
            })
        });
    if let Err(e) = result {
        diagnostics::fatal(
            "AbixCine couldn't start",
            &format!(
                "The app window could not be created ({e}).\n\nIf this keeps happening, start AbixCine with \
                 --safe-mode, or update your graphics driver and the Microsoft Edge WebView2 Runtime."
            ),
        );
    }
}

/// Windows only starts a program that uses Tauri's dialogs when it asks for version 6 of the common
/// controls. The app does so in its manifest (build.rs); test programs get none, so they ask here.
#[cfg(all(test, windows, target_env = "msvc"))]
#[used]
#[link_section = ".drectve"]
static COMMON_CONTROLS_FOR_TESTS: [u8; 168] = *b" /MANIFESTDEPENDENCY:\"type='win32' name='Microsoft.Windows.Common-Controls' version='6.0.0.0' processorArchitecture='*' publicKeyToken='6595b64144ccf1df' language='*'\" ";
