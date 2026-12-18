// Mirrors the serialized types of the Rust side (mpegio-core + src-tauri/src/lib.rs).

export type MediaKind = "image" | "video" | "audio";

export interface FileEntry {
  /** Opaque id; Rust keeps the path. Commands take ids, never paths. */
  id: number;
  /** Absolute path for display; empty in browser preview mode. */
  path: string;
  name: string;
  extension: string;
  kind: MediaKind;
  sizeBytes: number;
}

export interface Skipped {
  path: string;
  reason: "unsupported" | "unreadable";
}

export interface InspectReport {
  files: FileEntry[];
  skipped: Skipped[];
  ignoredInFolders: number;
  truncated: boolean;
}

export type Backend = "nvenc" | "qsv" | "amf" | "videotoolbox" | "software";

export interface MetadataPolicy {
  /** Keep date taken, camera and lens info. */
  keep: boolean;
  /** Remove GPS location even when keeping the rest. */
  removeLocation: boolean;
}

export interface Settings {
  /** Full path of the default output folder; null = next to the originals. */
  outputDir: string | null;
  outputDirName: string | null;
  metadata: MetadataPolicy;
  hardwareAcceleration: boolean;
  theme: ThemePreference;
  /** Look for a new version once a day (asks before installing). */
  checkUpdates: boolean;
}

export type ThemePreference = "system" | "dark" | "light";

export interface EngineStatus {
  ffmpeg: string | null;
  encoders: { h264: Backend; hevc: Backend } | null;
}

export interface QueuedJob {
  fileId: number;
  jobId: number | null;
  outputName: string | null;
  error: string | null;
}

export type JobEvent =
  | { type: "started"; id: number }
  | { type: "progress"; id: number; fraction: number }
  | { type: "finished"; id: number; output: string; hardware: Backend | null }
  | { type: "failed"; id: number; error: string }
  | { type: "cancelled"; id: number };
