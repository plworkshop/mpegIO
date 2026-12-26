//! Desktop shell: window, native drag-drop, dialogs and the bridge to `mpegio-core`.
//!
//! Security model: the web UI never hands file-system paths to Rust. Paths enter the app
//! only through native channels the user controls — dropping onto the window, the
//! Rust-side pickers, and launch arguments from Explorer ("Convert with mpegIO") or the
//! command line. Rust registers those files and gives the UI opaque ids; every later
//! command (convert, reveal) takes ids, never paths.

mod clipboard;
mod crash;
mod media;
mod project;
mod session;
mod update;

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

use mpegio_core::ffmpeg::{peaks, proxy, thumbnail};
use mpegio_core::{
    Catalog, Clip, ClipKind, ClipRect, Converter, EditRecipe, Encoders, FileEntry, InspectLimits, InspectReport, JobEvent, JobId, JobSpec,
    MediaKind, MetadataPolicy, Motion, Skipped, Toolchain, VideoRecipe, inspect_paths, photo,
};
use serde::{Deserialize, Serialize};
use tauri::ipc::Response;
use tauri::{AppHandle, DragDropEvent, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_dialog::DialogExt;

/// Emitted with a [`UiReport`] after files are dropped on the window.
const FILES_DROPPED: &str = "files-dropped";
/// Emitted with a [`LaunchProject`] when a project file was opened from Explorer. The UI
/// asks about unsaved edits first, then loads it with `open_launch_project`.
const PROJECT_OPENED: &str = "project-opened";
/// Emitted with every [`JobEvent`].
const JOB_EVENT: &str = "job-event";
/// Conversions running at once. Video encodes already use many cores each.
const WORKERS: usize = 2;
/// Explorer starts one process per selected file; files arriving within this window are
/// gathered into a single batch.
const LAUNCH_BATCH_WINDOW: Duration = Duration::from_millis(350);

#[derive(Default)]
pub(crate) struct AppState {
    pub(crate) files: Mutex<HashMap<u64, FileEntry>>,
    next_file_id: AtomicU64,
    outputs: Mutex<HashMap<JobId, PathBuf>>,
    settings: Mutex<Settings>,
    /// Where settings are saved (app config dir); None if it could not be determined.
    settings_path: Mutex<Option<PathBuf>>,
    converter: Mutex<Option<Converter>>,
    launch: Mutex<Launch>,
    /// Playable H.264 copies of loaded videos (by file id), for the editor's player.
    pub(crate) proxies: Mutex<HashMap<u64, PathBuf>>,
    /// Where proxies are written (app cache dir); emptied on start and when files change.
    proxy_dir: Mutex<Option<PathBuf>>,
    /// Files made for linked editing (a video's frame, the sound of an edit, a mix sent back
    /// to a video); in the app cache dir, emptied on start.
    work_dir: Mutex<Option<PathBuf>>,
    /// Work files → the folder of the file they came from: "next to the original" exports
    /// of a work file go there, never into the cache.
    work_homes: Mutex<HashMap<PathBuf, PathBuf>>,
    /// Renders into the work folder, by job → the folder of their source.
    work_jobs: Mutex<HashMap<JobId, PathBuf>>,
    /// A newer version found by the last check, ready to install.
    pending_update: Mutex<Option<tauri_plugin_updater::Update>>,
    /// Each open editor's project file (opened from or last saved to), by editor slot.
    projects: Mutex<HashMap<u64, PathBuf>>,
    /// The app config folder (settings, recent projects, the last session).
    config_dir: Mutex<Option<PathBuf>>,
    /// Voice recordings made in the editors (kept: projects use them).
    recordings_dir: Mutex<Option<PathBuf>>,
    /// Recent projects, newest first.
    recent: Mutex<Vec<PathBuf>>,
}

/// User settings, saved as JSON in the app's config folder.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Settings {
    /// Default output folder; `None` = next to the originals. Set only via the folder picker.
    output_dir: Option<PathBuf>,
    metadata: MetadataPolicy,
    hardware_acceleration: bool,
    theme: Theme,
    /// Look for a new version at most once a day (asks before installing).
    check_updates: bool,
    /// When updates were last checked (Unix seconds).
    last_update_check: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Theme {
    System,
    #[default]
    Dark,
    Light,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            output_dir: None,
            metadata: MetadataPolicy::default(),
            hardware_acceleration: true,
            theme: Theme::default(),
            check_updates: true,
            last_update_check: 0,
        }
    }
}

/// Settings as the UI sees them.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UiSettings {
    /// Full path of the output folder, for display.
    output_dir: Option<String>,
    output_dir_name: Option<String>,
    metadata: MetadataPolicy,
    hardware_acceleration: bool,
    theme: Theme,
    check_updates: bool,
}

impl From<&Settings> for UiSettings {
    fn from(s: &Settings) -> Self {
        Self {
            output_dir: s.output_dir.as_ref().map(|d| d.display().to_string()),
            output_dir_name: s.output_dir.as_deref().map(folder_label),
            metadata: s.metadata,
            hardware_acceleration: s.hardware_acceleration,
            theme: s.theme,
            check_updates: s.check_updates,
        }
    }
}

fn folder_label(dir: &Path) -> String {
    dir.file_name().map_or_else(|| dir.display().to_string(), |n| n.to_string_lossy().into_owned())
}

fn load_settings(path: &Path) -> Settings {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

impl AppState {
    /// Saves settings next to a temp file, then swaps it in (never a half-written file).
    fn save_settings(&self) {
        let Some(path) = lock(&self.settings_path).clone() else { return };
        let json = match serde_json::to_vec_pretty(&*lock(&self.settings)) {
            Ok(json) => json,
            Err(err) => return eprintln!("mpegIO: settings not saved: {err}"),
        };
        let tmp = path.with_extension("json.tmp");
        let result = path
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|()| std::fs::write(&tmp, json))
            .and_then(|()| std::fs::rename(&tmp, &path));
        if let Err(err) = result {
            eprintln!("mpegIO: settings not saved: {err}");
        }
    }

    /// Output folder and metadata policy for new jobs. A saved folder that no longer
    /// exists falls back to "next to the originals".
    fn job_defaults(&self) -> (Option<PathBuf>, MetadataPolicy) {
        let s = lock(&self.settings);
        (s.output_dir.clone().filter(|d| d.is_dir()), s.metadata)
    }

    /// Where an export of `input` goes: the chosen folder, else next to the original — for a
    /// work file, next to the file it was made from.
    fn out_dir_for(&self, chosen: &Option<PathBuf>, input: &Path) -> Option<PathBuf> {
        chosen.clone().or_else(|| lock(&self.work_homes).get(input).cloned())
    }

    /// The folder a file "lives" in (for a work file: its source's).
    fn home_of(&self, path: &Path) -> Option<PathBuf> {
        lock(&self.work_homes).get(path).cloned().or_else(|| path.parent().map(Path::to_path_buf))
    }
}

/// Files opened via launch arguments (Explorer / command line).
#[derive(Default)]
struct Launch {
    /// Paths waiting for the batch window to close.
    incoming: Vec<PathBuf>,
    /// A flush is scheduled.
    scheduled: bool,
    /// The UI has asked for launch files, so later batches are emitted as events.
    ui_ready: bool,
    /// A batch that arrived before the UI was ready.
    report: Option<UiReport>,
    /// A project opened (from Explorer) before the UI was ready.
    project: Option<LaunchProject>,
    /// The project file waiting for the UI's go-ahead.
    pending_project: Option<PathBuf>,
}

/// A project file opened from Explorer / the command line: the project, or why it failed.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LaunchProject {
    /// The project file's name (the path stays here).
    name: String,
}

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UiFile {
    id: u64,
    #[serde(flatten)]
    entry: FileEntry,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UiReport {
    files: Vec<UiFile>,
    skipped: Vec<Skipped>,
    ignored_in_folders: usize,
    truncated: bool,
}

impl AppState {
    /// Replaces the current set of files with a new inspection result.
    fn register(&self, report: InspectReport) -> UiReport {
        crash::remember_names(report.files.iter().map(|f| f.name.as_str()));
        // Earlier files stay registered: an open editor may still use them (the user can
        // answer "Cancel" when new files arrive). Ids are never reused.
        let mut files = lock(&self.files);
        let ui_files = report
            .files
            .into_iter()
            .map(|entry| {
                let id = self.next_file_id.fetch_add(1, Ordering::Relaxed) + 1;
                files.insert(id, entry.clone());
                UiFile { id, entry }
            })
            .collect();
        UiReport {
            files: ui_files,
            skipped: report.skipped,
            ignored_in_folders: report.ignored_in_folders,
            truncated: report.truncated,
        }
    }

fn config_file(&self, name: &str) -> Option<PathBuf> {
        lock(&self.config_dir).as_ref().map(|d| d.join(name))
    }

    /// Puts a project first in the recent list (and saves the list).
    fn remember_project(&self, path: &Path) {
        let list = {
            let mut recent = lock(&self.recent);
            session::remember(&mut recent, path);
            recent.clone()
        };
        if let Some(file) = self.config_file("recent.json") {
            session::save_recent(&file, &list);
        }
    }

    /// A fresh id for an editor's project (shares the file-id counter: never reused).
    fn new_slot(&self) -> u64 {
        self.next_file_id.fetch_add(1, Ordering::Relaxed) + 1
    }

    /// Adds files to the current set (tracks in the editor) without replacing it.
    fn register_more(&self, report: InspectReport) -> Vec<UiFile> {
        crash::remember_names(report.files.iter().map(|f| f.name.as_str()));
        let mut files = lock(&self.files);
        report
            .files
            .into_iter()
            .map(|entry| {
                let id = self.next_file_id.fetch_add(1, Ordering::Relaxed) + 1;
                files.insert(id, entry.clone());
                UiFile { id, entry }
            })
            .collect()
    }

    fn clear_proxies(&self) {
        for (_, path) in lock(&self.proxies).drain() {
            let _ = std::fs::remove_file(path);
        }
    }

    fn converter(&self) -> Result<Converter, String> {
        lock(&self.converter).clone().ok_or_else(|| "FFmpeg was not found, so conversion is unavailable".to_owned())
    }
}

/// Bundled FFmpeg next to the executable. Debug builds also accept `MPEGIO_FFMPEG_DIR`
/// and `PATH`; release builds never do (a planted `ffmpeg.exe` must not be picked up).
fn locate_toolchain() -> Option<Toolchain> {
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf));
    if let Some(found) = exe_dir.as_deref().and_then(Toolchain::in_dir) {
        return Some(found);
    }
    if cfg!(debug_assertions) {
        return std::env::var_os("MPEGIO_FFMPEG_DIR")
            .and_then(|dir| Toolchain::in_dir(Path::new(&dir)))
            .or_else(Toolchain::from_path_env);
    }
    None
}

fn start_converter(app: &AppHandle) {
    let Some(toolchain) = locate_toolchain() else {
        eprintln!("mpegIO: FFmpeg not found; conversion disabled");
        return;
    };
    let sink_app = app.clone();
    let converter = Converter::new(toolchain, WORKERS, move |event| {
        if let JobEvent::Finished { id, output, .. } = &event {
            lock(&sink_app.state::<AppState>().outputs).insert(*id, output.clone());
        }
        if let Err(err) = sink_app.emit(JOB_EVENT, &event) {
            eprintln!("mpegIO: failed to deliver job event: {err}");
        }
    });
    // Warm up encoder detection so the first conversion starts instantly.
    let warm = converter.clone();
    std::thread::spawn(move || warm.encoders());
    *lock(&app.state::<AppState>().converter) = Some(converter);
}

/// File arguments: options (`-…`) are ignored, relative paths resolve against `cwd`.
fn launch_paths(args: impl IntoIterator<Item = OsString>, cwd: &Path) -> Vec<PathBuf> {
    args.into_iter()
        .filter(|a| !a.to_string_lossy().starts_with('-'))
        .map(PathBuf::from)
        .map(|p| if p.is_absolute() { p } else { cwd.join(p) })
        .collect()
}

/// Queues launch paths; after the batch window they are inspected together and handed to
/// the UI (as an event if it is ready, otherwise kept until it asks).
fn open_launch_paths(app: &AppHandle, paths: Vec<PathBuf>) {
    if paths.is_empty() {
        return;
    }
    let state = app.state::<AppState>();
    let mut launch = lock(&state.launch);
    launch.incoming.extend(paths);
    if launch.scheduled {
        return;
    }
    launch.scheduled = true;
    drop(launch);

    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(LAUNCH_BATCH_WINDOW);
        let state = app.state::<AppState>();
        let paths = {
            let mut launch = lock(&state.launch);
            launch.scheduled = false;
            std::mem::take(&mut launch.incoming)
        };
        // A project file (double-clicked in Explorer) opens the project instead.
        if let Some(path) = paths.iter().find(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case(project::EXTENSION))) {
            // Nothing is loaded yet: the UI may first ask to save the open edit.
            let opened = LaunchProject { name: folder_label(path) };
            let mut launch = lock(&state.launch);
            launch.pending_project = Some(path.clone());
            if launch.ui_ready {
                drop(launch);
                if let Err(err) = app.emit(PROJECT_OPENED, &opened) {
                    eprintln!("mpegIO: failed to deliver the opened project to the UI: {err}");
                }
            } else {
                launch.project = Some(opened);
            }
            return;
        }
        let report = state.register(inspect_paths(&paths, &InspectLimits::default()));
        let mut launch = lock(&state.launch);
        if launch.ui_ready {
            drop(launch);
            if let Err(err) = app.emit(FILES_DROPPED, &report) {
                eprintln!("mpegIO: failed to deliver opened files to the UI: {err}");
            }
        } else {
            launch.report = Some(report);
        }
    });
}

fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn inspect_dropped(app: AppHandle, paths: Vec<PathBuf>) {
    tauri::async_runtime::spawn_blocking(move || {
        let report = inspect_paths(&paths, &InspectLimits::default());
        let report = app.state::<AppState>().register(report);
        if let Err(err) = app.emit(FILES_DROPPED, &report) {
            eprintln!("mpegIO: failed to deliver dropped files to the UI: {err}");
        }
    });
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|err| err.to_string())
}

// ---------- commands ----------

/// Opens the native file picker; returns the chosen files (an empty report if cancelled).
#[tauri::command]
async fn pick_files(app: AppHandle) -> Result<UiReport, String> {
    blocking(move || {
        let paths: Vec<PathBuf> = app
            .dialog()
            .file()
            .set_title("Choose media")
            .blocking_pick_files()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|p| p.into_path().ok())
            .collect();
        let report = inspect_paths(&paths, &InspectLimits::default());
        app.state::<AppState>().register(report)
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineStatus {
    ffmpeg: Option<String>,
    encoders: Option<Encoders>,
}

/// FFmpeg version and detected hardware encoders (None if FFmpeg is missing).
#[tauri::command]
async fn engine_status(state: State<'_, AppState>) -> Result<EngineStatus, String> {
    let Ok(converter) = state.converter() else {
        return Ok(EngineStatus { ffmpeg: None, encoders: None });
    };
    blocking(move || EngineStatus {
        ffmpeg: converter.toolchain_version().ok(),
        encoders: Some(converter.encoders()),
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QueuedJob {
    file_id: u64,
    job_id: Option<JobId>,
    output_name: Option<String>,
    error: Option<String>,
}

/// Converts registered files to `target` at `quality`. One result per file.
#[tauri::command]
fn convert(
    state: State<'_, AppState>,
    file_ids: Vec<u64>,
    target: String,
    quality: String,
) -> Result<Vec<QueuedJob>, String> {
    let converter = state.converter()?;
    let files = lock(&state.files).clone();
    let (output_dir, metadata) = state.job_defaults();

    Ok(file_ids
        .into_iter()
        .map(|file_id| {
            let queued = files
                .get(&file_id)
                .ok_or_else(|| "This file is no longer loaded".to_owned())
                .and_then(|entry| {
                    let valid = Catalog::get()
                        .target(entry.kind, &target)
                        .is_some_and(|t| t.qualities.iter().any(|q| q.id == quality));
                    if !valid {
                        return Err(format!("{} can't be converted to {target} / {quality}", entry.name));
                    }
                    converter
                        .submit(JobSpec {
                            input: entry.path.clone(),
                            kind: entry.kind,
                            target: target.clone(),
                            quality: quality.clone(),
                            output_dir: state.out_dir_for(&output_dir, &entry.path),
                            edit: None,
                            video_edit: None,
                            name_suffix: None,
                            metadata,
                        })
                        .map_err(|err| err.to_string())
                });
            match queued {
                Ok(job) => QueuedJob {
                    file_id,
                    job_id: Some(job.id),
                    output_name: job.output.file_name().map(|n| n.to_string_lossy().into_owned()),
                    error: None,
                },
                Err(error) => QueuedJob { file_id, job_id: None, output_name: None, error: Some(error) },
            }
        })
        .collect())
}

/// A preview of a registered image for the editor: 8-byte header (full width, full
/// height as little-endian u32) followed by an sRGB JPEG whose longer edge is ≤ `max_edge`.
#[tauri::command]
async fn image_preview(state: State<'_, AppState>, file_id: u64, max_edge: u32) -> Result<Response, String> {
    let entry = lock(&state.files).get(&file_id).cloned().ok_or("This file is no longer loaded")?;
    if entry.kind != MediaKind::Image {
        return Err("Not an image".into());
    }
    let toolchain = lock(&state.converter).as_ref().map(|c| c.toolchain().clone());
    let max_edge = max_edge.clamp(128, 4096);
    blocking(move || {
        let preview = photo::preview(toolchain.as_ref(), &entry.path, max_edge).map_err(|e| e.to_string())?;
        let mut bytes = Vec::with_capacity(8 + preview.jpeg.len());
        bytes.extend(preview.width.to_le_bytes());
        bytes.extend(preview.height.to_le_bytes());
        bytes.extend(preview.jpeg);
        Ok(Response::new(bytes))
    })
    .await?
}

/// A small preview of any registered file for the UI: photos are scaled down, videos give
/// a frame from early on. Same byte layout as `image_preview`. Audio has no preview.
#[tauri::command]
async fn file_thumbnail(state: State<'_, AppState>, file_id: u64, max_edge: u32) -> Result<Response, String> {
    let entry = lock(&state.files).get(&file_id).cloned().ok_or("This file is no longer loaded")?;
    let toolchain = lock(&state.converter).as_ref().map(|c| c.toolchain().clone());
    let max_edge = max_edge.clamp(64, 1024);
    blocking(move || {
        let preview = match entry.kind {
            MediaKind::Image => photo::preview(toolchain.as_ref(), &entry.path, max_edge),
            MediaKind::Video => {
                let toolchain = toolchain.ok_or("FFmpeg is not available")?;
                thumbnail::video_frame(&toolchain, &entry.path, max_edge)
            }
            MediaKind::Audio => return Err("Audio files have no picture".to_owned()),
        }
        .map_err(|e| e.to_string())?;
        let mut bytes = Vec::with_capacity(8 + preview.jpeg.len());
        bytes.extend(preview.width.to_le_bytes());
        bytes.extend(preview.height.to_le_bytes());
        bytes.extend(preview.jpeg);
        Ok(Response::new(bytes))
    })
    .await?
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> UiSettings {
    UiSettings::from(&*lock(&state.settings))
}

/// Changes from the settings screen. The output folder is not here: it is only ever set
/// by the Rust-side folder picker (`choose_output_dir`).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsChange {
    metadata: Option<MetadataPolicy>,
    hardware_acceleration: Option<bool>,
    theme: Option<Theme>,
    check_updates: Option<bool>,
}

#[tauri::command]
fn update_settings(state: State<'_, AppState>, change: SettingsChange) -> UiSettings {
    let ui = {
        let mut s = lock(&state.settings);
        if let Some(metadata) = change.metadata {
            s.metadata = metadata;
        }
        if let Some(theme) = change.theme {
            s.theme = theme;
        }
        if let Some(check) = change.check_updates {
            s.check_updates = check;
        }
        if let Some(enabled) = change.hardware_acceleration {
            s.hardware_acceleration = enabled;
            if let Some(converter) = lock(&state.converter).as_ref() {
                converter.set_hardware(enabled);
            }
        }
        UiSettings::from(&*s)
    };
    state.save_settings();
    ui
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditItem {
    file_id: u64,
    recipe: EditRecipe,
}

/// Exports edited images (crop / rotate / color) to `target` at `quality`.
#[tauri::command]
fn export_edits(
    state: State<'_, AppState>,
    items: Vec<EditItem>,
    target: String,
    quality: String,
    name_suffix: Option<String>,
) -> Result<Vec<QueuedJob>, String> {
    let converter = state.converter()?;
    let files = lock(&state.files).clone();
    let (output_dir, metadata) = state.job_defaults();
    Ok(items
        .into_iter()
        .map(|item| {
            let file_id = item.file_id;
            let queued = files
                .get(&file_id)
                .filter(|entry| entry.kind == MediaKind::Image)
                .ok_or_else(|| "This image is no longer loaded".to_owned())
                .and_then(|entry| {
                    converter
                        .submit(JobSpec {
                            input: entry.path.clone(),
                            kind: MediaKind::Image,
                            target: target.clone(),
                            quality: quality.clone(),
                            output_dir: state.out_dir_for(&output_dir, &entry.path),
                            edit: Some(item.recipe),
                            video_edit: None,
                            name_suffix: name_suffix.clone(),
                            metadata,
                        })
                        .map_err(|err| err.to_string())
                });
            match queued {
                Ok(job) => QueuedJob {
                    file_id,
                    job_id: Some(job.id),
                    output_name: job.output.file_name().map(|n| n.to_string_lossy().into_owned()),
                    error: None,
                },
                Err(error) => QueuedJob { file_id, job_id: None, output_name: None, error: Some(error) },
            }
        })
        .collect())
}

/// Files the app was opened with (Explorer / command line) that arrived before the UI was
/// ready. Later ones arrive as `files-dropped` events.
#[tauri::command]
fn take_launch_files(state: State<'_, AppState>) -> Option<UiReport> {
    let mut launch = lock(&state.launch);
    launch.ui_ready = true;
    launch.report.take()
}

/// Loads the project from Explorer that the UI was told about (after it asked to save).
#[tauri::command]
async fn open_launch_project(app: AppHandle) -> Result<Option<OpenedProject>, String> {
    blocking(move || {
        let state = app.state::<AppState>();
        let Some(path) = lock(&state.launch).pending_project.take() else { return Ok(None) };
        load_project(&state, &path).map(Some)
    })
    .await?
}

/// A project the app was opened with (Explorer double-click) before the UI was ready —
/// its name only. Later ones arrive as `project-opened` events.
#[tauri::command]
fn take_launch_project(state: State<'_, AppState>) -> Option<LaunchProject> {
    let mut launch = lock(&state.launch);
    launch.ui_ready = true;
    launch.project.take()
}

#[tauri::command]
fn cancel_job(state: State<'_, AppState>, job_id: JobId) -> Result<(), String> {
    state.converter()?.cancel(job_id);
    Ok(())
}

/// Shows a finished job's output file in Explorer / Finder.
#[tauri::command]
fn reveal_output(state: State<'_, AppState>, job_id: JobId) -> Result<(), String> {
    let path = lock(&state.outputs).get(&job_id).cloned().ok_or("Unknown job")?;
    tauri_plugin_opener::reveal_item_in_dir(path).map_err(|err| err.to_string())
}

/// Puts finished jobs' output files on the clipboard (like Copy in Explorer), so Ctrl+V
/// attaches them in a chat or pastes them into a folder. A single picture goes on as an
/// image too.
#[tauri::command]
async fn copy_outputs(state: State<'_, AppState>, job_ids: Vec<JobId>) -> Result<(), String> {
    if job_ids.is_empty() || job_ids.len() > 1000 {
        return Err("Nothing to copy".into());
    }
    let paths: Vec<PathBuf> = {
        let outputs = lock(&state.outputs);
        job_ids.iter().filter_map(|id| outputs.get(id).cloned()).filter(|p| p.is_file()).collect()
    };
    if paths.is_empty() {
        return Err("The file is no longer there".into());
    }
    blocking(move || clipboard::copy_files(&paths)).await?
}

/// Asks for an output folder. Returns its name, or None if the user cancelled
/// (the previous choice stays).
#[tauri::command]
async fn choose_output_dir(app: AppHandle) -> Result<Option<String>, String> {
    blocking(move || {
        let dir = app.dialog().file().set_title("Save converted files to").blocking_pick_folder()?;
        let dir = dir.into_path().ok()?;
        let label = folder_label(&dir);
        let state = app.state::<AppState>();
        lock(&state.settings).output_dir = Some(dir);
        state.save_settings();
        Some(label)
    })
    .await
}

/// Goes back to saving next to the original files.
#[tauri::command]
fn use_source_folder(state: State<'_, AppState>) {
    lock(&state.settings).output_dir = None;
    state.save_settings();
}

/// Frames spread over a video for the editor's timeline. Layout: width u32, height u32
/// (display size), duration f64, count u32, then per frame: length u32 + JPEG bytes. All
/// little-endian.
#[tauri::command]
async fn video_filmstrip(state: State<'_, AppState>, file_id: u64, count: u32, max_edge: u32) -> Result<Response, String> {
    let entry = lock(&state.files).get(&file_id).cloned().ok_or("This file is no longer loaded")?;
    if entry.kind != MediaKind::Video {
        return Err("Not a video".into());
    }
    let toolchain = lock(&state.converter).as_ref().map(|c| c.toolchain().clone()).ok_or("FFmpeg is not available")?;
    let max_edge = max_edge.clamp(32, 480);
    blocking(move || {
        let strip = thumbnail::filmstrip(&toolchain, &entry.path, count, max_edge).map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        bytes.extend(strip.width.to_le_bytes());
        bytes.extend(strip.height.to_le_bytes());
        bytes.extend(strip.duration.to_le_bytes());
        bytes.extend(u32::try_from(strip.frames.len()).unwrap_or(0).to_le_bytes());
        for frame in strip.frames {
            bytes.extend(u32::try_from(frame.len()).unwrap_or(0).to_le_bytes());
            bytes.extend(frame);
        }
        Ok(Response::new(bytes))
    })
    .await?
}

/// Makes (once) a light H.264 copy of a video the player can't play; afterwards it is
/// served at `mpegio-media://…/proxy/<id>`.
#[tauri::command]
async fn video_proxy(state: State<'_, AppState>, file_id: u64) -> Result<(), String> {
    if lock(&state.proxies).contains_key(&file_id) {
        return Ok(());
    }
    let entry = lock(&state.files).get(&file_id).cloned().ok_or("This file is no longer loaded")?;
    if entry.kind != MediaKind::Video {
        return Err("Not a video".into());
    }
    let toolchain = lock(&state.converter).as_ref().map(|c| c.toolchain().clone()).ok_or("FFmpeg is not available")?;
    let dir = lock(&state.proxy_dir).clone().ok_or("No folder for previews")?;
    let output = dir.join(format!("{file_id}-{}.mp4", std::process::id()));
    let made = output.clone();
    blocking(move || {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        if !made.exists() {
            proxy::preview_proxy(&toolchain, &entry.path, &made).map_err(|e| e.to_string())?;
        }
        Ok::<(), String>(())
    })
    .await??;
    // The files may have changed meanwhile; only keep the copy if this one is still loaded.
    if lock(&state.files).contains_key(&file_id) {
        lock(&state.proxies).insert(file_id, output);
    } else {
        let _ = std::fs::remove_file(output);
    }
    Ok(())
}

/// Picks more videos or sounds for the editor's tracks (Rust-side picker, like the main
/// one). They join the loaded files; the current set is kept.
#[tauri::command]
async fn add_media(app: AppHandle, kind: MediaKind) -> Result<Vec<UiFile>, String> {
    if kind == MediaKind::Image {
        return Err("Tracks take videos or sounds".into());
    }
    blocking(move || {
        let extensions: Vec<String> = Catalog::get().kind(kind).inputs.clone();
        let extensions: Vec<&str> = extensions.iter().map(String::as_str).collect();
        let paths: Vec<PathBuf> = app
            .dialog()
            .file()
            .set_title(if kind == MediaKind::Video { "Add video to a track" } else { "Add sound to a track" })
            .add_filter(if kind == MediaKind::Video { "Video" } else { "Audio" }, &extensions)
            .blocking_pick_files()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|p| p.into_path().ok())
            .collect();
        let report = inspect_paths(&paths, &InspectLimits::default());
        let report = InspectReport { files: report.files.into_iter().filter(|f| f.kind == kind).collect(), ..report };
        app.state::<AppState>().register_more(report)
    })
    .await
}

/// A text block rendered by the editor (PNG bytes as the request body): checked and
/// re-encoded, saved in the work folder and loaded as a file for a text clip.
#[tauri::command]
async fn add_text_image(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<UiFile, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected PNG bytes".into());
    };
    let bytes = bytes.clone();
    blocking(move || {
        let png = mpegio_core::photo::sanitize_png(&bytes).map_err(|e| e.to_string())?;
        let state = app.state::<AppState>();
        let path = work_file(&state, "text", "png")?;
        std::fs::write(&path, png).map_err(|e| e.to_string())?;
        register_one(&state, &path)
    })
    .await?
}

/// The file type of a recording, from its first bytes. Only what MediaRecorder makes: WebM
/// (EBML), Ogg, or MP4 (the web view of macOS before 15.4 can't make WebM).
fn recording_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        Some("webm")
    } else if bytes.starts_with(b"OggS") {
        Some("ogg")
    } else if bytes.get(4..8) == Some(b"ftyp") {
        Some("mp4")
    } else {
        None
    }
}

/// A voice recording from the editor (WebM, Ogg or MP4 bytes as the request body): made into a
/// WAV in the app's recordings folder (kept, so projects can use it) and loaded as a file.
#[tauri::command]
async fn save_recording(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<UiFile, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("Expected the recording's bytes".into());
    };
    if bytes.len() > 512 << 20 {
        return Err("This recording is too long".into());
    }
    let ext = recording_ext(bytes).ok_or("Not a recording")?;
    let bytes = bytes.clone();
    blocking(move || {
        let state = app.state::<AppState>();
        let toolchain = lock(&state.converter).as_ref().map(|c| c.toolchain().clone()).ok_or("FFmpeg is not available")?;
        let raw = work_file(&state, "recording", ext)?;
        std::fs::write(&raw, &bytes).map_err(|e| e.to_string())?;
        let dir = lock(&state.recordings_dir).clone().ok_or("No recordings folder")?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let out = (1..10_000).map(|n| dir.join(format!("Voice {n}.wav"))).find(|p| !p.exists()).ok_or("Too many recordings")?;
        let made = proxy::audio_to_wav(&toolchain, &raw, &out).map_err(|e| e.to_string());
        let _ = std::fs::remove_file(&raw);
        made?;
        register_one(&state, &out)
    })
    .await?
}

/// Shows the recordings folder in Explorer.
#[tauri::command]
fn open_recordings(state: State<'_, AppState>) -> Result<(), String> {
    let dir = lock(&state.recordings_dir).clone().ok_or("No recordings folder")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    tauri_plugin_opener::open_path(dir, None::<&str>).map_err(|e| e.to_string())
}

/// Opens one of the app's own pages in the browser (About: the developer, donations). Only
/// these fixed addresses — the interface can't open arbitrary links.
#[tauri::command]
fn open_link(which: String) -> Result<(), String> {
    let url = match which.as_str() {
        "site" => "https://plworkshop.xyz/",
        "donate" => "https://ko-fi.com/O5O81WN4E4",
        _ => return Err("Unknown link".into()),
    };
    tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// Asks for a caption file (.srt / .vtt) and returns its timed lines.
#[tauri::command]
async fn pick_captions(app: AppHandle) -> Result<Option<Vec<mpegio_core::captions::Cue>>, String> {
    blocking(move || {
        let Some(path) = app
            .dialog()
            .file()
            .set_title("Import captions")
            .add_filter("Captions", &["srt", "vtt"])
            .blocking_pick_file()
            .and_then(|p| p.into_path().ok())
        else {
            return Ok(None);
        };
        if !project::is_local(&path) {
            return Err("Choose a caption file on this computer".into());
        }
        let size = std::fs::metadata(&path).map_err(|e| e.to_string())?.len();
        if size > 4 << 20 {
            return Err("This caption file is too large".into());
        }
        let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
        let cues = mpegio_core::captions::parse(&String::from_utf8_lossy(&bytes));
        if cues.is_empty() {
            return Err("No captions found in this file".into());
        }
        Ok(Some(cues))
    })
    .await?
}

/// Waveform of a loaded file's sound: `count` bytes, 0–255.
#[tauri::command]
async fn audio_peaks(state: State<'_, AppState>, file_id: u64, count: usize) -> Result<Response, String> {
    let entry = lock(&state.files).get(&file_id).cloned().ok_or("This file is no longer loaded")?;
    if entry.kind == MediaKind::Image {
        return Err("Images have no sound".into());
    }
    let toolchain = lock(&state.converter).as_ref().map(|c| c.toolchain().clone()).ok_or("FFmpeg is not available")?;
    blocking(move || {
        peaks::peaks(&toolchain, &entry.path, count).map(Response::new).map_err(|e| e.to_string())
    })
    .await?
}

/// A clip on an extra track, as the editor sends it: by file id, never by path.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UiClip {
    file_id: u64,
    kind: ClipKind,
    lane: u8,
    at: f64,
    start: f64,
    end: f64,
    volume: f64,
    #[serde(default)]
    rect: Option<ClipRect>,
    #[serde(default)]
    fade_in: f64,
    #[serde(default)]
    fade_out: f64,
    #[serde(default)]
    motion: Motion,
}

/// Exports an edited video (cut / crop / fades / volume / tracks) to `target` at `quality`.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // Tauri commands take their arguments flat
fn export_video(
    state: State<'_, AppState>,
    file_id: u64,
    mut recipe: VideoRecipe,
    clips: Vec<UiClip>,
    target: String,
    quality: String,
    name_suffix: Option<String>,
    to_work: Option<bool>,
) -> Result<QueuedJob, String> {
    let converter = state.converter()?;
    let entry = lock(&state.files)
        .get(&file_id)
        .filter(|e| e.kind != MediaKind::Image)
        .cloned()
        .ok_or("This file is no longer loaded")?;
    // Each clip gets its own input; paths come only from files the user loaded.
    {
        let files = lock(&state.files);
        recipe.inputs.clear();
        recipe.clips.clear();
        for clip in clips {
            let source = files.get(&clip.file_id).ok_or("A track file is no longer loaded")?;
            let fits = match clip.kind {
                ClipKind::Video => source.kind == MediaKind::Video,
                ClipKind::Audio => source.kind != MediaKind::Image,
                // Stills (rendered text) are PNG only: FFmpeg opens them as PNG and nothing else.
                ClipKind::Image => source.kind == MediaKind::Image && source.extension == "png",
            };
            if !fits {
                return Err(format!("{} can't go on that track", source.name));
            }
            recipe.clips.push(Clip {
                input: recipe.inputs.len(),
                kind: clip.kind,
                lane: clip.lane,
                at: clip.at,
                start: clip.start,
                end: clip.end,
                volume: clip.volume,
                rect: clip.rect,
                fade_in: clip.fade_in,
                fade_out: clip.fade_out,
                motion: clip.motion,
            });
            recipe.inputs.push(source.path.clone());
        }
    }
    let (chosen, metadata) = state.job_defaults();
    // A render going into another editor is made in the work folder, not among the user's files.
    let to_work = to_work == Some(true);
    let output_dir = if to_work {
        let dir = lock(&state.work_dir).clone().ok_or("No work folder")?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        Some(dir)
    } else {
        state.out_dir_for(&chosen, &entry.path)
    };
    let home = state.home_of(&entry.path);
    let job = converter
        .submit(JobSpec {
            input: entry.path,
            kind: entry.kind,
            target,
            quality,
            output_dir,
            edit: None,
            video_edit: Some(recipe),
            name_suffix,
            metadata,
        })
        .map_err(|err| err.to_string())?;
    if let (true, Some(home)) = (to_work, home) {
        lock(&state.work_jobs).insert(job.id, home);
    }
    Ok(QueuedJob {
        file_id,
        job_id: Some(job.id),
        output_name: job.output.file_name().map(|n| n.to_string_lossy().into_owned()),
        error: None,
    })
}

/// Saves the editor's project. `file_ids`: the main file first, then every file the edit
/// uses; `studio`: the editor state (it refers to files by their index in `file_ids`).
/// Saves over the project's file unless `save_as` or it has none yet (then asks where).
/// `slot`: the editor's project (from an earlier save or open); none for a new one.
/// Returns the project's file name and slot, or None if the user cancelled.
#[tauri::command]
async fn save_project(
    app: AppHandle,
    file_ids: Vec<u64>,
    studio: serde_json::Value,
    save_as: bool,
    slot: Option<u64>,
) -> Result<Option<SavedProject>, String> {
    blocking(move || {
        let state = app.state::<AppState>();
        let files: Vec<PathBuf> = {
            let loaded = lock(&state.files);
            file_ids
                .iter()
                .map(|id| loaded.get(id).map(|e| e.path.clone()).ok_or_else(|| "A file of this edit is no longer loaded".to_owned()))
                .collect::<Result<_, _>>()?
        };
        if files.is_empty() || files.len() > project::MAX_FILES {
            return Err("Nothing to save".to_owned());
        }
        let existing = if save_as { None } else { slot.and_then(|s| lock(&state.projects).get(&s).cloned()) };
        let path = match existing {
            Some(path) => path,
            None => {
                let main = &files[0];
                let stem = main.file_stem().map_or_else(|| "Untitled".to_owned(), |s| s.to_string_lossy().into_owned());
                let mut dialog = app
                    .dialog()
                    .file()
                    .set_title("Save project")
                    .add_filter("mpegIO project", &[project::EXTENSION])
                    .set_file_name(format!("{stem}.{}", project::EXTENSION));
                if let Some(dir) = state.home_of(main) {
                    dialog = dialog.set_directory(dir);
                }
                let Some(chosen) = dialog.blocking_save_file().and_then(|p| p.into_path().ok()) else {
                    return Ok(None);
                };
                if chosen.extension().is_some_and(|e| e.eq_ignore_ascii_case(project::EXTENSION)) {
                    chosen
                } else {
                    let mut name = chosen.into_os_string();
                    name.push(format!(".{}", project::EXTENSION));
                    PathBuf::from(name)
                }
            }
        };
        project::write(&path, &project::ProjectFile::new(files, studio))?;
        let name = folder_label(&path);
        let slot = slot.filter(|_| !save_as).unwrap_or_else(|| state.new_slot());
        state.remember_project(&path);
        lock(&state.projects).insert(slot, path);
        Ok(Some(SavedProject { name, slot }))
    })
    .await?
}

#[derive(Serialize)]
struct SavedProject {
    name: String,
    slot: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenedProject {
    /// The project's file name.
    name: String,
    /// Pass back to `save_project` to save over this project.
    slot: u64,
    /// The main file, as a regular "files dropped" report.
    report: UiReport,
    /// Every project file in order (index 0 is the main file); None where a file is missing.
    files: Vec<Option<UiFile>>,
    studio: serde_json::Value,
}

/// Asks for a project file and opens it: its files are registered again (only existing
/// media files), replacing the current set.
#[tauri::command]
async fn open_project(app: AppHandle) -> Result<Option<OpenedProject>, String> {
    blocking(move || {
        let Some(path) = app
            .dialog()
            .file()
            .set_title("Open project")
            .add_filter("mpegIO project", &[project::EXTENSION])
            .blocking_pick_file()
            .and_then(|p| p.into_path().ok())
        else {
            return Ok(None);
        };
        load_project(&app.state::<AppState>(), &path).map(Some)
    })
    .await?
}

/// Reads a project and registers its files.
fn load_project(state: &AppState, path: &Path) -> Result<OpenedProject, String> {
    let saved = project::read(path)?;
    let (report, files) = register_project_files(state, &saved.files)?;
    let slot = state.new_slot();
    lock(&state.projects).insert(slot, path.to_path_buf());
    state.remember_project(path);
    Ok(OpenedProject { name: folder_label(path), slot, report, files, studio: saved.studio })
}

/// Registers an edit's files (main first): fresh ids in the same order, None where a file is
/// missing. Fails if the main file is.
fn register_project_files(state: &AppState, paths: &[PathBuf]) -> Result<(UiReport, Vec<Option<UiFile>>), String> {
    let mut found = project::usable(paths).into_iter();
    let Some(main) = found.next().flatten() else {
        let missing = paths.first().map_or_else(String::new, |p| folder_label(p));
        return Err(format!("The main file ({missing}) was moved or deleted"));
    };
    let report = state.register(InspectReport { files: vec![main], skipped: Vec::new(), ignored_in_folders: 0, truncated: false });
    let mut files: Vec<Option<UiFile>> = vec![report.files.first().map(|f| UiFile { id: f.id, entry: f.entry.clone() })];
    for entry in found {
        files.push(entry.and_then(|entry| {
            state
                .register_more(InspectReport { files: vec![entry], skipped: Vec::new(), ignored_in_folders: 0, truncated: false })
                .into_iter()
                .next()
        }));
    }
    Ok((report, files))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecentProject {
    /// Position in the list (for `open_recent` / `forget_recent`).
    index: usize,
    name: String,
    /// The editor it opens: "video", "audio" or "image".
    kind: String,
}

/// Recent projects that still exist, newest first.
#[tauri::command]
async fn recent_projects(app: AppHandle) -> Result<Vec<RecentProject>, String> {
    blocking(move || {
        let list = lock(&app.state::<AppState>().recent).clone();
        list.iter()
            .enumerate()
            // `is_local` first: never touch a network path.
            .filter(|(_, p)| project::is_local(p) && p.is_file())
            .map(|(index, p)| {
                let kind = project::read(p)
                    .ok()
                    .and_then(|f| f.studio.get("kind").and_then(|k| k.as_str()).map(str::to_owned))
                    .filter(|k| ["video", "audio", "image"].contains(&k.as_str()))
                    .unwrap_or_else(|| "video".to_owned());
                RecentProject { index, name: folder_label(p), kind }
            })
            .collect()
    })
    .await
}

#[tauri::command]
async fn open_recent(app: AppHandle, index: usize) -> Result<OpenedProject, String> {
    blocking(move || {
        let state = app.state::<AppState>();
        let path = lock(&state.recent).get(index).cloned().ok_or("That project is no longer in the list")?;
        load_project(&state, &path)
    })
    .await?
}

#[tauri::command]
fn forget_recent(state: State<'_, AppState>, index: usize) {
    let list = {
        let mut recent = lock(&state.recent);
        if index < recent.len() {
            recent.remove(index);
        }
        recent.clone()
    };
    if let Some(file) = state.config_file("recent.json") {
        session::save_recent(&file, &list);
    }
}

/// One open editor, from the UI: its files by id (main first), its state, its project.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UiSessionEditor {
    file_ids: Vec<u64>,
    studio: serde_json::Value,
    slot: Option<u64>,
    #[serde(default)]
    dirty: bool,
    label: Option<String>,
    linked_to: Option<usize>,
}

/// Remembers the open editors, to offer them again on the next start. An empty list forgets.
#[tauri::command]
async fn save_session(app: AppHandle, editors: Vec<UiSessionEditor>) -> Result<(), String> {
    blocking(move || {
        let state = app.state::<AppState>();
        let file = state.config_file("session.json").ok_or("No config folder")?;
        let editors = {
            let files = lock(&state.files);
            let homes = lock(&state.work_homes);
            let projects = lock(&state.projects);
            editors
                .into_iter()
                .take(session::MAX_EDITORS)
                .filter_map(|e| {
                    let paths: Vec<PathBuf> = e.file_ids.iter().take(project::MAX_FILES).map(|id| files.get(id).map(|f| f.path.clone())).collect::<Option<_>>()?;
                    if paths.is_empty() {
                        return None;
                    }
                    Some(session::SessionEditor {
                        homes: paths.iter().map(|p| homes.get(p).cloned()).collect(),
                        files: paths,
                        studio: e.studio,
                        project: e.slot.and_then(|s| projects.get(&s).cloned()),
                        dirty: e.dirty,
                        label: e.label,
                        linked_to: e.linked_to,
                    })
                })
                .collect()
        };
        session::save_session(&file, editors)
    })
    .await?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionSummary {
    /// Tab names of the saved editors.
    names: Vec<String>,
}

/// What the last session had open (None: nothing to restore).
#[tauri::command]
fn session_summary(state: State<'_, AppState>) -> Option<SessionSummary> {
    let editors = session::load_session(&state.config_file("session.json")?);
    let names: Vec<String> = editors
        .iter()
        .map(|e| {
            e.project
                .as_deref()
                .map(|p| folder_label(p).trim_end_matches(".mpegio").to_owned())
                .or_else(|| e.label.clone())
                .unwrap_or_else(|| e.files[0].file_stem().map_or_else(String::new, |s| s.to_string_lossy().into_owned()))
        })
        .collect();
    (!names.is_empty()).then_some(SessionSummary { names })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RestoredEditor {
    /// The project's name, empty if the edit wasn't saved as one.
    name: String,
    slot: Option<u64>,
    report: UiReport,
    files: Vec<Option<UiFile>>,
    studio: serde_json::Value,
    dirty: bool,
    label: Option<String>,
    linked_to: Option<usize>,
}

/// Opens the last session's editors again (those whose main file still exists; links are
/// kept only between editors that came back).
#[tauri::command]
async fn restore_session(app: AppHandle) -> Result<Vec<RestoredEditor>, String> {
    blocking(move || {
        let state = app.state::<AppState>();
        let Some(file) = state.config_file("session.json") else { return Ok(Vec::new()) };
        let saved = session::load_session(&file);
        let mut restored = Vec::new();
        let mut position = vec![None; saved.len()];
        for (i, e) in saved.iter().enumerate() {
            let Ok((report, files)) = register_project_files(&state, &e.files) else { continue };
            {
                let mut homes = lock(&state.work_homes);
                for (path, home) in e.files.iter().zip(&e.homes) {
                    if let Some(home) = home {
                        homes.insert(path.clone(), home.clone());
                    }
                }
            }
            let project = e.project.as_ref().filter(|p| p.is_file());
            let slot = project.map(|p| {
                let slot = state.new_slot();
                lock(&state.projects).insert(slot, p.clone());
                slot
            });
            position[i] = Some(restored.len());
            restored.push(RestoredEditor {
                name: project.map(|p| folder_label(p)).unwrap_or_default(),
                slot,
                report,
                files,
                studio: e.studio.clone(),
                dirty: e.dirty,
                label: e.label.clone(),
                linked_to: e.linked_to,
            });
        }
        for r in &mut restored {
            r.linked_to = r.linked_to.and_then(|j| position[j]);
        }
        Ok(restored)
    })
    .await?
}

/// Forgets the last session.
#[tauri::command]
fn discard_session(state: State<'_, AppState>) {
    if let Some(file) = state.config_file("session.json") {
        let _ = session::save_session(&file, Vec::new());
    }
}

/// A new file in the work folder, registered as a loaded file.
fn work_file(state: &AppState, stem: &str, ext: &str) -> Result<PathBuf, String> {
    let dir = lock(&state.work_dir).clone().ok_or("No work folder")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // "clip frame.png", "clip frame 2.png", … — the name an export of it starts from.
    (1..1000)
        .map(|n| if n == 1 { dir.join(format!("{stem}.{ext}")) } else { dir.join(format!("{stem} {n}.{ext}")) })
        .find(|p| !p.exists())
        .ok_or_else(|| "Too many frames from this video".to_owned())
}

fn register_one(state: &AppState, path: &Path) -> Result<UiFile, String> {
    let report = inspect_paths(&[path.to_path_buf()], &InspectLimits::default());
    state.register_more(report).into_iter().next().ok_or_else(|| "The new file couldn't be opened".to_owned())
}

/// The frame of a loaded video at `time` seconds, full size, as a new image file
/// (named after the video) — for editing in the Image Studio.
#[tauri::command]
async fn grab_frame(app: AppHandle, file_id: u64, time: f64) -> Result<UiFile, String> {
    blocking(move || {
        let state = app.state::<AppState>();
        let entry = lock(&state.files).get(&file_id).filter(|e| e.kind == MediaKind::Video).cloned().ok_or("This video is no longer loaded")?;
        let toolchain = lock(&state.converter).as_ref().map(|c| c.toolchain().clone()).ok_or("FFmpeg is not available")?;
        let stem = entry.path.file_stem().map_or_else(|| "frame".into(), |s| s.to_string_lossy().into_owned());
        let out = work_file(&state, &format!("{stem} frame"), "png")?;
        let at = if time.is_finite() { time.max(0.0) } else { 0.0 };
        proxy::frame_png(&toolchain, &entry.path, at, &out).map_err(|e| e.to_string())?;
        if let Some(home) = state.home_of(&entry.path) {
            lock(&state.work_homes).insert(out.clone(), home);
        }
        register_one(&state, &out)
    })
    .await?
}

/// Loads a finished render made with `export_video(…, to_work)` (the sound of an edit for
/// the Audio Studio, a mix going back to a video). Only work-folder renders qualify.
#[tauri::command]
fn use_output(state: State<'_, AppState>, job_id: JobId) -> Result<UiFile, String> {
    let home = lock(&state.work_jobs).remove(&job_id).ok_or("That render isn't available")?;
    let path = lock(&state.outputs).get(&job_id).cloned().ok_or("That render isn't finished")?;
    lock(&state.work_homes).insert(path.clone(), home);
    register_one(&state, &path)
}

/// Saved crash reports, newest first.
#[tauri::command]
fn crash_reports() -> Vec<crash::CrashReport> {
    crash::list()
}

#[tauri::command]
fn clear_crash_reports() {
    crash::clear();
}

/// Opens the crash-report folder in Explorer / Finder.
#[tauri::command]
fn open_crash_folder() -> Result<(), String> {
    let dir = crash::dir().ok_or("Crash reports are not available")?;
    std::fs::create_dir_all(dir).map_err(|err| err.to_string())?;
    tauri_plugin_opener::open_path(dir, None::<&str>).map_err(|err| err.to_string())
}

/// An error caught by the interface. Text is length-capped and scrubbed in Rust.
#[tauri::command]
fn report_ui_error(message: String, detail: Option<String>) {
    crash::report_ui(&message, detail.as_deref());
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        // Must be the first plugin: a second launch (e.g. Explorer opening more files)
        // hands its arguments to the running app and exits.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            open_launch_paths(app, launch_paths(argv.into_iter().skip(1).map(OsString::from), Path::new(&cwd)));
            focus_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Streams loaded videos / audio to the editor's player by file id (never by path).
        .register_asynchronous_uri_scheme_protocol(media::SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            std::thread::spawn(move || responder.respond(media::respond(&app, &request)));
        })
        .manage(AppState::default())
        .setup(|app| {
            if let Ok(dir) = app.path().app_log_dir() {
                crash::init(dir.join("crash-reports"));
            }
            let state = app.state::<AppState>();
            if let Ok(dir) = app.path().app_cache_dir() {
                let dir = dir.join("previews");
                let _ = std::fs::remove_dir_all(&dir); // leftovers from an earlier run
                *lock(&state.proxy_dir) = Some(dir.clone());
                if let Some(cache) = dir.parent() {
                    *lock(&state.work_dir) = Some(cache.join("work"));
                }
            }
            if let Ok(dir) = app.path().app_config_dir() {
                let path = dir.join("settings.json");
                *lock(&state.settings) = load_settings(&path);
                *lock(&state.settings_path) = Some(path);
                *lock(&state.recent) = session::load_recent(&dir.join("recent.json"));
                *lock(&state.config_dir) = Some(dir);
            }
            if let Ok(dir) = app.path().app_data_dir() {
                *lock(&state.recordings_dir) = Some(dir.join("recordings"));
            }
            // Work files from an earlier run go, except those the saved session still uses.
            if let Some(work) = lock(&state.work_dir).clone() {
                let keep = state.config_file("session.json").map(|f| session::session_files(&session::load_session(&f))).unwrap_or_default();
                session::clean_work_dir(&work, &keep);
            }
            start_converter(app.handle());
            if let Some(converter) = lock(&state.converter).as_ref() {
                converter.set_hardware(lock(&state.settings).hardware_acceleration);
            }
            let cwd = std::env::current_dir().unwrap_or_default();
            open_launch_paths(app.handle(), launch_paths(std::env::args_os().skip(1), &cwd));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
                inspect_dropped(window.app_handle().clone(), paths.clone());
            }
        })
        .invoke_handler(tauri::generate_handler![
            pick_files,
            engine_status,
            convert,
            take_launch_files,
            image_preview,
            file_thumbnail,
            get_settings,
            update_settings,
            export_edits,
            cancel_job,
            reveal_output,
            copy_outputs,
            choose_output_dir,
            use_source_folder,
            crash_reports,
            clear_crash_reports,
            open_crash_folder,
            report_ui_error,
            video_filmstrip,
            video_proxy,
            export_video,
            add_media,
            audio_peaks,
            save_project,
            open_project,
            take_launch_project,
            open_launch_project,
            update::check_update,
            update::install_update,
            grab_frame,
            use_output,
            recent_projects,
            open_recent,
            forget_recent,
            save_session,
            session_summary,
            restore_session,
            discard_session,
            add_text_image,
            pick_captions,
            save_recording,
            open_recordings,
            open_link,
        ])
        .build(tauri::generate_context!());

    match app {
        Ok(app) => app.run(|app, event| {
            if let RunEvent::Exit = event
                && let Some(converter) = lock(&app.state::<AppState>().converter).as_ref()
            {
                // Stop FFmpeg processes and remove their partial outputs.
                converter.shutdown();
                app.state::<AppState>().clear_proxies();
            }
        }),
        Err(err) => {
            eprintln!("mpegIO failed to start: {err}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_round_trip_and_tolerate_bad_files() {
        let dir = std::env::temp_dir().join(format!("mpegio-settings-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap_or_default();
        let path = dir.join("settings.json");

        assert!(load_settings(&path).hardware_acceleration, "missing file → defaults");
        std::fs::write(&path, b"{ not json").unwrap_or_default();
        assert!(load_settings(&path).metadata.remove_location, "broken file → defaults");

        let saved = Settings {
            output_dir: Some(dir.clone()),
            metadata: MetadataPolicy { keep: false, remove_location: true },
            hardware_acceleration: false,
            theme: Theme::Light,
            ..Settings::default()
        };
        std::fs::write(&path, serde_json::to_vec(&saved).unwrap_or_default()).unwrap_or_default();
        let loaded = load_settings(&path);
        assert_eq!(loaded.output_dir, Some(dir.clone()));
        assert!(!loaded.metadata.keep && !loaded.hardware_acceleration);
        assert_eq!(loaded.theme, Theme::Light);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn recordings_are_known_by_their_first_bytes() {
        assert_eq!(recording_ext(&[0x1A, 0x45, 0xDF, 0xA3, 0x9F]), Some("webm"));
        assert_eq!(recording_ext(b"OggS\0\x02"), Some("ogg"));
        assert_eq!(recording_ext(b"\0\0\0\x1cftypiso5\0\0\0\x01"), Some("mp4"), "Mac web view");
        assert_eq!(recording_ext(b"RIFF\x24\0\0\0WAVE"), None);
        assert_eq!(recording_ext(b"\0\0"), None);
    }

    #[test]
    fn launch_paths_skip_options_and_resolve_relative_paths() {
        let cwd = Path::new(r"C:\Users\me\Pictures");
        let args = [r"--flag", r"C:\a\photo.jpg", r"clip.mp4"].map(OsString::from);
        assert_eq!(
            launch_paths(args, cwd),
            [PathBuf::from(r"C:\a\photo.jpg"), cwd.join("clip.mp4")]
        );
    }

    /// The installer's Explorer menu entries are generated from the catalog; this keeps the
    /// generated file in step with it (`npm run installer-hooks` regenerates it).
    #[test]
    fn installer_hooks_cover_every_input_extension() {
        let hooks = include_str!("../windows/installer-hooks.nsh");
        for kind in MediaKind::ALL {
            for ext in &Catalog::get().kind(kind).inputs {
                let line = format!("!insertmacro MPEGIO_ADD_VERB \"{ext}\"");
                assert!(hooks.contains(&line), "installer-hooks.nsh lacks .{ext}: run `npm run installer-hooks`");
            }
        }
    }
}
