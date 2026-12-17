//! Output file naming: never overwrite, never write onto the input.

use std::path::{Path, PathBuf};

const MAX_ATTEMPTS: u32 = 10_000;

/// Picks a free output path: `<dir>/<stem><suffix>.<ext>`, then `… (1).<ext>`, `(2)`, …
///
/// `dir` defaults to the input's folder. `suffix` (e.g. "-instagram-story") is sanitized to
/// letters, digits, `-` and `_`. `taken` reports names that must not be used (existing
/// files, outputs reserved by other queued jobs).
pub fn free_output_path(
    input: &Path,
    dir: Option<&Path>,
    ext: &str,
    suffix: Option<&str>,
    taken: impl Fn(&Path) -> bool,
) -> Option<PathBuf> {
    let dir = dir.or_else(|| input.parent())?;
    let suffix: String = suffix
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(48)
        .collect();
    let stem = format!("{}{suffix}", input.file_stem()?.to_string_lossy());
    let candidate = |n: u32| {
        let name = if n == 0 { format!("{stem}.{ext}") } else { format!("{stem} ({n}).{ext}") };
        dir.join(name)
    };
    (0..MAX_ATTEMPTS).map(candidate).find(|path| !same_file_name(path, input) && !taken(path))
}

/// Same folder (component-wise, so `/` vs `\` doesn't matter) and same file name —
/// case-insensitively on Windows, where "clip.MP4" and "clip.mp4" are one file.
fn same_file_name(a: &Path, b: &Path) -> bool {
    let name = |p: &Path| {
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if cfg!(windows) { name.to_lowercase() } else { name }
    };
    a.parent() == b.parent() && name(a) == name(b)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn uses_the_plain_name_when_free() {
        let out = free_output_path(Path::new("/m/clip.mov"), None, "mp4", None, |_| false).unwrap();
        assert_eq!(out, Path::new("/m/clip.mp4"));
    }

    #[test]
    fn numbers_around_taken_names_and_the_input_itself() {
        let taken = |p: &Path| p.ends_with("clip.mp4") || p.ends_with("clip (1).mp4");
        let out = free_output_path(Path::new("/m/clip.mov"), None, "mp4", None, taken).unwrap();
        assert_eq!(out, Path::new("/m/clip (2).mp4"));

        let same_format = free_output_path(Path::new("/m/song.mp3"), None, "mp3", None, |_| false).unwrap();
        assert_eq!(same_format, Path::new("/m/song (1).mp3"));
    }

    #[test]
    fn appends_a_sanitized_suffix() {
        let out = free_output_path(Path::new("/m/photo.heic"), None, "jpg", Some("-x-post/../evil"), |_| false).unwrap();
        assert_eq!(out, Path::new("/m/photo-x-postevil.jpg"));
    }

    #[test]
    fn honors_a_chosen_folder() {
        let out = free_output_path(Path::new("/m/a.wav"), Some(Path::new("/exports")), "flac", None, |_| false).unwrap();
        assert_eq!(out, Path::new("/exports/a.flac"));
    }
}
