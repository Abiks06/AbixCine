//! File and folder names: from a title to its place in the downloads folder, and back.

use super::*;

pub(super) fn is_reserved_windows_name(stem: &str) -> bool {
    matches!(
        stem.trim_end().to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

/// Longest file or folder name (without extension), in bytes.
pub(super) const MAX_NAME_BYTES: usize = 110;

pub(super) fn clip_name(name: &str, max: usize) -> String {
    if name.len() <= max {
        return name.to_string();
    }
    let cut = stream::floor_char_boundary(name, max);
    name[..cut].trim().trim_end_matches(['.', ' ']).to_string()
}

pub(crate) fn sanitize_component(raw: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    let mut last_space = false;
    for ch in raw.chars() {
        // Reserved characters, control characters and runs of whitespace all collapse to one space.
        if ch.is_control() || ch.is_whitespace() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            if !last_space {
                cleaned.push(' ');
                last_space = true;
            }
        } else {
            cleaned.push(ch);
            last_space = false;
        }
    }
    let trimmed = clip_name(cleaned.trim().trim_end_matches(['.', ' ']), MAX_NAME_BYTES);
    if trimmed.is_empty() {
        return "Untitled".into();
    }
    let base_stem = trimmed.split('.').next().unwrap_or("");
    if is_reserved_windows_name(base_stem) {
        return format!("_{trimmed}");
    }
    trimmed
}

pub(super) fn title_folder_name(title: &str, year: Option<u32>) -> String {
    let safe = sanitize_component(title);
    match year {
        Some(y) if (1900..=2100).contains(&y) => {
            let tag = format!(" ({y})");
            sanitize_component(&format!("{}{tag}", clip_name(&safe, MAX_NAME_BYTES - tag.len())))
        }
        _ => safe,
    }
}

pub(super) fn audio_tag(audio: Option<&str>) -> Option<&'static str> {
    match audio.map(|a| a.to_ascii_lowercase()).as_deref() {
        Some("sub") => Some("[Sub]"),
        Some("dub") => Some("[Dub]"),
        Some("dual") => Some("[Dual Audio]"),
        _ => None,
    }
}

pub(super) fn normalize_video_ext(ext: &str) -> &'static str {
    match ext.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
        "mkv" => "mkv",
        "webm" => "webm",
        "m4v" => "m4v",
        "mov" => "mov",
        _ => "mp4",
    }
}

pub(crate) fn normalize_preferred_format(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("mkv" | "matroska") => "mkv",
        _ => "mp4",
    }
}

pub(crate) fn normalize_quality_policy(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("strict") => "strict",
        Some("best") => "best",
        _ => "ask",
    }
}

pub(crate) fn fmt_quality_short(q: u32) -> String {
    if q >= 2160 {
        "4K".to_string()
    } else {
        format!("{q}p")
    }
}

pub(crate) fn container_from_path(path: &Path) -> String {
    normalize_video_ext(path.extension().and_then(|e| e.to_str()).unwrap_or("mp4")).to_string()
}

/// What a file really is, by its first bytes. Servers give an MKV an .mp4 name, or none at all.
pub(crate) fn real_container(path: &Path) -> Option<&'static str> {
    use std::io::Read;
    let mut head = Vec::new();
    std::fs::File::open(path).ok()?.take(512).read_to_end(&mut head).ok()?;
    if head.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        let webm = head.windows(4).any(|w| w == b"webm");
        return Some(if webm { "webm" } else { "mkv" });
    }
    if head.get(4..8) == Some(b"ftyp") {
        return Some(if head.get(8..12) == Some(b"qt  ") { "mov" } else { "mp4" });
    }
    (head.first() == Some(&0x47) && head.get(188) == Some(&0x47)).then_some("ts")
}

pub(crate) fn select_ffprobe_video_stream(
    streams: &[(usize, Option<u32>, u64)],
    preferred_quality: Option<u32>,
) -> Option<(usize, Option<u32>)> {
    if streams.is_empty() {
        return None;
    }
    if let Some(cap) = preferred_quality.filter(|&q| q > 0) {
        if let Some(&(idx, h, _)) = streams
            .iter()
            .filter(|(_, h, _)| h.is_some_and(|v| v <= cap))
            .max_by_key(|(_, h, br)| (h.unwrap_or(0), *br))
        {
            return Some((idx, h));
        }
        if let Some(&(idx, h, _)) = streams
            .iter()
            .filter(|(_, h, _)| h.is_some())
            .min_by_key(|(_, h, br)| (h.unwrap_or(u32::MAX), std::cmp::Reverse(*br)))
        {
            return Some((idx, h));
        }
    }
    streams
        .iter()
        .max_by_key(|(_, h, br)| (h.unwrap_or(0), *br))
        .map(|&(idx, h, _)| (idx, h))
}

/// FFmpeg opens a manifest and everything it names by itself, past the address checks and the
/// redirect rules of our own client. So it is given the loopback gateway's address (plain HTTP on this
/// PC, see `gateway::proxied_input_url`), and may not leave it for any other protocol.
pub(super) const GATEWAY_ONLY: [&str; 2] = ["-protocol_whitelist", "http,tcp"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ParsedVaultFile {
    pub title: String,
    pub media_kind: String,
    pub is_film: bool,
    pub year: Option<u32>,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    pub episode_title: Option<String>,
    pub audio: Option<String>,
    pub quality: Option<u32>,
}

/// Where an episode number sits in a file or folder name, and what it says.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct EpisodeMarker {
    pub season: Option<u32>,
    pub episode: u32,
    /// Byte range of the marker in the original string (always ASCII boundaries).
    pub start: usize,
    pub end: usize,
}

pub(super) fn read_digits(b: &[u8], i: usize, max: usize) -> (u32, usize) {
    let mut v = 0u32;
    let mut n = 0usize;
    while i + n < b.len() && n < max && b[i + n].is_ascii_digit() {
        v = v * 10 + u32::from(b[i + n] - b'0');
        n += 1;
    }
    // A longer digit run than allowed isn't this pattern ("S2024…").
    if n == max && i + n < b.len() && b[i + n].is_ascii_digit() {
        return (0, 0);
    }
    (v, n)
}

pub(super) fn boundary_before(b: &[u8], i: usize) -> bool {
    i == 0 || !b[i - 1].is_ascii_alphanumeric()
}

pub(super) fn boundary_after(b: &[u8], j: usize) -> bool {
    j >= b.len() || !b[j].is_ascii_alphanumeric()
}

pub(super) fn looks_like_year(v: u32, digits: usize) -> bool {
    digits == 4 && (1900..=2100).contains(&v)
}

/// Find an episode marker. `loose` also accepts markers without a season ("EP09", "E09",
/// "Episode 9") and, with `absolute`, the anime style "Title - 10".
///
/// Explicit season markers: `S01E02`, `S01 E02`, `S01.E02`, `s1e2`, `1x02`, `S02 - 10`.
pub(crate) fn find_episode_marker(text: &str, loose: bool, absolute: bool) -> Option<EpisodeMarker> {
    let up = text.to_ascii_uppercase();
    let b = up.as_bytes();
    let n = b.len();
    let skip_seps = |mut k: usize, max: usize| {
        let start = k;
        while k < n && k - start < max && matches!(b[k], b' ' | b'.' | b'_' | b'-') {
            k += 1;
        }
        k
    };
    // S01E02 / S01 E02 / S01.E02 / S02 - 10
    for i in 0..n {
        if b[i] != b'S' || !boundary_before(b, i) {
            continue;
        }
        let (sv, sd) = read_digits(b, i + 1, 3);
        if sd == 0 {
            continue;
        }
        let after_s = i + 1 + sd;
        let k = skip_seps(after_s, 3);
        if k < n && b[k] == b'E' {
            let (ev, ed) = read_digits(b, k + 1, 4);
            if ed > 0 {
                return Some(EpisodeMarker { season: Some(sv), episode: ev, start: i, end: k + 1 + ed });
            }
        }
        // "S02 - 10": season, a dash, then the episode.
        let mut k = after_s;
        while k < n && b[k] == b' ' {
            k += 1;
        }
        if k < n && b[k] == b'-' {
            let k2 = skip_seps(k + 1, 3);
            let (ev, ed) = read_digits(b, k2, 4);
            if ed > 0 && boundary_after(b, k2 + ed) && !looks_like_year(ev, ed) {
                return Some(EpisodeMarker { season: Some(sv), episode: ev, start: i, end: k2 + ed });
            }
        }
    }
    // 1x02
    for i in 0..n {
        if !b[i].is_ascii_digit() || !boundary_before(b, i) {
            continue;
        }
        let (sv, sd) = read_digits(b, i, 2);
        let j = i + sd;
        if sd > 0 && j < n && b[j] == b'X' {
            let (ev, ed) = read_digits(b, j + 1, 3);
            if ed >= 2 && boundary_after(b, j + 1 + ed) {
                return Some(EpisodeMarker { season: Some(sv), episode: ev, start: i, end: j + 1 + ed });
            }
        }
    }
    if !loose {
        return None;
    }
    // EP09 / E09 / Episode 9
    for i in 0..n {
        if !boundary_before(b, i) {
            continue;
        }
        for pre in [&b"EPISODE"[..], &b"EP"[..], &b"E"[..]] {
            if !b[i..].starts_with(pre) {
                continue;
            }
            let k = skip_seps(i + pre.len(), 2);
            let (ev, ed) = read_digits(b, k, 4);
            if ed > 0 && boundary_after(b, k + ed) && !looks_like_year(ev, ed) {
                return Some(EpisodeMarker { season: None, episode: ev, start: i, end: k + ed });
            }
        }
    }
    // "Title - 10" (anime releases number episodes across the whole show).
    if absolute {
        let mut i = 0;
        while let Some(off) = up[i..].find(" - ") {
            let k = i + off + 3;
            let (ev, ed) = read_digits(b, k, 4);
            if ed > 0 && boundary_after(b, k + ed) && !looks_like_year(ev, ed) {
                return Some(EpisodeMarker { season: None, episode: ev, start: i + off, end: k + ed });
            }
            i = k;
        }
    }
    None
}

/// The part of a release name that holds the title, cut around its episode marker:
/// "Show - S01E02 - Name [1080p]" → "Show", "S01 E02 - Show [Sub]" → "Show [Sub]".
pub(super) fn around_marker(src: &str, marker: Option<EpisodeMarker>) -> &str {
    let is_sep = |c: char| c == ' ' || c == '-' || c == '.' || c == '_';
    match marker {
        Some(m) if !src[..m.start].trim_matches(is_sep).is_empty() => &src[..m.start],
        Some(m) => &src[m.end..],
        None => src,
    }
}

/// The shared key for every file of one local show (or one local film), so a season found on
/// disk is one Vault card, not one card per file.
pub(crate) fn local_vault_key(media_kind: &str, is_film: bool, title: &str, year: Option<u32>) -> String {
    let mut slug = String::with_capacity(title.len());
    let mut dash = false;
    for ch in title.chars().flat_map(char::to_lowercase) {
        if ch.is_alphanumeric() {
            slug.push(ch);
            dash = false;
        } else if !dash && !slug.is_empty() {
            slug.push('-');
            dash = true;
        }
    }
    let slug = slug.trim_end_matches('-');
    let slug = if slug.is_empty() { "untitled" } else { slug };
    if is_film {
        match year {
            Some(y) => format!("local:movie:{slug}-{y}"),
            None => format!("local:movie:{slug}"),
        }
    } else {
        let lane = if media_kind == "anime" { "anime" } else { "tv" };
        format!("local:{lane}:{slug}")
    }
}

/// Files adopted from disk before their names were read properly ("S01 E02", release words in the
/// title) are read again, and every local file of a show gets one shared key. Files the catalogue
/// has named since (`identity.rs`) are left as they are.
/// Returns how many entries changed. File moves are left to the next organize pass.
pub(crate) fn normalize_local_vault_entries(root: &Path, items: &mut [DownloadedEntry]) -> usize {
    let mut changed = 0usize;
    for it in items.iter_mut() {
        if it.provider_id != "local-vault" || !it.canonical_key.starts_with("local:") {
            continue;
        }
        let parsed = parse_vault_filename(&clean_native_path(&it.file_path), root);
        let named = !parsed.title.is_empty() && parsed.title != "Untitled";
        if it.episode.is_none() && parsed.episode.is_some() && named {
            it.title = parsed.title;
            it.season = parsed.season.or(Some(1));
            it.episode = parsed.episode;
            it.is_film = false;
            if it.media_kind == "movie" {
                it.media_kind = if parsed.media_kind == "movie" { "tv".into() } else { parsed.media_kind };
            }
            changed += 1;
        } else if named && parsed.title != it.title && parsed.episode == it.episode && parsed.is_film == it.is_film {
            it.title = parsed.title;
            it.year = parsed.year;
            changed += 1;
        }
        let key = local_vault_key(&it.media_kind, it.is_film, &it.title, it.year);
        if it.canonical_key != key || it.media_key != key {
            it.canonical_key = key.clone();
            it.media_key = key;
            changed += 1;
        }
    }
    changed
}

pub(crate) fn parse_vault_filename(path: &Path, root: &Path) -> ParsedVaultFile {
    let rel = path.strip_prefix(root).unwrap_or(path);
    let comps: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    let folders = &comps[..comps.len().saturating_sub(1)];
    let bucket = match folders.first().map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("movies") => "movies",
        Some("series") => "series",
        Some("anime") => "anime",
        _ => "",
    };
    let whole = path.file_stem().and_then(|s| s.to_str()).unwrap_or("Untitled").trim();
    let stem = without_group(whole);
    let grouped = stem.len() != whole.len();

    let quality = quality_in(whole);
    let audio = if has_words(whole, &["dual", "audio"]) {
        Some("dual")
    } else if whole.to_ascii_lowercase().contains("[dub]") {
        Some("dub")
    } else if whole.to_ascii_lowercase().contains("[sub]") {
        Some("sub")
    } else {
        None
    };

    let in_movies = bucket == "movies";
    // "[Group] Title" and the app's own [Sub] and [Dub] tags are how anime files are named. Two
    // audio tracks on their own say nothing: plenty of films have them.
    let anime_hint = bucket == "anime" || grouped || matches!(audio, Some("sub" | "dub"));
    // The file name first; a bare "EP09" or "Title - 10" only counts outside the Movies folder, so a
    // film called "… Episode 1" isn't split into a show.
    let folder_season = folders.iter().rev().find_map(|c| season_of_folder(c));
    let mut marker = find_episode_marker(stem, !in_movies, !in_movies && anime_hint);
    let own_marker = marker;
    // "Season 1/07 - Pilot.mkv": the folder names the show, the file only its number.
    let numbered = match (marker, folder_season, leading_number(stem)) {
        (None, Some(_), Some((episode, end))) => Some(EpisodeMarker { season: None, episode, start: 0, end }),
        _ => None,
    };
    marker = marker
        .or(numbered)
        .or_else(|| folders.iter().find_map(|c| find_episode_marker(c, false, false)));
    let season = marker.and_then(|m| m.season).or(folder_season);
    let episode = marker.map(|m| m.episode);

    let title_folder = (comps.len() >= 3 && !bucket.is_empty()).then(|| comps[1].as_str());
    let read = |src: &str| {
        let src = without_group(src);
        read_name(around_marker(src, find_episode_marker(src, !in_movies, !in_movies && anime_hint)))
    };
    let from_file = if numbered.is_some() { NameParts::default() } else { read(stem) };
    // Organized files are named by their folder; anything else by itself.
    let mut named = match title_folder.map(read) {
        Some(folder) if !folder.title.is_empty() => NameParts { year: folder.year.or(from_file.year), ..folder },
        _ => from_file,
    };
    // A name that was only a number ("EP09"), or has no year: ask the nearest folder that names something.
    for c in folders.iter().rev() {
        let low = c.to_ascii_lowercase();
        if matches!(low.as_str(), "movies" | "series" | "anime") {
            continue;
        }
        let c = without_group(c);
        let mut folder = read_name(around_marker(c, find_episode_marker(c, true, false)));
        if season_of_folder(c).is_some() {
            // "Fargo Season 4" names the show, "Season 4" doesn't.
            let show = folder.title.to_ascii_lowercase().find("season").map(|at| folder.title[..at].trim().to_string());
            match show.filter(|s| !s.is_empty()) {
                Some(show) => folder.title = show,
                None => continue,
            }
        }
        if named.title.is_empty() {
            named = folder;
        } else if named.year.is_none() && folder.title.eq_ignore_ascii_case(&named.title) {
            named.year = folder.year;
        }
    }

    // The app always numbers the episodes it saves. In the Series and Anime folders, a file with no
    // number but a year is a film somebody put there; without a year there is no telling.
    let is_film = episode.is_none() && season.is_none() && (matches!(bucket, "movies" | "") || named.year.is_some());
    let media_kind = if bucket != "series" && anime_hint {
        "anime"
    } else if is_film {
        "movie"
    } else {
        "tv"
    };
    let episode_title = own_marker
        .map(|m| m.end)
        .or(numbered.map(|m| m.end))
        .and_then(|end| episode_name(&stem[end..]))
        // "S01 E02 - Witch Hat Atelier": the show's name comes after the number.
        .filter(|name| !name.eq_ignore_ascii_case(&named.title));

    ParsedVaultFile {
        title: sanitize_component(&named.title),
        media_kind: media_kind.into(),
        is_film,
        year: named.year,
        season,
        episode,
        episode_title,
        audio: audio.map(str::to_string),
        quality,
    }
}

pub(crate) fn infer_direct_ext(url: &str, content_type: Option<&str>) -> &'static str {
    let path_part = url.split(['?', '#']).next().unwrap_or("");
    if let Some(ext) = path_part.rsplit('.').next() {
        let lower = ext.to_ascii_lowercase();
        if matches!(lower.as_str(), "mp4" | "mkv" | "webm" | "m4v" | "mov") {
            return normalize_video_ext(&lower);
        }
    }
    if let Some(ct) = content_type {
        let lower = ct.to_ascii_lowercase();
        if lower.contains("matroska") {
            return "mkv";
        }
        if lower.contains("webm") {
            return "webm";
        }
        if lower.contains("quicktime") {
            return "mov";
        }
    }
    "mp4"
}

pub(crate) fn resolve_target_paths(root: &Path, req: &DownloadStartReq, ext: &str) -> (PathBuf, PathBuf) {
    let safe_ext = normalize_video_ext(ext);
    let safe_title = sanitize_component(&req.title);
    let show_dir = title_folder_name(&req.title, req.year);
    let q_tag = req.quality.filter(|&q| q >= 240).map(|q| format!("[{q}p]"));

    if req.is_film || req.media_kind == "movie" {
        let folder = root.join("Movies").join(&show_dir);
        let mut tags = String::new();
        if req.media_kind == "anime" {
            if let Some(a) = audio_tag(req.audio.as_deref()) {
                tags.push_str(&format!(" {a}"));
            }
        }
        if let Some(q) = q_tag {
            tags.push_str(&format!(" {q}"));
        }
        // A long title gives way, never the tags: they tell two saved versions apart.
        let stem = sanitize_component(&format!("{}{tags}", clip_name(&show_dir, MAX_NAME_BYTES - tags.len())));
        let file = folder.join(format!("{stem}.{safe_ext}"));
        return (folder, file);
    }

    let root_bucket = if req.media_kind == "anime" { "Anime" } else { "Series" };
    let season_num = req.season.unwrap_or(1);
    let ep_num = req.episode.unwrap_or(1);
    let season_dir = if season_num == 0 {
        "Specials".to_string()
    } else {
        format!("Season {season_num:02}")
    };
    let folder = root.join(root_bucket).join(&show_dir).join(season_dir);

    let marker = format!(" - S{season_num:02}E{ep_num:02}");
    let mut ep_name = String::new();
    if let Some(ep_title) = req.episode_title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let clean_ep = sanitize_component(ep_title);
        let generic = clean_ep.eq_ignore_ascii_case(&format!("Episode {ep_num}"));
        if !generic && clean_ep != "Untitled" {
            let short_ep = if clean_ep.len() > 48 {
                let cut = stream::floor_char_boundary(&clean_ep, 48);
                clean_ep[..cut].trim().to_string()
            } else {
                clean_ep
            };
            if !short_ep.is_empty() {
                ep_name = format!(" - {short_ep}");
            }
        }
    }
    let mut tags = String::new();
    if req.media_kind == "anime" {
        if let Some(a) = audio_tag(req.audio.as_deref()) {
            tags.push_str(&format!(" {a}"));
        }
    }
    if let Some(q) = q_tag {
        tags.push_str(&format!(" {q}"));
    }
    // What is too long gives way in this order: the episode's name, then the title. The number and
    // the tags always stay, or a whole season would share one file name.
    let room = MAX_NAME_BYTES.saturating_sub(marker.len() + tags.len());
    let clipped = clip_name(&ep_name, room.saturating_sub(safe_title.len()));
    // A stub of a name says nothing.
    let ep_name = if clipped != ep_name && clipped.len() < 10 { String::new() } else { clipped };
    let short_title = clip_name(&safe_title, room - ep_name.len());
    let clean_stem = sanitize_component(&format!("{short_title}{marker}{ep_name}{tags}"));
    let file = folder.join(format!("{clean_stem}.{safe_ext}"));
    (folder, file)
}
