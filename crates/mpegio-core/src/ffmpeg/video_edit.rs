//! Video and audio edits: a declarative recipe — cut, rotate / flip, crop, output size, fades,
//! volume, loudness, and extra tracks (video laid over the main picture, audio mixed in) — turned
//! into an FFmpeg filter graph.
//!
//! Order (same as the photo pipeline): cut → rotate → flip → crop → scale → overlays →
//! fades. Main-clip times are seconds in its source; track clips sit on the *output*
//! timeline (`at`) and use a part of their own source (`start`..`end`). Crop is normalized
//! (0..1) in the rotated + flipped frame, exactly as the editor shows it. Pure functions,
//! unit-tested without FFmpeg.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::probe::MediaInfo;
use crate::edit::{CropRect, MAX_OUTPUT_EDGE, OutputSize};
use crate::{Error, Result};

/// Most kept parts a cut may have.
pub const MAX_SEGMENTS: usize = 100;
/// Shortest kept part (seconds).
pub const MIN_SEGMENT: f64 = 0.05;
/// Longest fade (seconds).
pub const MAX_FADE: f64 = 30.0;
/// Loudest volume (4 = +12 dB).
pub const MAX_VOLUME: f64 = 4.0;
/// Loudness normalization to −14 LUFS (streaming level), true peak −1.5 dB. loudnorm
/// works at 192 kHz internally, so the result is brought back to 48 kHz.
const LOUDNORM: &str = "loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000";

/// Most clips on extra tracks.
pub const MAX_CLIPS: usize = 128;
/// Highest track number.
pub const MAX_LANE: u8 = 16;

/// A kept part of the source, in seconds.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Segment {
    pub start: f64,
    pub end: f64,
    /// Playback speed of this part, 0.25–4 (sound keeps its pitch).
    #[serde(default = "one")]
    pub speed: f64,
}

fn one() -> f64 {
    1.0
}

impl Segment {
    pub fn new(start: f64, end: f64) -> Self {
        Self { start, end, speed: 1.0 }
    }

    /// Length in the source.
    fn len(&self) -> f64 {
        self.end - self.start
    }

    /// Length in the result (after speed).
    fn out_len(&self) -> f64 {
        self.len() / self.speed
    }

    fn sped(&self) -> bool {
        (self.speed - 1.0).abs() > 1e-3
    }
}

/// atempo takes 0.5–2 per stage; chain stages for 0.25–4.
fn atempo(speed: f64) -> Vec<String> {
    let mut left = speed;
    let mut out = Vec::new();
    while left > 2.0 + 1e-9 {
        out.push("atempo=2".to_owned());
        left /= 2.0;
    }
    while left < 0.5 - 1e-9 {
        out.push("atempo=0.5".to_owned());
        left /= 0.5;
    }
    if (left - 1.0).abs() > 1e-3 {
        let v = format!("{left:.4}");
        out.push(format!("atempo={}", v.trim_end_matches('0').trim_end_matches('.')));
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClipKind {
    /// Picture laid over the main video (with its sound mixed in, unless silenced).
    Video,
    /// Sound mixed with the main audio.
    Audio,
    /// A still PNG (with transparency) laid over the picture: text, captions, a logo. Shown
    /// for `end - start` seconds, fading in and out briefly.
    Image,
}

/// How a still image (text, a caption) comes in and goes out. The editor's preview uses the
/// same timing and curves (`textMotion` in the UI).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Motion {
    /// A short fade in and out.
    #[default]
    Fade,
    /// Just appears and disappears.
    None,
    /// Rises into place, then keeps rising as it leaves.
    Rise,
    /// Drops into place from above, then falls away.
    Drop,
    /// Pops in with a little overshoot, shrinks a touch as it leaves.
    Pop,
}

impl Motion {
    /// Length of the way in (and out), seconds, for a clip `len` long; 0 = no animation.
    fn duration(self, len: f64) -> f64 {
        let d = match self {
            Self::None => 0.0,
            Self::Fade => (len / 4.0).min(0.25),
            Self::Rise | Self::Drop | Self::Pop => (len / 3.0).min(0.5),
        };
        if d >= 0.04 { d } else { 0.0 }
    }
}

const LOOKS_JSON: &str = include_str!("../../data/looks.json");

#[derive(Deserialize)]
struct LookPreset {
    id: String,
    look: Look,
}

/// The named look presets (`vivid`, `cinematic`, …), shared with the editor.
pub fn look_presets() -> Vec<(String, Look)> {
    serde_json::from_str::<Vec<LookPreset>>(LOOKS_JSON)
        .map(|v| v.into_iter().map(|p| (p.id, p.look)).collect())
        .unwrap_or_default()
}

/// Colour look of the whole picture. The same math runs in the editor's preview (an SVG
/// filter: per-channel brightness × contrast, then one colour matrix), so they match.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Look {
    /// Multiplier, 0.5–1.5.
    pub brightness: f64,
    /// Around mid-grey, 0.5–1.5.
    pub contrast: f64,
    /// 0 (grey) – 2.
    pub saturation: f64,
    /// 0–1.
    pub sepia: f64,
    /// −1 (cool) – 1 (warm).
    pub warmth: f64,
    /// 0–1 (σ up to 1% of the frame width).
    pub blur: f64,
    /// 0–1.
    pub vignette: f64,
    /// Film grain that changes every frame, 0–1.
    pub grain: f64,
    /// Chromatic aberration: red and blue pulled apart, 0–1 (up to 0.6% of the width).
    pub chroma: f64,
    /// Lens distortion: −1 (pincushion) – 1 (barrel).
    pub lens: f64,
}

impl Default for Look {
    fn default() -> Self {
        Self {
            brightness: 1.0,
            contrast: 1.0,
            saturation: 1.0,
            sepia: 0.0,
            warmth: 0.0,
            blur: 0.0,
            vignette: 0.0,
            grain: 0.0,
            chroma: 0.0,
            lens: 0.0,
        }
    }
}

const SEPIA: [[f64; 3]; 3] = [[0.393, 0.769, 0.189], [0.349, 0.686, 0.168], [0.272, 0.534, 0.131]];

impl Look {
    fn is_valid(&self) -> bool {
        let r = |v: f64, lo: f64, hi: f64| v.is_finite() && (lo..=hi).contains(&v);
        r(self.brightness, 0.5, 1.5)
            && r(self.contrast, 0.5, 1.5)
            && r(self.saturation, 0.0, 2.0)
            && r(self.sepia, 0.0, 1.0)
            && r(self.warmth, -1.0, 1.0)
            && r(self.blur, 0.0, 1.0)
            && r(self.vignette, 0.0, 1.0)
            && r(self.grain, 0.0, 1.0)
            && r(self.chroma, 0.0, 1.0)
            && r(self.lens, -1.0, 1.0)
    }

    /// Colour matrix: saturation (W3C feColorMatrix), then sepia, then warmth.
    pub fn matrix(&self) -> [[f64; 3]; 3] {
        let s = self.saturation;
        let sat = [
            [0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s],
            [0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s],
            [0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s],
        ];
        let p = self.sepia;
        let mut sepia = [[0.0; 3]; 3];
        for (i, row) in sepia.iter_mut().enumerate() {
            for (j, v) in row.iter_mut().enumerate() {
                *v = (1.0 - p) * f64::from(u8::from(i == j)) + p * SEPIA[i][j];
            }
        }
        let w = self.warmth;
        let warm = [1.0 + 0.12 * w, 1.0 + 0.02 * w, 1.0 - 0.12 * w];
        let mut m = [[0.0; 3]; 3];
        for i in 0..3 {
            for j in 0..3 {
                m[i][j] = warm[i] * (0..3).map(|k| sepia[i][k] * sat[k][j]).sum::<f64>();
            }
        }
        m
    }

    /// FFmpeg filters for a frame `width` px wide (none when neutral).
    fn filters(&self, width: u32) -> Vec<String> {
        let mut f = Vec::new();
        // Geometry first: the lens bends the picture, then colour fringes along it.
        if self.lens.abs() > 0.001 {
            f.push(format!("lenscorrection=k1={:.4}:k2={:.4}:i=bilinear", -0.35 * self.lens, -0.1 * self.lens));
        }
        if self.chroma > 0.001 {
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            let px = ((self.chroma * 0.006 * f64::from(width)).round() as i64).max(1);
            f.push(format!("rgbashift=rh=-{px}:bh={px}:edge=smear"));
        }
        let (k, c) = (self.brightness, self.contrast);
        if (k - 1.0).abs() > 1e-3 || (c - 1.0).abs() > 1e-3 {
            // x' = (k·x − ½)·c + ½, on 0–255 values.
            let e = format!("clip(val*{:.4}{:+.4},0,255)", k * c, 127.5 * (1.0 - c));
            f.push(format!("lutrgb=r='{e}':g='{e}':b='{e}'"));
        }
        let m = self.matrix();
        let identity = (0..3).all(|i| (0..3).all(|j| (m[i][j] - f64::from(u8::from(i == j))).abs() < 1e-4));
        if !identity {
            f.push(format!(
                "colorchannelmixer=rr={:.4}:rg={:.4}:rb={:.4}:gr={:.4}:gg={:.4}:gb={:.4}:br={:.4}:bg={:.4}:bb={:.4}",
                m[0][0], m[0][1], m[0][2], m[1][0], m[1][1], m[1][2], m[2][0], m[2][1], m[2][2]
            ));
        }
        if self.blur > 0.001 {
            f.push(format!("gblur=sigma={:.2}", self.blur * 0.01 * f64::from(width)));
        }
        if self.vignette > 0.001 {
            f.push(format!("vignette=angle={:.4}", 0.15 + self.vignette * 1.0));
        }
        if self.grain > 0.001 {
            // Film grain: brightness only (no coloured speckles), Gaussian, new every frame.
            f.push(format!("noise=c0s={:.0}:c0f=t", 3.0 + 22.0 * self.grain));
        }
        f
    }
}

/// Effects on the main clip's sound (track clips keep theirs).
#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct AudioFx {
    /// Low shelf at 100 Hz, dB (−12 – 12).
    pub bass: f64,
    /// Peak at 1 kHz, dB.
    pub mid: f64,
    /// High shelf at 3 kHz, dB.
    pub treble: f64,
    /// Clearer speech: low cut, presence lift, gentle compression.
    pub voice: bool,
    /// 0–1.
    pub echo: f64,
    /// Noise reduction, 0–1.
    pub denoise: f64,
    /// Pitch shift in semitones (−12 – 12); the speed stays the same.
    pub pitch: f64,
}

impl AudioFx {
    fn is_valid(&self) -> bool {
        let db = |v: f64| v.is_finite() && (-12.0..=12.0).contains(&v);
        let unit = |v: f64| v.is_finite() && (0.0..=1.0).contains(&v);
        db(self.bass) && db(self.mid) && db(self.treble) && unit(self.echo) && unit(self.denoise) && db(self.pitch)
    }

/// `sample_rate`: of the sound the filters run on (needed for the pitch shift).
    pub fn filters(&self, sample_rate: Option<u32>) -> Vec<String> {
        let mut f = Vec::new();
        if self.pitch.abs() > 0.01 {
            // Play faster / slower to change the pitch, then stretch back to the same length.
            let sr = sample_rate.unwrap_or(48_000);
            let ratio = 2f64.powf(self.pitch / 12.0);
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            let shifted = (f64::from(sr) * ratio).round() as u32;
            f.push(format!("asetrate={shifted}"));
            f.push(format!("aresample={sr}"));
            f.extend(atempo(1.0 / ratio));
        }
        if self.denoise > 0.001 {
            f.push(format!("afftdn=nr={:.1}:nf=-30", 6.0 + 18.0 * self.denoise));
        }
        if self.voice {
            f.push("highpass=f=80".into());
            f.push("equalizer=f=3000:t=q:w=1.2:g=3".into());
            f.push("acompressor=threshold=0.125:ratio=3:attack=10:release=200:makeup=2".into());
        }
        if self.bass.abs() > 0.05 {
            f.push(format!("bass=g={:.1}:f=100", self.bass));
        }
        if self.mid.abs() > 0.05 {
            f.push(format!("equalizer=f=1000:t=q:w=1:g={:.1}", self.mid));
        }
        if self.treble.abs() > 0.05 {
            f.push(format!("treble=g={:.1}:f=3000", self.treble));
        }
        if self.echo > 0.001 {
            f.push(format!("aecho=0.8:0.85:120|240:{:.3}|{:.3}", 0.35 * self.echo, 0.2 * self.echo));
        }
        f
    }
}

/// Picture-in-picture placement, normalized to the output frame: top-left corner and width
/// (the height follows the clip's own aspect ratio).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClipRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    /// Rounded corners: radius as a fraction of the window's width (0 = square, max 0.5).
    #[serde(default)]
    pub radius: f64,
}

/// How one kept part leads into the next.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TransitionKind {
    /// A straight cut.
    #[default]
    None,
    /// The picture dips to black (and the sound to silence) and comes back.
    Black,
    /// The same, through white.
    White,
    /// The next part fades in over the end of this one (they overlap: the result is shorter).
    Crossfade,
    /// The next part slides in from the right over this one (overlapping).
    Slide,
    /// The next part grows out of the middle of this one (overlapping).
    Zoom,
}

impl TransitionKind {
    /// Parts overlap for this transition (so the result gets shorter).
    pub fn overlaps(self) -> bool {
        matches!(self, Self::Crossfade | Self::Slide | Self::Zoom)
    }

    fn xfade(self) -> &'static str {
        match self {
            Self::Slide => "slideleft",
            Self::Zoom => "zoomin",
            _ => "fade",
        }
    }
}

/// How long consecutive kept parts overlap (overlapping transitions only): the transition's
/// length, at most half the shortest part; 0 when it is too short to show.
pub fn overlap(kept: &[Segment], transition: Transition) -> f64 {
    if !transition.kind.overlaps() || kept.len() < 2 {
        return 0.0;
    }
    let shortest = kept.iter().map(Segment::out_len).fold(f64::INFINITY, f64::min);
    let d = transition.duration.min(shortest / 2.0);
    if d >= 0.05 { d } else { 0.0 }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Transition {
    pub kind: TransitionKind,
    /// Whole dip, seconds (half out of one part, half into the next). Never changes the
    /// length of the result.
    pub duration: f64,
}

impl Default for Transition {
    fn default() -> Self {
        Self { kind: TransitionKind::None, duration: 0.5 }
    }
}

/// Longest transition, seconds.
pub const MAX_TRANSITION: f64 = 2.0;

/// A clip on an extra track.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Clip {
    /// Which of the recipe's `inputs` this clip plays (each clip has its own).
    pub input: usize,
    pub kind: ClipKind,
    /// Video: higher tracks draw on top.
    pub lane: u8,
    /// Where the clip starts on the output timeline (seconds).
    pub at: f64,
    /// The part of the clip's source that is used (seconds).
    pub start: f64,
    pub end: f64,
    /// 1 = unchanged, 0 = silent.
    pub volume: f64,
    /// Video: a window over the main picture; `None` fills the frame.
    #[serde(default)]
    pub rect: Option<ClipRect>,
    /// Fade in / out at the clip's own start and end, seconds: sound and, on a video track,
    /// the picture (so two clips overlapping on different tracks cross-fade).
    #[serde(default)]
    pub fade_in: f64,
    #[serde(default)]
    pub fade_out: f64,
    /// Images: how it comes in and goes out.
    #[serde(default)]
    pub motion: Motion,
}

impl Clip {
    fn len(&self) -> f64 {
        self.end - self.start
    }
}

/// What shows around the main video when it doesn't fill the output frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Background {
    Black,
    /// The same video, filling the frame and blurred.
    Blur,
}

impl Background {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "black" => Some(Self::Black),
            "blur" => Some(Self::Blur),
            _ => None,
        }
    }
}

/// Places the whole video on a frame of exactly the recipe's `size` instead of cropping to it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Canvas {
    pub background: Background,
    /// Size of the main video, centered: 1 = all of it just fits the frame. Parts that reach
    /// past the frame are cut off.
    pub scale: f64,
    /// Rounded corners of the main video, showing the background: radius as a fraction of the
    /// shorter side of its visible part (0 = square, 0.5 = fully round).
    #[serde(default)]
    pub radius: f64,
}

pub const CANVAS_SCALE: std::ops::RangeInclusive<f64> = 0.25..=4.0;
pub const CANVAS_RADIUS: std::ops::RangeInclusive<f64> = 0.0..=0.5;
/// Background blur (sigma) as a fraction of the frame's shorter side; the editor uses the same.
const CANVAS_BLUR: f64 = 0.04;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct VideoRecipe {
    /// Kept parts, played in this order (any order; a part may repeat). Empty = the whole clip.
    pub segments: Vec<Segment>,
    /// Clockwise, one of 0, 90, 180, 270.
    pub rotate: u16,
    pub flip_h: bool,
    pub flip_v: bool,
    pub crop: Option<CropRect>,
    /// Target size (e.g. a social preset). Scaled down to fit, never up — unless `canvas` is
    /// set: then the output is exactly this size.
    pub size: Option<OutputSize>,
    /// The video on a black or blurred background of the target size.
    pub canvas: Option<Canvas>,
    /// Fade from / to black (and silence), seconds.
    pub fade_in: f64,
    pub fade_out: f64,
    /// Main clip: 1 = unchanged, 0 = no sound.
    pub volume: f64,
    /// Even out the final mix to streaming loudness (EBU R128, −14 LUFS).
    pub normalize: bool,
    /// Colour look of the whole picture.
    pub look: Look,
    /// Effects on the main clip's sound.
    pub audio_fx: AudioFx,
    /// Between kept parts.
    pub transition: Transition,
    /// Clips on extra video / audio tracks.
    pub clips: Vec<Clip>,
    /// Files the clips play. Set by the app from files the user loaded — never read from
    /// the interface (so it can't name arbitrary paths).
    #[serde(skip)]
    pub inputs: Vec<PathBuf>,
}

impl Default for VideoRecipe {
    fn default() -> Self {
        Self {
            segments: Vec::new(),
            rotate: 0,
            flip_h: false,
            flip_v: false,
            crop: None,
            size: None,
            canvas: None,
            fade_in: 0.0,
            fade_out: 0.0,
            volume: 1.0,
            normalize: false,
            look: Look::default(),
            audio_fx: AudioFx::default(),
            transition: Transition::default(),
            clips: Vec::new(),
            inputs: Vec::new(),
        }
    }
}

impl VideoRecipe {
    pub fn validate(&self) -> Result<()> {
        let bad = |what: &str| Err(Error::Unsupported(format!("Invalid video edit: {what}")));
        if ![0, 90, 180, 270].contains(&self.rotate) {
            return bad("rotation must be 0, 90, 180 or 270");
        }
        if self.segments.len() > MAX_SEGMENTS {
            return bad("too many cuts");
        }
        for s in &self.segments {
            if !(s.start.is_finite() && s.end.is_finite()) || s.start < 0.0 || s.len() < MIN_SEGMENT {
                return bad("each part must be at least 0.05 s long");
            }
            if !(s.speed.is_finite() && (0.25..=4.0).contains(&s.speed)) {
                return bad("speed must be 0.25–4×");
            }
        }
        if self.crop.is_some_and(|c| !c.is_valid()) {
            return bad("crop must lie inside the frame");
        }
        if let Some(s) = self.size
            && !((2..=MAX_OUTPUT_EDGE).contains(&s.width) && (2..=MAX_OUTPUT_EDGE).contains(&s.height))
        {
            return bad("output size is out of range");
        }
        if let Some(c) = self.canvas {
            if self.size.is_none() {
                return bad("a background needs an output size");
            }
            if !CANVAS_SCALE.contains(&c.scale) {
                return bad("video scale must be 0.25–4");
            }
            if !CANVAS_RADIUS.contains(&c.radius) {
                return bad("corner radius must be 0–0.5");
            }
        }
        let in_range = |v: f64, max: f64| v.is_finite() && (0.0..=max).contains(&v);
        if !in_range(self.fade_in, MAX_FADE) || !in_range(self.fade_out, MAX_FADE) {
            return bad("fades must be 0–30 seconds");
        }
        if !in_range(self.volume, MAX_VOLUME) {
            return bad("volume is out of range");
        }
        if !self.look.is_valid() {
            return bad("look values are out of range");
        }
        if !self.audio_fx.is_valid() {
            return bad("sound effect values are out of range");
        }
        if !in_range(self.transition.duration, MAX_TRANSITION) {
            return bad("transitions must be 0–2 seconds");
        }
        if self.clips.len() > MAX_CLIPS {
            return bad("too many track clips");
        }
        for c in &self.clips {
            let times_ok = [c.at, c.start, c.end].iter().all(|v| v.is_finite()) && c.at >= 0.0 && c.start >= 0.0;
            let rect_ok = c.rect.is_none_or(|r| {
                [r.x, r.y, r.width, r.radius].iter().all(|v| v.is_finite())
                    && (0.0..=1.0).contains(&r.x)
                    && (0.0..=1.0).contains(&r.y)
                    && (0.05..=1.0).contains(&r.width)
                    && (0.0..=0.5).contains(&r.radius)
            });
            let fades_ok = in_range(c.fade_in, MAX_FADE) && in_range(c.fade_out, MAX_FADE);
            if !times_ok || !rect_ok || !fades_ok || c.len() < MIN_SEGMENT || c.lane > MAX_LANE || !in_range(c.volume, MAX_VOLUME) {
                return bad("a track clip has invalid times, track or volume");
            }
        }
        Ok(())
    }

    /// The parts that end up in the output, clipped to the source length. Empty when the
    /// whole clip is kept and its length is unknown.
    fn kept(&self, duration: Option<f64>) -> Result<Vec<Segment>> {
        if self.segments.is_empty() {
            return Ok(duration.map(|end| vec![Segment::new(0.0, end)]).unwrap_or_default());
        }
        let kept: Vec<Segment> = self
            .segments
            .iter()
            .map(|s| Segment { end: duration.map_or(s.end, |d| s.end.min(d)), ..*s })
            .filter(|s| s.len() >= MIN_SEGMENT / 2.0)
            .collect();
        if kept.is_empty() {
            return Err(Error::Unsupported("The selected part is outside the video".into()));
        }
        Ok(kept)
    }

    /// Length of the result, seconds: the main clip, or longer if a track clip runs past it.
    pub fn output_duration(&self, duration: Option<f64>) -> Option<f64> {
        let main = match self.kept(duration) {
            Ok(kept) if !kept.is_empty() => {
                #[allow(clippy::cast_precision_loss)]
                let joins = (kept.len() - 1) as f64;
                Some(kept.iter().map(Segment::out_len).sum::<f64>() - joins * overlap(&kept, self.transition))
            }
            _ => duration,
        };
        main.map(|m| m.max(self.clips_end()))
    }

    /// Where the last track clip ends on the output timeline.
    fn clips_end(&self) -> f64 {
        self.clips.iter().map(|c| c.at + c.len()).fold(0.0, f64::max)
    }
}

/// What the output needs from the graph.
#[derive(Debug, Clone, Copy, Default)]
pub struct GraphRequest {
    pub video: bool,
    pub audio: bool,
    /// Cap for the shorter side (a "1080p" quality).
    pub short_side: Option<u32>,
    /// GIF: frame rate, and the palette stage is added.
    pub gif_fps: Option<u32>,
}

/// FFmpeg pieces for an edited export. `input_args` go before the main `-i`,
/// `clip_input_args[i]` before the `-i` of `inputs[i]`; `filter` goes after the inputs as
/// `-filter_complex`. Outputs are labelled `[v]` and `[a]`.
#[derive(Debug, Clone, PartialEq)]
pub struct Graph {
    pub input_args: Vec<String>,
    pub clip_input_args: Vec<Vec<String>>,
    pub filter: String,
    pub video: bool,
    pub audio: bool,
    /// Output picture size, if there is a picture.
    pub size: Option<(u32, u32)>,
    /// Output length, for progress.
    pub duration: Option<f64>,
}

/// Builds the graph. `extras[i]` describes `recipe.inputs[i]` (FFmpeg input `i + 1`).
pub fn graph(recipe: &VideoRecipe, info: &MediaInfo, extras: &[MediaInfo], req: GraphRequest) -> Result<Graph> {
    recipe.validate()?;
    let want_video = req.video;
    if want_video && info.video.is_none() {
        return Err(Error::Unsupported("This file has no video track".into()));
    }

    // Every clip plays its own input, so each input stream feeds exactly one filter.
    let mut used = vec![false; extras.len()];
    for c in &recipe.clips {
        let Some(source) = extras.get(c.input) else {
            return Err(Error::Unsupported("A track clip refers to a file that is not loaded".into()));
        };
        if std::mem::replace(&mut used[c.input], true) {
            return Err(Error::Unsupported("Each track clip needs its own file input".into()));
        }
        match c.kind {
            ClipKind::Video if source.video.is_none() => {
                return Err(Error::Unsupported("A video track clip has no picture".into()));
            }
            ClipKind::Audio if source.audio.is_none() => {
                return Err(Error::Unsupported("An audio track clip has no sound".into()));
            }
            ClipKind::Image if source.video.is_none() => {
                return Err(Error::Unsupported("A text or image clip has no picture".into()));
            }
            _ => {}
        }
    }
    let clip_sound = |c: &&Clip| c.kind != ClipKind::Image && c.volume > 0.0 && extras[c.input].audio.is_some();
    let main_sound = info.audio.is_some() && recipe.volume > 0.0;
    let any_clip_sound = recipe.clips.iter().any(|c| clip_sound(&c));
    let want_audio = req.audio && (main_sound || any_clip_sound);
    let main_audio = want_audio && main_sound;
    if !want_video && !want_audio {
        return Err(Error::Unsupported(if info.audio.is_none() && !recipe.clips.iter().any(|c| extras[c.input].audio.is_some()) {
            "This file has no audio track".into()
        } else {
            "The sound is turned off, so there is nothing to export".into()
        }));
    }

    let kept = recipe.kept(info.duration_secs)?;
    let joined = overlap(&kept, recipe.transition);
    #[allow(clippy::cast_precision_loss)]
    let main_total = if kept.is_empty() {
        info.duration_secs
    } else {
        Some(kept.iter().map(Segment::out_len).sum::<f64>() - (kept.len() - 1) as f64 * joined)
    };
    // One part played at another speed: the chains below start with the speed change.
    let single_speed = (kept.len() == 1 && kept[0].sped()).then(|| kept[0].speed);
    // Track clips running past the main clip make the result longer: the main picture is
    // followed by black, its sound by silence.
    let total = main_total.map(|m| m.max(recipe.clips_end()));
    let extend = match (main_total, total) {
        (Some(m), Some(t)) if t - m > 0.0005 => t - m,
        _ => 0.0,
    };

    // Seek the main input to the earliest kept moment (fast), and stop after the latest.
    let offset = kept.iter().map(|s| s.start).fold(f64::INFINITY, f64::min);
    let offset = if offset.is_finite() { offset } else { 0.0 };
    let mut input_args = Vec::new();
    if offset > 0.0005 {
        input_args.extend(["-ss".to_owned(), secs(offset)]);
    }
    if !recipe.segments.is_empty() {
        let latest = kept.iter().map(|s| s.end).fold(0.0, f64::max);
        input_args.extend(["-t".to_owned(), secs(latest - offset)]);
    }
    // Clip inputs are seeked to the used part, so their streams start at 0.
    let clip_input_args = (0..extras.len())
        .map(|i| {
            recipe
                .clips
                .iter()
                .find(|c| c.input == i)
                .map(|c| match c.kind {
                    // A still PNG: read as one frame, held for the clip's length in the graph.
                    // Pop animates the image's size, so it needs frames as often as the video.
                    ClipKind::Image if c.motion == Motion::Pop => {
                        vec!["-framerate".to_owned(), "60".to_owned(), "-f".to_owned(), "png_pipe".to_owned()]
                    }
                    ClipKind::Image => vec!["-f".to_owned(), "png_pipe".to_owned()],
                    _ => vec!["-ss".to_owned(), secs(c.start), "-t".to_owned(), secs(c.len())],
                })
                .unwrap_or_default()
        })
        .collect();

    let mut parts: Vec<String> = Vec::new();
    let mut v = "[0:v:0]".to_owned();
    let mut a = "[0:a:0]".to_owned();

    if kept.len() > 1 {
        let n = kept.len();
        let labels = |p: &str| (0..n).map(|i| format!("[{p}{i}]")).collect::<String>();
        if want_video {
            parts.push(format!("[0:v:0]split={n}{}", labels("vs")));
        }
        if main_audio {
            parts.push(format!("[0:a:0]asplit={n}{}", labels("as")));
        }
        let mut concat_in = String::new();
        let t = recipe.transition;
        for (i, s) in kept.iter().enumerate() {
            let (start, end) = (secs(s.start - offset), secs(s.end - offset));
            // A dip at each join: the end of this part fades out, the start of the next fades
            // in (each half the transition, at most half the part). Lengths stay the same.
            let len = s.out_len();
            let half = (t.duration / 2.0).min(len / 2.0);
            let dip = matches!(t.kind, TransitionKind::Black | TransitionKind::White) && half >= 0.02;
            let (dip_in, dip_out) = (dip && i > 0, dip && i + 1 < n);
            if want_video {
                let pts = if s.sped() { format!("(PTS-STARTPTS)/{:.4}", s.speed) } else { "PTS-STARTPTS".to_owned() };
                let color = if t.kind == TransitionKind::White { ":color=white" } else { "" };
                let mut fades = String::new();
                if dip_in {
                    fades.push_str(&format!(",fade=t=in:st=0:d={}{color}", secs(half)));
                }
                if dip_out {
                    fades.push_str(&format!(",fade=t=out:st={}:d={}{color}", secs(len - half), secs(half)));
                }
                // xfade needs every input at one frame rate and time base.
                let even = if joined > 0.0 { format!(",fps={},settb=AVTB", fps_of(info)) } else { String::new() };
                parts.push(format!("[vs{i}]trim=start={start}:end={end},setpts={pts}{fades}{even}[vt{i}]"));
                concat_in.push_str(&format!("[vt{i}]"));
            }
            if main_audio {
                let tempo: String = atempo(s.speed).iter().map(|t| format!(",{t}")).collect();
                let mut fades = String::new();
                if dip_in {
                    fades.push_str(&format!(",afade=t=in:st=0:d={}", secs(half)));
                }
                if dip_out {
                    fades.push_str(&format!(",afade=t=out:st={}:d={}", secs(len - half), secs(half)));
                }
                parts.push(format!("[as{i}]atrim=start={start}:end={end},asetpts=PTS-STARTPTS{tempo}{fades}[at{i}]"));
                concat_in.push_str(&format!("[at{i}]"));
            }
        }
        if joined > 0.0 {
            // Overlapping transitions: each part starts `joined` seconds before the last ends.
            let d = secs(joined);
            let mut offset = 0.0;
            for i in 1..n {
                offset += kept[i - 1].out_len() - joined;
                let (vin, ain) = if i == 1 { ("[vt0]".to_owned(), "[at0]".to_owned()) } else { (format!("[vx{}]", i - 1), format!("[ax{}]", i - 1)) };
                let last = i + 1 == n;
                if want_video {
                    let out = if last { "[vc]".to_owned() } else { format!("[vx{i}]") };
                    parts.push(format!("{vin}[vt{i}]xfade=transition={}:duration={d}:offset={}{out}", t.kind.xfade(), secs(offset)));
                }
                if main_audio {
                    let out = if last { "[ac]".to_owned() } else { format!("[ax{i}]") };
                    parts.push(format!("{ain}[at{i}]acrossfade=d={d}:c1=tri:c2=tri{out}"));
                }
            }
        } else if want_video || main_audio {
            parts.push(format!(
                "{concat_in}concat=n={n}:v={}:a={}{}{}",
                u8::from(want_video),
                u8::from(main_audio),
                if want_video { "[vc]" } else { "" },
                if main_audio { "[ac]" } else { "" },
            ));
        }
        v = "[vc]".into();
        a = "[ac]".into();
    }

    let mut size = None;
    if let Some(video) = info.video.as_ref().filter(|_| want_video) {
        let mut f: Vec<String> = Vec::new();
        if let Some(speed) = single_speed {
            f.push(format!("setpts=(PTS-STARTPTS)/{speed:.4}"));
        }
        if let Some(fps) = req.gif_fps {
            f.push(format!("fps={fps}"));
        }
        match recipe.rotate {
            90 => f.push("transpose=clock".into()),
            180 => f.push("hflip,vflip".into()),
            270 => f.push("transpose=cclock".into()),
            _ => {}
        }
        if recipe.flip_h {
            f.push("hflip".into());
        }
        if recipe.flip_v {
            f.push("vflip".into());
        }
        // FFmpeg turns frames upright (rotation metadata) before filtering.
        let (mut w, mut h) = video.display_size();
        if recipe.rotate % 180 == 90 {
            (w, h) = (h, w);
        }
        if let Some(c) = recipe.crop {
            let (cw, ch, cx, cy) = crop_pixels(c, w, h);
            f.push(format!("crop={cw}:{ch}:{cx}:{cy}"));
            (w, h) = (cw, ch);
        }
        if let (Some(canvas), Some(size)) = (recipe.canvas, recipe.size) {
            let (fw, fh) = target_size(size.width, size.height, None, req.short_side).unwrap_or((even_px(size.width.into()), even_px(size.height.into())));
            v = place_on_canvas(&mut parts, &v, &mut f, (w, h), (fw, fh), canvas);
            (w, h) = (fw, fh);
        } else if let Some((sw, sh)) = target_size(w, h, recipe.size, req.short_side) {
            f.push(format!("scale={sw}:{sh}:flags=lanczos"));
            (w, h) = (sw, sh);
        }
        size = Some((w, h));
        f.push("setsar=1".into());
        if extend > 0.0 {
            f.push(format!("tpad=stop_mode=add:stop_duration={}", secs(extend)));
        }

        let mut tail: Vec<String> = recipe.look.filters(w);
        if recipe.fade_in > 0.0 {
            tail.push(format!("fade=t=in:st=0:d={}", secs(recipe.fade_in)));
        }
        if recipe.fade_out > 0.0
            && let Some(total) = total
        {
            tail.push(format!("fade=t=out:st={}:d={}", secs((total - recipe.fade_out).max(0.0)), secs(recipe.fade_out)));
        }

        // Video track clips, bottom track first, each filling the frame (cover).
        let mut overlays: Vec<&Clip> = recipe.clips.iter().filter(|c| c.kind != ClipKind::Audio).collect();
        overlays.sort_by_key(|c| c.lane);
        let last = if overlays.is_empty() {
            f.append(&mut tail);
            v.clone()
        } else {
            parts.push(format!("{v}{}[vb0]", f.join(",")));
            f.clear();
            for (k, c) in overlays.iter().enumerate() {
                let n = c.input + 1;
                let at = secs(c.at);
                // Fill the frame (cover), or a window sized from the clip's own aspect.
                let (fit, x, y, sized) = match (c.rect, extras[c.input].video.as_ref()) {
                    (Some(r), Some(src)) => {
                        let (pw, ph) = pip_size(r.width, w, src.display_size());
                        let mut fit = format!("scale={pw}:{ph}");
                        let radius = (r.radius * f64::from(pw)).min(f64::from(pw.min(ph)) / 2.0);
                        if radius >= 1.0 {
                            fit.push_str(&format!(
                                ",format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*{}'",
                                rounded_rect(pw, ph, radius)
                            ));
                        }
                        (fit, round_px(r.x * f64::from(w)), round_px(r.y * f64::from(h)), Some((pw, ph)))
                    }
                    _ => (format!("scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h}"), 0, 0, None),
                };
                let (mut ox, mut oy) = (x.to_string(), y.to_string());
                if c.kind == ClipKind::Image {
                    // One frame, held for the clip's length; it comes in and goes out with its motion.
                    let len = c.len();
                    let d = c.motion.duration(len);
                    let mut anim = String::new();
                    if d > 0.0 {
                        anim.push_str(&format!(",fade=t=in:st={at}:d={dd}:alpha=1,fade=t=out:st={}:d={dd}:alpha=1", secs(c.at + len - d), dd = secs(d)));
                        // Progress of the way in (0→1) and of the way out (0→1), as expressions of t.
                        let k_in = format!("clip((t-{at})/{dd},0,1)", dd = secs(d));
                        let k_out = format!("clip((t-{})/{dd},0,1)", secs(c.at + len - d), dd = secs(d));
                        let travel = 0.06 * f64::from(h);
                        match c.motion {
                            Motion::Rise => oy = format!("'{y}+{travel:.2}*pow(1-{k_in},3)-{travel:.2}*pow({k_out},3)'"),
                            Motion::Drop => oy = format!("'{y}-{travel:.2}*pow(1-{k_in},3)+{travel:.2}*pow({k_out},3)'"),
                            Motion::Pop => {
                                if let Some((pw, ph)) = sized {
                                    // Back-out overshoot on the way in, a slight shrink on the way out.
                                    let s = format!("(0.6+0.4*(1+2.70158*pow({k_in}-1,3)+1.70158*pow({k_in}-1,2)))*(1-0.2*pow({k_out},2))");
                                    anim.push_str(&format!(",scale=w='max(2,trunc({pw}*{s}/2)*2)':h='max(2,trunc({ph}*{s}/2)*2)':eval=frame"));
                                    ox = format!("'{x}+({pw}-overlay_w)/2'");
                                    oy = format!("'{y}+({ph}-overlay_h)/2'");
                                }
                            }
                            Motion::Fade | Motion::None => {}
                        }
                    }
                    parts.push(format!(
                        "[{n}:v:0]format=rgba,{fit},tpad=stop_mode=clone:stop_duration={},setpts=PTS-STARTPTS+{at}/TB{anim},setsar=1[ov{k}]",
                        secs(len)
                    ));
                } else {
                    let (fi, fo) = clip_fades(c);
                    let mut fades = String::new();
                    if fi > 0.0 || fo > 0.0 {
                        fades.push_str(",format=rgba");
                    }
                    if fi > 0.0 {
                        fades.push_str(&format!(",fade=t=in:st={at}:d={}:alpha=1", secs(fi)));
                    }
                    if fo > 0.0 {
                        fades.push_str(&format!(",fade=t=out:st={}:d={}:alpha=1", secs(c.at + c.len() - fo), secs(fo)));
                    }
                    parts.push(format!("[{n}:v:0]setpts=PTS-STARTPTS+{at}/TB,{fit}{fades},setsar=1[ov{k}]"));
                }
                parts.push(format!(
                    "[vb{k}][ov{k}]overlay=x={ox}:y={oy}:eof_action=pass:enable='between(t,{at},{})'[vb{}]",
                    secs(c.at + c.len()),
                    k + 1
                ));
            }
            f = tail;
            format!("[vb{}]", overlays.len())
        };
        if f.is_empty() {
            f.push("null".into());
        }
        if req.gif_fps.is_some() {
            parts.push(format!("{last}{},split[g1][g2]", f.join(",")));
            parts.push("[g1]palettegen=stats_mode=diff[gp]".into());
            parts.push("[g2][gp]paletteuse=dither=bayer:bayer_scale=4[v]".into());
        } else {
            parts.push(format!("{last}{}[v]", f.join(",")));
        }
    }

    if want_audio {
        let mut main: Vec<String> = Vec::new();
        if let Some(speed) = single_speed {
            main.extend(atempo(speed));
        }
        main.extend(recipe.audio_fx.filters(info.audio.as_ref().and_then(|a| a.sample_rate)));
        // Echo rings on after the sound ends: keep the main clip its own length.
        if recipe.audio_fx.echo > 0.001
            && let Some(len) = main_total
        {
            main.push(format!("atrim=duration={}", secs(len)));
        }
        if (recipe.volume - 1.0).abs() > 1e-3 {
            main.push(format!("volume={:.3}", recipe.volume));
        }
        if extend > 0.0
            && let Some(total) = total
        {
            main.push(format!("apad=whole_dur={}", secs(total)));
        }
        let mut fades: Vec<String> = Vec::new();
        if recipe.fade_in > 0.0 {
            fades.push(format!("afade=t=in:st=0:d={}", secs(recipe.fade_in)));
        }
        if recipe.fade_out > 0.0
            && let Some(total) = total
        {
            fades.push(format!("afade=t=out:st={}:d={}", secs((total - recipe.fade_out).max(0.0)), secs(recipe.fade_out)));
        }

        let sounding: Vec<&Clip> = recipe.clips.iter().filter(clip_sound).collect();
        if sounding.is_empty() {
            // Main sound only: one chain.
            if recipe.normalize {
                main.push(LOUDNORM.into());
            }
            main.extend(fades);
            if main.is_empty() {
                main.push("anull".into());
            }
            parts.push(format!("{a}{}[a]", main.join(",")));
        } else {
            // The mix lasts as long as the main bed; silence stands in if it has no sound.
            if main_audio {
                if main.is_empty() {
                    main.push("anull".into());
                }
                parts.push(format!("{a}{}[am]", main.join(",")));
            } else {
                let total = total.ok_or_else(|| Error::Unsupported("The length of this video is unknown".into()))?;
                parts.push(format!("anullsrc=r=48000:cl=stereo,atrim=duration={}[am]", secs(total)));
            }
            let mut inputs = String::from("[am]");
            for (k, c) in sounding.iter().enumerate() {
                let n = c.input + 1;
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                let delay = (c.at * 1000.0).round() as u64;
                let (fi, fo) = clip_fades(c);
                let mut fades = String::new();
                if fi > 0.0 {
                    fades.push_str(&format!(",afade=t=in:st=0:d={}", secs(fi)));
                }
                if fo > 0.0 {
                    fades.push_str(&format!(",afade=t=out:st={}:d={}", secs(c.len() - fo), secs(fo)));
                }
                parts.push(format!(
                    "[{n}:a:0]asetpts=PTS-STARTPTS,volume={:.3}{fades},adelay=delays={delay}:all=1[ax{k}]",
                    c.volume
                ));
                inputs.push_str(&format!("[ax{k}]"));
            }
            parts.push(format!(
                "{inputs}amix=inputs={}:duration=first:dropout_transition=0:normalize=0[amx]",
                sounding.len() + 1
            ));
            let mut last: Vec<String> = Vec::new();
            if recipe.normalize {
                last.push(LOUDNORM.into());
            }
            last.extend(fades);
            if last.is_empty() {
                last.push("anull".into());
            }
            parts.push(format!("[amx]{}[a]", last.join(",")));
        }
    }

    Ok(Graph {
        input_args,
        clip_input_args,
        filter: parts.join(";"),
        video: want_video,
        audio: want_audio,
        size,
        duration: total,
    })
}

/// Adds the filters that put a `w`×`h` picture (input label `v`, filters so far in `f`) on a
/// background of the frame's size. Returns the label to go on from; `f` holds what follows it.
fn place_on_canvas(parts: &mut Vec<String>, v: &str, f: &mut Vec<String>, (w, h): (u32, u32), (fw, fh): (u32, u32), canvas: Canvas) -> String {
    let (pw, ph) = (f64::from(w), f64::from(h));
    let k = (f64::from(fw) / pw).min(f64::from(fh) / ph) * canvas.scale;
    // What reaches past the frame is cut off first, so big scales stay cheap.
    let (cw, ch) = (even_px(pw.min(f64::from(fw) / k)).min(w), even_px(ph.min(f64::from(fh) / k)).min(h));
    let (sw, sh) = (even_px(pw * k).min(fw), even_px(ph * k).min(fh));
    let mut main = Vec::new();
    if (cw, ch) != (w, h) {
        main.push(format!("crop={cw}:{ch}"));
    }
    if (sw, sh) != (cw, ch) {
        main.push(format!("scale={sw}:{sh}:flags=lanczos"));
    }
    let radius = canvas.radius * f64::from(sw.min(sh));
    let rounded = radius >= 1.0;
    // Covered edge to edge: no background to draw.
    let covered = (sw, sh) == (fw, fh);
    if !rounded && (covered || canvas.background == Background::Black) {
        if !covered {
            main.push(format!("pad={fw}:{fh}:(ow-iw)/2:(oh-ih)/2:black"));
        }
        f.append(&mut main);
        return v.to_owned();
    }
    f.push("split[cbg][cfg]".into());
    parts.push(format!("{v}{}", f.join(",")));
    f.clear();
    let background = match canvas.background {
        // Only the padding beside a scrap of the video: black in its own colour range, in time
        // with its frames.
        Background::Black => format!("crop=2:2,format=yuv444p10le,pad={}:{fh}:0:0:black,crop={fw}:{fh}:2:0", fw + 2),
        // Blurred at a quarter of the size: looks the same and is much faster.
        // Full-resolution colour, or gblur would spread it twice as far as the brightness; 10
        // bits against banding.
        Background::Blur => {
            let (bw, bh) = (even_px(f64::from(fw) / 4.0), even_px(f64::from(fh) / 4.0));
            let sigma = CANVAS_BLUR * f64::from(bw.min(bh));
            format!("scale={bw}:{bh}:force_original_aspect_ratio=increase,crop={bw}:{bh},format=yuv444p10le,gblur=sigma={sigma:.2}:steps=3,scale={fw}:{fh}:flags=bicubic")
        }
    };
    parts.push(format!("[cbg]{background},setsar=1{}[cb]", if rounded { ",format=yuv444p10le" } else { "" }));
    if rounded {
        // Mixed by a mask drawn once and held: alpha would take the picture down to 8 bits.
        main.push("format=yuv444p10le".into());
        if !covered {
            main.push(format!("pad={fw}:{fh}:(ow-iw)/2:(oh-ih)/2:black"));
        }
        let mask = format!("1023*{}", rounded_rect(sw, sh, radius));
        parts.push(format!("color=black:s={fw}x{fh}:r=1:d=1,format=yuv444p10le,geq=lum='{mask}':cb='{mask}':cr='{mask}'[cm]"));
    }
    main.push("setsar=1".into());
    parts.push(format!("[cfg]{}[cf]", main.join(",")));
    parts.push(if rounded { "[cb][cf][cm]maskedmerge[cv]".into() } else { "[cb][cf]overlay=x=(W-w)/2:y=(H-h)/2:format=auto[cv]".into() });
    "[cv]".into()
}

/// `geq` expression: 1 inside a centered `w`×`h` rectangle with rounded corners, 0 outside,
/// falling off over one pixel at the arc (anti-aliased).
fn rounded_rect(w: u32, h: u32, radius: f64) -> String {
    let (x, y) = (f64::from(w) / 2.0 - radius, f64::from(h) / 2.0 - radius);
    format!("clip({radius:.2}+0.5-hypot(max(0,abs(X+0.5-W/2)-{x:.2}),max(0,abs(Y+0.5-H/2)-{y:.2})),0,1)")
}

/// Nearest even pixel count, at least 2.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn even_px(x: f64) -> u32 {
    ((x / 2.0).round() as u32 * 2).max(2)
}

/// Window size for a picture-in-picture clip: `width` of the frame, height from the
/// source's aspect ratio; even numbers.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn pip_size(width: f64, frame_w: u32, (sw, sh): (u32, u32)) -> (u32, u32) {
    let even = |v: f64| ((v / 2.0).round() as u32 * 2).max(2);
    let pw = even(width * f64::from(frame_w));
    let ph = even(f64::from(pw) * f64::from(sh.max(1)) / f64::from(sw.max(1)));
    (pw, ph)
}

/// The source's frame rate (30 if unknown).
pub(super) fn frame_rate(info: &MediaInfo) -> f64 {
    info.video.as_ref().and_then(|v| v.fps).filter(|f| f.is_finite() && *f > 1.0 && *f <= 240.0).unwrap_or(30.0)
}

/// The source's frame rate for xfade, as text.
fn fps_of(info: &MediaInfo) -> String {
    let s = format!("{:.3}", frame_rate(info));
    s.trim_end_matches('0').trim_end_matches('.').to_owned()
}

/// A clip's fades, each at most half its length (so in and out never overlap).
fn clip_fades(c: &Clip) -> (f64, f64) {
    let half = c.len() / 2.0;
    let f = |v: f64| if v >= 0.01 { v.min(half) } else { 0.0 };
    (f(c.fade_in), f(c.fade_out))
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn round_px(v: f64) -> u32 {
    v.max(0.0).round() as u32
}

fn secs(t: f64) -> String {
    format!("{:.3}", t.max(0.0))
}

/// Normalized crop → even pixel size and offset inside a `w`×`h` frame.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn crop_pixels(c: CropRect, w: u32, h: u32) -> (u32, u32, u32, u32) {
    let even = |len: f64, max: u32| (((len / 2.0).round() as u32) * 2).clamp(2, max - max % 2);
    let cw = even(f64::from(c.width) * f64::from(w), w);
    let ch = even(f64::from(c.height) * f64::from(h), h);
    let cx = ((f64::from(c.x) * f64::from(w)).round() as u32).min(w - cw);
    let cy = ((f64::from(c.y) * f64::from(h)).round() as u32).min(h - ch);
    (cw, ch, cx, cy)
}

/// Size after fitting into `size` and capping the shorter side at `short` — never larger
/// than `w`×`h`. Even numbers. `None` when nothing changes.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn target_size(w: u32, h: u32, size: Option<OutputSize>, short: Option<u32>) -> Option<(u32, u32)> {
    let (fw, fh) = (f64::from(w), f64::from(h));
    let mut k: f64 = 1.0;
    if let Some(s) = size {
        k = k.min(f64::from(s.width) / fw).min(f64::from(s.height) / fh);
    }
    if let Some(short) = short {
        k = k.min(f64::from(short) / fw.min(fh));
    }
    if k >= 1.0 {
        return None;
    }
    let even = |x: f64| (((x * k) / 2.0).round() as u32 * 2).max(2);
    Some((even(fw), even(fh)))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::super::probe::{AudioInfo, VideoInfo};
    use super::*;

    fn info(w: u32, h: u32, rotation: i32, audio: bool) -> MediaInfo {
        MediaInfo {
            format_name: "mov,mp4,m4a,3gp,3g2,mj2".into(),
            duration_secs: Some(20.0),
            video: Some(VideoInfo { codec: "h264".into(), width: w, height: h, rotation, fps: Some(30.0) }),
            audio: audio.then(|| AudioInfo { codec: "aac".into(), sample_rate: Some(48_000), channels: Some(2) }),
        }
    }

    fn sound() -> MediaInfo {
        MediaInfo {
            format_name: "mp3".into(),
            duration_secs: Some(180.0),
            video: None,
            audio: Some(AudioInfo { codec: "mp3".into(), sample_rate: Some(44_100), channels: Some(2) }),
        }
    }

    const AV: GraphRequest = GraphRequest { video: true, audio: true, short_side: None, gif_fps: None };

    fn g(recipe: &VideoRecipe, main: &MediaInfo) -> Result<Graph> {
        graph(recipe, main, &[], AV)
    }

    #[test]
    fn plain_recipe_passes_streams_through() {
        let g = g(&VideoRecipe::default(), &info(1920, 1080, 0, true)).unwrap();
        assert!(g.input_args.is_empty());
        assert_eq!(g.filter, "[0:v:0]setsar=1[v];[0:a:0]anull[a]");
        assert_eq!(g.duration, Some(20.0));
    }

    #[test]
    fn single_part_trims_by_seeking() {
        let recipe = VideoRecipe { segments: vec![Segment::new(2.5, 7.0)], ..Default::default() };
        let g = g(&recipe, &info(1920, 1080, 0, true)).unwrap();
        assert_eq!(g.input_args, ["-ss", "2.500", "-t", "4.500"]);
        assert_eq!(g.duration, Some(4.5));
        assert!(!g.filter.contains("trim"));
    }

    #[test]
    fn several_parts_are_cut_and_joined() {
        let recipe = VideoRecipe {
            segments: vec![Segment::new(1.0, 3.0), Segment::new(5.0, 6.0)],
            ..Default::default()
        };
        let g = g(&recipe, &info(1920, 1080, 0, true)).unwrap();
        assert_eq!(g.input_args, ["-ss", "1.000", "-t", "5.000"]);
        assert!(g.filter.contains("[0:v:0]split=2[vs0][vs1]"));
        assert!(g.filter.contains("[vs1]trim=start=4.000:end=5.000,setpts=PTS-STARTPTS[vt1]"));
        assert!(g.filter.contains("[at1]concat=n=2:v=1:a=1[vc][ac]"));
        assert!(g.filter.contains("[vc]setsar=1[v]"));
        assert_eq!(g.duration, Some(3.0));
    }

    #[test]
    fn parts_past_the_end_are_clipped() {
        let recipe = VideoRecipe { segments: vec![Segment::new(18.0, 40.0)], ..Default::default() };
        let g = g(&recipe, &info(640, 360, 0, false)).unwrap();
        assert_eq!(g.duration, Some(2.0));
        let outside = VideoRecipe { segments: vec![Segment::new(30.0, 40.0)], ..Default::default() };
        assert!(graph(&outside, &info(640, 360, 0, false), &[], AV).is_err());
    }

    #[test]
    fn rotate_flip_crop_and_preset_size() {
        // Portrait phone clip (stored landscape + rotation), cropped, fitted to 1080.
        let recipe = VideoRecipe {
            rotate: 90,
            flip_h: true,
            crop: Some(CropRect { x: 0.0, y: 0.0, width: 1.0, height: 0.5625 }),
            size: Some(OutputSize { width: 1080, height: 1080 }),
            ..Default::default()
        };
        // Display 1080×1920, rotated 90° → 1920×1080; crop full width, 56.25% height → 1920×608.
        let g = g(&recipe, &info(1920, 1080, 90, false)).unwrap();
        assert!(g.filter.starts_with("[0:v:0]transpose=clock,hflip,crop=1920:608:0:0,scale=1080:342:flags=lanczos,setsar=1[v]"));
        assert!(!g.audio);
    }

    #[test]
    fn never_upscales_and_caps_quality() {
        assert_eq!(target_size(640, 360, Some(OutputSize { width: 1080, height: 1920 }), None), None);
        assert_eq!(target_size(3840, 2160, None, Some(1080)), Some((1920, 1080)));
        assert_eq!(target_size(1001, 1501, None, Some(721)).map(|(w, h)| (w % 2, h % 2)), Some((0, 0)));
    }

    #[test]
    fn crop_stays_inside_and_even() {
        let (w, h, x, y) = crop_pixels(CropRect { x: 0.9, y: 0.9, width: 0.2, height: 0.2 }, 1001, 999);
        assert_eq!((w % 2, h % 2), (0, 0));
        assert!(x + w <= 1001 && y + h <= 999);
    }

    #[test]
    fn fades_and_volume() {
        let recipe = VideoRecipe { fade_in: 1.0, fade_out: 2.0, volume: 0.5, ..Default::default() };
        let g = g(&recipe, &info(640, 360, 0, true)).unwrap();
        assert!(g.filter.contains("fade=t=in:st=0:d=1.000,fade=t=out:st=18.000:d=2.000[v]"));
        assert!(g.filter.contains("[0:a:0]volume=0.500,afade=t=in:st=0:d=1.000,afade=t=out:st=18.000:d=2.000[a]"));
    }

    #[test]
    fn muted_drops_audio_and_audio_only_export_needs_sound() {
        let muted = VideoRecipe { volume: 0.0, ..Default::default() };
        let g = g(&muted, &info(640, 360, 0, true)).unwrap();
        assert!(!g.audio && !g.filter.contains("[a]"));
        let audio_only = GraphRequest { video: false, audio: true, ..Default::default() };
        assert!(graph(&muted, &info(640, 360, 0, true), &[], audio_only).is_err());
        let g = graph(&VideoRecipe::default(), &info(640, 360, 0, true), &[], audio_only).unwrap();
        assert_eq!(g.filter, "[0:a:0]anull[a]");
    }

    #[test]
    fn gif_gets_fps_and_palette() {
        let req = GraphRequest { video: true, audio: false, short_side: Some(480), gif_fps: Some(15) };
        let g = graph(&VideoRecipe::default(), &info(1920, 1080, 0, true), &[], req).unwrap();
        assert!(g.filter.starts_with("[0:v:0]fps=15,scale=854:480:flags=lanczos,setsar=1,split[g1][g2]"));
        assert!(g.filter.ends_with("[g2][gp]paletteuse=dither=bayer:bayer_scale=4[v]"));
    }

    #[test]
    fn parts_play_in_any_order() {
        // The second half first, then the opening — as dragged on the timeline.
        let recipe = VideoRecipe {
            segments: vec![Segment::new(6.0, 8.0), Segment::new(1.0, 3.0)],
            ..Default::default()
        };
        let g = g(&recipe, &info(640, 360, 0, true)).unwrap();
        assert_eq!(g.input_args, ["-ss", "1.000", "-t", "7.000"]);
        assert!(g.filter.contains("[vs0]trim=start=5.000:end=7.000"));
        assert!(g.filter.contains("[vs1]trim=start=0.000:end=2.000"));
        assert!(g.filter.contains("[vt0][at0][vt1][at1]concat=n=2:v=1:a=1[vc][ac]"));
        assert_eq!(g.duration, Some(4.0));
    }

    #[test]
    fn rejects_bad_recipes() {
        let negative = VideoRecipe { segments: vec![Segment::new(-1.0, 5.0)], ..Default::default() };
        assert!(negative.validate().is_err());
        assert!(VideoRecipe { rotate: 45, ..Default::default() }.validate().is_err());
        assert!(VideoRecipe { fade_in: f64::NAN, ..Default::default() }.validate().is_err());
        assert!(VideoRecipe { volume: 9.0, ..Default::default() }.validate().is_err());
        let tiny = VideoRecipe { segments: vec![Segment::new(1.0, 1.01)], ..Default::default() };
        assert!(tiny.validate().is_err());
    }

    fn clip(input: usize, kind: ClipKind, lane: u8, at: f64, start: f64, end: f64) -> Clip {
        Clip { input, kind, lane, at, start, end, volume: 1.0, rect: None, fade_in: 0.0, fade_out: 0.0, motion: Motion::default() }
    }

    #[test]
    fn overlapping_transitions_shorten_the_result() {
        let recipe = VideoRecipe {
            segments: vec![Segment::new(0.0, 2.0), Segment::new(5.0, 6.0), Segment::new(8.0, 10.0)],
            transition: Transition { kind: TransitionKind::Slide, duration: 0.8 },
            ..Default::default()
        };
        let g = graph(&recipe, &info(1920, 1080, 0, true), &[], GraphRequest { video: true, audio: true, ..Default::default() }).unwrap();
        // The middle part is 1 s, so the overlap is capped at 0.5 s; two joins: 5 − 1 = 4 s.
        assert_eq!(g.duration, Some(4.0));
        assert!(g.filter.contains("fps=30,settb=AVTB[vt0]"), "{}", g.filter);
        assert!(g.filter.contains("[vt0][vt1]xfade=transition=slideleft:duration=0.500:offset=1.500[vx1]"), "{}", g.filter);
        assert!(g.filter.contains("[vx1][vt2]xfade=transition=slideleft:duration=0.500:offset=2.000[vc]"), "{}", g.filter);
        assert!(g.filter.contains("[ax1][at2]acrossfade=d=0.500:c1=tri:c2=tri[ac]"), "{}", g.filter);
        assert!(!g.filter.contains("concat="));
        assert_eq!(recipe.output_duration(Some(20.0)), Some(4.0));
    }

    #[test]
    fn text_motions_animate_position_scale_and_alpha() {
        let text = |motion| VideoRecipe {
            clips: vec![Clip { motion, rect: Some(ClipRect { x: 0.1, y: 0.5, width: 0.8, radius: 0.0 }), ..clip(0, ClipKind::Image, 2, 1.0, 0.0, 3.0) }],
            ..Default::default()
        };
        let still = [info(800, 100, 0, false)];
        let req = GraphRequest { video: true, audio: false, ..Default::default() };
        // 3 s clip: motions take 0.5 s in and out (fade keeps its 0.25 s).
        let rise = graph(&text(Motion::Rise), &info(1920, 1080, 0, false), &still, req).unwrap().filter;
        assert!(rise.contains("fade=t=in:st=1.000:d=0.500:alpha=1,fade=t=out:st=3.500:d=0.500:alpha=1"), "{rise}");
        assert!(rise.contains("overlay=x=192:y='540+64.80*pow(1-clip((t-1.000)/0.500,0,1),3)-64.80*pow(clip((t-3.500)/0.500,0,1),3)'"), "{rise}");
        let pop = graph(&text(Motion::Pop), &info(1920, 1080, 0, false), &still, req).unwrap().filter;
        assert!(pop.contains(":eval=frame"), "{pop}");
        assert!(pop.contains("overlay=x='192+(1536-overlay_w)/2':y='540+(192-overlay_h)/2'"), "{pop}");
        let fade = graph(&text(Motion::Fade), &info(1920, 1080, 0, false), &still, req).unwrap().filter;
        assert!(fade.contains("fade=t=in:st=1.000:d=0.250:alpha=1"), "{fade}");
        assert!(fade.contains("overlay=x=192:y=540:"), "{fade}");
        let none = graph(&text(Motion::None), &info(1920, 1080, 0, false), &still, req).unwrap().filter;
        assert!(!none.contains("alpha=1"), "{none}");
        // Old projects and the command line don't name a motion: a fade.
        let parsed: Clip = serde_json::from_str(r#"{"input":0,"kind":"image","lane":2,"at":0,"start":0,"end":1,"volume":0}"#).unwrap();
        assert_eq!(parsed.motion, Motion::Fade);
    }

    #[test]
    fn transitions_dip_at_every_join_without_changing_the_length() {
        let recipe = VideoRecipe {
            segments: vec![Segment::new(0.0, 2.0), Segment::new(5.0, 6.0), Segment::new(8.0, 10.0)],
            transition: Transition { kind: TransitionKind::White, duration: 0.6 },
            ..Default::default()
        };
        let g = graph(&recipe, &info(1920, 1080, 0, true), &[], GraphRequest { video: true, audio: true, ..Default::default() }).unwrap();
        // First part: only fades out; middle: in and out; last: only in.
        assert!(g.filter.contains("setpts=PTS-STARTPTS,fade=t=out:st=1.700:d=0.300:color=white[vt0]"), "{}", g.filter);
        assert!(g.filter.contains("fade=t=in:st=0:d=0.300:color=white,fade=t=out:st=0.700:d=0.300:color=white[vt1]"));
        assert!(g.filter.contains("setpts=PTS-STARTPTS,fade=t=in:st=0:d=0.300:color=white[vt2]"));
        assert!(g.filter.contains("afade=t=out:st=1.700:d=0.300[at0]"));
        assert_eq!(g.duration, Some(5.0), "dips don't shorten the result");

        let none = VideoRecipe { transition: Transition::default(), ..recipe.clone() };
        let g = graph(&none, &info(1920, 1080, 0, true), &[], GraphRequest { video: true, audio: true, ..Default::default() }).unwrap();
        assert!(!g.filter.contains("fade="), "a straight cut by default");
        assert!(VideoRecipe { transition: Transition { kind: TransitionKind::Black, duration: 5.0 }, ..recipe }.validate().is_err());
    }

    #[test]
    fn canvas_places_the_whole_video_on_a_background() {
        let story = |background, scale| VideoRecipe {
            size: Some(OutputSize { width: 1080, height: 1920 }),
            canvas: Some(Canvas { background, scale, radius: 0.0 }),
            ..Default::default()
        };
        let src = info(1280, 720, 0, false);

        let black = g(&story(Background::Black, 1.0), &src).unwrap();
        assert_eq!(black.filter, "[0:v:0]scale=1080:608:flags=lanczos,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black,setsar=1[v]");
        assert_eq!(black.size, Some((1080, 1920)), "always the full preset size");

        let blur = g(&story(Background::Blur, 0.5), &src).unwrap();
        assert!(blur.filter.starts_with("[0:v:0]split[cbg][cfg];[cbg]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,format=yuv444p10le,gblur=sigma=10.80:steps=3,scale=1080:1920"), "{}", blur.filter);
        assert!(blur.filter.contains("[cfg]scale=540:304:flags=lanczos,setsar=1[cf];[cb][cf]overlay=x=(W-w)/2:y=(H-h)/2:format=auto[cv];[cv]setsar=1[v]"), "{}", blur.filter);

        // Bigger than the frame: cut to it, and no background once it is covered.
        let wide = g(&story(Background::Blur, 2.0), &src).unwrap();
        assert!(wide.filter.contains("[cfg]crop=640:720,scale=1080:1216:flags=lanczos"), "{}", wide.filter);
        let full = g(&story(Background::Blur, 4.0), &src).unwrap();
        assert_eq!(full.filter, "[0:v:0]crop=320:568,scale=1080:1920:flags=lanczos,setsar=1[v]");

        // A resolution quality caps the frame, not the video inside it.
        let req = GraphRequest { video: true, audio: false, short_side: Some(720), gif_fps: None };
        assert_eq!(graph(&story(Background::Black, 1.0), &src, &[], req).unwrap().size, Some((720, 1280)));

        assert!(story(Background::Black, 5.0).validate().is_err());
        assert!(story(Background::Black, f64::NAN).validate().is_err());
        assert!(VideoRecipe { size: None, ..story(Background::Black, 1.0) }.validate().is_err());
    }

    #[test]
    fn canvas_rounds_the_corners_of_the_video() {
        let story = |background, scale, radius| VideoRecipe {
            size: Some(OutputSize { width: 1080, height: 1920 }),
            canvas: Some(Canvas { background, scale, radius }),
            ..Default::default()
        };
        let src = info(1280, 720, 0, false);

        // 10% of the shorter side of the 1080×608 video.
        let blur = g(&story(Background::Blur, 1.0, 0.1), &src).unwrap();
        assert!(blur.filter.contains("geq=lum='1023*clip(60.80+0.5-hypot(max(0,abs(X+0.5-W/2)-479.20),max(0,abs(Y+0.5-H/2)-243.20)),0,1)'"), "{}", blur.filter);
        assert!(blur.filter.contains("pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black,setsar=1[cf];[cb][cf][cm]maskedmerge[cv]"), "{}", blur.filter);
        assert_eq!(blur.size, Some((1080, 1920)));

        let black = g(&story(Background::Black, 1.0, 0.1), &src).unwrap();
        assert!(black.filter.contains("pad=1082:1920:0:0:black,crop=1080:1920:2:0,setsar=1") && black.filter.contains("maskedmerge"), "{}", black.filter);

        // The video fills the frame: the background still shows in its corners.
        let full = g(&story(Background::Blur, 4.0, 0.5), &src).unwrap();
        assert!(full.filter.contains("gblur") && full.filter.contains("clip(540.00+0.5-") && !full.filter.contains("pad="), "{}", full.filter);

        assert!(story(Background::Black, 1.0, 0.6).validate().is_err());
        assert!(story(Background::Black, 1.0, -0.1).validate().is_err());
        assert!(story(Background::Black, 1.0, f64::NAN).validate().is_err());

        // Projects saved before there was a radius still load.
        assert_eq!(serde_json::from_str::<Canvas>(r#"{"background":"blur","scale":1}"#).unwrap().radius, 0.0);
    }

    #[test]
    fn look_presets_are_valid() {
        let looks = look_presets();
        assert!(looks.len() >= 10);
        assert!(looks.iter().all(|(_, l)| l.is_valid()));
        assert!(looks.iter().any(|(id, l)| id == "mono" && l.saturation == 0.0));
    }

    #[test]
    fn clip_fades_and_pitch() {
        let recipe = VideoRecipe {
            clips: vec![
                Clip { fade_in: 0.5, fade_out: 9.0, ..clip(0, ClipKind::Audio, 1, 2.0, 0.0, 4.0) },
                Clip { fade_in: 1.0, ..clip(1, ClipKind::Video, 2, 1.0, 0.0, 3.0) },
            ],
            audio_fx: AudioFx { pitch: 12.0, ..Default::default() },
            ..Default::default()
        };
        let g = graph(&recipe, &info(1920, 1080, 0, true), &[sound(), info(1280, 720, 0, false)], GraphRequest { video: true, audio: true, ..Default::default() }).unwrap();
        // Fade out capped at half the clip (2 s of 4 s).
        assert!(g.filter.contains("volume=1.000,afade=t=in:st=0:d=0.500,afade=t=out:st=2.000:d=2.000,adelay=delays=2000:all=1"), "{}", g.filter);
        assert!(g.filter.contains(",format=rgba,fade=t=in:st=1.000:d=1.000:alpha=1,setsar=1[ov0]"), "{}", g.filter);
        // An octave up: twice the rate, back to 48 kHz, half the tempo.
        assert!(g.filter.contains("asetrate=96000,aresample=48000,atempo=0.5"), "{}", g.filter);
        assert!(VideoRecipe { audio_fx: AudioFx { pitch: 13.0, ..Default::default() }, ..Default::default() }.validate().is_err());
    }

    #[test]
    fn rounded_windows_get_an_alpha_mask() {
        let main = info(1920, 1080, 0, false);
        let src = info(640, 360, 0, false);
        let recipe = VideoRecipe {
            clips: vec![Clip { rect: Some(ClipRect { x: 0.5, y: 0.5, width: 0.4, radius: 0.1 }), ..clip(0, ClipKind::Video, 2, 0.0, 0.0, 2.0) }],
            ..Default::default()
        };
        let g = graph(&recipe, &main, std::slice::from_ref(&src), GraphRequest { video: true, ..Default::default() }).unwrap();
        assert!(g.filter.contains(",format=rgba,geq="), "{}", g.filter);
        assert!(g.filter.contains("clip(76.80+0.5-hypot("), "radius is 10% of the window width: {}", g.filter);
        let square = VideoRecipe { clips: vec![Clip { rect: Some(ClipRect { x: 0.5, y: 0.5, width: 0.4, radius: 0.0 }), ..clip(0, ClipKind::Video, 2, 0.0, 0.0, 2.0) }], ..Default::default() };
        let g = graph(&square, &main, std::slice::from_ref(&src), GraphRequest { video: true, ..Default::default() }).unwrap();
        assert!(!g.filter.contains("geq="));
    }

    #[test]
    fn picture_in_picture_is_scaled_and_placed() {
        // A 16:9 clip in a window 30% of a 1080×1920 (portrait) frame, bottom-right-ish.
        let recipe = VideoRecipe {
            clips: vec![Clip { rect: Some(ClipRect { x: 0.65, y: 0.7, width: 0.3, radius: 0.0 }), ..clip(0, ClipKind::Video, 2, 1.0, 0.0, 2.0) }],
            ..Default::default()
        };
        let g = graph(&recipe, &info(1080, 1920, 0, false), &[info(1920, 1080, 0, false)], AV).unwrap();
        // 30% of 1080 = 324 wide; 324 × 9/16 = 182.25 → 182.
        assert!(g.filter.contains("[1:v:0]setpts=PTS-STARTPTS+1.000/TB,scale=324:182,setsar=1[ov0]"));
        assert!(g.filter.contains("[vb0][ov0]overlay=x=702:y=1344:eof_action=pass:enable='between(t,1.000,3.000)'[vb1]"));

        let bad = VideoRecipe {
            clips: vec![Clip { rect: Some(ClipRect { x: 0.5, y: 0.5, width: 0.0, radius: 0.0 }), ..clip(0, ClipKind::Video, 2, 0.0, 0.0, 1.0) }],
            ..Default::default()
        };
        assert!(bad.validate().is_err());
    }

    #[test]
    fn video_track_is_laid_over_the_final_frame() {
        let recipe = VideoRecipe {
            size: Some(OutputSize { width: 1280, height: 720 }),
            fade_out: 1.0,
            clips: vec![
                clip(1, ClipKind::Video, 2, 4.0, 0.0, 2.0),
                Clip { volume: 0.0, ..clip(0, ClipKind::Video, 1, 1.0, 10.0, 13.0) },
            ],
            ..Default::default()
        };
        let extras = [info(640, 360, 0, true), info(1080, 1920, 0, false)];
        let g = graph(&recipe, &info(1920, 1080, 0, true), &extras, AV).unwrap();
        // Inputs are seeked to the used part.
        assert_eq!(g.clip_input_args, [vec!["-ss", "10.000", "-t", "3.000"], vec!["-ss", "0.000", "-t", "2.000"]]);
        // Main chain, then lane 1 (input 1 → FFmpeg #1) and lane 2 (input 2 → #2) on top, then the fade.
        assert!(g.filter.contains("[0:v:0]scale=1280:720:flags=lanczos,setsar=1[vb0]"));
        assert!(g.filter.contains("[1:v:0]setpts=PTS-STARTPTS+1.000/TB,scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,setsar=1[ov0]"));
        assert!(g.filter.contains("[vb0][ov0]overlay=x=0:y=0:eof_action=pass:enable='between(t,1.000,4.000)'[vb1]"));
        assert!(g.filter.contains("[vb1][ov1]overlay=x=0:y=0:eof_action=pass:enable='between(t,4.000,6.000)'[vb2]"));
        assert!(g.filter.contains("[vb2]fade=t=out:st=19.000:d=1.000[v]"));
        // The silenced clip adds no sound and the other has none: the main sound plays alone.
        assert!(g.filter.ends_with("[0:a:0]afade=t=out:st=19.000:d=1.000[a]"));
        assert!(!g.filter.contains("amix"));
    }

    #[test]
    fn audio_files_are_edited_and_normalized() {
        let song = sound();
        let recipe = VideoRecipe {
            segments: vec![Segment::new(30.0, 60.0), Segment::new(10.0, 20.0)],
            volume: 1.5,
            normalize: true,
            fade_out: 3.0,
            clips: vec![Clip { volume: 0.3, ..clip(0, ClipKind::Audio, 1, 5.0, 0.0, 20.0) }],
            ..Default::default()
        };
        let req = GraphRequest { video: false, audio: true, ..Default::default() };
        let g = graph(&recipe, &song, &[sound()], req).unwrap();
        assert!(!g.video && g.audio);
        assert_eq!(g.duration, Some(40.0));
        assert!(g.filter.contains("[0:a:0]asplit=2[as0][as1]"));
        assert!(g.filter.contains("concat=n=2:v=0:a=1[ac]"));
        assert!(g.filter.contains("[ac]volume=1.500[am]"));
        assert!(g.filter.ends_with("[amx]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,afade=t=out:st=37.000:d=3.000[a]"));

        let alone = VideoRecipe { normalize: true, ..Default::default() };
        let g = graph(&alone, &song, &[], req).unwrap();
        assert_eq!(g.filter, "[0:a:0]loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[a]");
    }

    #[test]
    fn parts_change_speed_and_keep_pitch() {
        let recipe = VideoRecipe {
            segments: vec![Segment { start: 0.0, end: 4.0, speed: 2.0 }, Segment { start: 6.0, end: 7.0, speed: 0.25 }],
            ..Default::default()
        };
        let sped = g(&recipe, &info(640, 360, 0, true)).unwrap();
        // 4 s at 2× = 2 s, 1 s at 0.25× = 4 s.
        assert_eq!(sped.duration, Some(6.0));
        assert!(sped.filter.contains("[vs0]trim=start=0.000:end=4.000,setpts=(PTS-STARTPTS)/2.0000[vt0]"));
        assert!(sped.filter.contains("[as1]atrim=start=6.000:end=7.000,asetpts=PTS-STARTPTS,atempo=0.5,atempo=0.5[at1]"));

        let one = VideoRecipe { segments: vec![Segment { start: 1.0, end: 5.0, speed: 4.0 }], ..Default::default() };
        let g2 = g(&one, &info(640, 360, 0, true)).unwrap();
        assert_eq!(g2.duration, Some(1.0));
        assert!(g2.filter.starts_with("[0:v:0]setpts=(PTS-STARTPTS)/4.0000,setsar=1[v]"));
        assert!(g2.filter.contains("[0:a:0]atempo=2,atempo=2[a]"));
        assert!(VideoRecipe { segments: vec![Segment { start: 0.0, end: 1.0, speed: 9.0 }], ..Default::default() }.validate().is_err());
    }

    #[test]
    fn looks_and_effects_become_filters() {
        let look = Look { brightness: 1.1, contrast: 1.2, saturation: 0.0, vignette: 0.5, grain: 0.5, chroma: 0.5, lens: 0.5, ..Default::default() };
        let recipe = VideoRecipe {
            look,
            audio_fx: AudioFx { bass: 4.0, voice: true, denoise: 0.5, ..Default::default() },
            ..Default::default()
        };
        let fx = g(&recipe, &info(1000, 500, 0, true)).unwrap();
        assert!(fx.filter.contains("lenscorrection=k1=-0.1750:k2=-0.0500"));
        assert!(fx.filter.contains("rgbashift=rh=-3:bh=3:edge=smear"));
        // (1.1·x − 127.5)·1.2 + 127.5 = 1.32·x − 25.5
        assert!(fx.filter.contains("lutrgb=r='clip(val*1.3200-25.5000,0,255)'"));
        // Saturation 0: every row is the luminance weights.
        assert!(fx.filter.contains("colorchannelmixer=rr=0.2130:rg=0.7150:rb=0.0720"));
        assert!(fx.filter.contains("vignette=angle=0.6500"));
        assert!(fx.filter.contains("noise=c0s=14:c0f=t"));
        assert!(fx.filter.contains("[0:a:0]afftdn=nr=15.0:nf=-30,highpass=f=80,"));
        assert!(fx.filter.contains("bass=g=4.0:f=100"));

        let plain = g(&VideoRecipe::default(), &info(640, 360, 0, true)).unwrap();
        assert_eq!(plain.filter, "[0:v:0]setsar=1[v];[0:a:0]anull[a]");
        assert!(VideoRecipe { look: Look { lens: 3.0, ..Default::default() }, ..Default::default() }.validate().is_err());
    }

    #[test]
    fn tracks_past_the_end_make_the_result_longer() {
        // Main clip 20 s; a video clip on V2 from 18 s to 26 s.
        let recipe = VideoRecipe { fade_out: 1.0, clips: vec![clip(0, ClipKind::Video, 2, 18.0, 0.0, 8.0)], ..Default::default() };
        assert_eq!(recipe.output_duration(Some(20.0)), Some(26.0));
        let g = graph(&recipe, &info(1920, 1080, 0, true), &[info(1920, 1080, 0, false)], AV).unwrap();
        assert_eq!(g.duration, Some(26.0));
        assert!(g.filter.contains("[0:v:0]setsar=1,tpad=stop_mode=add:stop_duration=6.000[vb0]"));
        assert!(g.filter.contains("fade=t=out:st=25.000:d=1.000[v]"));
        assert!(g.filter.contains("[0:a:0]apad=whole_dur=26.000,afade=t=out:st=25.000:d=1.000[a]"));
    }

    #[test]
    fn audio_tracks_are_mixed_under_the_main_sound() {
        let recipe = VideoRecipe {
            fade_in: 0.5,
            clips: vec![Clip { volume: 0.4, ..clip(0, ClipKind::Audio, 1, 2.5, 30.0, 45.0) }],
            ..Default::default()
        };
        let g = graph(&recipe, &info(1920, 1080, 0, true), &[sound()], AV).unwrap();
        assert!(g.filter.contains("[0:a:0]anull[am]"));
        assert!(g.filter.contains("[1:a:0]asetpts=PTS-STARTPTS,volume=0.400,adelay=delays=2500:all=1[ax0]"));
        assert!(g.filter.contains("[am][ax0]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[amx]"));
        assert!(g.filter.contains("[amx]afade=t=in:st=0:d=0.500[a]"));

        // A muted main clip still exports the music, over silence of the video's length.
        let muted = VideoRecipe { volume: 0.0, ..recipe.clone() };
        let g = graph(&muted, &info(1920, 1080, 0, true), &[sound()], AV).unwrap();
        assert!(g.audio);
        assert!(g.filter.contains("anullsrc=r=48000:cl=stereo,atrim=duration=20.000[am]"));
    }

    #[test]
    fn clips_must_match_their_inputs() {
        let missing = VideoRecipe { clips: vec![clip(3, ClipKind::Audio, 1, 0.0, 0.0, 1.0)], ..Default::default() };
        assert!(graph(&missing, &info(640, 360, 0, true), &[sound()], AV).is_err());
        let shared = VideoRecipe {
            clips: vec![clip(0, ClipKind::Audio, 1, 0.0, 0.0, 1.0), clip(0, ClipKind::Audio, 2, 3.0, 0.0, 1.0)],
            ..Default::default()
        };
        assert!(graph(&shared, &info(640, 360, 0, true), &[sound()], AV).is_err());
        let picture_from_sound = VideoRecipe { clips: vec![clip(0, ClipKind::Video, 1, 0.0, 0.0, 1.0)], ..Default::default() };
        assert!(graph(&picture_from_sound, &info(640, 360, 0, true), &[sound()], AV).is_err());
        let bad_lane = VideoRecipe { clips: vec![clip(0, ClipKind::Audio, 99, 0.0, 0.0, 1.0)], ..Default::default() };
        assert!(bad_lane.validate().is_err());
    }
}
