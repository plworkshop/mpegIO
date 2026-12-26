//! Playable previews. The editor plays videos in the web view, which only knows a few
//! codecs (H.264, VP9, AV1 …). For anything else (ProRes, HEVC without the system
//! extension, MPEG-2 …) a light H.264 copy is made once and played instead. Exports always
//! use the original.

use std::path::Path;
use std::time::Duration;

use super::{DEMUXER_ALLOWLIST, Toolchain, file_url, last_error_line, run_captured};
use crate::{Error, Result};

/// Long videos take a while even at "ultrafast".
const TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// Writes a ≤540p H.264 / AAC MP4 of `input` to `output` (which must not exist), with a
/// keyframe every second so seeking in the editor is instant.
pub fn preview_proxy(toolchain: &Toolchain, input: &Path, output: &Path) -> Result<()> {
    let mut cmd = toolchain.ffmpeg();
    cmd.args(["-hide_banner", "-nostdin", "-loglevel", "error", "-n"])
        .args(["-protocol_whitelist", "file", "-format_whitelist", DEMUXER_ALLOWLIST, "-i"])
        .arg(file_url(input))
        .args(["-map", "0:V:0", "-map", "0:a:0?", "-vf", "scale=-2:'min(540,ih)':flags=bicubic,setsar=1"])
        .args(["-c:v", "libx264", "-preset", "ultrafast", "-crf", "26", "-pix_fmt", "yuv420p"])
        .args(["-force_key_frames", "expr:gte(t,n_forced)", "-c:a", "aac", "-b:a", "128k"])
        .args(["-movflags", "+faststart", "-f", "mp4"])
        .arg(file_url(output));
    let out = run_captured(cmd, TIMEOUT)?;
    if !out.status.success() {
        let _ = std::fs::remove_file(output);
        return Err(Error::Ffmpeg(last_error_line(&out.stderr)));
    }
    Ok(())
}

/// Writes the frame at `at` seconds as a full-size PNG to `output` (which must not exist).
pub fn frame_png(toolchain: &Toolchain, input: &Path, at: f64, output: &Path) -> Result<()> {
    let mut cmd = toolchain.ffmpeg();
    cmd.args(["-hide_banner", "-nostdin", "-loglevel", "error", "-n", "-ss"])
        .arg(format!("{:.3}", at.max(0.0)))
        .args(["-protocol_whitelist", "file", "-format_whitelist", DEMUXER_ALLOWLIST, "-i"])
        .arg(file_url(input))
        .args(["-map", "0:V:0", "-frames:v", "1", "-c:v", "png", "-f", "image2"])
        .arg(file_url(output));
    finish(run_captured(cmd, Duration::from_secs(60))?, output)
}

/// The first sound of `input` as 16-bit WAV at 48 kHz in `output` (which must not exist):
/// e.g. a voice recording from the editor (WebM / Ogg Opus) made into an editable file.
pub fn audio_to_wav(toolchain: &Toolchain, input: &Path, output: &Path) -> Result<()> {
    let mut cmd = toolchain.ffmpeg();
    cmd.args(["-hide_banner", "-nostdin", "-loglevel", "error", "-n"])
        .args(["-protocol_whitelist", "file", "-format_whitelist", DEMUXER_ALLOWLIST, "-i"])
        .arg(file_url(input))
        .args(["-map", "0:a:0", "-ar", "48000", "-c:a", "pcm_s16le", "-f", "wav"])
        .arg(file_url(output));
    finish(run_captured(cmd, TIMEOUT)?, output)
}

fn finish(out: super::Captured, output: &Path) -> Result<()> {
    if out.status.success() && output.is_file() {
        return Ok(());
    }
    let _ = std::fs::remove_file(output);
    Err(Error::Ffmpeg(last_error_line(&out.stderr)))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::super::probe::probe;
    use super::*;

    #[test]
    fn makes_a_small_h264_copy() {
        let Some(tc) = Toolchain::from_path_env() else { return };
        let dir = std::env::temp_dir().join(format!("mpegio-proxy-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let clip = dir.join("clip.mov");
        let mut cmd = tc.ffmpeg();
        cmd.args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=25:d=1"])
            .args(["-c:v", "prores_ks"])
            .arg(&clip);
        assert!(cmd.status().unwrap().success());

        let proxy = dir.join("proxy.mp4");
        let _ = std::fs::remove_file(&proxy);
        preview_proxy(&tc, &clip, &proxy).unwrap();
        let info = probe(&tc, &proxy).unwrap();
        let video = info.video.unwrap();
        assert_eq!((video.codec.as_str(), video.width, video.height), ("h264", 960, 540));

        let frame = dir.join("frame.png");
        let _ = std::fs::remove_file(&frame);
        frame_png(&tc, &clip, 0.5, &frame).unwrap();
        let img = image::open(&frame).unwrap();
        assert_eq!((img.width(), img.height()), (1280, 720), "full size");

        // A voice recording as the editor makes it (WebM / Opus, or fragmented MP4 / AAC on
        // older macOS) becomes 48 kHz WAV.
        let recorders: [(&str, &[&str]); 2] =
            [("webm", &["-c:a", "libopus"]), ("mp4", &["-c:a", "aac", "-movflags", "frag_keyframe+empty_moov"])];
        for (ext, codec) in recorders {
            let voice = dir.join(format!("voice.{ext}"));
            let mut cmd = tc.ffmpeg();
            cmd.args(["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=f=300:d=1"]).args(codec).arg(&voice);
            assert!(cmd.status().unwrap().success());
            let wav = dir.join(format!("voice-{ext}.wav"));
            let _ = std::fs::remove_file(&wav);
            audio_to_wav(&tc, &voice, &wav).unwrap();
            let info = probe(&tc, &wav).unwrap();
            let audio = info.audio.unwrap();
            assert_eq!((audio.codec.as_str(), audio.sample_rate), ("pcm_s16le", Some(48_000)), "{ext}");
        }
        assert!(audio_to_wav(&tc, &clip, &dir.join("silent.wav")).is_err(), "no sound, no recording");
        let _ = std::fs::remove_dir_all(dir);
    }
}
