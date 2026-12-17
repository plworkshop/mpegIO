//! FFmpeg integration through its command-line tools, each run as a separate process.
//!
//! Why processes instead of linked libraries: a malicious file that crashes a decoder
//! takes down only that process, never the app; the process can be killed and sandboxed;
//! FFmpeg updates by swapping binaries; and our code needs no unsafe FFI.

pub mod encoders;
pub mod peaks;
pub mod plan;
pub mod probe;
pub mod progress;
pub mod proxy;
pub mod thumbnail;
pub mod video_edit;

use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::{Error, Result};

/// Demuxers FFmpeg may use on user files. Playlist-like formats that can pull in other
/// files or URLs (hls, concat, …) are deliberately absent: a crafted "video" must not be
/// able to read local files into its output.
pub const DEMUXER_ALLOWLIST: &str = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,flv,mpeg,mpegts,\
mpegvideo,ogg,wav,w64,flac,mp3,aac,aiff,caf";

/// Caps captured output of short-lived tool runs.
const MAX_CAPTURE: u64 = 4 * 1024 * 1024;

/// Locations of the `ffmpeg` and `ffprobe` executables.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Toolchain {
    ffmpeg: PathBuf,
    ffprobe: PathBuf,
}

impl Toolchain {
    /// Uses `ffmpeg` and `ffprobe` from `dir`, if both exist there.
    pub fn in_dir(dir: &Path) -> Option<Self> {
        let exe = std::env::consts::EXE_SUFFIX;
        let ffmpeg = dir.join(format!("ffmpeg{exe}"));
        let ffprobe = dir.join(format!("ffprobe{exe}"));
        (ffmpeg.is_file() && ffprobe.is_file()).then_some(Self { ffmpeg, ffprobe })
    }

    /// Finds the tools on `PATH`. For development and tests only: an installed app must
    /// use its bundled binaries, never whatever happens to be on `PATH`.
    pub fn from_path_env() -> Option<Self> {
        let path = std::env::var_os("PATH")?;
        std::env::split_paths(&path).find_map(|dir| Self::in_dir(&dir))
    }

    pub fn ffmpeg_path(&self) -> &Path {
        &self.ffmpeg
    }

    /// First line of `ffmpeg -version`, e.g. "ffmpeg version 9.1-essentials_build-…".
    pub fn version(&self) -> Result<String> {
        let mut cmd = self.ffmpeg();
        cmd.args(["-hide_banner", "-version"]);
        let out = run_captured(cmd, Duration::from_secs(10))?;
        Ok(String::from_utf8_lossy(&out.stdout).lines().next().unwrap_or_default().to_owned())
    }

    pub(crate) fn ffmpeg(&self) -> Command {
        tool_command(&self.ffmpeg)
    }

    pub(crate) fn ffprobe(&self) -> Command {
        tool_command(&self.ffprobe)
    }
}

fn tool_command(program: &Path) -> Command {
    let mut cmd = Command::new(program);
    cmd.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Prefixes a path with `file:` so FFmpeg never reads it as a protocol, device or option.
pub(crate) fn file_url(path: &Path) -> OsString {
    let mut url = OsString::from("file:");
    url.push(path.as_os_str());
    url
}

/// The most useful line of FFmpeg's stderr for a user-facing error.
pub(crate) fn last_error_line(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr);
    let line = text.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("unknown error");
    line.chars().take(300).collect()
}

pub(crate) struct Captured {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// Runs a short-lived tool to completion; kills it after `timeout`. Output is capped.
pub(crate) fn run_captured(cmd: Command, timeout: Duration) -> Result<Captured> {
    run_captured_with_cap(cmd, timeout, MAX_CAPTURE)
}

/// Like [`run_captured`] with a custom cap on stdout (e.g. a decoded image).
pub(crate) fn run_captured_with_cap(mut cmd: Command, timeout: Duration, stdout_cap: u64) -> Result<Captured> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(Error::Spawn)?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let stdout = thread::spawn(move || read_capped_to(stdout, stdout_cap));
    let stderr = thread::spawn(move || read_capped(stderr));

    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if started.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Error::Timeout);
        }
        thread::sleep(Duration::from_millis(10));
    };
    Ok(Captured {
        status,
        stdout: stdout.join().unwrap_or_default(),
        stderr: stderr.join().unwrap_or_default(),
    })
}

/// Reads up to [`MAX_CAPTURE`] bytes, then drains the rest so the child never blocks.
pub(crate) fn read_capped(reader: Option<impl Read>) -> Vec<u8> {
    read_capped_to(reader, MAX_CAPTURE)
}

fn read_capped_to(reader: Option<impl Read>, cap: u64) -> Vec<u8> {
    let mut buf = Vec::new();
    if let Some(mut reader) = reader {
        let _ = reader.by_ref().take(cap).read_to_end(&mut buf);
        let _ = std::io::copy(&mut reader, &mut std::io::sink());
    }
    buf
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_url_prefixes_paths() {
        assert_eq!(file_url(Path::new("-y")), OsString::from("file:-y"));
        assert_eq!(file_url(Path::new(r"C:\a b\c.mp4")), OsString::from(r"file:C:\a b\c.mp4"));
    }

    #[test]
    fn last_error_line_skips_blank_lines_and_truncates() {
        assert_eq!(last_error_line(b"first\nInvalid data found\n\n"), "Invalid data found");
        assert_eq!(last_error_line(b""), "unknown error");
        assert_eq!(last_error_line("x".repeat(1000).as_bytes()).len(), 300);
    }
}
