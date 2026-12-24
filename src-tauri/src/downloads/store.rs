//! The saved lists (`queue.json`, `index.json`): written so that a crash or a power cut never loses them.

use super::*;

/// One write to the queue or index at a time: they share a temporary file and a backup.
/// Holds which copy of each was saved last (see `next_store_order`).
pub(super) static STORE_SAVED: Mutex<std::collections::BTreeMap<PathBuf, u64>> = Mutex::new(std::collections::BTreeMap::new());

#[derive(Serialize, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub(super) struct QueueStore {
    pub(super) jobs: Vec<DownloadJob>,
}

#[derive(Serialize, Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub(super) struct IndexStore {
    pub(super) items: Vec<DownloadedEntry>,
}

pub(super) fn meta_dir(root: &Path) -> PathBuf {
    root.join(".abixcine")
}

pub(super) fn art_dir(root: &Path) -> PathBuf {
    meta_dir(root).join("art")
}

pub(super) fn queue_path(root: &Path) -> PathBuf {
    meta_dir(root).join("queue.json")
}

pub(super) fn index_path(root: &Path) -> PathBuf {
    meta_dir(root).join("index.json")
}

/// Writes `bytes` beside `path` and flushes it to disk, so the rename that follows can never leave a
/// file whose contents were still in memory when the power went.
pub(super) fn write_beside(path: &Path, bytes: &[u8]) -> Result<PathBuf, String> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    let written = std::fs::File::create(&tmp).and_then(|mut f| {
        f.write_all(bytes)?;
        f.sync_all()
    });
    if let Err(e) = written {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    Ok(tmp)
}

pub(super) fn write_json_atomic<T: Serialize>(path: &Path, val: &T) -> Result<(), String> {
    let bytes = serde_json::to_vec(val).map_err(|e| e.to_string())?;
    let tmp = write_beside(path, &bytes)?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

/// `index.json` -> `index.bak.json`
pub(super) fn store_backup_path(path: &Path) -> PathBuf {
    path.with_extension("bak.json")
}

/// Numbers the copies of the lists in the order they were taken. Take the number under the same lock
/// as the copy.
pub(super) fn next_store_order() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::SeqCst)
}

/// Saves the queue or the index as it is now.
#[cfg(test)]
pub(super) fn save_store<T: Serialize>(path: &Path, val: &T) -> Result<(), String> {
    save_store_copy(path, val, next_store_order())
}

/// Saves a copy of the queue or the index that was taken earlier (`order`, from
/// [`next_store_order`]), keeping the version it replaces as the backup. Does nothing if a newer
/// copy was saved meanwhile, or if the file already holds the same: most changes touch only one of
/// the two lists, and every write waits for the disk.
pub(super) fn save_store_copy<T: Serialize>(path: &Path, val: &T, order: u64) -> Result<(), String> {
    let bytes = serde_json::to_vec(val).map_err(|e| e.to_string())?;
    let mut saved = STORE_SAVED.lock().unwrap_or_else(|e| e.into_inner());
    if saved.get(path).is_some_and(|&newest| newest > order) {
        return Ok(());
    }
    if std::fs::read(path).is_ok_and(|current| current == bytes) {
        saved.insert(path.to_path_buf(), order);
        return Ok(());
    }
    let tmp = write_beside(path, &bytes)?;
    let backup = store_backup_path(path);
    // If the app stops between the two renames, loading finds the backup.
    let rotated = std::fs::rename(path, &backup).is_ok();
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        if rotated {
            let _ = std::fs::rename(&backup, path);
        }
        e.to_string()
    })?;
    saved.insert(path.to_path_buf(), order);
    Ok(())
}

/// Deletes a list whose folder was moved away. A copy taken before this and still waiting to be saved
/// is older, so it can't bring the list back.
pub(super) fn remove_store(path: &Path) {
    let mut saved = STORE_SAVED.lock().unwrap_or_else(|e| e.into_inner());
    saved.insert(path.to_path_buf(), next_store_order());
    let _ = std::fs::remove_file(store_backup_path(path));
    let _ = std::fs::remove_file(path);
}

#[derive(Debug)]
pub(super) enum StoreRead<T> {
    Ok(T),
    Missing,
    /// Read fine, but it isn't what we wrote.
    Damaged(String),
    /// There, but Windows won't let us read it (in use, no access, disk error). It may be fine.
    Unreadable(String),
}

pub(super) fn read_store<T: serde::de::DeserializeOwned>(path: &Path) -> StoreRead<T> {
    let mut last = String::new();
    // A virus scanner or sync client can hold a file for a moment.
    for attempt in 0..4 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(100));
        }
        match std::fs::read(path) {
            Ok(bytes) => {
                return match serde_json::from_slice(&bytes) {
                    Ok(v) => StoreRead::Ok(v),
                    Err(e) => StoreRead::Damaged(e.to_string()),
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return StoreRead::Missing,
            Err(e) => last = e.to_string(),
        }
    }
    StoreRead::Unreadable(last)
}

/// Moves a file we can't use out of the way, to `index.damaged-<time>.json`, so nothing overwrites it.
pub(super) fn set_store_aside(path: &Path) -> Result<(), String> {
    let mut aside = path.with_extension(format!("damaged-{}.json", now_ms()));
    let mut n = 1;
    while aside.exists() {
        aside = path.with_extension(format!("damaged-{}-{n}.json", now_ms()));
        n += 1;
    }
    std::fs::rename(path, &aside).map_err(|e| e.to_string())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum StoreOrigin {
    /// The file itself, or a first run with nothing saved yet.
    Current,
    Backup,
    /// Damaged with no usable backup: starting empty, with the damaged file kept.
    Lost,
}

/// Loads the queue or the index. An `Err` means there is a file we couldn't read or move aside:
/// nothing was changed, and the caller must not save over it.
pub(super) fn load_store<T: serde::de::DeserializeOwned + Default>(path: &Path) -> Result<(T, StoreOrigin), String> {
    let busy = |p: &Path, why: &str| {
        format!("The download list can't be read right now ({}: {why}). Nothing was changed.", p.display())
    };
    let backup_path = store_backup_path(path);
    let main = match read_store::<T>(path) {
        StoreRead::Ok(v) => return Ok((v, StoreOrigin::Current)),
        other => other,
    };
    let backup = read_store::<T>(&backup_path);
    match &main {
        StoreRead::Damaged(why) => crate::diagnostics::log(format!("damaged download list {}: {why}", path.display())),
        StoreRead::Unreadable(why) => {
            crate::diagnostics::log(format!("unreadable download list {}: {why}", path.display()))
        }
        _ => {}
    }
    match (main, backup) {
        (StoreRead::Missing, StoreRead::Missing) => Ok((T::default(), StoreOrigin::Current)),
        (StoreRead::Missing, StoreRead::Ok(v)) => Ok((v, StoreOrigin::Backup)),
        (_, StoreRead::Ok(v)) => {
            set_store_aside(path).map_err(|e| busy(path, &e))?;
            Ok((v, StoreOrigin::Backup))
        }
        // It may be fine once whatever holds it lets go, and there is nothing else to go on.
        (StoreRead::Unreadable(why), _) => Err(busy(path, &why)),
        (_, StoreRead::Unreadable(why)) => Err(busy(&backup_path, &why)),
        (main, backup) => {
            for (read, p) in [(&main, path), (&backup, backup_path.as_path())] {
                if matches!(read, StoreRead::Damaged(_)) {
                    set_store_aside(p).map_err(|e| busy(p, &e))?;
                }
            }
            Ok((T::default(), StoreOrigin::Lost))
        }
    }
}

pub(super) fn load_queue(root: &Path) -> Result<(QueueStore, StoreOrigin), String> {
    load_store(&queue_path(root))
}

pub(super) fn load_index(root: &Path) -> Result<(IndexStore, StoreOrigin), String> {
    load_store(&index_path(root))
}

/// What to tell the viewer when a list didn't load normally.
pub(super) fn store_notice(queue: StoreOrigin, index: StoreOrigin) -> Option<String> {
    let text = match (index, queue) {
        (StoreOrigin::Lost, _) => {
            "The list of your downloads was damaged and couldn't be restored. The videos are still in the folder: use “Tidy folders” in Downloads to add them back."
        }
        (StoreOrigin::Backup, _) => {
            "The list of your downloads was damaged, so its last good copy was restored. If a recent video is missing, use “Tidy folders” in Downloads to add it back."
        }
        (_, StoreOrigin::Lost) => {
            "The list of unfinished downloads was damaged and couldn't be restored. Start those downloads again."
        }
        _ => return None,
    };
    Some(text.into())
}
