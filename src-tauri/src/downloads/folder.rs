//! Paths inside the downloads folder, and moving that folder.

use super::*;

pub(super) fn normalize_cmp_path(p: &Path) -> String {
    let clean = crate::strip_verbatim_prefix(p.to_path_buf());
    let mut s = clean.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        s = s.replace('/', r"\");
        while s.len() > 3 && s.ends_with('\\') {
            s.pop();
        }
        s.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        while s.len() > 1 && s.ends_with('/') {
            s.pop();
        }
        s
    }
}

pub(super) fn is_same_or_subpath(child: &str, parent: &str) -> bool {
    if child == parent {
        return true;
    }
    let Some(rest) = child.strip_prefix(parent) else {
        return false;
    };
    parent.ends_with('/') || parent.ends_with('\\') || rest.starts_with('/') || rest.starts_with('\\')
}

/// Validates migrating `old_root` -> `new_root`.
/// Returns `Ok(false)` when both resolve to the same directory (no-op),
/// `Ok(true)` when safe to migrate, or an error if one path nests inside the other.
pub(super) fn validate_migration_target(old_root: &Path, new_root: &Path) -> Result<bool, String> {
    let old_n = normalize_cmp_path(old_root);
    let new_n = normalize_cmp_path(new_root);
    if old_n == new_n {
        return Ok(false);
    }
    if is_same_or_subpath(&new_n, &old_n) {
        return Err("Destination folder cannot be inside the current Downloads folder.".into());
    }
    if is_same_or_subpath(&old_n, &new_n) {
        return Err("Current Downloads folder cannot be inside the destination folder.".into());
    }
    Ok(true)
}

pub(super) fn clean_native_path(raw: &str) -> PathBuf {
    let stripped = crate::strip_verbatim_prefix(PathBuf::from(raw));
    #[cfg(windows)]
    {
        PathBuf::from(stripped.to_string_lossy().replace('/', r"\"))
    }
    #[cfg(not(windows))]
    {
        stripped
    }
}

pub(super) fn rewrite_root_prefix(raw: &str, old_root: &Path, new_root: &Path) -> String {
    let raw_clean = clean_native_path(raw);
    let old_clean = clean_native_path(&old_root.to_string_lossy());
    let new_clean = clean_native_path(&new_root.to_string_lossy());

    let raw_comps: Vec<String> = raw_clean
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    let old_comps: Vec<String> = old_clean
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();

    if old_comps.is_empty() || raw_comps.len() < old_comps.len() {
        return raw.to_string();
    }

    let prefix_matches = raw_comps.iter().take(old_comps.len()).zip(&old_comps).all(|(a, b)| {
        #[cfg(windows)]
        {
            a.eq_ignore_ascii_case(b)
        }
        #[cfg(not(windows))]
        {
            a == b
        }
    });

    if !prefix_matches {
        return raw.to_string();
    }

    let mut out = new_clean;
    for part in raw_comps.into_iter().skip(old_comps.len()) {
        out.push(part);
    }
    out.to_string_lossy().into_owned()
}

pub(super) fn count_files_in_dir(dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0usize;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            total += count_files_in_dir(&p);
        } else if p.is_file() {
            total += 1;
        }
    }
    total
}

pub(super) fn move_single_file(src: &Path, dst: &Path) -> Result<(), String> {
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Failed creating folder {}: {e}", parent.display()))?;
    }
    if !dst.exists() && std::fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    let expected_len = src
        .metadata()
        .map_err(|e| format!("Failed reading {}: {e}", src.display()))?
        .len();
    let tmp = dst.with_extension(format!("abxmove.{}", std::process::id()));
    let copied = std::fs::copy(src, &tmp).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Failed copying {} to {}: {e}", src.display(), dst.display())
    })?;
    if copied != expected_len {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!(
            "Incomplete file copy for {} ({copied} of {expected_len} bytes)",
            src.display()
        ));
    }
    if dst.exists() {
        std::fs::remove_file(dst).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("Failed replacing {}: {e}", dst.display())
        })?;
    }
    std::fs::rename(&tmp, dst).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("Failed finalizing {}: {e}", dst.display())
    })?;
    std::fs::remove_file(src).map_err(|e| {
        format!(
            "Copied {} but could not remove old file: {e}",
            src.display()
        )
    })?;
    Ok(())
}

/// `moved` gets every (from, to) that changed places, so a move that fails halfway can be undone.
pub(super) fn move_path_recursive(src: &Path, dst: &Path, moved_paths: &mut Vec<(PathBuf, PathBuf)>) -> Result<usize, String> {
    if !src.exists() {
        return Ok(0);
    }
    if src.is_file() {
        move_single_file(src, dst)?;
        moved_paths.push((src.to_path_buf(), dst.to_path_buf()));
        return Ok(1);
    }
    if !dst.exists() {
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let approx_count = count_files_in_dir(src);
        if std::fs::rename(src, dst).is_ok() {
            moved_paths.push((src.to_path_buf(), dst.to_path_buf()));
            return Ok(approx_count);
        }
    }
    std::fs::create_dir_all(dst).map_err(|e| format!("Failed creating {}: {e}", dst.display()))?;
    let mut moved = 0usize;
    let entries = std::fs::read_dir(src).map_err(|e| format!("Failed reading {}: {e}", src.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let child_src = entry.path();
        let child_dst = dst.join(entry.file_name());
        if child_src.is_dir() {
            moved += move_path_recursive(&child_src, &child_dst, moved_paths)?;
        } else if child_src.is_file() {
            move_single_file(&child_src, &child_dst)?;
            moved_paths.push((child_src, child_dst));
            moved += 1;
        }
    }
    let _ = std::fs::remove_dir(src);
    Ok(moved)
}

/// Puts back what an unfinished folder move already moved. What can't go back stays where it is.
pub(super) fn undo_moves(moved_paths: &[(PathBuf, PathBuf)]) {
    for (from, to) in moved_paths.iter().rev() {
        if let Err(e) = move_path_recursive(to, from, &mut Vec::new()) {
            crate::diagnostics::log(format!("downloads: a file stayed in the new folder: {e}"));
        }
    }
}

pub(super) fn ensure_path_inside_root(target: &Path, root: &Path) -> Result<PathBuf, String> {
    let canon_root = crate::strip_verbatim_prefix(std::fs::canonicalize(root).map_err(|e| e.to_string())?);
    let canon_target = crate::strip_verbatim_prefix(std::fs::canonicalize(target).map_err(|e| e.to_string())?);
    if !canon_target.starts_with(&canon_root) {
        return Err("Refusing to access file outside the Downloads folder".into());
    }
    Ok(canon_target)
}
