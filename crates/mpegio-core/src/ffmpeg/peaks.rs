//! Waveform peaks for timelines: the sound is decoded to low-rate mono, split into equal
//! buckets, and each bucket's loudest sample is kept.

use std::path::Path;
use std::time::Duration;

use super::{DEMUXER_ALLOWLIST, Toolchain, file_url, last_error_line, run_captured_with_cap};
use crate::{Error, Result};

const TIMEOUT: Duration = Duration::from_secs(120);
/// 2 kHz mono, 16-bit: about 14 MB per hour of sound.
const RATE: u32 = 2_000;
const MAX_BYTES: u64 = 64 << 20;
/// Most buckets a request may ask for.
pub const MAX_PEAKS: usize = 4_096;

/// `count` peaks, 0–255, scaled so the loudest bucket is 255 (quiet files stay visible).
pub fn peaks(toolchain: &Toolchain, path: &Path, count: usize) -> Result<Vec<u8>> {
    let mut cmd = toolchain.ffmpeg();
    cmd.args(["-hide_banner", "-nostdin", "-loglevel", "error"])
        .args(["-protocol_whitelist", "file", "-format_whitelist", DEMUXER_ALLOWLIST, "-i"])
        .arg(file_url(path))
        .args(["-map", "0:a:0", "-ac", "1", "-ar"])
        .arg(RATE.to_string())
        .args(["-f", "s16le", "-c:a", "pcm_s16le", "pipe:1"]);
    let out = run_captured_with_cap(cmd, TIMEOUT, MAX_BYTES)?;
    if !out.status.success() {
        return Err(Error::Probe(last_error_line(&out.stderr)));
    }
    Ok(bucket(&out.stdout, count))
}

fn bucket(pcm: &[u8], count: usize) -> Vec<u8> {
    let count = count.clamp(1, MAX_PEAKS);
    let samples: Vec<u16> = pcm.as_chunks::<2>().0.iter().map(|b| i16::from_le_bytes(*b).unsigned_abs()).collect();
    if samples.is_empty() {
        return vec![0; count];
    }
    let raw: Vec<u16> = (0..count)
        .map(|i| {
            let from = i * samples.len() / count;
            let to = ((i + 1) * samples.len() / count).max(from + 1).min(samples.len());
            samples[from.min(samples.len() - 1)..to].iter().copied().max().unwrap_or(0)
        })
        .collect();
    let loudest = u32::from(raw.iter().copied().max().unwrap_or(0).max(1));
    #[allow(clippy::cast_possible_truncation)]
    raw.into_iter().map(|p| (u32::from(p) * 255 / loudest) as u8).collect()
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn buckets_keep_the_loudest_sample() {
        let pcm: Vec<u8> = [0i16, 100, -400, 50, 200, -100].iter().flat_map(|s| s.to_le_bytes()).collect();
        assert_eq!(bucket(&pcm, 2), vec![255, 127]);
        assert_eq!(bucket(&[], 3), vec![0, 0, 0]);
        assert_eq!(bucket(&pcm, 10).len(), 10, "more buckets than samples still fills every one");
    }

    #[test]
    fn reads_a_real_file() {
        let Some(tc) = Toolchain::from_path_env() else { return };
        let dir = std::env::temp_dir().join(format!("mpegio-peaks-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let tone = dir.join("tone.m4a");
        let mut cmd = tc.ffmpeg();
        cmd.args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=440:d=2", "-c:a", "aac"]).arg(&tone);
        assert!(cmd.status().unwrap().success());
        let p = peaks(&tc, &tone, 50).unwrap();
        assert_eq!(p.len(), 50);
        assert!(p.iter().filter(|&&v| v > 100).count() > 40, "a steady tone is loud throughout");
        let _ = std::fs::remove_dir_all(dir);
    }
}
