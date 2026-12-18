// Bottom status bar: engine status on the left, conversion progress in the middle, save
// location and the file list on the right — like the status bar of a desktop editor.

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { FolderOpen, Layers, X } from "lucide-react";

import { spring } from "../lib/motion";
import type { useConversion } from "../lib/useConversion";
import type { Backend, EngineStatus, InspectReport } from "../lib/types";
import { FileRow } from "./FormatGraph";
import "./StatusBar.css";

const BACKEND: Record<Backend, string> = {
  nvenc: "NVIDIA NVENC",
  videotoolbox: "Apple VideoToolbox",
  qsv: "Intel Quick Sync",
  amf: "AMD AMF",
  software: "CPU",
};

export function StatusBar({
  engine,
  conversion,
  report,
}: {
  engine: EngineStatus | null;
  conversion: ReturnType<typeof useConversion>;
  /** Current files, if any (enables the file list). */
  report: InspectReport | null;
}) {
  const [trayOpen, setTrayOpen] = useState(false);
  const trayRef = useRef<HTMLDivElement>(null);

  // Close the tray on outside click / Escape.
  useEffect(() => {
    if (!trayOpen) return;
    const onDown = (e: PointerEvent) => {
      if (!trayRef.current?.contains(e.target as Node)) setTrayOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setTrayOpen(false);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [trayOpen]);
  useEffect(() => setTrayOpen(false), [report]);

  const jobs = Object.values(conversion.jobs);
  const active = jobs.filter((j) => j.status === "queued" || j.status === "running");
  const progress = active.length ? active.reduce((s, j) => s + j.fraction, 0) / active.length : 0;

  const ffmpeg = engine?.ffmpeg?.replace(/^ffmpeg version /, "FFmpeg ").replace(/[- ].*$/, "");
  const gpu = engine?.encoders?.h264;
  const files = report?.files ?? [];

  return (
    <footer className="statusbar">
      <div className="status-left">
        {engine &&
          (engine.ffmpeg ? (
            <span className="status-item" title={engine.ffmpeg}>
              <span className="status-dot" data-ok />
              {ffmpeg}
              {gpu && <span className="status-muted">· {BACKEND[gpu]}</span>}
            </span>
          ) : (
            <span className="status-item danger">
              <span className="status-dot" />
              FFmpeg not found — video and audio unavailable
            </span>
          ))}
        {/* Where a folded one-time tip sits (see Tip), clear of the progress in the middle. */}
        <span id="status-tip-slot" className="status-tip-slot" aria-hidden />
      </div>

      <div className="status-center">
        <AnimatePresence>
          {active.length > 0 && (
            <motion.span
              className="status-item"
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 6 }}
              transition={spring.snappy}
            >
              Converting {active.length} {active.length === 1 ? "file" : "files"}
              <span className="status-progress" aria-hidden>
                <motion.span animate={{ scaleX: progress }} transition={spring.smooth} />
              </span>
              <span className="status-muted">{Math.round(progress * 100)}%</span>
            </motion.span>
          )}
        </AnimatePresence>
      </div>

      <div className="status-right">
        <span className="status-item">
          <FolderOpen size={13} />
          <button className="status-button" onClick={conversion.pickFolder} title="Choose where converted files go">
            {conversion.folder ? `Save to ${conversion.folder}` : "Save next to originals"}
          </button>
          {conversion.folder && (
            <button className="status-icon" aria-label="Save next to originals instead" title="Save next to originals" onClick={conversion.useOriginalFolders}>
              <X size={12} />
            </button>
          )}
        </span>

        {files.length > 0 && (
          <div className="tray-anchor" ref={trayRef}>
            <button className="status-button with-icon" aria-expanded={trayOpen} onClick={() => setTrayOpen((v) => !v)}>
              <Layers size={13} /> Files <span className="status-count">{files.length}</span>
            </button>
            <AnimatePresence>
              {trayOpen && (
                <motion.div
                  className="tray"
                  initial={{ opacity: 0, y: 8, scale: 0.98 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 8, scale: 0.98 }}
                  transition={spring.snappy}
                >
                  <header className="tray-head">
                    <strong>{files.length === 1 ? "1 file" : `${files.length} files`}</strong>
                    {report && report.skipped.length > 0 && (
                      <span className="status-muted">{report.skipped.length} skipped (not media)</span>
                    )}
                  </header>
                  <ul className="file-list">
                    {files.map((f) => (
                      <FileRow key={f.id} file={f} job={conversion.jobs[f.id]} />
                    ))}
                  </ul>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        )}
      </div>
    </footer>
  );
}
