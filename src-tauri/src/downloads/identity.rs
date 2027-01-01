//! Which title in the catalogue a file on disk is. A download knows from the start; a file somebody
//! put in the folder only has its name, so the app looks it up (`src/lib/identify.ts`) and says so here.

use super::*;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TitleIdentity {
    pub canonical_key: String,
    pub media_key: String,
    pub title: String,
    pub media_kind: String,
    pub is_film: bool,
    #[serde(default)]
    pub year: Option<u32>,
    /// Which season the files are, when their names don't say but the catalogue entry does.
    #[serde(default)]
    pub season: Option<u32>,
    #[serde(default)]
    pub poster_url: Option<String>,
    #[serde(default)]
    pub backdrop_url: Option<String>,
    #[serde(default)]
    pub logo_url: Option<String>,
    #[serde(default)]
    pub media_snapshot: serde_json::Value,
}

impl TitleIdentity {
    pub(super) fn check(&self) -> Result<(), String> {
        let named = [&self.canonical_key, &self.media_key, &self.title].iter().all(|s| !s.trim().is_empty());
        // `local:` keys are made from file names: one of those here would undo itself.
        if !named || self.canonical_key.starts_with("local:") || !matches!(self.media_kind.as_str(), "movie" | "tv" | "anime") {
            return Err("That title can't be used for these files.".into());
        }
        Ok(())
    }
}

/// Gives the files the catalogue's name, or with `None` the one their own names say. Only files found
/// in the folder: a download already knows what it is. Returns how many changed.
pub(super) fn set_identity(
    root: &Path,
    items: &mut [DownloadedEntry],
    ids: &[String],
    known: Option<&TitleIdentity>,
    art: SavedArt,
) -> usize {
    let mut changed = 0usize;
    for it in items.iter_mut().filter(|it| it.provider_id == "local-vault" && ids.contains(&it.id)) {
        if let Some(t) = known {
            it.canonical_key = t.canonical_key.clone();
            it.media_key = t.media_key.clone();
            it.title = t.title.clone();
            it.media_kind = t.media_kind.clone();
            it.is_film = t.is_film;
            it.year = t.year.or(it.year);
            if t.is_film {
                it.season = None;
                it.episode = None;
                it.episode_title = None;
            } else if it.episode.is_some() {
                it.season = it.season.or(t.season);
            }
            it.media_snapshot = t.media_snapshot.clone();
        } else {
            let p = parse_vault_filename(&clean_native_path(&it.file_path), root);
            let key = local_vault_key(&p.media_kind, p.is_film, &p.title, p.year);
            it.canonical_key = key.clone();
            it.media_key = key;
            it.title = p.title;
            it.media_kind = p.media_kind;
            it.is_film = p.is_film;
            it.year = p.year;
            it.season = p.season;
            it.episode = p.episode;
            it.episode_title = p.episode_title;
            it.media_snapshot = serde_json::json!({});
        }
        it.poster_path = art.poster.clone();
        it.backdrop_path = art.backdrop.clone();
        it.logo_path = art.logo.clone();
        changed += 1;
    }
    changed
}
