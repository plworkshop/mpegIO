//! Recent projects and the last editing session, kept in the app's config folder.
//!
//! Like project files, both hold paths and are read and written only here; the interface
//! gets names and fresh file ids. Both files are treated as untrusted on reading (size caps,
//! list caps, local paths only) — anything could have written to the config folder.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::project;

/// Most recent projects remembered.
pub const MAX_RECENT: usize = 8;
/// Most editors a session restores.
pub const MAX_EDITORS: usize = 12;
const MAX_BYTES: u64 = 16 << 20;
const SESSION_FORMAT: &str = "mpegIO session";
const VERSION: u32 = 1;

/// Writes next to the target, then swaps it in.
fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    if json.len() as u64 > MAX_BYTES {
        return Err("Too large to save".into());
    }
    let tmp = path.with_extension("json.tmp");
    path.parent()
        .map_or(Ok(()), fs::create_dir_all)
        .and_then(|()| fs::write(&tmp, json))
        .and_then(|()| fs::rename(&tmp, path))
        .map_err(|e| {
            let _ = fs::remove_file(&tmp);
            e.to_string()
        })
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    if fs::metadata(path).ok()?.len() > MAX_BYTES {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

// ---------- recent projects ----------

/// The remembered project paths, newest first (local paths only, capped).
pub fn load_recent(path: &Path) -> Vec<PathBuf> {
    let mut list: Vec<PathBuf> = read_json(path).unwrap_or_default();
    list.retain(|p| project::is_local(p));
    list.truncate(MAX_RECENT);
    list
}

pub fn save_recent(path: &Path, list: &[PathBuf]) {
    if let Err(err) = write_json(path, &list) {
        eprintln!("mpegIO: recent projects not saved: {err}");
    }
}

/// Puts `project` first (once).
pub fn remember(list: &mut Vec<PathBuf>, project: &Path) {
    list.retain(|p| !same_path(p, project));
    list.insert(0, project.to_path_buf());
    list.truncate(MAX_RECENT);
}

fn same_path(a: &Path, b: &Path) -> bool {
    if cfg!(windows) {
        a.as_os_str().eq_ignore_ascii_case(b.as_os_str())
    } else {
        a == b
    }
}

// ---------- the last session ----------

/// One open editor, as it was.
#[derive(Serialize, Deserialize, Clone)]
pub struct SessionEditor {
    /// Main file first, then every other file the edit uses (like a project).
    pub files: Vec<PathBuf>,
    /// For work files (a video's frame, the sound of an edit): the folder of the file they
    /// came from, so exports still land there.
    #[serde(default)]
    pub homes: Vec<Option<PathBuf>>,
    /// Editor state, opaque here (files appear as indexes into `files`).
    pub studio: serde_json::Value,
    /// The project file the editor saves to, if any.
    #[serde(default)]
    pub project: Option<PathBuf>,
    /// Changes not saved to a project.
    #[serde(default)]
    pub dirty: bool,
    /// Tab name when it isn't the file's own.
    #[serde(default)]
    pub label: Option<String>,
    /// An audio editor's video editor, by position in the session.
    #[serde(default)]
    pub linked_to: Option<usize>,
}

#[derive(Serialize, Deserialize)]
pub struct SessionFile {
    pub format: String,
    pub version: u32,
    pub editors: Vec<SessionEditor>,
}

pub fn save_session(path: &Path, editors: Vec<SessionEditor>) -> Result<(), String> {
    if editors.is_empty() {
        let _ = fs::remove_file(path);
        return Ok(());
    }
    write_json(path, &SessionFile { format: SESSION_FORMAT.into(), version: VERSION, editors })
}

/// The saved session's editors, cleaned: capped, local paths only, links in range.
pub fn load_session(path: &Path) -> Vec<SessionEditor> {
    let Some(file) = read_json::<SessionFile>(path) else { return Vec::new() };
    if file.format != SESSION_FORMAT || file.version > VERSION {
        return Vec::new();
    }
    let mut editors: Vec<SessionEditor> = file
        .editors
        .into_iter()
        .filter(|e| !e.files.is_empty() && e.files.len() <= project::MAX_FILES)
        .take(MAX_EDITORS)
        .collect();
    let count = editors.len();
    for (i, e) in editors.iter_mut().enumerate() {
        e.homes.resize(e.files.len(), None);
        for home in &mut e.homes {
            if home.as_deref().is_some_and(|h| !project::is_local(h)) {
                *home = None;
            }
        }
        if e.project.as_deref().is_some_and(|p| !project::is_local(p)) {
            e.project = None;
        }
        e.label = e.label.take().map(|l| l.chars().take(80).collect());
        e.linked_to = e.linked_to.filter(|&j| j < count && j != i);
    }
    editors
}

/// Every file the saved session uses (so start-up cleanup keeps them).
pub fn session_files(editors: &[SessionEditor]) -> HashSet<PathBuf> {
    editors.iter().flat_map(|e| e.files.iter().cloned()).collect()
}

/// Empties the work folder except for `keep`.
pub fn clean_work_dir(dir: &Path, keep: &HashSet<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if !keep.contains(&path) {
            let _ = if path.is_dir() { fs::remove_dir_all(&path) } else { fs::remove_file(&path) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mpegio-session-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap_or_default();
        dir
    }

    #[test]
    fn recent_list_moves_to_front_and_is_capped() {
        let dir = temp("recent");
        let mut list = Vec::new();
        for i in 0..12 {
            remember(&mut list, &dir.join(format!("p{i}.mpegio")));
        }
        remember(&mut list, &dir.join("p5.mpegio"));
        assert_eq!(list.len(), MAX_RECENT);
        assert_eq!(list[0], dir.join("p5.mpegio"));
        assert_eq!(list.iter().filter(|p| p.ends_with("p5.mpegio")).count(), 1);

        let file = dir.join("recent.json");
        let mut stored = list.clone();
        stored.push(PathBuf::from(r"\\attacker\share\x.mpegio"));
        save_recent(&file, &stored);
        let back = load_recent(&file);
        assert_eq!(back, list, "network paths are dropped, the list is capped");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn session_round_trip_is_cleaned() {
        let dir = temp("session");
        let file = dir.join("session.json");
        let editor = |linked_to| SessionEditor {
            files: vec![dir.join("clip.mp4")],
            homes: vec![],
            studio: serde_json::json!({ "kind": "video" }),
            project: Some(PathBuf::from(r"\\attacker\share\p.mpegio")),
            dirty: true,
            label: Some("x".repeat(500)),
            linked_to,
        };
        assert!(save_session(&file, vec![editor(Some(1)), editor(Some(7)), editor(Some(2))]).is_ok());
        let back = load_session(&file);
        assert_eq!(back.len(), 3);
        assert_eq!(back[0].linked_to, Some(1));
        assert_eq!(back[1].linked_to, None, "out of range");
        assert_eq!(back[2].linked_to, None, "not itself");
        assert_eq!(back[0].homes.len(), 1);
        assert_eq!(back[0].label.as_ref().map(|l| l.chars().count()), Some(80));
        if cfg!(windows) {
            assert!(back[0].project.is_none(), "network project paths are dropped");
        }
        assert!(save_session(&file, Vec::new()).is_ok());
        assert!(!file.exists(), "an empty session removes the file");

        fs::write(&file, b"{ broken").unwrap_or_default();
        assert!(load_session(&file).is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn work_dir_cleanup_keeps_session_files() {
        let dir = temp("work");
        let keep = dir.join("clip frame.png");
        let old = dir.join("old.wav");
        fs::write(&keep, b"x").unwrap_or_default();
        fs::write(&old, b"x").unwrap_or_default();
        clean_work_dir(&dir, &HashSet::from([keep.clone()]));
        assert!(keep.exists());
        assert!(!old.exists());
        let _ = fs::remove_dir_all(dir);
    }
}
