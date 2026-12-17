//! Reads a file's container and stream information with `ffprobe`.

use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::{DEMUXER_ALLOWLIST, Toolchain, file_url, last_error_line, run_captured};
use crate::{Error, Result};

const PROBE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    /// FFmpeg demuxer name(s), e.g. "mov,mp4,m4a,3gp,3g2,mj2".
    pub format_name: String,
    pub duration_secs: Option<f64>,
    /// First real video stream (cover art excluded).
    pub video: Option<VideoInfo>,
    pub audio: Option<AudioInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoInfo {
    pub codec: String,
    /// Coded size, before rotation.
    pub width: u32,
    pub height: u32,
    /// Display rotation in degrees (phones record portrait video as rotated landscape).
    pub rotation: i32,
    pub fps: Option<f64>,
}

impl VideoInfo {
    /// Size as shown to the viewer, after rotation.
    pub fn display_size(&self) -> (u32, u32) {
        if self.rotation.rem_euclid(180) == 90 {
            (self.height, self.width)
        } else {
            (self.width, self.height)
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioInfo {
    pub codec: String,
    pub sample_rate: Option<u32>,
    pub channels: Option<u32>,
}

/// Probes `path`. Only demuxers in [`DEMUXER_ALLOWLIST`] are allowed, and only local files.
pub fn probe(toolchain: &Toolchain, path: &Path) -> Result<MediaInfo> {
    let mut cmd = toolchain.ffprobe();
    cmd.args(["-v", "error", "-protocol_whitelist", "file", "-format_whitelist", DEMUXER_ALLOWLIST])
        .args(["-print_format", "json", "-show_format", "-show_streams"])
        .arg(file_url(path));
    let out = run_captured(cmd, PROBE_TIMEOUT)?;
    if !out.status.success() {
        return Err(Error::Probe(last_error_line(&out.stderr)));
    }
    parse(&out.stdout)
}

// ---------- ffprobe JSON ----------

#[derive(Deserialize)]
struct RawOutput {
    #[serde(default)]
    streams: Vec<RawStream>,
    format: Option<RawFormat>,
}

#[derive(Deserialize)]
struct RawFormat {
    format_name: Option<String>,
    duration: Option<String>,
}

#[derive(Deserialize)]
struct RawStream {
    codec_type: Option<String>,
    codec_name: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    sample_rate: Option<String>,
    channels: Option<u32>,
    avg_frame_rate: Option<String>,
    duration: Option<String>,
    #[serde(default)]
    disposition: RawDisposition,
    #[serde(default)]
    tags: RawTags,
    #[serde(default)]
    side_data_list: Vec<RawSideData>,
}

#[derive(Deserialize, Default)]
struct RawDisposition {
    #[serde(default)]
    attached_pic: u8,
}

#[derive(Deserialize, Default)]
struct RawTags {
    rotate: Option<String>,
}

#[derive(Deserialize)]
struct RawSideData {
    rotation: Option<f64>,
}

pub(crate) fn parse(json: &[u8]) -> Result<MediaInfo> {
    let raw: RawOutput =
        serde_json::from_slice(json).map_err(|e| Error::Probe(format!("unexpected ffprobe output ({e})")))?;

    let video = raw
        .streams
        .iter()
        .filter(|s| s.codec_type.as_deref() == Some("video") && s.disposition.attached_pic == 0)
        .find_map(|s| {
            Some(VideoInfo {
                codec: s.codec_name.clone().unwrap_or_default(),
                width: s.width.filter(|&w| w > 0)?,
                height: s.height.filter(|&h| h > 0)?,
                rotation: rotation(s),
                fps: s.avg_frame_rate.as_deref().and_then(parse_rate),
            })
        });

    let audio = raw.streams.iter().find(|s| s.codec_type.as_deref() == Some("audio")).map(|s| AudioInfo {
        codec: s.codec_name.clone().unwrap_or_default(),
        sample_rate: s.sample_rate.as_deref().and_then(|r| r.parse().ok()),
        channels: s.channels,
    });

    let format = raw.format.as_ref();
    let duration_secs = format
        .and_then(|f| f.duration.as_deref())
        .and_then(parse_secs)
        .or_else(|| raw.streams.iter().filter_map(|s| s.duration.as_deref().and_then(parse_secs)).reduce(f64::max));

    Ok(MediaInfo {
        format_name: format.and_then(|f| f.format_name.clone()).unwrap_or_default(),
        duration_secs,
        video,
        audio,
    })
}

fn rotation(stream: &RawStream) -> i32 {
    let degrees = stream
        .side_data_list
        .iter()
        .find_map(|d| d.rotation)
        .or_else(|| stream.tags.rotate.as_deref().and_then(|r| r.parse().ok()))
        .unwrap_or(0.0);
    // Rotation is always a multiple of 90 in practice; anything else is ignored.
    #[allow(clippy::cast_possible_truncation)]
    let degrees = degrees.round() as i32;
    if degrees % 90 == 0 { degrees.rem_euclid(360) } else { 0 }
}

fn parse_secs(s: &str) -> Option<f64> {
    s.parse::<f64>().ok().filter(|d| d.is_finite() && *d > 0.0)
}

fn parse_rate(s: &str) -> Option<f64> {
    let (num, den) = s.split_once('/')?;
    let (num, den): (f64, f64) = (num.parse().ok()?, den.parse().ok()?);
    (num > 0.0 && den > 0.0).then(|| num / den)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    const PHONE_VIDEO: &str = r#"{
      "streams": [
        { "codec_type": "video", "codec_name": "hevc", "width": 1920, "height": 1080,
          "avg_frame_rate": "30000/1001", "side_data_list": [{ "side_data_type": "Display Matrix", "rotation": -90 }] },
        { "codec_type": "audio", "codec_name": "aac", "sample_rate": "48000", "channels": 2 },
        { "codec_type": "data", "codec_name": "none" }
      ],
      "format": { "format_name": "mov,mp4,m4a,3gp,3g2,mj2", "duration": "12.345000" }
    }"#;

    const SONG_WITH_COVER: &str = r#"{
      "streams": [
        { "codec_type": "audio", "codec_name": "mp3", "sample_rate": "44100", "channels": 2, "duration": "201.5" },
        { "codec_type": "video", "codec_name": "mjpeg", "width": 600, "height": 600,
          "disposition": { "default": 0, "attached_pic": 1 } }
      ],
      "format": { "format_name": "mp3" }
    }"#;

    #[test]
    fn parses_rotated_phone_video() {
        let info = parse(PHONE_VIDEO.as_bytes()).unwrap();
        let video = info.video.unwrap();
        assert_eq!(video.rotation, 270);
        assert_eq!(video.display_size(), (1080, 1920));
        assert!((video.fps.unwrap() - 29.97).abs() < 0.01);
        assert_eq!(info.audio.unwrap().sample_rate, Some(48_000));
        assert_eq!(info.duration_secs, Some(12.345));
    }

    #[test]
    fn ignores_cover_art_and_falls_back_to_stream_duration() {
        let info = parse(SONG_WITH_COVER.as_bytes()).unwrap();
        assert!(info.video.is_none());
        assert_eq!(info.audio.unwrap().codec, "mp3");
        assert_eq!(info.duration_secs, Some(201.5));
    }

    #[test]
    fn rejects_garbage() {
        assert!(matches!(parse(b"not json"), Err(Error::Probe(_))));
    }

    #[test]
    fn parses_rates() {
        assert_eq!(parse_rate("25/1"), Some(25.0));
        assert_eq!(parse_rate("0/0"), None);
        assert_eq!(parse_rate("garbage"), None);
    }
}
