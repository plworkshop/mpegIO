//! Local crash reports.
//!
//! A panic — or an error the UI reports — is saved as a small JSON file in the app's log
//! folder. Nothing is sent anywhere: on the next launch the user sees the report and can
//! copy it or delete it. Reports never carry file names or paths: every text field goes
//! through [`scrub`], which removes paths, the home folder and the names of the files the
//! user loaded.

use std::fs;
use std::io::Write;
use std::panic::PanicHookInfo;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, OnceLock, PoisonError, TryLockError};
use std::time::{SystemTime, UNIX_EPOCH};

use mpegio_core::WORKER_THREAD_PREFIX;
use serde::{Deserialize, Serialize};

/// Reports kept on disk; older ones are deleted.
const KEEP: usize = 10;
/// Longest message / detail stored (characters).
const MAX_MESSAGE: usize = 2_000;
const MAX_DETAIL: usize = 8_000;
/// UI errors saved per session (an error in a render loop must not fill the disk).
const MAX_UI_REPORTS: u32 = 5;
/// Names of loaded files remembered for scrubbing.
const MAX_NAMES: usize = 4_096;

const PATH: &str = "<path>";
const FILE: &str = "<file>";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// The app itself panicked.
    App,
    /// A conversion job panicked; the job failed, the app kept running.
    Job,
    /// The interface hit an error.
    Ui,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashReport {
    pub id: String,
    /// Unix time, seconds.
    pub when: u64,
    pub source: Source,
    pub version: String,
    /// e.g. "windows x86_64".
    pub platform: String,
    pub message: String,
    /// Source location of a panic, e.g. "crates/mpegio-core/src/photo.rs:120:9".
    pub location: Option<String>,
    /// UI errors: the (scrubbed) stack.
    pub detail: Option<String>,
}

static DIR: OnceLock<PathBuf> = OnceLock::new();
static NAMES: Mutex<Vec<String>> = Mutex::new(Vec::new());
static UI_REPORTS: AtomicU32 = AtomicU32::new(0);
static SEQ: AtomicU32 = AtomicU32::new(0);

/// Sets the report folder, trims old reports and installs the panic hook.
pub fn init(dir: PathBuf) {
    prune_in(&dir, KEEP);
    if DIR.set(dir).is_err() {
        return; // already initialised
    }
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(dir) = DIR.get() {
            let _ = save_in(dir, &from_panic(info));
        }
        previous(info);
    }));
}

/// The report folder (None before `init`).
pub fn dir() -> Option<&'static Path> {
    DIR.get().map(PathBuf::as_path)
}

/// Remembers the names of loaded files, so reports can leave them out.
pub fn remember_names<'a>(names: impl IntoIterator<Item = &'a str>) {
    let mut known = NAMES.lock().unwrap_or_else(PoisonError::into_inner);
    for name in names {
        let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
        for candidate in [name, stem] {
            if candidate.chars().count() >= 3 && !known.iter().any(|k| k == candidate) {
                known.push(candidate.to_owned());
            }
        }
    }
    let excess = known.len().saturating_sub(MAX_NAMES);
    known.drain(..excess);
}

/// Saved reports, newest first.
pub fn list() -> Vec<CrashReport> {
    dir().map(list_in).unwrap_or_default()
}

pub fn clear() {
    if let Some(dir) = dir() {
        clear_in(dir);
    }
}

/// Saves an error from the interface (rate-limited per session).
pub fn report_ui(message: &str, detail: Option<&str>) {
    if UI_REPORTS.fetch_add(1, Ordering::Relaxed) >= MAX_UI_REPORTS {
        return;
    }
    let Some(dir) = dir() else { return };
    let names = known_names();
    let report = new_report(
        Source::Ui,
        scrub(&clip(message, MAX_MESSAGE), &names),
        None,
        detail.map(|d| scrub(&clip(d, MAX_DETAIL), &names)),
    );
    if let Err(err) = save_in(dir, &report) {
        eprintln!("mpegIO: crash report not saved: {err}");
    }
}

fn from_panic(info: &PanicHookInfo<'_>) -> CrashReport {
    let job = std::thread::current().name().is_some_and(|n| n.starts_with(WORKER_THREAD_PREFIX));
    let message = info.payload_as_str().unwrap_or("panic with a non-text payload");
    let location = info.location().map(|l| format!("{}:{}:{}", short_location(l.file()), l.line(), l.column()));
    let names = known_names();
    new_report(
        if job { Source::Job } else { Source::App },
        scrub(&clip(message, MAX_MESSAGE), &names),
        location,
        None,
    )
}

/// Names for scrubbing. Never blocks: a panic can happen while the list is being updated.
fn known_names() -> Vec<String> {
    match NAMES.try_lock() {
        Ok(names) => names.clone(),
        Err(TryLockError::Poisoned(names)) => names.into_inner().clone(),
        Err(TryLockError::WouldBlock) => Vec::new(),
    }
}

fn new_report(source: Source, message: String, location: Option<String>, detail: Option<String>) -> CrashReport {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    CrashReport {
        // Zero-padded, so file names sort by time.
        id: format!("{:015}-{}-{seq:06}", now.as_millis(), std::process::id()),
        when: now.as_secs(),
        source,
        version: env!("CARGO_PKG_VERSION").to_owned(),
        platform: format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
        message,
        location,
        detail,
    }
}

fn clip(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_owned(),
    }
}

// ---------- storage ----------

fn save_in(dir: &Path, report: &CrashReport) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    let json = serde_json::to_vec_pretty(report).map_err(std::io::Error::other)?;
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join(format!("{}.json", report.id)))?
        .write_all(&json)
}

/// Report files, newest first.
fn report_files(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e == "json") && p.is_file())
        .collect();
    files.sort();
    files.reverse();
    files
}

fn list_in(dir: &Path) -> Vec<CrashReport> {
    report_files(dir)
        .into_iter()
        .take(KEEP)
        .filter_map(|p| fs::read(p).ok())
        .filter_map(|bytes| serde_json::from_slice(&bytes).ok())
        .collect()
}

fn prune_in(dir: &Path, keep: usize) {
    for old in report_files(dir).into_iter().skip(keep) {
        let _ = fs::remove_file(old);
    }
}

fn clear_in(dir: &Path) {
    prune_in(dir, 0);
}

// ---------- scrubbing ----------

/// Shortens a panic location to something without the build machine's paths:
/// dependencies → "crate-1.2.3/src/lib.rs", workspace files stay relative, anything else
/// absolute → just the file name.
fn short_location(file: &str) -> String {
    let file = file.replace('\\', "/");
    if let Some((_, rest)) = file.split_once("/registry/src/") {
        // rest = "index.crates.io-<hash>/crate-1.2.3/src/lib.rs"
        return rest.split_once('/').map_or(rest, |(_, r)| r).to_owned();
    }
    if let Some(pos) = file.find("/library/") {
        return format!("std{}", &file[pos..]);
    }
    let absolute = file.starts_with('/') || file.as_bytes().get(1) == Some(&b':');
    if absolute {
        return file.rsplit('/').next().unwrap_or(FILE).to_owned();
    }
    file
}

/// Removes file names, the home folder and anything that looks like a path.
fn scrub(text: &str, names: &[String]) -> String {
    let mut out = text.to_owned();
    // Longest first, so "photo.jpg" goes before its stem "photo".
    let mut names: Vec<&String> = names.iter().collect();
    names.sort_by_key(|n| std::cmp::Reverse(n.len()));
    for name in names {
        if out.contains(name.as_str()) {
            out = out.replace(name.as_str(), FILE);
        }
    }
    redact_paths(&out)
}

fn redact_paths(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if path_starts_at(&chars, i) {
            let mut end = i;
            while end < chars.len() && !path_ends_at(&chars, end) {
                end += 1;
            }
            out.push_str(PATH);
            i = end;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

fn path_starts_at(c: &[char], i: usize) -> bool {
    let at = |k: usize| c.get(k).copied();
    let boundary = i == 0 || !c[i - 1].is_alphanumeric();
    let sep = |ch: Option<char>| matches!(ch, Some('\\' | '/'));
    // C:\… or C:/…
    if boundary && c[i].is_ascii_alphabetic() && at(i + 1) == Some(':') && sep(at(i + 2)) {
        return true;
    }
    // \\server\share or \\?\C:\…
    if boundary && c[i] == '\\' && at(i + 1) == Some('\\') {
        return true;
    }
    // ~/… or ~\…
    if boundary && c[i] == '~' && sep(at(i + 1)) {
        return true;
    }
    // /Users/…, /home/…, /var/… — a slash after a space, quote or bracket, followed by a
    // word and another slash.
    if c[i] == '/' && (i == 0 || matches!(c[i - 1], ' ' | '"' | '\'' | '`' | '(' | '[' | '=' | '\t' | '\n')) {
        let mut k = i + 1;
        while k < c.len() && (c[k].is_alphanumeric() || matches!(c[k], '.' | '_' | '-')) {
            k += 1;
        }
        return k > i + 1 && at(k) == Some('/');
    }
    false
}

/// Paths can contain spaces, so they end only at quotes, line breaks, a few characters
/// that are invalid in Windows names, or ": " (as in "C:\a\b.jpg: access denied").
fn path_ends_at(c: &[char], i: usize) -> bool {
    matches!(c[i], '"' | '\'' | '`' | '\n' | '\r' | '\t' | '<' | '>' | '|' | '*' | '?')
        || (c[i] == ':' && c.get(i + 1) == Some(&' '))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(text: &str) -> String {
        scrub(text, &[])
    }

    #[test]
    fn paths_are_removed() {
        assert_eq!(s(r#"failed to open "C:\Users\anna\My Photos\beach.jpg""#), r#"failed to open "<path>""#);
        assert_eq!(s(r"C:\Users\anna\clip (1).mp4: access denied"), "<path>: access denied");
        assert_eq!(s("cannot read D:/media/x.png"), "cannot read <path>");
        assert_eq!(s(r"\\nas\share\a.mov not found"), "<path>");
        assert_eq!(s("in /Users/anna/Movies/a.mov"), "in <path>");
        assert_eq!(s("at ~/Pictures/a.png"), "at <path>");
        assert_eq!(s("open 'file:///C:/x/y.jpg'"), "open 'file:///<path>'");
    }

    #[test]
    fn ordinary_text_is_kept() {
        for text in [
            "called `Option::unwrap()` on a `None` value",
            "index out of bounds: the len is 3 but the index is 7",
            "H.264/AVC at 1/2 speed",
            "ratio 16:9 and time 12:30",
            "TypeError: x is undefined at http://tauri.localhost/assets/index.js:1:200",
        ] {
            assert_eq!(s(text), text);
        }
    }

    #[test]
    fn loaded_file_names_are_removed() {
        let names = vec!["Chibi Raptor.png".to_owned(), "Chibi Raptor".to_owned()];
        assert_eq!(scrub("bad pixel in Chibi Raptor.png", &names), "bad pixel in <file>");
        assert_eq!(scrub("decoding Chibi Raptor failed", &names), "decoding <file> failed");
    }

    #[test]
    fn locations_lose_machine_paths() {
        assert_eq!(
            short_location(r"C:\Users\anna\.cargo\registry\src\index.crates.io-1949cf8c6b5b557f\image-0.25.6\src\io.rs"),
            "image-0.25.6/src/io.rs"
        );
        assert_eq!(short_location(r"crates\mpegio-core\src\photo.rs"), "crates/mpegio-core/src/photo.rs");
        assert_eq!(
            short_location("/rustc/abc123/library/core/src/option.rs"),
            "std/library/core/src/option.rs"
        );
        assert_eq!(short_location(r"C:\build\other\thing.rs"), "thing.rs");
    }

    #[test]
    fn reports_are_saved_listed_pruned_and_cleared() {
        let dir = std::env::temp_dir().join(format!("mpegio-crash-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        for n in 0..(KEEP + 3) {
            let report = new_report(Source::App, format!("boom {n}"), None, None);
            assert!(save_in(&dir, &report).is_ok());
        }
        let listed = list_in(&dir);
        assert_eq!(listed.len(), KEEP);
        assert_eq!(listed[0].message, format!("boom {}", KEEP + 2), "newest first");

        prune_in(&dir, KEEP);
        assert_eq!(report_files(&dir).len(), KEEP);
        clear_in(&dir);
        assert!(report_files(&dir).is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn long_text_is_clipped() {
        let long = "é".repeat(MAX_MESSAGE + 50);
        assert_eq!(clip(&long, MAX_MESSAGE).chars().count(), MAX_MESSAGE + 1);
    }
}
