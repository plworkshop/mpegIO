//! Still frames from a video, for previews: one cover frame, or a filmstrip for the
//! editor's timeline.

use std::path::Path;
use std::time::Duration;

use super::probe::probe;
use super::{DEMUXER_ALLOWLIST, Toolchain, file_url, last_error_line, run_captured_with_cap};
use crate::photo::Preview;
use crate::{Error, Result};

const TIMEOUT: Duration = Duration::from_secs(20);
const MAX_BYTES: u64 = 16 << 20;

/// A JPEG frame from early in the video (10% in, at most 3 s), longer edge ≤ `max_edge`.
/// `width` / `height` are the video's display size (rotation applied).
pub fn video_frame(toolchain: &Toolchain, path: &Path, max_edge: u32) -> Result<Preview> {
    let info = probe(toolchain, path)?;
    let video = info.video.as_ref().ok_or_else(|| Error::Unsupported("This file has no video track".into()))?;
    let (width, height) = video.display_size();
    let at = info.duration_secs.map_or(0.0, |d| (d * 0.1).min(3.0));
    let (tw, th) = fit(width, height, max_edge);
    let jpeg = grab(toolchain, path, at, tw, th)?;
    Ok(Preview { width, height, jpeg })
}

/// Most frames a filmstrip may have.
pub const MAX_STRIP_FRAMES: u32 = 32;

/// Frames spread evenly over a video, for a timeline.
pub struct Filmstrip {
    /// Display size of the video (rotation applied).
    pub width: u32,
    pub height: u32,
    pub duration: f64,
    /// JPEGs, longer edge ≤ the requested size; a frame that could not be read is empty.
    pub frames: Vec<Vec<u8>>,
}

pub fn filmstrip(toolchain: &Toolchain, path: &Path, count: u32, max_edge: u32) -> Result<Filmstrip> {
    let info = probe(toolchain, path)?;
    let video = info.video.as_ref().ok_or_else(|| Error::Unsupported("This file has no video track".into()))?;
    let (width, height) = video.display_size();
    let duration = info.duration_secs.unwrap_or(0.0);
    let count = count.clamp(1, MAX_STRIP_FRAMES);
    let (tw, th) = fit(width, height, max_edge);
    let times: Vec<f64> = (0..count).map(|i| (f64::from(i) + 0.5) / f64::from(count) * duration).collect();

    // A few FFmpeg processes at once: each one seeks to its frame and decodes a little.
    let mut frames = vec![Vec::new(); times.len()];
    for (chunk_times, chunk_frames) in times.chunks(4).zip(frames.chunks_mut(4)) {
        std::thread::scope(|scope| {
            for (at, slot) in chunk_times.iter().zip(chunk_frames.iter_mut()) {
                scope.spawn(move || *slot = grab(toolchain, path, *at, tw, th).unwrap_or_default());
            }
        });
    }
    Ok(Filmstrip { width, height, duration, frames })
}

fn grab(toolchain: &Toolchain, path: &Path, at: f64, tw: u32, th: u32) -> Result<Vec<u8>> {
    let mut cmd = toolchain.ffmpeg();
    cmd.args(["-hide_banner", "-nostdin", "-loglevel", "error", "-ss"])
        .arg(format!("{:.3}", at.max(0.0)))
        .args(["-protocol_whitelist", "file", "-format_whitelist", DEMUXER_ALLOWLIST, "-i"])
        .arg(file_url(path))
        .args(["-map", "0:V:0", "-frames:v", "1", "-vf"])
        .arg(format!("scale={tw}:{th}:flags=bicubic"))
        .args(["-c:v", "mjpeg", "-q:v", "4", "-f", "image2pipe", "pipe:1"]);
    let out = run_captured_with_cap(cmd, TIMEOUT, MAX_BYTES)?;
    if !out.status.success() || out.stdout.is_empty() {
        return Err(Error::Probe(last_error_line(&out.stderr)));
    }
    Ok(out.stdout)
}

/// Size scaled to fit `max_edge` (even numbers, never upscaled).
fn fit(w: u32, h: u32, max_edge: u32) -> (u32, u32) {
    let long = w.max(h).max(1);
    if long <= max_edge {
        return (w.max(2) & !1, h.max(2) & !1);
    }
    let k = f64::from(max_edge) / f64::from(long);
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let even = |v: u32| (((f64::from(v) * k) / 2.0).round() as u32 * 2).max(2);
    (even(w), even(h))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn fits_without_upscaling() {
        assert_eq!(fit(1920, 1080, 320), (320, 180));
        assert_eq!(fit(1080, 1920, 320), (180, 320));
        assert_eq!(fit(200, 100, 320), (200, 100));
    }

    #[test]
    fn grabs_a_frame_from_a_real_video() {
        let Some(tc) = Toolchain::from_path_env() else { return };
        let dir = std::env::temp_dir().join(format!("mpegio-thumb-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let clip = dir.join("clip.mp4");
        let mut cmd = tc.ffmpeg();
        cmd.args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=25:d=2"])
            .args(["-c:v", "libx264"])
            .arg(&clip);
        assert!(cmd.status().unwrap().success());

        let strip = filmstrip(&tc, &clip, 6, 96).unwrap();
        assert_eq!(strip.frames.len(), 6);
        assert!(strip.frames.iter().all(|f| !f.is_empty()));
        assert!((strip.duration - 2.0).abs() < 0.1);

        let p = video_frame(&tc, &clip, 320).unwrap();
        assert_eq!((p.width, p.height), (1280, 720));
        let img = image::load_from_memory_with_format(&p.jpeg, image::ImageFormat::Jpeg).unwrap();
        assert_eq!((img.width(), img.height()), (320, 180));
        let _ = std::fs::remove_dir_all(dir);
    }
}
