//! What the CLI and the MCP server share: finding FFmpeg, turning options into a job,
//! running one job at a time and waiting for its result.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, channel};
use std::sync::{Mutex, PoisonError};

use mpegio_core::{
    Background, CANVAS_RADIUS, CANVAS_SCALE, Canvas, Clip, ClipKind, ClipRect, look_presets,
    Catalog, Converter, EditRecipe, FileEntry, JobEvent, JobSpec, MediaKind, MetadataPolicy, OutputSize, Segment, SocialPresets, Toolchain,
    VideoRecipe, centered_crop, photo, probe,
};
use serde::Deserialize;

/// Options of one conversion, from command-line flags or an MCP tool call.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConvertOptions {
    /// Target format id, e.g. "mp4", "jpg", "mp3" (see `mpegio formats`).
    pub to: String,
    /// Quality id; default: the format's first (best) one.
    #[serde(default)]
    pub quality: Option<String>,
    /// Output folder; default: next to each input.
    #[serde(default)]
    pub out_dir: Option<PathBuf>,
    /// Kept parts, played in order (video / audio). Seconds.
    #[serde(default)]
    pub trim: Vec<Range>,
    /// Playback speed, 0.25–4 (video / audio).
    #[serde(default)]
    pub speed: Option<f64>,
    /// Clockwise: 90, 180 or 270 (images / video).
    #[serde(default)]
    pub rotate: Option<u16>,
    /// "h", "v" or "hv" (images / video).
    #[serde(default)]
    pub flip: Option<String>,
    /// Social preset "platform/preset", e.g. "instagram/story": centered crop + size.
    #[serde(default)]
    pub preset: Option<String>,
    /// With a preset (video): the whole video on a "black" or "blur" background, not a crop.
    #[serde(default)]
    pub background: Option<String>,
    /// With a background: size of the video on it, 0.25–4 (1 = all of it fits the frame).
    #[serde(default)]
    pub scale: Option<f64>,
    /// With a background: rounded corners of the video, 0–0.5 of its shorter side.
    #[serde(default)]
    pub radius: Option<f64>,
    /// Sound volume, 0–2 (1 = unchanged).
    #[serde(default)]
    pub volume: Option<f64>,
    /// Drop the sound.
    #[serde(default)]
    pub mute: bool,
    /// Even out loudness to −14 LUFS.
    #[serde(default)]
    pub normalize: bool,
    /// Fade in / out, seconds (video / audio).
    #[serde(default)]
    pub fade_in: Option<f64>,
    #[serde(default)]
    pub fade_out: Option<f64>,
    /// Remove date, camera and location metadata.
    #[serde(default)]
    pub strip_metadata: bool,
    /// Colour look for video: vivid, warm, cool, mono, vintage, cinematic, fade, noir, vhs.
    #[serde(default)]
    pub look: Option<String>,
    /// A sound laid under the whole video / audio from the start (music, voice-over).
    #[serde(default)]
    pub music: Option<PathBuf>,
    /// Its volume, 0–1 (default 0.6).
    #[serde(default)]
    pub music_volume: Option<f64>,
    /// A PNG logo in the bottom-right corner of the whole video.
    #[serde(default)]
    pub watermark: Option<PathBuf>,
    /// Its width as a fraction of the frame width, 0.05–0.5 (default 0.16).
    #[serde(default)]
    pub watermark_size: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Range {
    #[serde(default)]
    pub start: f64,
    /// None: to the end.
    #[serde(default)]
    pub end: Option<f64>,
}

/// Seconds from "90", "1:30", "1:30.5" or "1:02:03".
pub fn parse_time(s: &str) -> Option<f64> {
    let mut total = 0.0;
    for part in s.trim().split(':') {
        let v: f64 = part.parse().ok()?;
        if !v.is_finite() || v < 0.0 {
            return None;
        }
        total = total * 60.0 + v;
    }
    Some(total)
}

/// "START-END" (either side may be empty: from the start / to the end).
pub fn parse_range(s: &str) -> Option<(Option<f64>, Option<f64>)> {
    let (a, b) = s.split_once('-')?;
    let side = |x: &str| if x.trim().is_empty() { Some(None) } else { parse_time(x).map(Some) };
    Some((side(a)?, side(b)?))
}

pub struct Engine {
    converter: Converter,
    events: Mutex<Receiver<JobEvent>>,
}

/// FFmpeg next to this program or one folder up (installed with the app: `bin\mpegio.exe`
/// beside the app's own FFmpeg), else `MPEGIO_FFMPEG_DIR`, else `PATH`.
pub fn locate_toolchain() -> Option<Toolchain> {
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf));
    exe_dir
        .as_deref()
        .and_then(Toolchain::in_dir)
        .or_else(|| exe_dir.as_deref().and_then(Path::parent).and_then(Toolchain::in_dir))
        .or_else(|| std::env::var_os("MPEGIO_FFMPEG_DIR").and_then(|d| Toolchain::in_dir(Path::new(&d))))
        .or_else(Toolchain::from_path_env)
}

impl Engine {
    pub fn start(hardware: bool) -> Result<Self, String> {
        let toolchain = locate_toolchain().ok_or("FFmpeg not found: put ffmpeg and ffprobe next to mpegio, set MPEGIO_FFMPEG_DIR, or add them to PATH")?;
        let (tx, rx) = channel();
        let tx = Mutex::new(tx);
        let converter = Converter::new(toolchain, 1, move |event| {
            let _ = tx.lock().unwrap_or_else(PoisonError::into_inner).send(event);
        });
        converter.set_hardware(hardware);
        Ok(Self { converter, events: Mutex::new(rx) })
    }

    pub fn toolchain(&self) -> &Toolchain {
        self.converter.toolchain()
    }

    /// Runs one job to the end; `progress` gets 0..1.
    pub fn run(&self, spec: JobSpec, mut progress: impl FnMut(f32)) -> Result<PathBuf, String> {
        let submitted = self.converter.submit(spec).map_err(|e| e.to_string())?;
        let events = self.events.lock().unwrap_or_else(PoisonError::into_inner);
        loop {
            match events.recv().map_err(|_| "The converter stopped".to_owned())? {
                JobEvent::Progress { id, fraction } if id == submitted.id => progress(fraction),
                JobEvent::Finished { id, output, .. } if id == submitted.id => return Ok(output),
                JobEvent::Failed { id, error } if id == submitted.id => return Err(error),
                JobEvent::Cancelled { id } if id == submitted.id => return Err("Cancelled".into()),
                _ => {}
            }
        }
    }

    /// The job for `file` with `options`, checked: known format and quality, edits that
    /// fit the kind of file.
    pub fn spec(&self, file: &FileEntry, options: &ConvertOptions) -> Result<JobSpec, String> {
        let target = Catalog::get().target(file.kind, &options.to).ok_or_else(|| {
            let ids: Vec<_> = Catalog::get().kind(file.kind).targets.iter().map(|t| t.id.as_str()).collect();
            format!("{} ({}) can't be converted to \"{}\" — choose one of: {}", file.name, kind_name(file.kind), options.to, ids.join(", "))
        })?;
        let quality = match &options.quality {
            Some(q) if target.qualities.iter().any(|x| &x.id == q) => q.clone(),
            Some(q) => {
                let ids: Vec<_> = target.qualities.iter().map(|x| x.id.as_str()).collect();
                return Err(format!("Unknown quality \"{q}\" for {} — choose one of: {}", target.id, ids.join(", ")));
            }
            None => target.qualities.first().map(|q| q.id.clone()).ok_or("This format has no quality levels")?,
        };

        let rotate = options.rotate.unwrap_or(0);
        if ![0, 90, 180, 270].contains(&rotate) {
            return Err("--rotate must be 90, 180 or 270".into());
        }
        let (flip_h, flip_v) = match options.flip.as_deref() {
            None => (false, false),
            Some("h") => (true, false),
            Some("v") => (false, true),
            Some("hv" | "vh") => (true, true),
            Some(other) => return Err(format!("--flip must be h, v or hv, not \"{other}\"")),
        };
        let preset = match options.preset.as_deref() {
            None => None,
            Some(p) => {
                let (platform, id) = p.split_once('/').ok_or("--preset is platform/preset, e.g. instagram/story")?;
                Some(SocialPresets::get().find(platform, id).ok_or_else(|| format!("Unknown preset \"{p}\" — see `mpegio presets`"))?)
            }
        };
        if options.background.is_some() && preset.is_none() {
            return Err("--background needs --preset (it sets the size of the frame)".into());
        }
        if options.scale.is_some() && options.background.is_none() {
            return Err("--scale needs --background black or blur".into());
        }
        if options.radius.is_some() && options.background.is_none() {
            return Err("--radius needs --background black or blur (it shows in the corners)".into());
        }
        let swap = rotate % 180 == 90;
        let name_suffix = preset.map(|p| format!("-{}", options.preset.as_deref().unwrap_or(&p.id).replace('/', "-")));
        let metadata = MetadataPolicy { keep: !options.strip_metadata, remove_location: true };

        let sound_edits = !options.trim.is_empty()
            || options.speed.is_some()
            || options.volume.is_some()
            || options.mute
            || options.normalize
            || options.fade_in.is_some()
            || options.fade_out.is_some()
            || options.music.is_some();
        let picture_edits = rotate != 0 || flip_h || flip_v || preset.is_some();
        let video_only = options.look.is_some() || options.watermark.is_some() || options.background.is_some();

        let mut spec = JobSpec {
            input: file.path.clone(),
            kind: file.kind,
            target: target.id.clone(),
            quality,
            output_dir: options.out_dir.clone(),
            edit: None,
            video_edit: None,
            name_suffix: name_suffix.or_else(|| (sound_edits || picture_edits).then(|| "-edited".to_owned())),
            metadata,
        };

        match file.kind {
            MediaKind::Image => {
                if sound_edits || video_only {
                    return Err(format!("{}: trim, speed, sound, looks, backgrounds and watermarks are for video and audio", file.name));
                }
                if picture_edits {
                    let mut recipe = EditRecipe { rotate, flip_h, flip_v, ..Default::default() };
                    if let Some(p) = preset {
                        let decoded = photo::decode(Some(self.toolchain()), &file.path).map_err(|e| e.to_string())?;
                        let (w, h) = (decoded.image.width(), decoded.image.height());
                        let (w, h) = if swap { (h, w) } else { (w, h) };
                        recipe.crop = Some(centered_crop(w, h, p.aspect_ratio()));
                        recipe.size = Some(OutputSize { width: p.width, height: p.height });
                    }
                    spec.edit = Some(recipe);
                }
            }
            MediaKind::Video | MediaKind::Audio => {
                if file.kind == MediaKind::Audio && (picture_edits || video_only) {
                    return Err(format!("{}: rotate, flip, presets, looks and watermarks are for images and video", file.name));
                }
                if sound_edits || picture_edits || video_only {
                    spec.video_edit = Some(self.video_recipe(file, options, rotate, flip_h, flip_v, preset)?);
                }
            }
        }
        Ok(spec)
    }

    fn video_recipe(
        &self,
        file: &FileEntry,
        options: &ConvertOptions,
        rotate: u16,
        flip_h: bool,
        flip_v: bool,
        preset: Option<&mpegio_core::Preset>,
    ) -> Result<VideoRecipe, String> {
        let speed = options.speed.unwrap_or(1.0);
        if !(0.25..=4.0).contains(&speed) {
            return Err("--speed must be between 0.25 and 4".into());
        }
        let info = probe(self.toolchain(), &file.path).map_err(|e| e.to_string())?;
        let duration = info.duration_secs.unwrap_or(0.0);
        let mut segments: Vec<Segment> = options.trim.iter().map(|r| Segment { start: r.start, end: r.end.unwrap_or(duration), speed }).collect();
        if segments.is_empty() && (speed - 1.0).abs() > 1e-9 {
            if duration <= 0.0 {
                return Err(format!("{}: unknown length, can't change its speed", file.name));
            }
            segments.push(Segment { start: 0.0, end: duration, speed });
        }
        for s in &mut segments {
            if duration > 0.0 {
                s.end = s.end.min(duration);
            }
            if s.end <= s.start {
                return Err(format!("{}: a trim range ends before it starts (or past the end, {duration:.1} s)", file.name));
            }
        }
        let volume = if options.mute { 0.0 } else { options.volume.unwrap_or(1.0) };
        if !(0.0..=2.0).contains(&volume) {
            return Err("--volume must be between 0 and 2".into());
        }
        let mut recipe = VideoRecipe {
            segments,
            rotate,
            flip_h,
            flip_v,
            fade_in: options.fade_in.unwrap_or(0.0),
            fade_out: options.fade_out.unwrap_or(0.0),
            volume,
            normalize: options.normalize,
            ..Default::default()
        };
        // Frame shape after turning and cropping (for placing the watermark).
        let mut frame = info.video.as_ref().map(|v| {
            let (w, h) = v.display_size();
            if rotate % 180 == 90 { (h, w) } else { (w, h) }
        });
        if let Some(p) = preset {
            let (w, h) = frame.ok_or_else(|| format!("{}: no picture to crop", file.name))?;
            if let Some(name) = &options.background {
                let background = Background::parse(name).ok_or_else(|| format!("--background must be black or blur, not \"{name}\""))?;
                let scale = options.scale.unwrap_or(1.0);
                if !CANVAS_SCALE.contains(&scale) {
                    return Err("--scale must be between 0.25 and 4".into());
                }
                let radius = options.radius.unwrap_or(0.0);
                if !CANVAS_RADIUS.contains(&radius) {
                    return Err("--radius must be between 0 and 0.5".into());
                }
                recipe.canvas = Some(Canvas { background, scale, radius });
            } else {
                recipe.crop = Some(centered_crop(w, h, p.aspect_ratio()));
            }
            recipe.size = Some(OutputSize { width: p.width, height: p.height });
            frame = Some((p.width, p.height));
        }
        if let Some(name) = &options.look {
            let looks = look_presets();
            recipe.look = looks.iter().find(|(id, _)| id == name).map(|(_, l)| *l).ok_or_else(|| {
                format!("Unknown look \"{name}\" — choose one of: {}", looks.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>().join(", "))
            })?;
        }
        // Tracks run under the whole result, never past it.
        let length = recipe.output_duration(info.duration_secs).filter(|l| *l > 0.0);
        if let Some(music) = &options.music {
            let length = length.ok_or_else(|| format!("{}: unknown length, can't add music", file.name))?;
            let sound = probe(self.toolchain(), music).map_err(|e| format!("Music: {e}"))?;
            if sound.audio.is_none() {
                return Err(format!("{} has no sound", music.display()));
            }
            let end = sound.duration_secs.map_or(length, |d| d.min(length));
            let volume = options.music_volume.unwrap_or(0.6);
            if !(0.0..=1.0).contains(&volume) {
                return Err("--music-volume must be between 0 and 1".into());
            }
            recipe.clips.push(Clip { input: recipe.inputs.len(), kind: ClipKind::Audio, lane: 1, at: 0.0, start: 0.0, end, volume, rect: None, fade_in: 0.5, fade_out: 1.5, motion: Default::default() });
            recipe.inputs.push(music.clone());
        }
        if let Some(logo) = &options.watermark {
            let length = length.ok_or_else(|| format!("{}: unknown length, can't add a watermark", file.name))?;
            let (fw, fh) = frame.ok_or_else(|| format!("{}: no picture for a watermark", file.name))?;
            let still = photo::still_info(logo).map_err(|e| format!("Watermark: {e}"))?;
            let (lw, lh) = still.video.map(|v| (v.width, v.height)).unwrap_or((1, 1));
            let width = options.watermark_size.unwrap_or(0.16);
            if !(0.05..=0.5).contains(&width) {
                return Err("--watermark-size must be between 0.05 and 0.5".into());
            }
            // Bottom-right, with a margin of 3% of the frame width on both sides.
            let margin = 0.03;
            let height = width * f64::from(fw) / f64::from(fh) * f64::from(lh) / f64::from(lw.max(1));
            let rect = ClipRect { x: 1.0 - width - margin, y: (1.0 - height - margin * f64::from(fw) / f64::from(fh)).max(0.0), width, radius: 0.0 };
            recipe.clips.push(Clip { input: recipe.inputs.len(), kind: ClipKind::Image, lane: 2, at: 0.0, start: 0.0, end: length, volume: 0.0, rect: Some(rect), fade_in: 0.0, fade_out: 0.0, motion: Default::default() });
            recipe.inputs.push(logo.clone());
        }
        Ok(recipe)
    }
}

pub fn kind_name(kind: MediaKind) -> &'static str {
    match kind {
        MediaKind::Image => "image",
        MediaKind::Video => "video",
        MediaKind::Audio => "audio",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_and_ranges() {
        assert_eq!(parse_time("90"), Some(90.0));
        assert_eq!(parse_time("1:30.5"), Some(90.5));
        assert_eq!(parse_time("1:02:03"), Some(3723.0));
        assert_eq!(parse_time("-3"), None);
        assert_eq!(parse_time("x"), None);
        assert_eq!(parse_range("0:05-0:20"), Some((Some(5.0), Some(20.0))));
        assert_eq!(parse_range("-10"), Some((None, Some(10.0))));
        assert_eq!(parse_range("10-"), Some((Some(10.0), None)));
        assert_eq!(parse_range("10"), None);
    }
}
