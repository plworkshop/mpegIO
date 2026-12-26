// Bridge to the native shell. In a plain browser (`npm run dev`) it falls back to
// HTML5 drag-and-drop and simulated conversions, so the UI can be designed without Rust.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";

import catalog from "../../crates/mpegio-core/data/formats.json";
import type { EditRecipe } from "./edit";
import type { ExportClip, VideoRecipe } from "./video";
import type {
  EngineStatus,
  FileEntry,
  InspectReport,
  JobEvent,
  MediaKind,
  MetadataPolicy,
  QueuedJob,
  Settings,
  ThemePreference,
} from "./types";

export const isTauri = "__TAURI_INTERNALS__" in window;
/** macOS: native traffic-light window buttons, ⌘ shortcuts. */
export const isMac = /Mac/.test(navigator.userAgent);

/** Hints are written the Windows way ("Ctrl+Shift+S", "Ctrl Wheel"); a Mac shows its own keys (⇧⌘S, ⌘ Wheel). */
export function shortcut(hint: string): string {
  if (!isMac) return hint;
  return hint
    .replace(/Ctrl\+Shift\+/g, "⇧⌘")
    .replace(/Ctrl Shift/g, "⇧ ⌘")
    .replace(/Ctrl\+/g, "⌘")
    .replace(/Ctrl/g, "⌘")
    .replace(/Shift/g, "⇧");
}

type Unlisten = () => void;

function combine(pending: Promise<Unlisten>[]): Unlisten {
  return () => pending.forEach((p) => p.then((unlisten) => unlisten()));
}

// ---------- files in ----------

export interface DropHandlers {
  /** Files are being dragged over the window (true) or left / were dropped (false). */
  onHover: (hovering: boolean) => void;
  onReport: (report: InspectReport) => void;
}

/** Subscribes to file drops. Native: Rust inspects the paths and emits a report. */
export function subscribeToDrops({ onHover, onReport }: DropHandlers): Unlisten {
  if (!isTauri) return subscribeBrowserDrops({ onHover, onReport });
  const pending = [
    getCurrentWebview().onDragDropEvent(({ payload }) => {
      onHover(payload.type === "enter" || payload.type === "over");
    }),
    listen<InspectReport>("files-dropped", ({ payload }) => onReport(payload)),
  ];
  // Files the app was opened with (Explorer "Convert with mpegIO"). Asked only once the
  // listeners are in place, so a batch arriving meanwhile can't slip through.
  Promise.all(pending)
    .then(() => invoke<InspectReport | null>("take_launch_files"))
    .then((report) => report && onReport(report))
    .catch((err) => console.error("mpegIO: launch files", err));
  return combine(pending);
}

/** Opens the native file picker (Rust side). Returns null if the user cancelled. */
export async function pickFiles(): Promise<InspectReport | null> {
  if (!isTauri) return null;
  const report = await invoke<InspectReport>("pick_files");
  return report.files.length || report.skipped.length ? report : null;
}

// ---------- conversion ----------

export function engineStatus(): Promise<EngineStatus> {
  if (!isTauri) return Promise.resolve({ ffmpeg: "preview (simulated)", encoders: null });
  return invoke<EngineStatus>("engine_status");
}

export function subscribeToJobs(onEvent: (event: JobEvent) => void): Unlisten {
  if (!isTauri) {
    simulatedListeners.add(onEvent);
    return () => simulatedListeners.delete(onEvent);
  }
  return combine([listen<JobEvent>("job-event", ({ payload }) => onEvent(payload))]);
}

export function convert(fileIds: number[], target: string, quality: string): Promise<QueuedJob[]> {
  if (!isTauri) return Promise.resolve(simulateConvert(fileIds, target));
  return invoke<QueuedJob[]>("convert", { fileIds, target, quality });
}

export function cancelJob(jobId: number): Promise<void> {
  if (!isTauri) {
    simulatedJobs.get(jobId)?.();
    return Promise.resolve();
  }
  return invoke("cancel_job", { jobId });
}

export function revealOutput(jobId: number): Promise<void> {
  if (!isTauri) return Promise.resolve();
  return invoke("reveal_output", { jobId });
}

/** Puts finished outputs on the clipboard, like Copy in Explorer (Ctrl+V attaches them anywhere). */
export function copyOutputs(jobIds: number[]): Promise<void> {
  if (!isTauri) return Promise.resolve();
  return invoke("copy_outputs", { jobIds });
}

/** Asks for an output folder; returns its name, or null if cancelled. */
export function chooseOutputDir(): Promise<string | null> {
  if (!isTauri) return Promise.resolve("Exports");
  return invoke<string | null>("choose_output_dir");
}

export function resetOutputDir(): Promise<void> {
  if (!isTauri) return Promise.resolve();
  return invoke("use_source_folder");
}

// ---------- image editing ----------

export interface ImagePreview {
  /** Full image size (after EXIF orientation). */
  width: number;
  height: number;
  /** Object URL of an sRGB preview; revoke it when no longer shown. */
  url: string;
}

/** A preview of a dropped image, longer edge ≤ `maxEdge`. */
export async function imagePreview(fileId: number, maxEdge: number): Promise<ImagePreview> {
  if (!isTauri) return browserPreview(fileId);
  const buffer = await invoke<ArrayBuffer>("image_preview", { fileId, maxEdge });
  const view = new DataView(buffer);
  const width = view.getUint32(0, true);
  const height = view.getUint32(4, true);
  const url = URL.createObjectURL(new Blob([buffer.slice(8)], { type: "image/jpeg" }));
  return { width, height, url };
}

export interface EditItem {
  fileId: number;
  recipe: EditRecipe;
}

export function exportEdits(items: EditItem[], target: string, quality: string, nameSuffix: string): Promise<QueuedJob[]> {
  if (!isTauri) return Promise.resolve(simulateConvert(items.map((i) => i.fileId), target));
  return invoke<QueuedJob[]>("export_edits", { items, target, quality, nameSuffix });
}

// ---------- video ----------

/** Player URL for a loaded video / audio file (by id — Rust never exposes the path). */
export function mediaUrl(fileId: number, proxy = false): string {
  if (!isTauri) {
    const file = browserFiles.get(fileId);
    return file ? browserObjectUrl(fileId, file) : "";
  }
  const path = `${proxy ? "proxy/" : ""}${fileId}`;
  // Custom schemes are served as http://<scheme>.localhost on Windows (WebView2).
  return navigator.userAgent.includes("Windows") ? `http://mpegio-media.localhost/${path}` : `mpegio-media://localhost/${path}`;
}

const objectUrls = new Map<number, string>();
function browserObjectUrl(fileId: number, file: File): string {
  let url = objectUrls.get(fileId);
  if (!url) {
    url = URL.createObjectURL(file);
    objectUrls.set(fileId, url);
  }
  return url;
}

export interface Filmstrip {
  width: number;
  height: number;
  duration: number;
  /** Object URLs; "" for a frame that could not be read. */
  frames: string[];
}

/** Frames spread evenly over a video, for the timeline. */
export async function videoFilmstrip(fileId: number, count: number, maxEdge: number): Promise<Filmstrip> {
  if (!isTauri) return browserFilmstrip(fileId, count, maxEdge);
  const buffer = await invoke<ArrayBuffer>("video_filmstrip", { fileId, count, maxEdge });
  const view = new DataView(buffer);
  const width = view.getUint32(0, true);
  const height = view.getUint32(4, true);
  const duration = view.getFloat64(8, true);
  const n = view.getUint32(16, true);
  const frames: string[] = [];
  let at = 20;
  for (let i = 0; i < n; i++) {
    const len = view.getUint32(at, true);
    at += 4;
    frames.push(len ? URL.createObjectURL(new Blob([buffer.slice(at, at + len)], { type: "image/jpeg" })) : "");
    at += len;
  }
  return { width, height, duration, frames };
}

/** Makes a playable copy of a video the player can't decode (ProRes, HEVC …). */
export function videoProxy(fileId: number): Promise<void> {
  if (!isTauri) return Promise.reject(new Error("Not available in preview mode"));
  return invoke("video_proxy", { fileId });
}

export function exportVideo(
  fileId: number,
  recipe: VideoRecipe,
  clips: ExportClip[],
  target: string,
  quality: string,
  nameSuffix: string,
): Promise<QueuedJob> {
  if (!isTauri) return Promise.resolve(simulateConvert([fileId], target)[0]);
  return invoke<QueuedJob>("export_video", { fileId, recipe, clips, target, quality, nameSuffix });
}

/** Picks more videos or sounds for the editor's tracks. They join the loaded files. */
export async function addMedia(kind: "video" | "audio"): Promise<FileEntry[]> {
  if (isTauri) return invoke<FileEntry[]>("add_media", { kind });
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.accept = catalog[kind].inputs.map((e) => `.${e}`).join(",");
  const files = await new Promise<File[]>((resolve) => {
    input.onchange = () => resolve(Array.from(input.files ?? []));
    input.oncancel = () => resolve([]);
    input.click();
  });
  return files.flatMap((file) => {
    const extension = file.name.includes(".") ? file.name.split(".").pop()!.toLowerCase() : "";
    if (kindOf(extension) !== kind) return [];
    const id = nextBrowserId++;
    browserNames.set(id, file.name);
    browserFiles.set(id, file);
    return [{ id, path: "", name: file.name, extension, kind, sizeBytes: file.size }];
  });
}

/** Waveform of a file's sound: `count` values, 0–255. */
export async function audioPeaks(fileId: number, count: number): Promise<Uint8Array> {
  if (isTauri) return new Uint8Array(await invoke<ArrayBuffer>("audio_peaks", { fileId, count }));
  const file = browserFiles.get(fileId);
  if (!file) throw new Error("File not available in preview mode");
  const ctx = new OfflineAudioContext(1, 1, 44100);
  const audio = await ctx.decodeAudioData(await file.arrayBuffer());
  const data = audio.getChannelData(0);
  const raw = Array.from({ length: count }, (_, i) => {
    let peak = 0;
    const to = Math.floor(((i + 1) * data.length) / count);
    for (let j = Math.floor((i * data.length) / count); j < to; j++) peak = Math.max(peak, Math.abs(data[j]));
    return peak;
  });
  const loudest = Math.max(...raw, 1e-6);
  return Uint8Array.from(raw, (p) => Math.round((p / loudest) * 255));
}

/** Length of a loaded file in seconds (read by the player, like the editor). */
export function mediaDuration(fileId: number, kind: "video" | "audio"): Promise<number> {
  return new Promise((resolve, reject) => {
    const el = document.createElement(kind === "video" ? "video" : "audio");
    el.preload = "metadata";
    el.onloadedmetadata = () => resolve(Number.isFinite(el.duration) ? el.duration : 0);
    el.onerror = () => reject(new Error("Can't read this file's length"));
    el.src = mediaUrl(fileId);
  });
}

/** Browser preview mode: frames grabbed by seeking a hidden video element. */
async function browserFilmstrip(fileId: number, count: number, maxEdge: number): Promise<Filmstrip> {
  const file = browserFiles.get(fileId);
  if (!file) throw new Error("File not available in preview mode");
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  video.src = URL.createObjectURL(file);
  await new Promise<void>((resolve, reject) => {
    video.onloadedmetadata = () => resolve();
    video.onerror = () => reject(new Error("Can't preview this video in the browser"));
  });
  const { videoWidth: width, videoHeight: height, duration } = video;
  const k = Math.min(1, maxEdge / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * k));
  canvas.height = Math.max(1, Math.round(height * k));
  const frames: string[] = [];
  for (let i = 0; i < count; i++) {
    video.currentTime = ((i + 0.5) / count) * duration;
    await new Promise((r) => (video.onseeked = r));
    canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.7));
    frames.push(blob ? URL.createObjectURL(blob) : "");
  }
  URL.revokeObjectURL(video.src);
  return { width, height, duration, frames };
}

// ---------- projects ----------

export interface OpenedProject {
  /** The project's file name. */
  name: string;
  /** Pass to saveProject to save over this project (null: not saved as one yet). */
  slot: number | null;
  /** Restored with changes that weren't saved. */
  dirty?: boolean;
  /** The main file, as a regular files report. */
  report: InspectReport;
  /** Every project file in order (0 = main); null where a file was moved or deleted. */
  files: (FileEntry | null)[];
  studio: unknown;
}

/**
 * Saves the edit as a project. `fileIds`: main file first, then the rest; `studio` refers to
 * files by their index in `fileIds`. `slot`: this editor's project, from an earlier save or
 * open (null: a new one). Returns the project's name and slot, or null if cancelled.
 */
export async function saveProject(
  fileIds: number[],
  studio: unknown,
  saveAs: boolean,
  slot: number | null,
): Promise<{ name: string; slot: number } | null> {
  if (isTauri) return invoke<{ name: string; slot: number } | null>("save_project", { fileIds, studio, saveAs, slot });
  // Preview mode: download the project (file names only — the browser has no paths).
  const names = fileIds.map((id) => browserNames.get(id) ?? "file");
  const blob = new Blob([JSON.stringify({ format: "mpegIO project", version: 1, files: names, studio }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${names[0].replace(/\.[^.]+$/, "")}.mpegio`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return { name: a.download, slot: 0 };
}

export interface LaunchProject {
  /** The project file's name; load it with openLaunchProject() once the user agrees. */
  name: string;
}

/** Loads the project double-clicked in Explorer (null if it was already taken). */
export function openLaunchProject(): Promise<OpenedProject | null> {
  return invoke<OpenedProject | null>("open_launch_project");
}

/** Projects opened from Explorer (double-click on a .mpegio file), at launch or later. */
export function subscribeToLaunchProjects(onProject: (p: LaunchProject) => void): Unlisten {
  if (!isTauri) return () => {};
  const pending = listen<LaunchProject>("project-opened", ({ payload }) => onProject(payload));
  pending
    .then(() => invoke<LaunchProject | null>("take_launch_project"))
    .then((p) => p && onProject(p))
    .catch((err) => console.error("mpegIO: launch project", err));
  return combine([pending]);
}

/** Asks for a project file and opens it (desktop app only). Null if cancelled. */
export function openProject(): Promise<OpenedProject | null> {
  if (!isTauri) return Promise.reject(new Error("Projects open in the desktop app"));
  return invoke<OpenedProject | null>("open_project");
}

// ---------- recent projects, the last session ----------

export interface RecentProject {
  index: number;
  name: string;
  kind: MediaKind;
}

export function recentProjects(): Promise<RecentProject[]> {
  if (!isTauri) return Promise.resolve([]);
  return invoke<RecentProject[]>("recent_projects");
}

export function openRecent(index: number): Promise<OpenedProject> {
  return invoke<OpenedProject>("open_recent", { index });
}

export function forgetRecent(index: number): Promise<void> {
  return invoke("forget_recent", { index });
}

export interface SessionEditor {
  fileIds: number[];
  studio: unknown;
  slot: number | null;
  dirty: boolean;
  label: string | null;
  /** Position of this audio editor's video editor in the list. */
  linkedTo: number | null;
}

/** Remembers the open editors for the next start (an empty list forgets). */
export function saveSession(editors: SessionEditor[]): Promise<void> {
  if (!isTauri) return Promise.resolve();
  return invoke("save_session", { editors });
}

/** Tab names of the last session's editors, or null if there is nothing to restore. */
export function sessionSummary(): Promise<{ names: string[] } | null> {
  if (!isTauri) return Promise.resolve(null);
  return invoke<{ names: string[] } | null>("session_summary");
}

export interface RestoredEditor extends OpenedProject {
  dirty: boolean;
  label: string | null;
  linkedTo: number | null;
}

export function restoreSession(): Promise<RestoredEditor[]> {
  return invoke<RestoredEditor[]>("restore_session");
}

export function discardSession(): Promise<void> {
  if (!isTauri) return Promise.resolve();
  return invoke("discard_session");
}

// ---------- text and captions ----------

/** A text block drawn by the editor (PNG), saved by the app and loaded for a text clip. */
export function addTextImage(png: Uint8Array): Promise<FileEntry> {
  if (!isTauri) return Promise.resolve({ id: 0, path: "", name: "text.png", extension: "png", kind: "image", sizeBytes: png.length });
  return invoke<FileEntry>("add_text_image", png);
}

export interface Cue {
  start: number;
  end: number;
  text: string;
}

/** Asks for a caption file (.srt / .vtt); null if cancelled. */
export function pickCaptions(): Promise<Cue[] | null> {
  if (!isTauri) return Promise.reject(new Error("Captions are imported in the desktop app"));
  return invoke<Cue[] | null>("pick_captions");
}

// ---------- about ----------

/** Opens the developer's site or the donation page (fixed addresses, opened by the app). */
export function openLink(which: "site" | "donate"): Promise<void> {
  if (!isTauri) {
    window.open(which === "site" ? "https://plworkshop.xyz/" : "https://ko-fi.com/O5O81WN4E4", "_blank", "noopener");
    return Promise.resolve();
  }
  return invoke("open_link", { which });
}

// ---------- voice recording ----------

/** A recording from the microphone (WebM / Ogg / MP4 bytes): saved as WAV by the app, loaded. */
export function saveRecording(bytes: Uint8Array): Promise<FileEntry> {
  if (!isTauri) {
    const file = new File([bytes as BlobPart], "Voice.webm", { type: "audio/webm" });
    const id = nextBrowserId++;
    browserNames.set(id, file.name);
    browserFiles.set(id, file);
    return Promise.resolve({ id, path: "", name: "Voice.webm", extension: "webm", kind: "audio", sizeBytes: bytes.length });
  }
  return invoke<FileEntry>("save_recording", bytes);
}

/** Shows the folder recordings are kept in. */
export function openRecordings(): Promise<void> {
  return invoke("open_recordings");
}

// ---------- editors handing work to each other ----------

/** The frame at `time` s (source time) of a loaded video, full size, as a new image file. */
export function grabFrame(fileId: number, time: number): Promise<FileEntry> {
  if (!isTauri) return Promise.reject(new Error("Needs the desktop app"));
  return invoke<FileEntry>("grab_frame", { fileId, time });
}

/**
 * Renders an edit (as exportVideo would) into the app's work folder — not among the user's
 * files — and loads the result as a new file for another editor.
 */
export async function renderForEditor(
  fileId: number,
  recipe: VideoRecipe,
  clips: ExportClip[],
  target: string,
  quality: string,
  onProgress?: (fraction: number) => void,
): Promise<FileEntry> {
  if (!isTauri) throw new Error("Needs the desktop app");
  let jobId: number | null = null;
  const early: JobEvent[] = [];
  let settle!: { ok: () => void; fail: (e: Error) => void };
  const done = new Promise<void>((ok, fail) => (settle = { ok, fail }));
  const handle = (e: JobEvent) => {
    if (jobId === null) return void early.push(e);
    if (e.id !== jobId) return;
    if (e.type === "progress") onProgress?.(e.fraction);
    else if (e.type === "finished") settle.ok();
    else if (e.type === "failed") settle.fail(new Error(e.error));
    else if (e.type === "cancelled") settle.fail(new Error("Cancelled"));
  };
  // Listening before the job starts, so a quick one can't finish unseen.
  const unlisten = subscribeToJobs(handle);
  try {
    const q = await invoke<QueuedJob>("export_video", { fileId, recipe, clips, target, quality, nameSuffix: "-mix", toWork: true });
    if (q.error || q.jobId === null) throw new Error(q.error ?? "The render couldn't start");
    jobId = q.jobId;
    early.splice(0).forEach(handle);
    await done;
    return await invoke<FileEntry>("use_output", { jobId });
  } finally {
    unlisten();
  }
}

// ---------- updates ----------

export type UpdateStatus =
  | { status: "unconfigured" }
  | { status: "skipped" }
  | { status: "upToDate"; current: string }
  | { status: "available"; current: string; version: string; notes: string | null };

/** Looks for a new version (`manual`: now; otherwise at most once a day, if allowed). */
export function checkUpdate(manual: boolean): Promise<UpdateStatus> {
  if (!isTauri) return Promise.resolve({ status: "unconfigured" });
  return invoke<UpdateStatus>("check_update", { manual });
}

/** Installs the update found by the last check; the app restarts. */
export function installUpdate(): Promise<void> {
  return invoke("install_update");
}

// ---------- settings ----------

let browserSettings: Settings = {
  outputDir: null,
  outputDirName: null,
  metadata: { keep: true, removeLocation: true },
  hardwareAcceleration: true,
  theme: "dark",
  checkUpdates: true,
};

export function getSettings(): Promise<Settings> {
  if (!isTauri) return Promise.resolve(browserSettings);
  return invoke<Settings>("get_settings");
}

export function updateSettings(change: {
  metadata?: MetadataPolicy;
  hardwareAcceleration?: boolean;
  checkUpdates?: boolean;
  theme?: ThemePreference;
}): Promise<Settings> {
  if (!isTauri) {
    browserSettings = { ...browserSettings, ...change };
    return Promise.resolve(browserSettings);
  }
  return invoke<Settings>("update_settings", { change });
}

// ---------- thumbnails ----------

/** A small picture of a dropped photo or video (a frame from early on). Rejects for audio. */
export async function fileThumbnail(fileId: number, maxEdge: number): Promise<ImagePreview> {
  if (!isTauri) return browserThumbnail(fileId);
  const buffer = await invoke<ArrayBuffer>("file_thumbnail", { fileId, maxEdge });
  const view = new DataView(buffer);
  const url = URL.createObjectURL(new Blob([buffer.slice(8)], { type: "image/jpeg" }));
  return { width: view.getUint32(0, true), height: view.getUint32(4, true), url };
}

// ---------- window ----------

/** Paints the native window background to match the theme (no dark flash on resize). */
export function setWindowBackground(color: string) {
  if (!isTauri) return;
  const n = parseInt(color.slice(1), 16);
  getCurrentWindow()
    .setBackgroundColor([(n >> 16) & 255, (n >> 8) & 255, n & 255, 255])
    .catch(() => {});
}

export const appWindow = {
  minimize: () => isTauri && getCurrentWindow().minimize(),
  toggleMaximize: () => isTauri && getCurrentWindow().toggleMaximize(),
  close: () => isTauri && getCurrentWindow().close(),
  /** Whole screen for watching (the window's own full screen in the app, the page's in a browser). */
  setFullscreen: async (on: boolean) => {
    try {
      if (isTauri) await getCurrentWindow().setFullscreen(on);
      else if (on && !document.fullscreenElement) await document.documentElement.requestFullscreen();
      else if (!on && document.fullscreenElement) await document.exitFullscreen();
    } catch {
      // Full screen is a nicety: the player still fills the window.
    }
  },
};

// ---------- browser preview fallback ----------

let nextBrowserId = 1;
const browserNames = new Map<number, string>();
const browserFiles = new Map<number, File>();

/** Browser preview mode: images as-is, videos via a frame drawn to a canvas. */
function browserThumbnail(fileId: number): Promise<ImagePreview> {
  const file = browserFiles.get(fileId);
  if (!file) return Promise.reject(new Error("File not available in preview mode"));
  if (!file.type.startsWith("video/")) return browserPreview(fileId);
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.muted = true;
    video.preload = "auto";
    video.onloadeddata = () => {
      video.currentTime = Math.min(3, (video.duration || 0) * 0.1);
    };
    video.onseeked = () => {
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext("2d")?.drawImage(video, 0, 0);
      URL.revokeObjectURL(url);
      canvas.toBlob((blob) =>
        blob
          ? resolve({ width: video.videoWidth, height: video.videoHeight, url: URL.createObjectURL(blob) })
          : reject(new Error("No frame")),
      "image/jpeg");
    };
    video.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Can't preview this video in the browser"));
    };
    video.src = url;
  });
}

function browserPreview(fileId: number): Promise<ImagePreview> {
  const file = browserFiles.get(fileId);
  if (!file) return Promise.reject(new Error("File not available in preview mode"));
  const url = URL.createObjectURL(file);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight, url });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Can't preview this file in the browser"));
    };
    img.src = url;
  });
}
const simulatedListeners = new Set<(event: JobEvent) => void>();
const simulatedJobs = new Map<number, () => void>();

function kindOf(extension: string): MediaKind | undefined {
  return (Object.keys(catalog) as MediaKind[]).find((kind) => catalog[kind].inputs.includes(extension));
}

function emitSimulated(event: JobEvent) {
  simulatedListeners.forEach((listener) => listener(event));
}

function simulateConvert(fileIds: number[], target: string): QueuedJob[] {
  const ext = Object.values(catalog)
    .flatMap((k) => k.targets)
    .find((t) => t.id === target)?.ext;
  return fileIds.map((fileId) => {
    const jobId = nextBrowserId++;
    const stem = (browserNames.get(fileId) ?? "file").replace(/\.[^.]+$/, "");
    let fraction = 0;
    const timer = window.setInterval(() => {
      fraction = Math.min(1, fraction + 0.04 + Math.random() * 0.06);
      emitSimulated({ type: "progress", id: jobId, fraction });
      if (fraction >= 1) {
        window.clearInterval(timer);
        emitSimulated({ type: "finished", id: jobId, output: `${stem}.${ext}`, hardware: null });
      }
    }, 120);
    simulatedJobs.set(jobId, () => {
      window.clearInterval(timer);
      emitSimulated({ type: "cancelled", id: jobId });
    });
    queueMicrotask(() => emitSimulated({ type: "started", id: jobId }));
    return { fileId, jobId, outputName: `${stem}.${ext}`, error: null };
  });
}

function subscribeBrowserDrops({ onHover, onReport }: DropHandlers): Unlisten {
  let depth = 0;
  const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files") ?? false;

  const enter = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    depth += 1;
    onHover(true);
  };
  const over = (e: DragEvent) => {
    if (hasFiles(e)) e.preventDefault();
  };
  const leave = () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) onHover(false);
  };
  const drop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    onHover(false);
    const report: InspectReport = { files: [], skipped: [], ignoredInFolders: 0, truncated: false };
    for (const file of Array.from(e.dataTransfer?.files ?? [])) {
      const extension = file.name.includes(".") ? file.name.split(".").pop()!.toLowerCase() : "";
      const kind = kindOf(extension);
      if (kind) {
        const id = nextBrowserId++;
        browserNames.set(id, file.name);
        browserFiles.set(id, file);
        report.files.push({ id, path: "", name: file.name, extension, kind, sizeBytes: file.size });
      } else {
        report.skipped.push({ path: file.name, reason: "unsupported" });
      }
    }
    onReport(report);
  };

  window.addEventListener("dragenter", enter);
  window.addEventListener("dragover", over);
  window.addEventListener("dragleave", leave);
  window.addEventListener("drop", drop);
  return () => {
    window.removeEventListener("dragenter", enter);
    window.removeEventListener("dragover", over);
    window.removeEventListener("dragleave", leave);
    window.removeEventListener("drop", drop);
  };
}
