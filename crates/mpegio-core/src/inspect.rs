//! Turns what the user dropped (files and folders) into a list of media files.
//!
//! Inputs are untrusted: folders can be huge, contain link loops or unreadable entries.
//! The walk is bounded by [`InspectLimits`], never follows links inside folders and
//! never fails as a whole — problems are reported per path in [`InspectReport::skipped`].

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::MediaKind;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InspectLimits {
    /// Stop collecting after this many media files.
    pub max_files: usize,
    /// How deep to descend into dropped folders (0 = only the folder's own files).
    pub max_depth: usize,
}

impl Default for InspectLimits {
    fn default() -> Self {
        Self { max_files: 5_000, max_depth: 6 }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: PathBuf,
    pub name: String,
    /// Lowercase, without the dot.
    pub extension: String,
    pub kind: MediaKind,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SkipReason {
    /// Not an image, video or audio file mpegIO understands.
    Unsupported,
    /// The path no longer exists or cannot be read.
    Unreadable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Skipped {
    pub path: PathBuf,
    pub reason: SkipReason,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectReport {
    pub files: Vec<FileEntry>,
    /// Items the user dropped directly that could not be used.
    pub skipped: Vec<Skipped>,
    /// Non-media files found inside dropped folders (counted, not listed — folders are noisy).
    pub ignored_in_folders: usize,
    /// True when `max_files` was reached and some files were left out.
    pub truncated: bool,
}

/// Inspects dropped paths. Files are classified by extension; folders are walked
/// (sorted by name, hidden entries and links skipped) within `limits`.
pub fn inspect_paths<I, P>(paths: I, limits: &InspectLimits) -> InspectReport
where
    I: IntoIterator<Item = P>,
    P: AsRef<Path>,
{
    let mut walk = Walk { limits: *limits, report: InspectReport::default(), seen: HashSet::new() };
    for path in paths {
        if walk.full() {
            break;
        }
        walk.root(path.as_ref());
    }
    walk.report
}

struct Walk {
    limits: InspectLimits,
    report: InspectReport,
    seen: HashSet<PathBuf>,
}

impl Walk {
    fn full(&mut self) -> bool {
        if self.report.files.len() >= self.limits.max_files {
            self.report.truncated = true;
            return true;
        }
        false
    }

    fn root(&mut self, path: &Path) {
        // A dropped item itself may be a link (e.g. a desktop shortcut target), so follow it here.
        match fs::metadata(path) {
            Ok(meta) if meta.is_dir() => self.dir(path, 0),
            Ok(meta) if meta.is_file() => {
                if !self.file(path, meta.len()) {
                    self.skip(path, SkipReason::Unsupported);
                }
            }
            Ok(_) => self.skip(path, SkipReason::Unsupported),
            Err(_) => self.skip(path, SkipReason::Unreadable),
        }
    }

    fn dir(&mut self, dir: &Path, depth: usize) {
        let Ok(read) = fs::read_dir(dir) else {
            if depth == 0 {
                self.skip(dir, SkipReason::Unreadable);
            }
            return;
        };
        let mut entries: Vec<_> = read.filter_map(Result::ok).collect();
        entries.sort_by_key(|e| e.file_name());

        for entry in entries {
            if self.full() {
                return;
            }
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            // `DirEntry::file_type` does not follow links: links and junctions inside
            // folders are skipped, which rules out loops and escaping the dropped folder.
            let Ok(file_type) = entry.file_type() else { continue };
            let path = entry.path();
            if file_type.is_dir() {
                if depth < self.limits.max_depth {
                    self.dir(&path, depth + 1);
                }
            } else if file_type.is_file() {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                if !self.file(&path, size) {
                    self.report.ignored_in_folders += 1;
                }
            }
        }
    }

    /// Records a media file; returns false if the file is not a supported media type.
    fn file(&mut self, path: &Path, size_bytes: u64) -> bool {
        let extension = path
            .extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        let Some(kind) = MediaKind::from_extension(&extension) else {
            return false;
        };
        if self.seen.insert(path.to_path_buf()) {
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            self.report.files.push(FileEntry { path: path.to_path_buf(), name, extension, kind, size_bytes });
        }
        true
    }

    fn skip(&mut self, path: &Path, reason: SkipReason) {
        self.report.skipped.push(Skipped { path: path.to_path_buf(), reason });
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    /// Minimal self-cleaning temp dir (avoids a dependency for tests).
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static N: AtomicUsize = AtomicUsize::new(0);
            let dir = std::env::temp_dir().join(format!(
                "mpegio-test-{}-{}",
                std::process::id(),
                N.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn touch(&self, rel: &str, bytes: usize) -> PathBuf {
            let path = self.0.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, vec![0u8; bytes]).unwrap();
            path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn names(report: &InspectReport) -> Vec<&str> {
        report.files.iter().map(|f| f.name.as_str()).collect()
    }

    #[test]
    fn classifies_dropped_files_and_reports_unusable_ones() {
        let tmp = TempDir::new();
        let photo = tmp.touch("Photo.JPG", 10);
        let song = tmp.touch("song.flac", 20);
        let doc = tmp.touch("notes.txt", 5);
        let missing = tmp.0.join("gone.mp4");

        let report = inspect_paths([&photo, &song, &doc, &missing], &InspectLimits::default());

        assert_eq!(names(&report), ["Photo.JPG", "song.flac"]);
        assert_eq!(report.files[0].kind, MediaKind::Image);
        assert_eq!(report.files[0].extension, "jpg");
        assert_eq!(report.files[0].size_bytes, 10);
        assert_eq!(report.files[1].kind, MediaKind::Audio);
        assert_eq!(
            report.skipped,
            [
                Skipped { path: doc, reason: SkipReason::Unsupported },
                Skipped { path: missing, reason: SkipReason::Unreadable },
            ]
        );
        assert!(!report.truncated);
    }

    #[test]
    fn walks_folders_sorted_skipping_hidden_and_counting_noise() {
        let tmp = TempDir::new();
        tmp.touch("b.mp4", 1);
        tmp.touch("a.png", 1);
        tmp.touch("readme.md", 1);
        tmp.touch(".hidden.png", 1);
        tmp.touch(".cache/c.png", 1);
        tmp.touch("sub/c.wav", 1);

        let report = inspect_paths([&tmp.0], &InspectLimits::default());

        assert_eq!(names(&report), ["a.png", "b.mp4", "c.wav"]);
        assert_eq!(report.ignored_in_folders, 1);
        assert!(report.skipped.is_empty());
    }

    #[test]
    fn respects_depth_and_file_limits() {
        let tmp = TempDir::new();
        tmp.touch("1.png", 1);
        tmp.touch("deep/2.png", 1);
        tmp.touch("deep/deeper/3.png", 1);

        let shallow = inspect_paths([&tmp.0], &InspectLimits { max_files: 100, max_depth: 1 });
        assert_eq!(names(&shallow), ["1.png", "2.png"]);

        let capped = inspect_paths([&tmp.0], &InspectLimits { max_files: 2, max_depth: 10 });
        assert_eq!(capped.files.len(), 2);
        assert!(capped.truncated);
    }

    #[test]
    fn deduplicates_a_file_dropped_twice() {
        let tmp = TempDir::new();
        let photo = tmp.touch("p.webp", 1);
        let report = inspect_paths([&photo, &photo, &tmp.0], &InspectLimits::default());
        assert_eq!(names(&report), ["p.webp"]);
    }
}
