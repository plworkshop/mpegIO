// Local crash reports (see src-tauri/src/crash.rs). Nothing is sent anywhere: reports are
// saved on this computer, shown to the user, and leave only if they copy one.

import { invoke } from "@tauri-apps/api/core";

import { isTauri } from "./platform";

export type CrashSource = "app" | "job" | "ui";

export interface CrashReport {
  id: string;
  /** Unix time, seconds. */
  when: number;
  source: CrashSource;
  version: string;
  platform: string;
  message: string;
  location: string | null;
  detail: string | null;
}

// Browser preview: an in-memory list; `?demo-crash` seeds one to design the notice.
let browserReports: CrashReport[] = new URLSearchParams(location.search).has("demo-crash")
  ? [
      {
        id: "demo",
        when: Math.floor(Date.now() / 1000) - 3600,
        source: "job",
        version: "0.1.0",
        platform: "windows x86_64",
        message: "called `Option::unwrap()` on a `None` value",
        location: "crates/mpegio-core/src/photo.rs:120:9",
        detail: null,
      },
    ]
  : [];

export function crashReports(): Promise<CrashReport[]> {
  if (!isTauri) return Promise.resolve(browserReports);
  return invoke<CrashReport[]>("crash_reports");
}

export function clearCrashReports(): Promise<void> {
  if (!isTauri) {
    browserReports = [];
    return Promise.resolve();
  }
  return invoke("clear_crash_reports");
}

export function openCrashFolder(): Promise<void> {
  if (!isTauri) return Promise.resolve();
  return invoke("open_crash_folder");
}

const reported = new Set<string>();

/** Saves an interface error (Rust scrubs paths and file names, and caps the count). */
export function reportUiError(error: unknown, extra?: string) {
  const err = error instanceof Error ? error : new Error(String(error));
  const message = `${err.name}: ${err.message}`.slice(0, 2000);
  if (reported.has(message)) return;
  reported.add(message);
  const detail = [err.stack, extra].filter(Boolean).join("\n").slice(0, 8000) || null;
  if (!isTauri) {
    console.warn("mpegIO: UI error report (preview mode, not saved)", message);
    return;
  }
  invoke("report_ui_error", { message, detail }).catch(() => {});
}

/** Catches errors that escape React (event handlers, promises). */
export function installGlobalErrorHandlers() {
  window.addEventListener("error", (e) => reportUiError(e.error ?? e.message));
  window.addEventListener("unhandledrejection", (e) => reportUiError(e.reason));
}

const SOURCE: Record<CrashSource, string> = {
  app: "App crash",
  job: "Conversion error (job stopped, app kept running)",
  ui: "Interface error",
};

/** The report as plain text — exactly what gets copied. */
export function formatReport(r: CrashReport): string {
  return [
    `mpegIO ${r.version} · ${r.platform}`,
    `${SOURCE[r.source]} · ${new Date(r.when * 1000).toISOString().replace("T", " ").slice(0, 16)} UTC`,
    r.location ? `Where: ${r.location}` : null,
    `What: ${r.message}`,
    r.detail ? `\n${r.detail}` : null,
  ]
    .filter((line) => line !== null)
    .join("\n");
}

export function sourceLabel(source: CrashSource): string {
  return SOURCE[source];
}
