//! What a video's file or folder name says: its title, year and picture size, without the words
//! release groups add ("WEB-DL", "x264", "[SubsPlease]"). Works on names alone, never on the disk.

/// A run of letters and digits (apostrophes included) and where it sits.
struct Word {
    low: String,
    start: usize,
    end: usize,
}

fn words(name: &str) -> Vec<Word> {
    let mut out = Vec::new();
    let mut start: Option<usize> = None;
    for (i, ch) in name.char_indices().chain([(name.len(), ' ')]) {
        if ch.is_alphanumeric() || matches!(ch, '\'' | '’') {
            start.get_or_insert(i);
        } else if let Some(s) = start.take() {
            out.push(Word { low: name[s..i].to_lowercase(), start: s, end: i });
        }
    }
    out
}

/// "1080p", "2160p", "4k", "1920x1080" → the picture's height.
fn height_of(word: &str) -> Option<u32> {
    if matches!(word, "4k" | "uhd") {
        return Some(2160);
    }
    if let Some((w, h)) = word.split_once('x') {
        if (3..=4).contains(&w.len()) && w.bytes().all(|b| b.is_ascii_digit()) {
            return h.parse().ok().filter(|h| (240..=4320).contains(h));
        }
    }
    let digits = word.strip_suffix(['p', 'i'])?;
    matches!(digits, "2160" | "1440" | "1080" | "720" | "576" | "540" | "480" | "360" | "240").then(|| digits.parse().ok())?
}

/// Words that only ever describe a release. Everything from the first of them on isn't the title.
fn is_release_word(ws: &[Word], i: usize) -> bool {
    let w = ws[i].low.as_str();
    let next = ws.get(i + 1).map(|n| n.low.as_str());
    if height_of(w).is_some() {
        return true;
    }
    if matches!(
        w,
        "webdl" | "webrip" | "bluray" | "brrip" | "bdrip" | "bdremux" | "remux" | "hdtv" | "dvdrip" | "hdrip" | "hdcam"
            | "x264" | "x265" | "h264" | "h265" | "hevc" | "av1" | "xvid" | "10bit" | "8bit" | "aac" | "ac3" | "eac3"
            | "ddp5" | "dd5" | "dts" | "truehd" | "atmos" | "hdr10"
    ) {
        return true;
    }
    matches!(
        (w, next),
        ("web", Some("dl" | "rip" | "h264" | "h265" | "x264" | "x265")) | ("blu", Some("ray")) | ("h", Some("264" | "265")) | ("dual", Some("audio"))
    )
}

/// Words that describe a release when they stand right before one of the others, and are ordinary
/// words anywhere else ("Extended", "Limited").
fn is_edition_word(w: &str) -> bool {
    matches!(
        w,
        "extended" | "unrated" | "remastered" | "proper" | "repack" | "imax" | "multi" | "internal" | "limited" | "uncut" | "bd" | "dvd" | "hdr" | "dv" | "complete"
    )
}

/// Where the title ends because release words begin.
fn release_start(ws: &[Word]) -> Option<usize> {
    // The first word is always title: a film can be called "4K", but no name starts with its size.
    let mut i = (1..ws.len()).find(|&i| is_release_word(ws, i))?;
    while i > 1 && is_edition_word(&ws[i - 1].low) {
        i -= 1;
    }
    Some(i)
}

pub(super) fn this_year() -> u32 {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    1970 + (secs / 31_556_952) as u32
}

/// The release year in a name, and which word it is. One in brackets wins ("Blade Runner 2049
/// (2017)"); otherwise the last one before the release words. A name's first word is its title
/// ("1917"), and a year that hasn't come yet isn't one ("Blade Runner 2049").
fn year_word(name: &str, ws: &[Word], end: usize, newest: u32) -> Option<(usize, u32)> {
    let year = |w: &Word| {
        (w.low.len() == 4 && w.low.bytes().all(|b| b.is_ascii_digit()))
            .then(|| w.low.parse::<u32>().ok())
            .flatten()
            .filter(|y| (1900..=newest).contains(y))
    };
    let bracketed = |w: &Word| name[..w.start].ends_with(['(', '[']) && name[w.end..].starts_with([')', ']']);
    let found: Vec<(usize, u32, bool)> = ws
        .iter()
        .enumerate()
        .skip(1)
        .filter_map(|(i, w)| year(w).map(|y| (i, y, bracketed(w))))
        .collect();
    found
        .iter()
        .rev()
        .find(|f| f.2)
        .or_else(|| found.iter().rev().find(|f| f.0 < end))
        .map(|f| (f.0, f.1))
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct NameParts {
    pub title: String,
    pub year: Option<u32>,
}

/// Drops the release group in front: "[SubsPlease] Frieren - 05" → "Frieren - 05". A name that is
/// nothing but brackets stays whole.
pub(super) fn without_group(name: &str) -> &str {
    let mut rest = name.trim();
    while let Some(close) = rest.starts_with('[').then(|| rest.find(']')).flatten() {
        let after = rest[close + 1..].trim_start_matches([' ', '_', '.', '-']);
        if after.is_empty() || after.starts_with('.') {
            break;
        }
        rest = after;
    }
    rest
}

/// The picture's height, from the name.
pub(super) fn quality_in(name: &str) -> Option<u32> {
    words(name).iter().find_map(|w| height_of(&w.low))
}

/// Does the name hold this word (or these words, one after the other)?
pub(super) fn has_words(name: &str, wanted: &[&str]) -> bool {
    let ws = words(name);
    ws.windows(wanted.len()).any(|run| run.iter().zip(wanted).all(|(w, want)| w.low == *want))
}

/// The title and year in a name that has no episode number left in it.
pub(super) fn read_name(name: &str) -> NameParts {
    read_name_as_of(name, this_year() + 1)
}

pub(super) fn read_name_as_of(name: &str, newest_year: u32) -> NameParts {
    let name = without_group(name);
    let ws = words(name);
    let release = release_start(&ws);
    let year = year_word(name, &ws, release.unwrap_or(ws.len()), newest_year);
    let mut end = name.len();
    if let Some(i) = release {
        end = end.min(ws[i].start);
    }
    if let Some((i, _)) = year {
        end = end.min(ws[i].start);
    }
    // "[1080p]", "[Sub]": tags, wherever they start.
    if let Some(open) = name.find('[').filter(|&o| o > 0) {
        end = end.min(open);
    }
    let kept = &name[..end];
    // "Dune.Part.Two" has dots for spaces, "Mr. Robot" doesn't.
    let spaced = if kept.contains(' ') { kept.replace('_', " ") } else { kept.replace(['.', '_'], " ") };
    let title = spaced
        .trim_matches(|c: char| c.is_whitespace() || matches!(c, '-' | '(' | '['))
        .trim_start_matches('.')
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    NameParts { title, year: year.map(|(_, y)| y) }
}

/// "Season 2", "Season.02", "S02", "Specials" → the season a folder holds.
pub(super) fn season_of_folder(name: &str) -> Option<u32> {
    let ws = words(name);
    let number = |s: &str| (!s.is_empty() && s.len() <= 2 && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok()).flatten();
    if let [only] = ws.as_slice() {
        if matches!(only.low.as_str(), "specials" | "special" | "extras") {
            return Some(0);
        }
        if let Some(n) = only.low.strip_prefix("season").or_else(|| only.low.strip_prefix('s')).and_then(number) {
            return Some(n);
        }
    }
    ws.windows(2).find(|p| p[0].low == "season").and_then(|p| number(&p[1].low))
}

/// A file that is only numbered, inside a season's folder: "01.mkv", "07 - Pilot.mkv".
pub(super) fn leading_number(name: &str) -> Option<(u32, usize)> {
    let ws = words(name);
    let first = ws.first().filter(|w| w.start == 0 && w.low.len() <= 3 && w.low.bytes().all(|b| b.is_ascii_digit()))?;
    first.low.parse().ok().map(|n| (n, first.end))
}

/// The episode's own name, right after its number: "- Half Loop [1080p]" → "Half Loop".
pub(super) fn episode_name(after_marker: &str) -> Option<String> {
    let rest = after_marker.strip_prefix(" - ")?;
    let end = rest.find(['[', '(']).unwrap_or(rest.len());
    let rest = &rest[..end];
    let ws = words(rest);
    let end = (0..ws.len()).find(|&i| is_release_word(&ws, i)).map_or(rest.len(), |i| ws[i].start);
    let name = rest[..end].trim_matches(|c: char| c.is_whitespace() || c == '-').to_string();
    (!name.is_empty()).then_some(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(name: &str) -> (String, Option<u32>) {
        let p = read_name_as_of(name, 2027);
        (p.title, p.year)
    }

    #[test]
    fn release_words_and_the_year_are_not_the_title() {
        assert_eq!(read("Dune.Part.Two.2024.1080p.WEB-DL.x264-GROUP"), ("Dune Part Two".into(), Some(2024)));
        assert_eq!(read("Dune Part Two (2024) [1080p]"), ("Dune Part Two".into(), Some(2024)));
        assert_eq!(read("Heat_1995_REMASTERED_2160p_BluRay"), ("Heat".into(), Some(1995)));
        assert_eq!(read("Aliens 1986 Extended 1080p"), ("Aliens".into(), Some(1986)));
        assert_eq!(read("Mr. Robot"), ("Mr. Robot".into(), None));
        assert_eq!(read("Charlotte's Web 2006 1080p"), ("Charlotte's Web".into(), Some(2006)));
        assert_eq!(read("Spider-Man (2002)"), ("Spider-Man".into(), Some(2002)));
    }

    #[test]
    fn a_number_in_the_title_is_not_the_year() {
        assert_eq!(read("Blade Runner 2049 (2017) [2160p]"), ("Blade Runner 2049".into(), Some(2017)));
        assert_eq!(read("Blade Runner 2049"), ("Blade Runner 2049".into(), None));
        assert_eq!(read("1917.2019.1080p.BluRay"), ("1917".into(), Some(2019)));
        assert_eq!(read("1917"), ("1917".into(), None));
        assert_eq!(read("2012 (2009)"), ("2012".into(), Some(2009)));
        assert_eq!(read("Wonder Woman 1984 2020 1080p"), ("Wonder Woman 1984".into(), Some(2020)));
    }

    #[test]
    fn the_group_in_front_goes_and_the_title_stays() {
        assert_eq!(without_group("[SubsPlease] Frieren - 05 (1080p) [ABCD1234]"), "Frieren - 05 (1080p) [ABCD1234]");
        assert_eq!(read("[Group] A Silent Voice (BD 1080p) [Dual Audio]"), ("A Silent Voice".into(), None));
        assert_eq!(without_group("[1080p]"), "[1080p]");
    }

    #[test]
    fn sizes_are_words_not_any_digits() {
        assert_eq!(quality_in("Show [720p]"), Some(720));
        assert_eq!(quality_in("Show 1920x1080"), Some(1080));
        assert_eq!(quality_in("Film 4K HDR"), Some(2160));
        assert_eq!(quality_in("The 7200 Seconds"), None);
        assert_eq!(quality_in("Room 1080"), None);
        assert!(!has_words("Individual (2020)", &["dual"]));
        assert!(has_words("Show [Dual Audio]", &["dual", "audio"]));
    }

    #[test]
    fn reads_season_folders_and_numbered_files() {
        assert_eq!(season_of_folder("Season 02"), Some(2));
        assert_eq!(season_of_folder("Season.3"), Some(3));
        assert_eq!(season_of_folder("S01"), Some(1));
        assert_eq!(season_of_folder("Fargo Season 4"), Some(4));
        assert_eq!(season_of_folder("Specials"), Some(0));
        assert_eq!(season_of_folder("Silo"), None);
        assert_eq!(leading_number("07 - Pilot"), Some((7, 2)));
        assert_eq!(leading_number("1917"), None);
        assert_eq!(episode_name(" - Half Loop [1080p]").as_deref(), Some("Half Loop"));
        assert_eq!(episode_name(" [1080p]"), None);
    }
}
