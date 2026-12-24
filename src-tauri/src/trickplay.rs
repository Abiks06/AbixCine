//! Seek-bar previews for files on this PC, made ahead of time.
//!
//! While a local file plays, FFmpeg walks it once at idle priority, decoding key frames only, and
//! writes one small picture per 10 seconds of film, 100 to a sheet. Moving along the seek bar then
//! reads a finished picture instead of seeking a second hidden player through the file. The hidden
//! player (src/lib/trickplay.ts) still covers the stretch that isn't done yet.
//!
//! One job at a time. It writes into its own working folder and that folder is renamed once every
//! sheet is there, so a stopped job can't leave a half-finished set behind under the real name.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

const INTERVAL_SEC: u32 = 10;
const COLS: u32 = 10;
const ROWS: u32 = 10;
const CELL_W: u32 = 192;
const CELL_H: u32 = 108;
/// About 1 MB for a two-hour film, so this holds a few hundred of them.
const CACHE_CAP_BYTES: u64 = 300 * 1024 * 1024;

static ROOT: OnceLock<PathBuf> = OnceLock::new();
static JOB: Mutex<Option<Job>> = Mutex::new(None);
static JOB_SEQ: AtomicU64 = AtomicU64::new(0);

struct Job {
    id: u64,
    key: String,
    /// Where its sheets are being written.
    work: PathBuf,
    pid: u32,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SheetLayout {
    interval_sec: u32,
    cols: u32,
    rows: u32,
    width: u32,
    height: u32,
    job_id: Option<u64>,
}

const LAYOUT: SheetLayout =
    SheetLayout { interval_sec: INTERVAL_SEC, cols: COLS, rows: ROWS, width: CELL_W, height: CELL_H, job_id: None };

fn layout_with(job_id: Option<u64>) -> SheetLayout {
    SheetLayout { job_id, ..LAYOUT }
}

fn job_slot() -> std::sync::MutexGuard<'static, Option<Job>> {
    JOB.lock().unwrap_or_else(|e| e.into_inner())
}

/// Set the cache folder, drop what an earlier run left unfinished and keep the total in bounds.
pub fn init(dir: PathBuf) {
    let _ = std::fs::create_dir_all(&dir);
    sweep(&dir, CACHE_CAP_BYTES, true);
    let _ = ROOT.set(dir);
}

fn touch_dir(dir: &Path) {
    let now = std::time::SystemTime::now();
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        if let Ok(f) = std::fs::OpenOptions::new().write(true).custom_flags(0x0200_0000).open(dir) {
            let _ = f.set_modified(now);
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(f) = std::fs::File::open(dir) {
            let _ = f.set_modified(now);
        }
    }
}

fn sweep(dir: &Path, cap: u64, drop_work: bool) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let mut kept = Vec::new();
    for e in entries.flatten() {
        let path = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        if drop_work && name.starts_with("work-") {
            let _ = std::fs::remove_dir_all(&path);
        } else if name.starts_with("trick-") && path.is_dir() {
            let at = e.metadata().and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
            kept.push((at, crate::dir_size_bytes(&path), path));
        }
    }
    let mut total: u64 = kept.iter().map(|k| k.1).sum();
    kept.sort_by_key(|k| k.0);
    for (_, size, path) in kept {
        if total <= cap {
            break;
        }
        if std::fs::remove_dir_all(&path).is_ok() {
            total -= size;
        }
    }
}

/// Space the finished sets take up.
pub fn used_bytes() -> u64 {
    finished_sets().iter().map(|p| crate::dir_size_bytes(p)).sum()
}

/// Delete every finished set. One being made right now is left alone.
pub fn clear() {
    let slot = job_slot();
    for p in finished_sets() {
        let _ = std::fs::remove_dir_all(p);
    }
    drop(slot);
}

fn finished_sets() -> Vec<PathBuf> {
    let Some(entries) = ROOT.get().and_then(|r| std::fs::read_dir(r).ok()) else { return Vec::new() };
    entries
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("trick-"))
        .map(|e| e.path())
        .collect()
}

/// Same file, same name: a replaced file (other size or date) gets a new set.
fn cache_key(canonical: &Path, len: u64, modified: u128) -> String {
    let hash = crate::stable_hash(&[
        canonical.to_string_lossy().as_bytes(),
        &len.to_le_bytes(),
        &modified.to_le_bytes(),
        b"abixcine-trickplay-v1",
    ]);
    format!("trick-{hash:016x}")
}

fn key_for(path: &str) -> Result<(PathBuf, String), String> {
    let canonical = crate::ensure_in_library_roots(Path::new(path))?;
    let (len, modified) = crate::local_file_stamp(&canonical)?;
    let key = cache_key(&canonical, len, modified);
    Ok((canonical, key))
}

fn sheet_command(ffmpeg: &Path, work: &Path, input: &Path) -> std::process::Command {
    use std::process::Stdio;
    let filter = format!(
        "fps=1/{INTERVAL_SEC},scale={CELL_W}:{CELL_H}:force_original_aspect_ratio=decrease:flags=bilinear,\
         pad={CELL_W}:{CELL_H}:(ow-iw)/2:(oh-ih)/2,format=yuvj420p,tile={COLS}x{ROWS}"
    );
    let mut cmd = crate::background_command(ffmpeg);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW | IDLE_PRIORITY_CLASS: it only ever uses time nobody else wants.
        cmd.creation_flags(0x0800_0000 | 0x0000_0040);
    }
    cmd.current_dir(work)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-threads", "2", "-skip_frame", "nokey", "-i"])
        .arg(input)
        .args(["-map", "0:V:0", "-an", "-sn", "-dn", "-vf", &filter])
        .args(["-fps_mode", "passthrough", "-q:v", "5", "-start_number", "0", "-atomic_writing", "1", "-f", "image2", "sheet_%03d.jpg"]);
    cmd
}

/// Make the sheets for `path` unless they exist or are being made. Returns how they are laid out.
#[tauri::command]
pub async fn trickplay_start(app: tauri::AppHandle, path: String) -> Result<SheetLayout, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = ROOT.get().ok_or("preview cache not ready")?;
        let (canonical, key) = key_for(&path)?;
        if canonical.extension().is_some_and(|e| e.eq_ignore_ascii_case("m3u8")) {
            return Err("playlists have no previews".to_string());
        }
        let done = root.join(&key);
        if done.is_dir() {
            touch_dir(&done);
            return Ok(layout_with(None));
        }
        let ffmpeg = crate::ffmpeg_tool(&app, "ffmpeg")?;
        let mut slot = job_slot();
        if let Some(active) = slot.as_ref().filter(|j| j.key == key) {
            return Ok(layout_with(Some(active.id)));
        }
        if let Some(old) = slot.take() {
            crate::terminate_pid(old.pid);
        }
        let id = JOB_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
        let work = root.join(format!("work-{id}-{key}"));
        let _ = std::fs::remove_dir_all(&work);
        std::fs::create_dir_all(&work).map_err(|e| e.to_string())?;
        let mut child = sheet_command(&ffmpeg, &work, &canonical).spawn().map_err(|e| e.to_string())?;
        let pid = child.id();
        // Registered so closing the app stops it too.
        let guard = crate::ActivePidGuard::new(&child);
        *slot = Some(Job { id, key, work: work.clone(), pid });
        drop(slot);
        let root_bg = root.clone();
        std::thread::spawn(move || {
            let ok = child.wait().is_ok_and(|s| s.success());
            drop(guard);
            let renamed = {
                let mut slot = job_slot();
                let ours = slot.as_ref().is_some_and(|j| j.id == id);
                if ours {
                    *slot = None;
                }
                // Renamed while the slot is held, so a reader finds the sheets in one place or the other.
                let complete = ok && ours && work.join("sheet_000.jpg").is_file();
                if complete && std::fs::rename(&work, &done).is_ok() {
                    true
                } else {
                    let _ = std::fs::remove_dir_all(&work);
                    false
                }
            };
            if renamed {
                sweep(&root_bg, CACHE_CAP_BYTES, false);
            }
        });
        Ok(layout_with(Some(id)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// One sheet as JPEG bytes. An error means "not there (yet)".
#[tauri::command]
pub async fn trickplay_sheet(path: String, index: u32) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = ROOT.get().ok_or("preview cache not ready")?;
        let (_, key) = key_for(&path)?;
        let name = format!("sheet_{index:03}.jpg");
        let dir = {
            let slot = job_slot();
            match slot.as_ref() {
                Some(j) if j.key == key => j.work.clone(),
                _ => root.join(&key),
            }
        };
        let bytes = std::fs::read(dir.join(name)).map_err(|_| "not ready".to_string())?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn take_matching_job(slot: &mut Option<Job>, key: Option<&str>, job_id: Option<u64>) -> Option<Job> {
    let matches = match (slot.as_ref(), job_id, key) {
        (None, _, _) => false,
        (Some(j), Some(id), _) => j.id == id,
        (Some(j), None, Some(k)) => j.key == k,
        (Some(_), None, None) => true,
    };
    if matches { slot.take() } else { None }
}

/// Playback of the file ended: an unfinished job stops (only if it still matches `job_id` or `path`).
#[tauri::command]
pub fn trickplay_stop(path: Option<String>, job_id: Option<u64>) {
    let key = path.as_deref().and_then(|p| key_for(p).ok().map(|(_, k)| k));
    if path.is_some() && job_id.is_none() && key.is_none() {
        return;
    }
    if let Some(job) = take_matching_job(&mut job_slot(), key.as_deref(), job_id) {
        crate::terminate_pid(job.pid);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_follows_the_file_not_just_its_name() {
        let p = Path::new(r"C:\films\a.mkv");
        assert_eq!(cache_key(p, 10, 5), cache_key(p, 10, 5));
        assert_ne!(cache_key(p, 10, 5), cache_key(p, 11, 5));
        assert_ne!(cache_key(p, 10, 5), cache_key(p, 10, 6));
    }

    #[test]
    fn sweep_drops_unfinished_work_and_the_oldest_sets() {
        let dir = std::env::temp_dir().join(format!("abx-trick-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        for (i, name) in ["work-1-trick-x", "trick-old", "trick-new"].iter().enumerate() {
            let d = dir.join(name);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("sheet_000.jpg"), vec![0u8; 100]).unwrap();
            let at = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000 * (i as u64 + 1));
            // Windows needs a writable handle (with backup semantics) to date a folder.
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                let f = std::fs::OpenOptions::new().write(true).custom_flags(0x0200_0000).open(&d).unwrap();
                f.set_modified(at).unwrap();
            }
            #[cfg(not(windows))]
            std::fs::File::open(&d).unwrap().set_modified(at).unwrap();
        }
        sweep(&dir, 150, true);
        assert!(!dir.join("work-1-trick-x").exists());
        assert!(!dir.join("trick-old").exists());
        assert!(dir.join("trick-new").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stop_ignores_mismatched_job_id() {
        let mut slot = Some(Job { id: 7, key: "trick-b".into(), work: PathBuf::from("work-7"), pid: 99999 });
        assert!(take_matching_job(&mut slot, Some("trick-a"), Some(6)).is_none());
        assert!(slot.is_some());
        assert!(take_matching_job(&mut slot, Some("trick-b"), Some(7)).is_some());
        assert!(slot.is_none());
    }
}
