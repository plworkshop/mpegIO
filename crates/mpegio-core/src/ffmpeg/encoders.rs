//! Picks the fastest working H.264 / HEVC encoder on this machine.
//!
//! An encoder being compiled into FFmpeg says nothing about the hardware, so each
//! candidate is tried with a tiny test encode.

use std::time::Duration;

use serde::Serialize;

use super::{Toolchain, run_captured};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Backend {
    /// NVIDIA
    Nvenc,
    /// Intel Quick Sync
    Qsv,
    /// AMD
    Amf,
    /// Apple (macOS media engine)
    #[serde(rename = "videotoolbox")]
    VideoToolbox,
    /// libx264 / libx265 on the CPU
    Software,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Codec {
    H264,
    Hevc,
}

impl Backend {
    /// Hardware tried on this platform, in order of preference.
    #[cfg(target_os = "macos")]
    const HARDWARE: &[Backend] = &[Backend::VideoToolbox];
    #[cfg(not(target_os = "macos"))]
    const HARDWARE: &[Backend] = &[Backend::Nvenc, Backend::Qsv, Backend::Amf];

    pub fn encoder(self, codec: Codec) -> &'static str {
        match (codec, self) {
            (Codec::H264, Backend::Nvenc) => "h264_nvenc",
            (Codec::H264, Backend::Qsv) => "h264_qsv",
            (Codec::H264, Backend::Amf) => "h264_amf",
            (Codec::H264, Backend::VideoToolbox) => "h264_videotoolbox",
            (Codec::H264, Backend::Software) => "libx264",
            (Codec::Hevc, Backend::Nvenc) => "hevc_nvenc",
            (Codec::Hevc, Backend::Qsv) => "hevc_qsv",
            (Codec::Hevc, Backend::Amf) => "hevc_amf",
            (Codec::Hevc, Backend::VideoToolbox) => "hevc_videotoolbox",
            (Codec::Hevc, Backend::Software) => "libx265",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Encoders {
    pub h264: Backend,
    pub hevc: Backend,
}

impl Encoders {
    pub const SOFTWARE: Encoders = Encoders { h264: Backend::Software, hevc: Backend::Software };

    /// Tries hardware encoders in order of preference; takes about a second.
    pub fn detect(toolchain: &Toolchain) -> Self {
        let pick = |codec| {
            Backend::HARDWARE
                .iter()
                .copied()
                .find(|b| works(toolchain, b.encoder(codec)))
                .unwrap_or(Backend::Software)
        };
        Self { h264: pick(Codec::H264), hevc: pick(Codec::Hevc) }
    }

    pub fn backend(&self, codec: Codec) -> Backend {
        match codec {
            Codec::H264 => self.h264,
            Codec::Hevc => self.hevc,
        }
    }
}

fn works(toolchain: &Toolchain, encoder: &str) -> bool {
    let mut cmd = toolchain.ffmpeg();
    cmd.args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=black:s=256x256:r=30"])
        .args(["-frames:v", "3", "-c:v", encoder, "-f", "null", "-"]);
    run_captured(cmd, Duration::from_secs(15)).is_ok_and(|out| out.status.success())
}
