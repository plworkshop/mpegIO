//! Conversion queue: worker threads run FFmpeg jobs and report events.
//!
//! Each job: probe → plan → run FFmpeg (progress from `-progress pipe:1`). Hardware
//! encodes that fail are retried once in software. Failed or cancelled jobs remove their
//! partial output — which is safe because outputs are always fresh names (see `output`).

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError};
use std::{fs, thread};

use serde::Serialize;

use crate::ffmpeg::encoders::{Backend, Encoders};
use crate::ffmpeg::plan::{PlanInput, plan, uses_h26x};
use crate::ffmpeg::probe::probe;
use crate::ffmpeg::{Toolchain, last_error_line, progress, read_capped};
use crate::output::free_output_path;
use crate::photo;
use crate::edit::{self, EditRecipe};
use crate::exif::{self, MetadataPolicy};
use crate::ffmpeg::video_edit::{ClipKind, VideoRecipe};
use crate::{Catalog, Error, MediaKind, Result};

/// Conversion worker threads are named `mpegio-job-1`, `mpegio-job-2`, …; a panic there
/// fails only that job (it is caught), the app keeps running.
pub const WORKER_THREAD_PREFIX: &str = "mpegio-job-";

pub type JobId = u64;

#[derive(Debug, Clone, PartialEq)]
pub struct JobSpec {
    pub input: PathBuf,
    pub kind: MediaKind,
    pub target: String,
    pub quality: String,
    /// `None`: next to the input file.
    pub output_dir: Option<PathBuf>,
    /// Image edits to apply before encoding (images only).
    pub edit: Option<EditRecipe>,
    /// Cut / crop / fades / volume / tracks (videos and audio).
    pub video_edit: Option<VideoRecipe>,
    /// Appended to the output file name, e.g. "-instagram-story".
    pub name_suffix: Option<String>,
    /// Date, camera and location metadata in the output.
    pub metadata: MetadataPolicy,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Submitted {
    pub id: JobId,
    pub output: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum JobEvent {
    Started { id: JobId },
    /// 0..=1. Absent for inputs of unknown duration.
    Progress { id: JobId, fraction: f32 },
    Finished { id: JobId, output: PathBuf, hardware: Option<Backend> },
    Failed { id: JobId, error: String },
    Cancelled { id: JobId },
}

type Sink = Box<dyn Fn(JobEvent) + Send + Sync>;

/// Runs conversions on a fixed pool of worker threads. Cheap to clone.
#[derive(Clone)]
pub struct Converter {
    inner: Arc<Inner>,
}

struct Inner {
    toolchain: Toolchain,
    encoders: OnceLock<Encoders>,
    /// Use GPU encoders when available (a setting; off = always software).
    hardware: AtomicBool,
    state: Mutex<State>,
    wake: Condvar,
    sink: Sink,
    next_id: AtomicU64,
}

#[derive(Default)]
struct State {
    pending: VecDeque<Job>,
    running: HashMap<JobId, Arc<Running>>,
    /// Outputs of queued and running jobs, so two jobs never pick the same name.
    reserved: HashSet<PathBuf>,
    shutdown: bool,
}

struct Job {
    id: JobId,
    spec: JobSpec,
    output: PathBuf,
}

#[derive(Default)]
struct Running {
    cancelled: AtomicBool,
    child: Mutex<Option<Child>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Converter {
    /// Starts `workers` threads (at least one). `sink` receives every [`JobEvent`],
    /// from worker threads.
    pub fn new(toolchain: Toolchain, workers: usize, sink: impl Fn(JobEvent) + Send + Sync + 'static) -> Self {
        let inner = Arc::new(Inner {
            toolchain,
            encoders: OnceLock::new(),
            hardware: AtomicBool::new(true),
            state: Mutex::new(State::default()),
            wake: Condvar::new(),
            sink: Box::new(sink),
            next_id: AtomicU64::new(1),
        });
        for n in 1..=workers.max(1) {
            let inner = Arc::clone(&inner);
            // Named, so a crash report can tell a (recovered) job panic from an app crash.
            if let Err(err) = thread::Builder::new().name(format!("{WORKER_THREAD_PREFIX}{n}")).spawn(move || worker(&inner)) {
                eprintln!("mpegIO: could not start conversion worker {n}: {err}");
            }
        }
        Self { inner }
    }

    pub fn toolchain(&self) -> &Toolchain {
        &self.inner.toolchain
    }

    /// Turns GPU encoding on or off for jobs that start from now on.
    pub fn set_hardware(&self, enabled: bool) {
        self.inner.hardware.store(enabled, Ordering::Relaxed);
    }

    /// First line of `ffmpeg -version`.
    pub fn toolchain_version(&self) -> Result<String> {
        self.inner.toolchain.version()
    }

    /// Detected H.264 / HEVC encoders (runs detection on first use).
    pub fn encoders(&self) -> Encoders {
        *self.inner.encoders.get_or_init(|| Encoders::detect(&self.inner.toolchain))
    }

    /// Queues a conversion. Fails right away for unknown targets or when no output
    /// name is available; everything else is reported through events.
    pub fn submit(&self, spec: JobSpec) -> Result<Submitted> {
        let target = Catalog::get()
            .target(spec.kind, &spec.target)
            .ok_or_else(|| Error::Unsupported(format!("Unknown format \"{}\"", spec.target)))?;

        let mut state = lock(&self.inner.state);
        if state.shutdown {
            return Err(Error::Cancelled);
        }
        if let Some(recipe) = &spec.edit {
            if spec.kind != MediaKind::Image {
                return Err(Error::Unsupported("Edits apply to images only".into()));
            }
            recipe.validate()?;
        }
        if let Some(recipe) = &spec.video_edit {
            if spec.kind == MediaKind::Image {
                return Err(Error::Unsupported("Images are edited in the Image Studio".into()));
            }
            recipe.validate()?;
        }
        let suffix = spec.name_suffix.as_deref();
        let output = free_output_path(&spec.input, spec.output_dir.as_deref(), &target.ext, suffix, |p| {
            state.reserved.contains(p) || p.exists()
        })
        .ok_or_else(|| Error::Unsupported("No free output file name".into()))?;

        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        state.reserved.insert(output.clone());
        state.pending.push_back(Job { id, spec, output: output.clone() });
        drop(state);
        self.inner.wake.notify_one();
        Ok(Submitted { id, output })
    }

    /// Cancels a queued or running job. Unknown or finished ids are ignored.
    pub fn cancel(&self, id: JobId) {
        let mut state = lock(&self.inner.state);
        if let Some(pos) = state.pending.iter().position(|j| j.id == id) {
            if let Some(job) = state.pending.remove(pos) {
                state.reserved.remove(&job.output);
            }
            drop(state);
            (self.inner.sink)(JobEvent::Cancelled { id });
        } else if let Some(running) = state.running.get(&id).cloned() {
            drop(state);
            running.cancel();
        }
    }

    /// Cancels everything and stops the workers. Call on app exit.
    pub fn shutdown(&self) {
        let mut state = lock(&self.inner.state);
        state.shutdown = true;
        state.pending.clear();
        let running: Vec<_> = state.running.values().cloned().collect();
        drop(state);
        running.iter().for_each(|r| r.cancel());
        self.inner.wake.notify_all();
    }
}

impl Running {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(child) = lock(&self.child).as_mut() {
            let _ = child.kill();
        }
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

fn worker(inner: &Inner) {
    loop {
        let (job, running) = {
            let mut state = lock(&inner.state);
            loop {
                if state.shutdown {
                    return;
                }
                if let Some(job) = state.pending.pop_front() {
                    let running = Arc::new(Running::default());
                    state.running.insert(job.id, Arc::clone(&running));
                    break (job, running);
                }
                state = inner.wake.wait(state).unwrap_or_else(PoisonError::into_inner);
            }
        };

        (inner.sink)(JobEvent::Started { id: job.id });
        // A bug (panic) while converting one file fails that job, not the whole app.
        let result = catch_unwind(AssertUnwindSafe(|| execute(inner, &job, &running))).unwrap_or(Err(Error::Internal));

        {
            let mut state = lock(&inner.state);
            state.running.remove(&job.id);
            state.reserved.remove(&job.output);
        }

        let id = job.id;
        (inner.sink)(match result {
            Ok(hardware) => JobEvent::Finished { id, output: job.output, hardware },
            Err(Error::Cancelled) => JobEvent::Cancelled { id },
            Err(err) => JobEvent::Failed { id, error: err.to_string() },
        });
    }
}

/// Runs one job; returns the hardware backend used, if any.
fn execute(inner: &Inner, job: &Job, running: &Running) -> Result<Option<Backend>> {
    let spec = &job.spec;
    if spec.kind == MediaKind::Image {
        return convert_image(inner, job, running).map(|()| None);
    }
    let info = probe(&inner.toolchain, &spec.input)?;
    let encoders = if uses_h26x(spec.kind, &spec.target) && inner.hardware.load(Ordering::Relaxed) {
        *inner.encoders.get_or_init(|| Encoders::detect(&inner.toolchain))
    } else {
        Encoders::SOFTWARE
    };

    // Track clips' files are probed like the main one (and must be readable media).
    let extra_info = match &spec.video_edit {
        Some(recipe) => recipe
            .inputs
            .iter()
            .enumerate()
            .map(|(i, p)| {
                if recipe.clips.iter().any(|c| c.input == i && c.kind == ClipKind::Image) {
                    photo::still_info(p)
                } else {
                    probe(&inner.toolchain, p)
                }
            })
            .collect::<Result<Vec<_>>>()?,
        None => Vec::new(),
    };
    let make_plan = |encoders| {
        plan(&PlanInput {
            input: &spec.input,
            output: &job.output,
            info: &info,
            kind: spec.kind,
            target: &spec.target,
            quality: &spec.quality,
            encoders,
            metadata: spec.metadata,
            video_edit: spec.video_edit.as_ref(),
            extra_info: &extra_info,
        })
    };

    let first = make_plan(encoders)?;
    match run_ffmpeg(inner, job.id, &first.args, &job.output, first.duration, running) {
        Err(Error::Ffmpeg(_)) if first.hardware.is_some() && !running.is_cancelled() => {
            // GPU encoders can refuse unusual sizes or formats; software always works.
            let fallback = make_plan(Encoders::SOFTWARE)?;
            run_ffmpeg(inner, job.id, &fallback.args, &job.output, fallback.duration, running)?;
            Ok(None)
        }
        result => result.map(|()| first.hardware),
    }
}

fn convert_image(inner: &Inner, job: &Job, running: &Running) -> Result<()> {
    let mut decoded = photo::decode(Some(&inner.toolchain), &job.spec.input)?;
    if running.is_cancelled() {
        return Err(Error::Cancelled);
    }
    if let Some(recipe) = &job.spec.edit {
        // Wide-gamut photos (Display P3 …) are edited in their own space and keep their
        // profile; everything else is edited in sRGB and saved as plain sRGB.
        let wide = photo::wide_gamut_icc(decoded.icc.as_deref());
        let pixels = if wide.is_some() { decoded.image.to_rgba8() } else { photo::to_srgb(&decoded) };
        let edited = edit::apply(pixels, recipe)?;
        decoded = photo::Decoded {
            image: image::DynamicImage::ImageRgba8(edited),
            icc: wide,
            source_exif: decoded.source_exif.take(),
            exif: None,
        };
    }
    let policy = job.spec.metadata;
    decoded.exif = if policy.keep {
        decoded.source_exif.as_deref().and_then(|e| exif::sanitize(e, policy.remove_location))
    } else {
        None
    };
    (inner.sink)(JobEvent::Progress { id: job.id, fraction: 0.5 });
    photo::encode_to_file(Some(&inner.toolchain), &decoded, &job.spec.target, &job.spec.quality, &job.output)?;
    (inner.sink)(JobEvent::Progress { id: job.id, fraction: 1.0 });
    Ok(())
}

fn run_ffmpeg(
    inner: &Inner,
    id: JobId,
    args: &[std::ffi::OsString],
    output: &Path,
    duration_secs: Option<f64>,
    running: &Running,
) -> Result<()> {
    if running.is_cancelled() {
        return Err(Error::Cancelled);
    }
    // Checked right before starting: from here on, a file at `output` is ours to clean up.
    if output.exists() {
        return Err(Error::OutputExists(output.to_path_buf()));
    }

    let mut cmd = inner.toolchain.ffmpeg();
    cmd.args(args).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(Error::Spawn)?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    *lock(&running.child) = Some(child);
    if running.is_cancelled() {
        running.cancel(); // cancel() raced with spawn: kill now that the child is stored
    }

    let stderr = thread::spawn(move || read_capped(stderr));
    let mut last_sent = -1.0_f32;
    if let Some(stdout) = stdout {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if let Some(fraction) = progress::fraction(&line, duration_secs)
                && (fraction - last_sent >= 0.005 || (fraction >= 1.0 && last_sent < 1.0))
            {
                last_sent = fraction;
                (inner.sink)(JobEvent::Progress { id, fraction });
            }
        }
    }

    let status = lock(&running.child).take().map(|mut c| c.wait());
    let stderr = stderr.join().unwrap_or_default();
    let succeeded = matches!(status, Some(Ok(s)) if s.success());

    if succeeded && !running.is_cancelled() {
        return Ok(());
    }
    let _ = fs::remove_file(output);
    if running.is_cancelled() {
        Err(Error::Cancelled)
    } else {
        Err(Error::Ffmpeg(last_error_line(&stderr)))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::sync::mpsc;
    use std::time::Duration;

    use super::*;

    /// Real end-to-end conversions. Needs FFmpeg: `MPEGIO_FFMPEG_DIR` or `PATH`.
    /// Skipped (with a note) when FFmpeg is not available.
    fn toolchain() -> Option<Toolchain> {
        let found = std::env::var_os("MPEGIO_FFMPEG_DIR")
            .and_then(|d| Toolchain::in_dir(Path::new(&d)))
            .or_else(Toolchain::from_path_env);
        if found.is_none() {
            eprintln!("FFmpeg not found — skipping end-to-end conversion tests");
        }
        found
    }

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mpegio-convert-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 2 s test clip: 320×240 color bars + 440 Hz tone, AAC in MP4.
    fn make_sample(tc: &Toolchain, path: &Path) {
        let mut cmd = tc.ffmpeg();
        cmd.args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=25:d=2"])
            .args(["-f", "lavfi", "-i", "sine=f=440:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p"])
            .args(["-c:a", "aac", "-shortest"])
            .arg(path);
        assert!(cmd.status().unwrap().success());
    }

    fn run_all(converter: &Converter, rx: &mpsc::Receiver<JobEvent>, specs: Vec<JobSpec>) -> Vec<JobEvent> {
        let ids: HashSet<_> = specs.into_iter().map(|s| converter.submit(s).unwrap().id).collect();
        let mut done = Vec::new();
        while done.len() < ids.len() {
            let event = rx.recv_timeout(Duration::from_secs(120)).unwrap();
            if matches!(event, JobEvent::Finished { .. } | JobEvent::Failed { .. } | JobEvent::Cancelled { .. }) {
                done.push(event);
            }
        }
        done
    }

    #[test]
    fn converts_every_catalog_target_end_to_end() {
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("all");
        let sample = dir.join("sample.mp4");
        make_sample(&tc, &sample);

        let (tx, rx) = mpsc::channel();
        let converter = Converter::new(tc.clone(), 4, move |e| {
            let _ = tx.send(e);
        });

        let mut specs = Vec::new();
        for kind in [MediaKind::Video, MediaKind::Audio] {
            for target in &Catalog::get().kind(kind).targets {
                let out_dir = dir.join(format!("{kind:?}-{}", target.id));
                fs::create_dir_all(&out_dir).unwrap();
                let quality = target.qualities.last().unwrap().id.clone();
                specs.push(JobSpec { input: sample.clone(), kind, target: target.id.clone(), quality, output_dir: Some(out_dir), edit: None, video_edit: None, name_suffix: None, metadata: MetadataPolicy::default() });
            }
        }

        for event in run_all(&converter, &rx, specs) {
            let JobEvent::Finished { output, .. } = event else { panic!("job did not finish: {event:?}") };
            if output.extension().unwrap() == "gif" {
                // GIF is an image input, deliberately outside the A/V demuxer allowlist.
                assert!(fs::metadata(&output).unwrap().len() > 1000);
                continue;
            }
            let info = probe(&tc, &output).unwrap_or_else(|e| panic!("{}: {e}", output.display()));
            assert!(info.duration_secs.unwrap_or(0.0) > 1.5, "{}", output.display());
        }
        converter.shutdown();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn exports_edited_video_cut_cropped_and_faded() {
        use crate::ffmpeg::video_edit::Segment;
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("video-edit");
        let sample = dir.join("sample.mp4");
        make_sample(&tc, &sample);
        let (tx, rx) = mpsc::channel();
        let converter = Converter::new(tc.clone(), 2, move |e| {
            let _ = tx.send(e);
        });
        let recipe = VideoRecipe {
            // Two parts, 0.4 s + 0.6 s = 1 s.
            segments: vec![Segment::new(0.2, 0.6), Segment::new(1.2, 1.8)],
            crop: Some(edit::CropRect { x: 0.25, y: 0.0, width: 0.5, height: 1.0 }),
            fade_in: 0.2,
            fade_out: 0.2,
            volume: 0.5,
            ..Default::default()
        };
        let spec = |target: &str, quality: &str| JobSpec {
            input: sample.clone(),
            kind: MediaKind::Video,
            target: target.into(),
            quality: quality.into(),
            output_dir: Some(dir.clone()),
            edit: None,
            video_edit: Some(recipe.clone()),
            name_suffix: Some(format!("-edit-{target}")),
            metadata: MetadataPolicy::default(),
        };
        let events = run_all(&converter, &rx, vec![spec("mp4", "source"), spec("mp3", "192k"), spec("gif", "320p")]);
        for event in events {
            let JobEvent::Finished { output, .. } = event else { panic!("edit export failed: {event:?}") };
            if output.extension().unwrap() == "gif" {
                continue;
            }
            let info = probe(&tc, &output).unwrap();
            let duration = info.duration_secs.unwrap();
            assert!((duration - 1.0).abs() < 0.15, "{}: {duration}", output.display());
            if let Some(video) = info.video {
                assert_eq!((video.width, video.height), (160, 240), "crop applied");
                assert!(info.audio.is_some());
            }
        }
        converter.shutdown();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn exports_video_with_extra_video_and_audio_tracks() {
        use crate::ffmpeg::video_edit::{Clip, ClipKind, ClipRect, Segment, Transition, TransitionKind};
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("video-tracks");
        let main = dir.join("main.mp4");
        let overlay = dir.join("overlay.mp4");
        make_sample(&tc, &main);
        make_sample(&tc, &overlay);
        let music = dir.join("music.m4a");
        let mut cmd = tc.ffmpeg();
        cmd.args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=220:d=5", "-c:a", "aac"]).arg(&music);
        assert!(cmd.status().unwrap().success());

        let (tx, rx) = mpsc::channel();
        let converter = Converter::new(tc.clone(), 1, move |e| {
            let _ = tx.send(e);
        });
        let recipe = VideoRecipe {
            volume: 0.0, // main clip silent: the music alone must come through
            // Two parts with a dip through white between them; the overlay in a rounded window.
            segments: vec![Segment::new(0.0, 0.8), Segment::new(1.0, 2.0)],
            transition: Transition { kind: TransitionKind::White, duration: 0.4 },
            clips: vec![
                Clip { fade_in: 0.0, fade_out: 0.0, motion: Default::default(), input: 0, kind: ClipKind::Video, lane: 1, at: 0.5, start: 0.0, end: 1.0, volume: 0.0, rect: Some(ClipRect { x: 0.5, y: 0.5, width: 0.4, radius: 0.15 }) },
                Clip { fade_in: 0.0, fade_out: 0.0, motion: Default::default(), input: 1, kind: ClipKind::Audio, lane: 1, at: 0.2, start: 1.0, end: 4.0, volume: 0.5, rect: None },
            ],
            inputs: vec![overlay.clone(), music.clone()],
            ..Default::default()
        };
        let events = run_all(&converter, &rx, vec![JobSpec {
            input: main.clone(),
            kind: MediaKind::Video,
            target: "mp4".into(),
            quality: "source".into(),
            output_dir: Some(dir.clone()),
            edit: None,
            video_edit: Some(recipe),
            name_suffix: Some("-tracks".into()),
            metadata: MetadataPolicy::default(),
        }]);
        let JobEvent::Finished { output, .. } = &events[0] else { panic!("track export failed: {:?}", events[0]) };
        let info = probe(&tc, output).unwrap();
        let duration = info.duration_secs.unwrap();
        assert!((duration - 3.2).abs() < 0.15, "runs to the end of the longest track (music: 0.2 s + 3 s): {duration}");
        assert!(info.audio.is_some(), "music is mixed in");
        assert_eq!(info.video.map(|v| (v.width, v.height)), Some((320, 240)));
        converter.shutdown();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn overlapping_transitions_export_shorter() {
        use crate::ffmpeg::video_edit::{Segment, Transition, TransitionKind};
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("xfade");
        let main = dir.join("main.mp4");
        make_sample(&tc, &main);
        let (tx, rx) = mpsc::channel();
        let converter = Converter::new(tc.clone(), 1, move |e| {
            let _ = tx.send(e);
        });
        let mut specs = Vec::new();
        for kind in [TransitionKind::Crossfade, TransitionKind::Zoom] {
            specs.push(JobSpec {
                input: main.clone(),
                kind: MediaKind::Video,
                target: "mp4".into(),
                quality: "source".into(),
                output_dir: Some(dir.clone()),
                edit: None,
                video_edit: Some(VideoRecipe {
                    segments: vec![Segment::new(0.0, 1.0), Segment { speed: 2.0, ..Segment::new(1.0, 2.0) }],
                    transition: Transition { kind, duration: 0.4 },
                    ..Default::default()
                }),
                name_suffix: Some(format!("-{kind:?}")),
                metadata: MetadataPolicy::default(),
            });
        }
        for event in run_all(&converter, &rx, specs) {
            let JobEvent::Finished { output, .. } = &event else { panic!("transition export failed: {event:?}") };
            let info = probe(&tc, output).unwrap();
            // 1 s + 0.5 s (second part at 2×), overlapping 0.25 s (half the shorter part).
            let duration = info.duration_secs.unwrap();
            assert!((duration - 1.25).abs() < 0.12, "{output:?}: {duration}");
            assert!(info.audio.is_some());
        }
        converter.shutdown();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn exports_video_with_a_text_still_over_it() {
        use crate::ffmpeg::video_edit::{Clip, ClipKind, ClipRect, Motion};
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("video-text");
        let main = dir.join("main.mp4");
        make_sample(&tc, &main);
        // A "text" PNG: transparent, with an opaque white bar, as the editor would render it.
        let mut text = image::RgbaImage::new(400, 100);
        for y in 30..70 {
            for x in 20..380 {
                text.put_pixel(x, y, image::Rgba([255, 255, 255, 255]));
            }
        }
        let mut png = Vec::new();
        image::DynamicImage::ImageRgba8(text).write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png).unwrap();
        let still = dir.join("text.png");
        fs::write(&still, photo::sanitize_png(&png).unwrap()).unwrap();

        let (tx, rx) = mpsc::channel();
        let converter = Converter::new(tc.clone(), 1, move |e| {
            let _ = tx.send(e);
        });
        // Every motion lands the text in the same place once it is in.
        for motion in [Motion::Fade, Motion::None, Motion::Rise, Motion::Drop, Motion::Pop] {
        let recipe = VideoRecipe {
            clips: vec![Clip { fade_in: 0.0, fade_out: 0.0, motion, input: 0, kind: ClipKind::Image, lane: 2, at: 0.3, start: 0.0, end: 0.8, volume: 1.0, rect: Some(ClipRect { x: 0.1, y: 0.6, width: 0.8, radius: 0.0 }) }],
            inputs: vec![still.clone()],
            ..Default::default()
        };
        let events = run_all(&converter, &rx, vec![JobSpec {
            input: main.clone(),
            kind: MediaKind::Video,
            target: "mp4".into(),
            quality: "source".into(),
            output_dir: Some(dir.clone()),
            edit: None,
            video_edit: Some(recipe),
            name_suffix: Some(format!("-text-{motion:?}")),
            metadata: MetadataPolicy::default(),
        }]);
        let JobEvent::Finished { output, .. } = &events[0] else { panic!("text export ({motion:?}) failed: {:?}", events[0]) };
        let info = probe(&tc, output).unwrap();
        assert_eq!(info.video.map(|v| (v.width, v.height)), Some((320, 240)));
        // The bar is there at 0.7 s (bright, in the lower part), and gone again at 1.6 s.
        let luma_at = |t: &str| {
            let mut cmd = tc.ffmpeg();
            cmd.args(["-hide_banner", "-loglevel", "error", "-ss", t, "-i"])
                .arg(output)
                .args(["-frames:v", "1", "-vf", "crop=200:10:60:162,scale=1:1,format=gray", "-f", "rawvideo", "-"]);
            cmd.output().unwrap().stdout.first().copied().unwrap_or(0)
        };
        let (on, off) = (luma_at("0.7"), luma_at("1.6"));
        assert!(on > 230, "the text is drawn while its clip plays ({motion:?}): {on}");
        assert!(off > 0 && off < 200, "and not after it ({motion:?}): {off}");
        }
        converter.shutdown();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn exports_edited_audio_with_a_second_track_and_normalized_loudness() {
        use crate::ffmpeg::video_edit::{Clip, ClipKind, Segment};
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("audio-edit");
        let tone = |name: &str, f: u32, secs: u32| {
            let path = dir.join(name);
            let mut cmd = tc.ffmpeg();
            cmd.args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i"])
                .arg(format!("sine=f={f}:d={secs}"))
                .args(["-c:a", "aac"])
                .arg(&path);
            assert!(cmd.status().unwrap().success());
            path
        };
        let voice = tone("voice.m4a", 300, 6);
        let music = tone("music.m4a", 500, 4);
        let (tx, rx) = mpsc::channel();
        let converter = Converter::new(tc.clone(), 2, move |e| {
            let _ = tx.send(e);
        });
        // 1 s – 3 s, then 4 s – 5 s of the voice (3 s), music under it from 0.5 s for 2 s.
        let recipe = VideoRecipe {
            segments: vec![Segment::new(1.0, 3.0), Segment::new(4.0, 5.0)],
            normalize: true,
            fade_out: 0.5,
            clips: vec![Clip { fade_in: 0.0, fade_out: 0.0, motion: Default::default(), input: 0, kind: ClipKind::Audio, lane: 1, at: 0.5, start: 0.0, end: 2.0, volume: 0.4, rect: None }],
            inputs: vec![music.clone()],
            ..Default::default()
        };
        let spec = |target: &str, quality: &str| JobSpec {
            input: voice.clone(),
            kind: MediaKind::Audio,
            target: target.into(),
            quality: quality.into(),
            output_dir: Some(dir.clone()),
            edit: None,
            video_edit: Some(recipe.clone()),
            name_suffix: Some(format!("-mix-{target}")),
            metadata: MetadataPolicy::default(),
        };
        for event in run_all(&converter, &rx, vec![spec("mp3", "320k"), spec("flac", "lossless")]) {
            let JobEvent::Finished { output, .. } = event else { panic!("audio export failed: {event:?}") };
            let info = probe(&tc, &output).unwrap();
            let duration = info.duration_secs.unwrap();
            assert!((duration - 3.0).abs() < 0.15, "{}: {duration}", output.display());
            assert!(info.audio.is_some() && info.video.is_none());
        }
        converter.shutdown();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn exports_every_effect_with_real_ffmpeg() {
        use crate::ffmpeg::video_edit::{AudioFx, Look, Segment};
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("effects");
        let sample = dir.join("sample.mp4");
        make_sample(&tc, &sample);
        let (tx, rx) = mpsc::channel();
        let converter = Converter::new(tc.clone(), 1, move |e| {
            let _ = tx.send(e);
        });
        let recipe = VideoRecipe {
            // 1 s at 2× (0.5 s) + 0.5 s at 0.5× (1 s) = 1.5 s.
            segments: vec![Segment { start: 0.0, end: 1.0, speed: 2.0 }, Segment { start: 1.2, end: 1.7, speed: 0.5 }],
            look: Look {
                brightness: 1.1,
                contrast: 1.15,
                saturation: 0.6,
                sepia: 0.3,
                warmth: 0.4,
                blur: 0.2,
                vignette: 0.5,
                grain: 0.6,
                chroma: 0.8,
                lens: 0.6,
            },
            audio_fx: AudioFx { bass: 6.0, mid: -2.0, treble: 3.0, voice: true, echo: 0.5, denoise: 0.5, pitch: -3.0 },
            ..Default::default()
        };
        let events = run_all(&converter, &rx, vec![JobSpec {
            input: sample.clone(),
            kind: MediaKind::Video,
            target: "mp4".into(),
            quality: "source".into(),
            output_dir: Some(dir.clone()),
            edit: None,
            video_edit: Some(recipe),
            name_suffix: Some("-fx".into()),
            metadata: MetadataPolicy::default(),
        }]);
        let JobEvent::Finished { output, .. } = &events[0] else { panic!("effects export failed: {:?}", events[0]) };
        let info = probe(&tc, output).unwrap();
        let duration = info.duration_secs.unwrap();
        assert!((duration - 1.5).abs() < 0.2, "speed changes the length: {duration}");
        assert!(info.audio.is_some() && info.video.is_some());
        converter.shutdown();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn never_overwrites_and_reports_unreadable_input() {
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("safety");
        let sample = dir.join("clip.mp4");
        make_sample(&tc, &sample);
        let fake = dir.join("fake.mp4");
        fs::write(&fake, b"definitely not a video").unwrap();

        let (tx, rx) = mpsc::channel();
        let converter = Converter::new(tc, 2, move |e| {
            let _ = tx.send(e);
        });
        let spec = |input: &Path| JobSpec {
            input: input.to_path_buf(),
            kind: MediaKind::Video,
            target: "mp4".into(),
            quality: "source".into(),
            output_dir: None,
            edit: None,
            video_edit: None,
            name_suffix: None,
            metadata: MetadataPolicy::default(),
        };

        // clip.mp4 → clip (1).mp4 and clip (2).mp4: never the input, never each other.
        let a = converter.submit(spec(&sample)).unwrap();
        let b = converter.submit(spec(&sample)).unwrap();
        assert_eq!(a.output, dir.join("clip (1).mp4"));
        assert_eq!(b.output, dir.join("clip (2).mp4"));
        let bad = converter.submit(spec(&fake)).unwrap();

        let mut finished = 0;
        let mut failed = 0;
        while finished + failed < 3 {
            match rx.recv_timeout(Duration::from_secs(120)).unwrap() {
                JobEvent::Finished { .. } => finished += 1,
                JobEvent::Failed { id, .. } => {
                    assert_eq!(id, bad.id);
                    failed += 1;
                }
                _ => {}
            }
        }
        assert_eq!((finished, failed), (2, 1));
        assert!(!dir.join("fake (1).mp4").exists() && !dir.join("fake.mp4 (1)").exists());
        converter.shutdown();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn converts_photos_end_to_end_including_avif_input() {
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("photos");
        // A 12 MP "photo" (4000×3000) and a small AVIF (decoded through FFmpeg).
        let photo = dir.join("photo.jpg");
        let avif = dir.join("small.avif");
        for (args, out) in [
            (vec!["-f", "lavfi", "-i", "testsrc2=s=4000x3000", "-frames:v", "1", "-q:v", "2"], &photo),
            (vec!["-f", "lavfi", "-i", "testsrc2=s=320x240", "-frames:v", "1", "-c:v", "libaom-av1", "-still-picture", "1"], &avif),
        ] {
            let mut cmd = tc.ffmpeg();
            cmd.args(["-hide_banner", "-loglevel", "error"]).args(args).arg(out);
            assert!(cmd.status().unwrap().success());
        }

        let (tx, rx) = mpsc::channel();
        let converter = Converter::new(tc, 1, move |e| {
            let _ = tx.send(e);
        });
        for target in &Catalog::get().image.targets {
            let quality = target.qualities[0].id.clone();
            let started = std::time::Instant::now();
            let events = run_all(&converter, &rx, vec![JobSpec {
                input: photo.clone(),
                kind: MediaKind::Image,
                target: target.id.clone(),
                quality,
                output_dir: None,
                edit: None,
                video_edit: None,
                name_suffix: None,
                metadata: MetadataPolicy::default(),
            }]);
            let JobEvent::Finished { output, .. } = &events[0] else { panic!("{}: {:?}", target.id, events[0]) };
            let size = fs::metadata(output).unwrap().len();
            eprintln!("12 MP JPEG → {:<5} {:>6} ms  {:>6} KB", target.id, started.elapsed().as_millis(), size / 1024);
        }

        let events = run_all(&converter, &rx, vec![JobSpec {
            input: avif.clone(),
            kind: MediaKind::Image,
            target: "png".into(),
            quality: "lossless".into(),
            output_dir: None,
            edit: None,
            video_edit: None,
            name_suffix: None,
            metadata: MetadataPolicy::default(),
        }]);
        let JobEvent::Finished { output, .. } = &events[0] else { panic!("avif: {:?}", events[0]) };
        let png = image::open(output).unwrap();
        assert_eq!((png.width(), png.height()), (320, 240));
        converter.shutdown();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn edited_wide_gamut_photos_keep_their_profile() {
        use image::ImageEncoder;
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("p3-edit");
        let p3 = moxcms::ColorProfile::new_display_p3().encode().unwrap();
        let input = dir.join("phone.png");
        let pixels = image::RgbaImage::from_pixel(40, 20, image::Rgba([0, 200, 0, 255]));
        let mut bytes = Vec::new();
        let mut enc = image::codecs::png::PngEncoder::new(&mut bytes);
        enc.set_icc_profile(p3.clone()).unwrap();
        enc.write_image(pixels.as_raw(), 40, 20, image::ExtendedColorType::Rgba8).unwrap();
        fs::write(&input, bytes).unwrap();

        let (tx, rx) = mpsc::channel();
        let converter = Converter::new(tc, 1, move |e| {
            let _ = tx.send(e);
        });
        let events = run_all(&converter, &rx, vec![JobSpec {
            input,
            kind: MediaKind::Image,
            target: "png".into(),
            quality: "lossless".into(),
            output_dir: Some(dir.clone()),
            edit: Some(EditRecipe { rotate: 90, ..Default::default() }),
            video_edit: None,
            name_suffix: Some("-edited".into()),
            metadata: MetadataPolicy::default(),
        }]);
        let JobEvent::Finished { output, .. } = &events[0] else { panic!("edit failed: {:?}", events[0]) };
        let decoded = photo::decode(None, output).unwrap();
        assert_eq!((decoded.image.width(), decoded.image.height()), (20, 40));
        assert_eq!(decoded.icc.as_deref(), Some(p3.as_slice()), "the P3 profile travels with the edit");
        assert_eq!(decoded.image.to_rgba8().get_pixel(0, 0).0, [0, 200, 0, 255], "pixels stay in P3, not squeezed into sRGB");
        converter.shutdown();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn exports_edited_photos_with_preset_size_and_suffix() {
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("edits");
        let photo = dir.join("portrait.png");
        image::RgbaImage::from_pixel(1200, 1600, image::Rgba([90, 120, 160, 255])).save(&photo).unwrap();

        let (tx, rx) = mpsc::channel();
        let converter = Converter::new(tc, 1, move |e| {
            let _ = tx.send(e);
        });
        // Rotate to landscape (1600×1200), crop 16:9 across the middle (exactly 1600×900, the
        // X preset size), then warm it up.
        let recipe = EditRecipe {
            rotate: 90,
            crop: Some(edit::CropRect { x: 0.0, y: 0.125, width: 1.0, height: 0.75 }),
            size: Some(edit::OutputSize { width: 1600, height: 900 }),
            color: edit::ColorAdjust { temperature: 0.5, ..Default::default() },
            ..Default::default()
        };
        let submitted = converter
            .submit(JobSpec {
                input: photo.clone(),
                kind: MediaKind::Image,
                target: "jpg".into(),
                quality: "high".into(),
                output_dir: None,
                edit: Some(recipe),
                video_edit: None,
                name_suffix: Some("-x-post-landscape".into()),
                metadata: MetadataPolicy::default(),
            })
            .unwrap();
        assert_eq!(submitted.output, dir.join("portrait-x-post-landscape.jpg"));

        let finished = loop {
            if let JobEvent::Finished { output, .. } = rx.recv_timeout(Duration::from_secs(60)).unwrap() {
                break output;
            }
        };
        let out = image::open(&finished).unwrap().to_rgb8();
        assert_eq!(out.dimensions(), (1600, 900));
        let [r, _, b] = out.get_pixel(800, 450).0;
        assert!(r > 90 && b < 160, "warmer than the source: {r},{b}");

        let bad = converter.submit(JobSpec {
            input: photo,
            kind: MediaKind::Image,
            target: "jpg".into(),
            quality: "high".into(),
            output_dir: None,
            edit: Some(EditRecipe { rotate: 45, ..Default::default() }),
            video_edit: None,
            name_suffix: None,
            metadata: MetadataPolicy::default(),
        });
        assert!(bad.is_err());
        converter.shutdown();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn video_location_is_removed_by_default_and_date_kept() {
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("meta-video");
        let clip = dir.join("phone.mp4");
        let mut cmd = tc.ffmpeg();
        cmd.args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=25:d=1"])
            .args(["-c:v", "libx264", "-metadata", "location=+55.7558+037.6173/"])
            .args(["-metadata", "creation_time=2026-12-06T12:00:00Z"])
            .arg(&clip);
        assert!(cmd.status().unwrap().success());

        let (tx, rx) = mpsc::channel();
        let converter = Converter::new(tc.clone(), 1, move |e| {
            let _ = tx.send(e);
        });
        let tags = |policy: MetadataPolicy| {
            let events = run_all(&converter, &rx, vec![JobSpec {
                input: clip.clone(),
                kind: MediaKind::Video,
                target: "mkv".into(),
                quality: "remux".into(),
                output_dir: None,
                edit: None,
                video_edit: None,
                name_suffix: None,
                metadata: policy,
            }]);
            let JobEvent::Finished { output, .. } = &events[0] else { panic!("{:?}", events[0]) };
            let mut probe = tc.ffprobe();
            probe.args(["-v", "error", "-show_entries", "format_tags", "-of", "default=nw=1"]).arg(output);
            String::from_utf8(probe.output().unwrap().stdout).unwrap().to_lowercase()
        };

        let default = tags(MetadataPolicy::default());
        assert!(!default.contains("location"), "location must be gone: {default}");
        assert!(default.contains("creation_time"), "date kept: {default}");
        let kept = tags(MetadataPolicy { keep: true, remove_location: false });
        assert!(kept.contains("location"), "{kept}");
        let stripped = tags(MetadataPolicy { keep: false, remove_location: true });
        assert!(!stripped.contains("creation_time"), "{stripped}");
        converter.shutdown();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn avif_keeps_colors_faithful() {
        let Some(tc) = toolchain() else { return };
        // Smooth color gradients + saturated patches: a wrong YUV matrix or range shows up
        // as a large average error.
        let source = image::RgbaImage::from_fn(256, 128, |x, y| {
            #[allow(clippy::cast_possible_truncation)]
            let (r, g) = (x as u8, (y * 2) as u8);
            if x > 200 { image::Rgba([230, 30, 40, 255]) } else { image::Rgba([r, g, 255 - r / 2, 255]) }
        });
        let decoded = photo::Decoded {
            image: image::DynamicImage::ImageRgba8(source.clone()),
            icc: None,
            source_exif: None,
            exif: None,
        };
        let avif = photo::encode(Some(&tc), &decoded, "avif", "high").unwrap();

        let dir = temp_dir("avif-color");
        let path = dir.join("out.avif");
        fs::write(&path, avif).unwrap();
        let back = photo::decode(Some(&tc), &path).unwrap().image.to_rgba8();
        let total: u64 = source
            .as_raw()
            .iter()
            .zip(back.as_raw())
            .map(|(a, b)| u64::from(a.abs_diff(*b)))
            .sum();
        let mean = total as f64 / source.as_raw().len() as f64;
        assert!(mean < 3.0, "mean channel error {mean:.2}");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_playlists_that_could_read_other_files() {
        let Some(tc) = toolchain() else { return };
        let dir = temp_dir("hls");
        let secret = dir.join("secret.txt");
        fs::write(&secret, "do not leak").unwrap();
        // A real HLS playlist (FFmpeg would open it as "hls" without our demuxer allowlist).
        let playlist = dir.join("evil.m3u8");
        fs::write(&playlist, "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nsecret.ts\n#EXT-X-ENDLIST\n").unwrap();
        fs::copy(&secret, dir.join("secret.ts")).unwrap();
        assert!(matches!(probe(&tc, &playlist), Err(Error::Probe(_))));
        let _ = fs::remove_dir_all(dir);
    }
}
