//! Turns "this file → that catalog target at that quality" into FFmpeg arguments.
//!
//! Pure function of its inputs, so every catalog entry is covered by unit tests.

use std::ffi::OsString;
use std::path::Path;

use super::encoders::{Backend, Codec, Encoders};
use super::probe::{MediaInfo, VideoInfo};
use super::video_edit::{self, ClipKind, Graph, GraphRequest, VideoRecipe};
use super::{DEMUXER_ALLOWLIST, file_url};
use crate::exif::MetadataPolicy;
use crate::{Catalog, Error, MediaKind, Result};

pub struct PlanInput<'a> {
    pub input: &'a Path,
    pub output: &'a Path,
    pub info: &'a MediaInfo,
    pub kind: MediaKind,
    pub target: &'a str,
    pub quality: &'a str,
    pub encoders: Encoders,
    pub metadata: MetadataPolicy,
    /// Cut / crop / fades / volume / tracks to apply (videos only).
    pub video_edit: Option<&'a VideoRecipe>,
    /// Probe results for the recipe's extra `inputs` (track clips), in the same order.
    pub extra_info: &'a [MediaInfo],
}

#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    pub args: Vec<OsString>,
    /// Hardware backend used, if any — on failure the job retries in software.
    pub hardware: Option<Backend>,
    /// Length of the output (seconds), for progress.
    pub duration: Option<f64>,
}

/// Whether this target encodes H.264 / HEVC (and so benefits from encoder detection).
pub fn uses_h26x(kind: MediaKind, target: &str) -> bool {
    kind == MediaKind::Video && matches!(target, "mp4" | "mp4-hevc")
}

pub fn plan(p: &PlanInput) -> Result<Plan> {
    let target = Catalog::get()
        .target(p.kind, p.target)
        .ok_or_else(|| Error::Unsupported(format!("Unknown format \"{}\"", p.target)))?;
    if !target.qualities.iter().any(|q| q.id == p.quality) {
        return Err(Error::Unsupported(format!("Unknown quality \"{}\" for {}", p.quality, target.label)));
    }

    let mut a = Args::default();
    a.push_all(["-hide_banner", "-nostdin", "-loglevel", "error", "-nostats", "-progress", "pipe:1"]);
    // Never overwrite: output names are chosen to be free; if one appears meanwhile, fail.
    a.push("-n");
    let graph = edit_graph(p)?;
    a.push_all(["-protocol_whitelist", "file", "-format_whitelist", DEMUXER_ALLOWLIST]);
    if let Some(g) = &graph {
        a.push_all(g.input_args.iter().cloned());
    }
    a.push("-i");
    a.push(file_url(p.input));
    // Track clips: one guarded input each, seeked to the part that is used.
    if let (Some(g), Some(recipe)) = (&graph, p.video_edit) {
        for (i, (path, seek)) in recipe.inputs.iter().zip(&g.clip_input_args).enumerate() {
            let still = recipe.clips.iter().any(|c| c.input == i && c.kind == ClipKind::Image);
            a.push_all(["-protocol_whitelist", "file", "-format_whitelist", if still { "png_pipe" } else { DEMUXER_ALLOWLIST }]);
            a.push_all(seek.iter().cloned());
            a.push("-i");
            a.push(file_url(path));
        }
    }
    let graph = graph.as_ref();

    let mut hardware = None;
    match (p.kind, p.target) {
        (MediaKind::Video, "mp4" | "mp4-hevc") => {
            let video = require_video(p.info)?;
            let codec = if p.target == "mp4" { Codec::H264 } else { Codec::Hevc };
            let backend = p.encoders.backend(codec);
            hardware = (backend != Backend::Software).then_some(backend);
            let filtered = a.streams(graph, video, short_side(p.quality));
            a.push_all(h26x_args(codec, backend));
            if let (Some(recipe), Some(size)) = (p.video_edit, graph.and_then(|g| g.size)) {
                a.push_all(grain_ceiling(recipe, size, video_edit::frame_rate(p.info), backend));
            }
            let aac = ["-c:a", "aac", "-b:a", "192k"];
            a.push_all(if filtered { aac.to_vec() } else { audio_copy_or(p.info, "aac", &aac) });
            a.push_all(["-movflags", "+faststart", "-f", "mp4"]);
        }
        (MediaKind::Video, "webm") => {
            let video = require_video(p.info)?;
            let filtered = a.streams(graph, video, short_side(p.quality));
            a.push_all(["-c:v", "libvpx-vp9", "-crf", "31", "-b:v", "0", "-row-mt", "1"]);
            a.push_all(["-deadline", "good", "-cpu-used", "3", "-pix_fmt", "yuv420p"]);
            let opus = ["-c:a", "libopus", "-b:a", "128k"];
            a.push_all(if filtered { opus.to_vec() } else { audio_copy_or(p.info, "opus", &opus) });
            a.push_all(["-f", "webm"]);
        }
        (MediaKind::Video, "mov") => {
            let video = require_video(p.info)?;
            let profile = if p.quality == "prores-proxy" { "0" } else { "2" };
            a.streams(graph, video, None);
            a.push_all(["-c:v", "prores_ks", "-profile:v", profile, "-vendor", "apl0"]);
            a.push_all(["-pix_fmt", "yuv422p10le", "-c:a", "pcm_s16le", "-f", "mov"]);
        }
        (MediaKind::Video, "gif") => {
            let video = require_video(p.info)?;
            let fps = if p.quality == "320p" { 12 } else { 15 };
            let mut filter = format!("fps={fps}");
            if let Some((w, h)) = short_side(p.quality).and_then(|s| scaled_size(video, s)) {
                filter.push_str(&format!(",scale={w}:{h}:flags=lanczos"));
            }
            filter.push_str(",split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4");
            if let Some(g) = graph {
                a.push("-filter_complex");
                a.push(g.filter.clone());
                a.push_all(["-map", "[v]", "-an"]);
            } else {
                a.push_all(["-map", "0:V:0", "-an", "-vf"]);
                a.push(filter);
            }
            a.push_all(["-loop", "0", "-f", "gif"]);
        }
        (MediaKind::Video, "mkv") => {
            require_video(p.info)?;
            a.push_all(["-map", "0:V", "-map", "0:a?", "-c", "copy", "-f", "matroska"]);
        }
        (MediaKind::Video | MediaKind::Audio, audio_target) => {
            require_audio(p.info)?;
            if let Some(g) = graph {
                a.push("-filter_complex");
                a.push(g.filter.clone());
                a.push_all(["-map", "[a]"]);
            } else {
                a.push_all(["-map", "0:a:0"]);
            }
            a.push_all(audio_args(audio_target, p.quality)?);
        }
        (MediaKind::Image, _) => {
            return Err(Error::Unsupported("Image conversion arrives with the image pipeline".into()));
        }
    }

    if p.target != "gif" {
        if p.metadata.keep {
            a.push_all(["-map_metadata", "0"]);
            if p.metadata.remove_location {
                // Phones store GPS as these tags (MP4 / MOV); an empty value deletes them.
                for key in ["location", "location-eng", "com.apple.quicktime.location.ISO6709"] {
                    a.push("-metadata");
                    a.push(format!("{key}="));
                }
            }
        } else {
            a.push_all(["-map_metadata", "-1"]);
        }
    }
    a.push(file_url(p.output));
    let duration = graph.map_or(p.info.duration_secs, |g| g.duration);
    Ok(Plan { args: a.0, hardware, duration })
}

/// The filter graph for an edited video export, if there is an edit.
fn edit_graph(p: &PlanInput) -> Result<Option<Graph>> {
    let Some(recipe) = p.video_edit else { return Ok(None) };
    if p.kind == MediaKind::Image {
        return Err(Error::Unsupported("Images are edited in the Image Studio".into()));
    }
    if p.target == "mkv" {
        return Err(Error::Unsupported("MKV copies the video as it is — choose MP4 to apply edits".into()));
    }
    let video = p.kind == MediaKind::Video && matches!(p.target, "mp4" | "mp4-hevc" | "webm" | "mov" | "gif");
    let gif = p.target == "gif";
    if recipe.inputs.len() != p.extra_info.len() {
        return Err(Error::Internal);
    }
    video_edit::graph(
        recipe,
        p.info,
        p.extra_info,
        GraphRequest {
            video,
            audio: !gif,
            short_side: short_side(p.quality),
            gif_fps: gif.then_some(if p.quality == "320p" { 12 } else { 15 }),
        },
    )
    .map(Some)
}

fn audio_args(target: &str, quality: &str) -> Result<Vec<&'static str>> {
    let bitrate = |q: &str| -> &'static str {
        match q {
            "320k" => "320k",
            "256k" => "256k",
            "192k" => "192k",
            "160k" => "160k",
            "128k" => "128k",
            _ => "64k",
        }
    };
    Ok(match target {
        "mp3" => vec!["-c:a", "libmp3lame", "-b:a", bitrate(quality), "-id3v2_version", "3", "-f", "mp3"],
        "wav" => {
            let codec = if quality == "16bit" { "pcm_s16le" } else { "pcm_s24le" };
            vec!["-c:a", codec, "-rf64", "auto", "-f", "wav"]
        }
        "m4a" => vec!["-c:a", "aac", "-b:a", bitrate(quality), "-movflags", "+faststart", "-f", "ipod"],
        "flac" => vec!["-c:a", "flac", "-compression_level", "5", "-f", "flac"],
        "ogg" => vec!["-c:a", "libvorbis", "-q:a", "6", "-f", "ogg"],
        "opus" => vec!["-c:a", "libopus", "-b:a", bitrate(quality), "-vbr", "on", "-f", "opus"],
        "aiff" => vec!["-c:a", "pcm_s24be", "-f", "aiff"],
        other => return Err(Error::Unsupported(format!("No conversion recipe for \"{other}\""))),
    })
}

fn h26x_args(codec: Codec, backend: Backend) -> Vec<&'static str> {
    let encoder = backend.encoder(codec);
    let hevc = codec == Codec::Hevc;
    let mut args = vec!["-c:v", encoder];
    args.extend(match backend {
        Backend::Nvenc => vec!["-preset", "p6", "-tune", "hq", "-rc", "vbr", "-cq", if hevc { "25" } else { "21" }, "-b:v", "0"],
        Backend::Qsv => vec!["-preset", "slower", "-global_quality", if hevc { "25" } else { "21" }],
        Backend::Amf => {
            let (i, p, b) = if hevc { ("23", "25", "27") } else { ("20", "22", "24") };
            vec!["-quality", "quality", "-rc", "cqp", "-qp_i", i, "-qp_p", p, "-qp_b", b]
        }
        // Constant quality on Apple Silicon's media engine.
        Backend::VideoToolbox => vec!["-q:v", if hevc { "60" } else { "65" }],
        Backend::Software if hevc => vec!["-preset", "medium", "-crf", "24", "-x265-params", "log-level=error"],
        Backend::Software => vec!["-preset", "medium", "-crf", "20"],
    });
    // 8-bit 4:2:0 plays everywhere; QSV wants its native NV12 layout.
    args.extend(["-pix_fmt", if backend == Backend::Qsv { "nv12" } else { "yuv420p" }]);
    if hevc {
        // Lets Apple devices recognize HEVC in MP4.
        args.extend(["-tag:v", "hvc1"]);
    }
    args
}

/// A bitrate ceiling for exports with film grain. Grain is new noise in every frame, so at
/// constant quality the encoder spends almost everything on it (720p: 33 Mbit/s instead of
/// 0.2). Raising the CRF instead would wipe the grain out. Clean video keeps pure constant
/// quality. Only for encoders whose constant-quality mode honours `-maxrate`.
fn grain_ceiling(recipe: &VideoRecipe, (w, h): (u32, u32), fps: f64, backend: Backend) -> Vec<String> {
    const BITS_PER_PIXEL: f64 = 0.25; // 720p30 ≈ 7 Mbit/s, 1080p30 ≈ 15.5 Mbit/s
    const MIN_KBPS: f64 = 1500.0;
    if recipe.look.grain <= 0.001 || !matches!(backend, Backend::Software | Backend::Nvenc) {
        return Vec::new();
    }
    let kbps = (f64::from(w) * f64::from(h) * fps * BITS_PER_PIXEL / 1000.0).max(MIN_KBPS);
    vec!["-maxrate".into(), format!("{kbps:.0}k"), "-bufsize".into(), format!("{:.0}k", kbps * 2.0)]
}

fn audio_copy_or(info: &MediaInfo, copyable: &str, encode: &[&'static str]) -> Vec<&'static str> {
    match &info.audio {
        Some(audio) if audio.codec == copyable => vec!["-c:a", "copy"],
        _ => encode.to_vec(),
    }
}

fn require_video(info: &MediaInfo) -> Result<&VideoInfo> {
    info.video.as_ref().ok_or_else(|| Error::Unsupported("This file has no video track".into()))
}

fn require_audio(info: &MediaInfo) -> Result<()> {
    info.audio.as_ref().map(|_| ()).ok_or_else(|| Error::Unsupported("This file has no audio track".into()))
}

/// Target length of the shorter side for a resolution quality ("1080p" → 1080).
fn short_side(quality: &str) -> Option<u32> {
    quality.strip_suffix('p')?.parse().ok()
}

/// Display size scaled so its shorter side is `short`, rounded to even numbers.
/// `None` if the video is already that small or smaller — never upscale.
fn scaled_size(video: &VideoInfo, short: u32) -> Option<(u32, u32)> {
    let (w, h) = video.display_size();
    let current = w.min(h);
    if current <= short {
        return None;
    }
    let factor = f64::from(short) / f64::from(current);
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let even = |x: u32| ((f64::from(x) * factor / 2.0).round() as u32 * 2).max(2);
    Some((even(w), even(h)))
}

#[derive(Default)]
struct Args(Vec<OsString>);

impl Args {
    fn push(&mut self, arg: impl Into<OsString>) {
        self.0.push(arg.into());
    }

    fn push_all<I: IntoIterator<Item = S>, S: Into<OsString>>(&mut self, args: I) {
        self.0.extend(args.into_iter().map(Into::into));
    }

    /// Maps the picture and sound: the edit graph's `[v]` / `[a]`, or the input's first
    /// streams (scaled to `short`). True when the sound comes from the graph, so it must be
    /// encoded rather than copied.
    fn streams(&mut self, graph: Option<&Graph>, video: &VideoInfo, short: Option<u32>) -> bool {
        if let Some(g) = graph {
            self.push("-filter_complex");
            self.push(g.filter.clone());
            self.push_all(["-map", "[v]"]);
            if g.audio {
                self.push_all(["-map", "[a]"]);
            } else {
                self.push("-an");
            }
            true
        } else {
            self.push_all(["-map", "0:V:0", "-map", "0:a:0?"]);
            self.scale(video, short);
            false
        }
    }

    fn scale(&mut self, video: &VideoInfo, short: Option<u32>) {
        if let Some((w, h)) = short.and_then(|s| scaled_size(video, s)) {
            self.push("-vf");
            self.push(format!("scale={w}:{h}:flags=lanczos"));
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::super::probe::AudioInfo;
    use super::*;

    fn info(video: Option<(u32, u32, i32)>, audio: Option<&str>) -> MediaInfo {
        MediaInfo {
            format_name: "mov,mp4,m4a,3gp,3g2,mj2".into(),
            duration_secs: Some(10.0),
            video: video.map(|(width, height, rotation)| VideoInfo {
                codec: "h264".into(),
                width,
                height,
                rotation,
                fps: Some(30.0),
            }),
            audio: audio.map(|codec| AudioInfo { codec: codec.into(), sample_rate: Some(48_000), channels: Some(2) }),
        }
    }

    fn args(kind: MediaKind, target: &str, quality: &str, info: &MediaInfo, encoders: Encoders) -> Result<Vec<String>> {
        let plan = plan(&PlanInput {
            input: Path::new(r"C:\in\clip.mov"),
            output: Path::new(r"C:\out\clip.mp4"),
            info,
            kind,
            target,
            quality,
            encoders,
            metadata: MetadataPolicy::default(),
            video_edit: None,
            extra_info: &[],
        })?;
        Ok(plan.args.iter().map(|a| a.to_string_lossy().into_owned()).collect())
    }

    fn has(args: &[String], pair: &[&str]) -> bool {
        args.windows(pair.len()).any(|w| w.iter().zip(pair).all(|(a, b)| a == b))
    }

    #[test]
    fn every_catalog_entry_has_a_recipe() {
        let full = info(Some((1920, 1080, 0)), Some("aac"));
        for kind in [MediaKind::Video, MediaKind::Audio] {
            for target in &Catalog::get().kind(kind).targets {
                for quality in &target.qualities {
                    for encoders in [Encoders::SOFTWARE, Encoders { h264: Backend::Nvenc, hevc: Backend::Qsv }] {
                        let result = args(kind, &target.id, &quality.id, &full, encoders);
                        assert!(result.is_ok(), "{kind:?}/{}/{}: {:?}", target.id, quality.id, result.err());
                    }
                }
            }
        }
    }

    #[test]
    fn inputs_and_outputs_are_guarded() {
        let a = args(MediaKind::Video, "mp4", "source", &info(Some((640, 360, 0)), None), Encoders::SOFTWARE).unwrap();
        assert!(a.contains(&"-n".to_owned()));
        assert!(has(&a, &["-protocol_whitelist", "file"]));
        assert!(has(&a, &["-format_whitelist", DEMUXER_ALLOWLIST]));
        assert!(has(&a, &["-i", r"file:C:\in\clip.mov"]));
        assert_eq!(a.last().unwrap(), r"file:C:\out\clip.mp4");
        assert!(has(&a, &["-f", "mp4"]));
    }

    #[test]
    fn scales_by_shorter_side_respecting_rotation_and_never_upscales() {
        let landscape = info(Some((3840, 2160, 0)), None);
        let a = args(MediaKind::Video, "mp4", "1080p", &landscape, Encoders::SOFTWARE).unwrap();
        assert!(has(&a, &["-vf", "scale=1920:1080:flags=lanczos"]));

        // Portrait phone video stored as rotated landscape.
        let portrait = info(Some((1920, 1080, 90)), None);
        let a = args(MediaKind::Video, "mp4", "720p", &portrait, Encoders::SOFTWARE).unwrap();
        assert!(has(&a, &["-vf", "scale=720:1280:flags=lanczos"]));

        let small = info(Some((640, 360, 0)), None);
        let a = args(MediaKind::Video, "mp4", "1080p", &small, Encoders::SOFTWARE).unwrap();
        assert!(!a.contains(&"-vf".to_owned()));
    }

    #[test]
    fn odd_sizes_round_to_even() {
        let video = VideoInfo { codec: "h264".into(), width: 1001, height: 1501, rotation: 0, fps: None };
        let (w, h) = scaled_size(&video, 721).unwrap();
        assert_eq!((w % 2, h % 2), (0, 0));
    }

    #[test]
    fn uses_detected_hardware_and_copies_compatible_audio() {
        let clip = info(Some((1920, 1080, 0)), Some("aac"));
        let hw = Encoders { h264: Backend::Nvenc, hevc: Backend::Software };

        let a = args(MediaKind::Video, "mp4", "source", &clip, hw).unwrap();
        assert!(has(&a, &["-c:v", "h264_nvenc"]));
        assert!(has(&a, &["-c:a", "copy"]));

        let a = args(MediaKind::Video, "mp4-hevc", "source", &clip, hw).unwrap();
        assert!(has(&a, &["-c:v", "libx265"]));
        assert!(has(&a, &["-tag:v", "hvc1"]));

        let opus_needed = args(MediaKind::Video, "webm", "source", &clip, hw).unwrap();
        assert!(has(&opus_needed, &["-c:a", "libopus"]));
    }

    #[test]
    fn reports_missing_tracks_and_unknown_choices() {
        let silent = info(Some((640, 360, 0)), None);
        let err = args(MediaKind::Video, "mp3", "320k", &silent, Encoders::SOFTWARE).unwrap_err();
        assert_eq!(err.to_string(), "This file has no audio track");

        let audio_only = info(None, Some("mp3"));
        assert!(args(MediaKind::Video, "gif", "480p", &audio_only, Encoders::SOFTWARE).is_err());
        assert!(args(MediaKind::Audio, "exe", "320k", &audio_only, Encoders::SOFTWARE).is_err());
        assert!(args(MediaKind::Audio, "mp3", "999k", &audio_only, Encoders::SOFTWARE).is_err());
    }

    #[test]
    fn metadata_policy_maps_to_ffmpeg_flags() {
        let clip = info(Some((640, 360, 0)), Some("aac"));
        let run = |metadata| {
            let p = plan(&PlanInput {
                input: Path::new("in.mp4"),
                output: Path::new("out.mp4"),
                info: &clip,
                kind: MediaKind::Video,
                target: "mp4",
                quality: "source",
                encoders: Encoders::SOFTWARE,
                metadata,
                video_edit: None,
            extra_info: &[],
            })
            .unwrap();
            p.args.iter().map(|a| a.to_string_lossy().into_owned()).collect::<Vec<_>>()
        };
        let default = run(MetadataPolicy::default());
        assert!(has(&default, &["-map_metadata", "0"]));
        assert!(has(&default, &["-metadata", "location="]));

        let keep_all = run(MetadataPolicy { keep: true, remove_location: false });
        assert!(!keep_all.iter().any(|a| a.starts_with("location")));

        let strip = run(MetadataPolicy { keep: false, remove_location: true });
        assert!(has(&strip, &["-map_metadata", "-1"]));
    }

    #[test]
    fn gif_uses_palette_and_drops_audio() {
        let clip = info(Some((1920, 1080, 0)), Some("aac"));
        let a = args(MediaKind::Video, "gif", "480p", &clip, Encoders::SOFTWARE).unwrap();
        let filter = &a[a.iter().position(|x| x == "-vf").unwrap() + 1];
        assert!(filter.starts_with("fps=15,scale=854:480:flags=lanczos,split"));
        assert!(filter.contains("paletteuse"));
        assert!(a.contains(&"-an".to_owned()));
    }

    fn edited(target: &str, quality: &str, recipe: &VideoRecipe) -> Result<Vec<String>> {
        let clip = info(Some((1920, 1080, 0)), Some("aac"));
        let plan = plan(&PlanInput {
            input: Path::new("in.mp4"),
            output: Path::new("out.mp4"),
            info: &clip,
            kind: MediaKind::Video,
            target,
            quality,
            encoders: Encoders::SOFTWARE,
            metadata: MetadataPolicy::default(),
            video_edit: Some(recipe),
            extra_info: &[],
        })?;
        assert_eq!(plan.duration, recipe.output_duration(Some(10.0)));
        Ok(plan.args.iter().map(|a| a.to_string_lossy().into_owned()).collect())
    }

    #[test]
    fn film_grain_gets_a_bitrate_ceiling_and_clean_video_does_not() {
        use super::super::video_edit::Look;
        let grain = VideoRecipe { look: Look { grain: 0.3, ..Default::default() }, ..Default::default() };
        // 1280×720 × 30 fps × 0.25 bit.
        let a = edited("mp4", "720p", &grain).unwrap();
        assert!(has(&a, &["-crf", "20"]) && has(&a, &["-maxrate", "6912k", "-bufsize", "13824k"]), "{a:?}");
        assert!(has(&edited("mp4-hevc", "source", &grain).unwrap(), &["-maxrate", "15552k"]));

        let clean = VideoRecipe { look: Look { saturation: 0.0, ..Default::default() }, ..Default::default() };
        assert!(!edited("mp4", "720p", &clean).unwrap().contains(&"-maxrate".to_owned()));
        // These modes don't combine with a ceiling.
        for backend in [Backend::Qsv, Backend::Amf, Backend::VideoToolbox] {
            assert!(grain_ceiling(&grain, (1280, 720), 30.0, backend).is_empty());
        }
    }

    #[test]
    fn edits_use_the_filter_graph_and_re_encode_sound() {
        use super::super::video_edit::Segment;
        let recipe = VideoRecipe { segments: vec![Segment::new(2.0, 4.0)], fade_in: 0.5, ..Default::default() };

        let a = edited("mp4", "720p", &recipe).unwrap();
        let ss = a.iter().position(|x| x == "-ss").unwrap();
        assert!(ss < a.iter().position(|x| x == "-i").unwrap(), "seek is an input option");
        assert!(has(&a, &["-map", "[v]", "-map", "[a]"]));
        assert!(has(&a, &["-c:a", "aac"]), "filtered sound can not be copied");
        let graph = &a[a.iter().position(|x| x == "-filter_complex").unwrap() + 1];
        assert!(graph.contains("scale=1280:720"));
        assert!(!a.contains(&"-vf".to_owned()));

        let mp3 = edited("mp3", "320k", &recipe).unwrap();
        assert!(has(&mp3, &["-map", "[a]"]) && !mp3.contains(&"[v]".to_owned()));

        let gif = edited("gif", "480p", &recipe).unwrap();
        assert!(has(&gif, &["-map", "[v]", "-an"]));

        assert!(edited("mkv", "remux", &recipe).is_err(), "remux can not apply edits");
        for target in &Catalog::get().kind(MediaKind::Video).targets {
            for quality in &target.qualities {
                if target.id != "mkv" {
                    assert!(edited(&target.id, &quality.id, &recipe).is_ok(), "{}/{}", target.id, quality.id);
                }
            }
        }
    }
}