//! A SQLite copy of what the viewer built up on this PC: progress, My List, collections, Smart
//! Offline rules. The page's own storage stays the one the app reads; this is the second copy that
//! survives the browser profile being reset or damaged (src/lib/libraryCopy.ts decides when to
//! bring it back). Nothing waits for it, and losing it costs nothing. Sign-in tokens, keys and
//! settings are never sent here.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::{Map, Value};
use tauri::Manager;

static DB: Mutex<Option<Connection>> = Mutex::new(None);

#[derive(Debug, PartialEq, Serialize)]
pub struct StoredCopy {
    pub store: String,
    /// The account it belonged to; empty for a guest.
    pub owner: String,
    pub json: String,
}

fn open(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(std::time::Duration::from_secs(3))?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.pragma_update(None, "synchronous", "NORMAL")?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS stores (
             store TEXT PRIMARY KEY, owner TEXT NOT NULL, shape TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS entries (
             store TEXT NOT NULL, key TEXT NOT NULL, pos INTEGER NOT NULL,
             updated_at INTEGER NOT NULL, json TEXT NOT NULL,
             PRIMARY KEY (store, key)) WITHOUT ROWID;",
    )?;
    Ok(db)
}

fn sidecar_path(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

/// Open, starting afresh when the file isn't readable as a database: it is only a copy.
fn open_or_reset(path: &Path) -> rusqlite::Result<Connection> {
    open(path).or_else(|e| {
        let damaged = matches!(
            e.sqlite_error_code(),
            Some(rusqlite::ErrorCode::NotADatabase | rusqlite::ErrorCode::DatabaseCorrupt)
        );
        if !damaged {
            return Err(e);
        }
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_file(sidecar_path(path, "-wal"));
        let _ = std::fs::remove_file(sidecar_path(path, "-shm"));
        open(path)
    })
}

/// One row per title (or per collection, rule, ...), so a change rewrites only its own row.
fn rows_of(value: Value) -> (&'static str, Vec<(String, Value)>) {
    match value {
        Value::Object(map) => ("object", map.into_iter().collect()),
        Value::Array(list) => (
            "array",
            list.into_iter()
                .enumerate()
                .map(|(i, v)| {
                    let id = v.pointer("/media/key").or_else(|| v.get("id")).or_else(|| v.get("key")).and_then(Value::as_str);
                    // The position keeps two entries with one id apart.
                    (id.map_or_else(|| format!("#{i}"), |id| format!("{id}#{i}")), v)
                })
                .collect(),
        ),
        other => ("value", vec![(String::new(), other)]),
    }
}

fn put(db: &mut Connection, store: &str, owner: &str, json: &str) -> Result<(), String> {
    let value: Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let (shape, rows) = rows_of(value);
    let mut run = || -> rusqlite::Result<()> {
        let tx = db.transaction()?;
        tx.execute(
            "INSERT INTO stores VALUES (?1, ?2, ?3)
             ON CONFLICT(store) DO UPDATE SET owner = excluded.owner, shape = excluded.shape",
            params![store, owner, shape],
        )?;
        // Everything not written again below has been removed by the viewer.
        tx.execute("UPDATE entries SET pos = -1 WHERE store = ?1", [store])?;
        {
            let mut up = tx.prepare(
                "INSERT INTO entries VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(store, key) DO UPDATE SET pos = excluded.pos, updated_at = excluded.updated_at, json = excluded.json",
            )?;
            for (pos, (key, v)) in rows.iter().enumerate() {
                let at = v.get("updatedAt").or_else(|| v.get("addedAt")).and_then(Value::as_f64).unwrap_or(0.0) as i64;
                up.execute(params![store, key, pos as i64, at, v.to_string()])?;
            }
        }
        tx.execute("DELETE FROM entries WHERE store = ?1 AND pos = -1", [store])?;
        tx.commit()
    };
    run().map_err(|e| e.to_string())
}

fn load(db: &Connection) -> rusqlite::Result<Vec<StoredCopy>> {
    let mut stores = db.prepare("SELECT store, owner, shape FROM stores ORDER BY store")?;
    let mut entries = db.prepare("SELECT key, json FROM entries WHERE store = ?1 ORDER BY pos")?;
    let heads: Vec<(String, String, String)> =
        stores.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<Result<_, _>>()?;
    let mut out = Vec::new();
    for (store, owner, shape) in heads {
        let rows: Vec<(String, Value)> = entries
            .query_map([&store], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .filter_map(|r| r.ok())
            .filter_map(|(k, j)| Some((k, serde_json::from_str(&j).ok()?)))
            .collect();
        if rows.is_empty() {
            continue;
        }
        let value = match shape.as_str() {
            "object" => Value::Object(rows.into_iter().collect::<Map<_, _>>()),
            "array" => Value::Array(rows.into_iter().map(|(_, v)| v).collect()),
            _ => rows.into_iter().next().map(|(_, v)| v).unwrap_or(Value::Null),
        };
        out.push(StoredCopy { store, owner, json: value.to_string() });
    }
    Ok(out)
}

fn path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // A development build shares the folder with the installed app, but not its data.
    Ok(dir.join(if cfg!(debug_assertions) { "library-dev.db" } else { "library.db" }))
}

async fn with_db<T: Send + 'static>(
    app: tauri::AppHandle,
    f: impl FnOnce(&mut Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut slot = DB.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
            *slot = Some(open_or_reset(&path(&app)?).map_err(|e| e.to_string())?);
        }
        f(slot.as_mut().ok_or("no database")?)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Bring one store's copy up to date with the page's.
#[tauri::command]
pub async fn library_copy_put(app: tauri::AppHandle, store: String, owner: String, json: String) -> Result<(), String> {
    with_db(app, move |db| put(db, &store, &owner, &json)).await
}

#[tauri::command]
pub async fn library_copy_load(app: tauri::AppHandle) -> Result<Vec<StoredCopy>, String> {
    with_db(app, |db| load(db).map_err(|e| e.to_string())).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn copy(db: &Connection, store: &str) -> Option<Value> {
        load(db).unwrap().into_iter().find(|c| c.store == store).map(|c| serde_json::from_str(&c.json).unwrap())
    }

    #[test]
    fn copies_come_back_as_they_were_and_follow_removals() {
        let mut db = open(Path::new(":memory:")).unwrap();
        let progress = r#"{"tmdb:tv:1":{"position":12.5,"updatedAt":1700000000000},"anilist:2":{"position":3}}"#;
        let list = r#"[{"media":{"key":"b"},"addedAt":2},{"media":{"key":"a"},"addedAt":1},{"media":{"key":"b"}}]"#;
        put(&mut db, "progress", "", progress).unwrap();
        put(&mut db, "list", "u1", list).unwrap();
        put(&mut db, "sort", "", r#""newest""#).unwrap();
        assert_eq!(copy(&db, "progress"), serde_json::from_str(progress).ok());
        assert_eq!(copy(&db, "list"), serde_json::from_str(list).ok());
        assert_eq!(copy(&db, "sort"), Some(Value::from("newest")));
        assert_eq!(load(&db).unwrap()[0].owner, "u1");

        let fewer = r#"{"anilist:2":{"position":9}}"#;
        put(&mut db, "progress", "", fewer).unwrap();
        assert_eq!(copy(&db, "progress"), serde_json::from_str(fewer).ok());
        // Signed out: the copy empties with it.
        put(&mut db, "progress", "", "{}").unwrap();
        assert_eq!(copy(&db, "progress"), None);
        assert!(put(&mut db, "progress", "", "{oops").is_err());
    }

    #[test]
    fn a_damaged_file_starts_afresh() {
        let p = std::env::temp_dir().join(format!("abx-library-{}.db", std::process::id()));
        let wal = sidecar_path(&p, "-wal");
        let shm = sidecar_path(&p, "-shm");
        std::fs::write(&p, [7u8; 4096]).unwrap();
        std::fs::write(&wal, [9u8; 1024]).unwrap();
        std::fs::write(&shm, [9u8; 512]).unwrap();
        let mut db = open_or_reset(&p).unwrap();
        put(&mut db, "progress", "", r#"{"a":1}"#).unwrap();
        assert!(copy(&db, "progress").is_some());
        drop(db);
        let _ = std::fs::remove_file(&p);
        let _ = std::fs::remove_file(&wal);
        let _ = std::fs::remove_file(&shm);
    }
}
