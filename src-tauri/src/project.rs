//! Project files (`.mpegio`): the editor's state plus the files it uses.
//!
//! The interface never sees paths, so the project's file list is written and read here:
//! the UI sends file *ids* and an opaque editor state that refers to files by their
//! position in that list. Opening a project registers its files again (only real media
//! files pass) and hands the UI fresh ids in the same order.

use std::fs;
use std::path::{Path, PathBuf};

use mpegio_core::{InspectLimits, inspect_paths};
use serde::{Deserialize, Serialize};

/// Largest project file read or written.
pub const MAX_BYTES: u64 = 4 << 20;
/// Most files a project may refer to.
pub const MAX_FILES: usize = 64;
pub const EXTENSION: &str = "mpegio";
const FORMAT: &str = "mpegIO project";
const VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
pub struct ProjectFile {
    pub format: String,
    pub version: u32,
    /// The editor's main file first, then every other file it uses.
    pub files: Vec<PathBuf>,
    /// Editor state, opaque to Rust (files appear as indexes into `files`).
    pub studio: serde_json::Value,
}

impl ProjectFile {
    pub fn new(files: Vec<PathBuf>, studio: serde_json::Value) -> Self {
        Self { format: FORMAT.into(), version: VERSION, files, studio }
    }
}

/// Writes next to the target, then swaps it in (never a half-written project).
pub fn write(path: &Path, project: &ProjectFile) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(project).map_err(|e| e.to_string())?;
    if json.len() as u64 > MAX_BYTES {
        return Err("This project is too large to save".into());
    }
    let tmp = path.with_extension("mpegio.tmp");
    fs::write(&tmp, json)
        .and_then(|()| fs::rename(&tmp, path))
        .map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("The project could not be saved: {e}")
        })
}

pub fn read(path: &Path) -> Result<ProjectFile, String> {
    let size = fs::metadata(path).map_err(|e| e.to_string())?.len();
    if size > MAX_BYTES {
        return Err("This project file is too large".into());
    }
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    let project: ProjectFile = serde_json::from_slice(&bytes).map_err(|_| "This isn't an mpegIO project".to_owned())?;
    if project.format != FORMAT {
        return Err("This isn't an mpegIO project".into());
    }
    if project.version > VERSION {
        return Err("This project was made by a newer mpegIO — please update".into());
    }
    if project.files.is_empty() || project.files.len() > MAX_FILES {
        return Err("This project lists no files, or too many".into());
    }
    Ok(project)
}

/// A path on a local drive. Project files can come from anywhere, and merely checking a
/// network path (`\\server\share\…`) makes Windows connect to that server and offer the
/// user's NTLM credentials — so network and device paths are refused before any file
/// system call. (Mapped drive letters are the user's own, already-made connections.)
pub fn is_local(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        match path.components().next() {
            Some(Component::Prefix(p)) => matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)),
            _ => false,
        }
    }
    #[cfg(not(windows))]
    {
        path.is_absolute()
    }
}

/// Each project file that is local, still there and a supported media file, in order;
/// `None` for the rest (moved, deleted, not media, or not on a local drive).
pub fn usable(files: &[PathBuf]) -> Vec<Option<mpegio_core::FileEntry>> {
    files
        .iter()
        .map(|p| {
            // Order matters: `is_local` must run before anything touches the path.
            if !is_local(p) || !p.is_file() {
                return None;
            }
            inspect_paths(std::slice::from_ref(p), &InspectLimits::default()).files.into_iter().next()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn only_local_drive_paths_are_opened() {
        for remote in [r"\\attacker\share\clip.mp4", r"\\?\UNC\attacker\share\clip.mp4", r"\\.\pipe\x.mp4", r"\\?\GLOBALROOT\x.mp4", "clip.mp4", r"\clip.mp4"] {
            assert!(!is_local(Path::new(remote)), "{remote}");
        }
        for local in [r"C:\Users\me\clip.mp4", r"\\?\D:\media\clip.mp4"] {
            assert!(is_local(Path::new(local)), "{local}");
        }
        // A network entry in a project is simply missing — never looked up.
        assert_eq!(usable(&[PathBuf::from(r"\\attacker\share\clip.mp4")]), vec![None]);
    }

    #[test]
    fn round_trip_and_rejects_foreign_files() {
        let dir = std::env::temp_dir().join(format!("mpegio-project-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap_or_default();
        let clip = dir.join("clip.mp4");
        fs::write(&clip, b"not really a video").unwrap_or_default();
        let notes = dir.join("notes.txt");
        fs::write(&notes, b"secret").unwrap_or_default();

        let path = dir.join("edit.mpegio");
        let project = ProjectFile::new(vec![clip.clone(), notes.clone(), dir.join("gone.wav")], serde_json::json!({ "v": 1 }));
        assert!(write(&path, &project).is_ok());
        let back = read(&path).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(back.files, project.files);
        assert_eq!(back.studio, serde_json::json!({ "v": 1 }));

        // Only existing media files come back: the text file and the missing one don't.
        let found = usable(&back.files);
        assert!(found[0].is_some());
        assert!(found[1].is_none(), "a non-media path in a project is not opened");
        assert!(found[2].is_none());

        fs::write(&path, br#"{"format":"something else","version":1,"files":["a"],"studio":{}}"#).unwrap_or_default();
        assert!(read(&path).is_err());
        fs::write(&path, b"{ broken").unwrap_or_default();
        assert!(read(&path).is_err());
        let _ = fs::remove_dir_all(dir);
    }
}
