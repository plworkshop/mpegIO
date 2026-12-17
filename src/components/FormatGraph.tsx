// The format graph: dropped files become a source node; branches lead to the formats
// they can become. Pick a branch → it lights up and opens its quality options → Convert.
// While converting, a comet runs along the branch and the node shows progress.

import { useEffect, useMemo, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { AudioLines, Check, Clapperboard, Image as ImageIcon, SlidersHorizontal, X, type LucideIcon } from "lucide-react";

import catalog from "../../crates/mpegio-core/data/formats.json";
import { spring } from "../lib/motion";
import { cancelJob, revealOutput } from "../lib/platform";
import { CopyFilesButton } from "./CopyFilesButton";
import { summarize, type JobState, type useConversion } from "../lib/useConversion";
import type { FileEntry, InspectReport, MediaKind } from "../lib/types";
import { SourceArt, useThumbnails } from "./SourceArt";
import "./FormatGraph.css";

// Geometry (px). Rows have a fixed height so branch end points never move.
const SOURCE = 156; // card width; the picture well is square inside it
const SOURCE_H = 198; // well + two-line caption
const CURVE = 140;
const TARGET_X = SOURCE + CURVE;
const ROW_H = 58;
const ROW_GAP = 10;
// Images get an "Edit" drawer that slides out from under the source card: editing belongs
// to the file itself, while formats branch off to the right.
const DRAWER_H = 40;
const DRAWER_TUCK = 18; // how far the drawer sits under the card
const KIND: Record<MediaKind, { icon: LucideIcon; one: string; many: string; tab: string }> = {
  image: { icon: ImageIcon, one: "image", many: "images", tab: "Images" },
  video: { icon: Clapperboard, one: "video", many: "videos", tab: "Videos" },
  audio: { icon: AudioLines, one: "audio file", many: "audio files", tab: "Audio" },
};

export function formatSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function FormatGraph({
  report,
  conversion,
  onEdit,
}: {
  report: InspectReport;
  conversion: ReturnType<typeof useConversion>;
  /** Opens the image editor for these images. */
  onEdit: (files: FileEntry[]) => void;
}) {
  const kinds = useMemo(
    () => (["video", "image", "audio"] as MediaKind[]).filter((k) => report.files.some((f) => f.kind === k)),
    [report],
  );
  const [kind, setKind] = useState<MediaKind>(kinds[0]);

  return (
    <section className="graph-screen">
      {kinds.length > 1 && (
        <header className="graph-head">
          <div className="kind-tabs" role="tablist" aria-label="File type">
            {kinds.map((k) => (
              <button key={k} role="tab" aria-selected={k === kind} className="kind-tab" onClick={() => setKind(k)}>
                {k === kind && <motion.span layoutId="kind-pill" className="kind-pill" transition={spring.snappy} />}
                <span className="kind-tab-label">{KIND[k].tab}</span>
              </button>
            ))}
          </div>
        </header>
      )}

      <KindGraph
        key={kind}
        kind={kind}
        files={report.files.filter((f) => f.kind === kind)}
        conversion={conversion}
        onEdit={kind === "image" || report.files.filter((f) => f.kind === kind).length === 1 ? onEdit : undefined}
      />
    </section>
  );
}

function KindGraph({
  kind,
  files,
  conversion,
  onEdit,
}: {
  kind: MediaKind;
  files: FileEntry[];
  conversion: ReturnType<typeof useConversion>;
  onEdit?: (files: FileEntry[]) => void;
}) {
  const targets = catalog[kind].targets;
  const [showMore, setShowMore] = useState(false);
  const [hovered, setHovered] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [quality, setQuality] = useState<Record<string, string>>({});

  const summary = summarize(files, conversion.jobs);
  const busy = summary.active > 0;

  // A click on empty background closes the opened format panel (not while converting).
  useEffect(() => {
    if (!selected) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t?.closest(".target-node, .edit-drawer, .source-node, .titlebar, .statusbar, .sheet, .tray, .kind-tabs")) return;
      if (summarize(files, conversion.jobs).active === 0) setSelected(null);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [selected, files, conversion.jobs]);
  const hiddenCount = targets.filter((t) => !t.primary).length;
  const visible = targets.filter((t) => t.primary || showMore);
  const rows = visible.length + (!showMore && hiddenCount > 0 ? 1 : 0);
  const rowsHeight = rows * ROW_H + (rows - 1) * ROW_GAP;
  // Room below (and, for symmetry, above) the source card for the drawer.
  const drawerRoom = onEdit ? 2 * DRAWER_H : 0;
  const height = Math.max(SOURCE_H + drawerRoom, rowsHeight);
  const top0 = (height - rowsHeight) / 2;
  const rowTop = (i: number) => top0 + i * (ROW_H + ROW_GAP);
  const sourceY = height / 2;
  const sourceTop = sourceY - SOURCE_H / 2;
  const lit = hovered ?? selected;

  const branch = (i: number) => {
    const y = rowTop(i) + ROW_H / 2;
    return `M ${SOURCE} ${sourceY} C ${SOURCE + CURVE * 0.55} ${sourceY}, ${TARGET_X - CURVE * 0.55} ${y}, ${TARGET_X} ${y}`;
  };

  const Icon = KIND[kind].icon;
  const thumbs = useThumbnails(files);
  const single = files.length === 1;
  const title = single ? files[0].name : `${files.length} ${KIND[kind].many}`;
  const formats = [...new Set(files.map((f) => f.extension.toUpperCase()))];
  const meta = `${formats.slice(0, 3).join(", ")}${formats.length > 3 ? "…" : ""} · ${formatSize(
    files.reduce((s, f) => s + f.sizeBytes, 0),
  )}`;

  // "E" opens the editor (when nothing else has the keyboard).
  useEffect(() => {
    if (!onEdit || busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "e" || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      if ((e.target as Element | null)?.closest("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      onEdit(files);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onEdit, busy, files]);

  return (
    <div className="graph-body">
      <div className="graph" style={{ height }}>
        <svg className="branches" width={TARGET_X} height={height} aria-hidden>
          <defs>
            <filter id="branch-glow" filterUnits="userSpaceOnUse" x={0} y={0} width={TARGET_X} height={height}>
              <feGaussianBlur stdDeviation="3.5" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>
          {Array.from({ length: rows }, (_, i) => {
            const id = visible[i]?.id ?? "more";
            const active = lit === id;
            const running = busy && summary.target === id;
            return (
              <g key={id}>
                <motion.path
                  d={branch(i)}
                  className="branch"
                  data-active={active || running}
                  initial={{ pathLength: 0, opacity: 0 }}
                  animate={{ pathLength: 1, opacity: lit && !active && !running ? 0.28 : 1 }}
                  transition={{
                    pathLength: { delay: 0.32 + i * 0.06, duration: 0.55, ease: [0.16, 1, 0.3, 1] },
                    opacity: { duration: 0.2 },
                  }}
                  filter={active || running ? "url(#branch-glow)" : undefined}
                />
                {running && <path d={branch(i)} pathLength={1} className="comet" filter="url(#branch-glow)" />}
              </g>
            );
          })}
        </svg>

        <motion.div
          layoutId="source-card"
          className="source-node"
          data-lit={Boolean(lit && lit !== "edit") || busy}
          style={{ top: sourceTop, width: SOURCE, height: SOURCE_H, borderRadius: 24 }}
          transition={spring.morph}
          title={files.map((f) => f.name).join("\n")}
        >
          {!single && <span className="source-stack" aria-hidden />}
          <span className="source-well">
            <SourceArt files={files} icon={Icon} urls={thumbs} />
          </span>
          <motion.span className="source-caption" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.22 }}>
            <span className="source-label">{title}</span>
            <span className="source-meta">{meta}</span>
          </motion.span>
          <span className="source-port" style={{ top: sourceY - sourceTop }} aria-hidden />
        </motion.div>

        {onEdit && (
          <motion.button
            className="edit-drawer"
            style={{ top: sourceTop + SOURCE_H - DRAWER_TUCK, left: 12, width: SOURCE - 24, height: DRAWER_H + DRAWER_TUCK }}
            initial={{ opacity: 0, y: -DRAWER_H }}
            animate={{ opacity: 1, y: 0 }}
            whileHover={{ y: 3 }}
            whileTap={{ scale: 0.96 }}
            transition={{ type: "spring", stiffness: 320, damping: 22, delay: 0.55 }}
            onHoverStart={() => setHovered("edit")}
            onHoverEnd={() => setHovered(null)}
            onClick={() => onEdit(files)}
            disabled={busy}
            title={kind === "video" ? "Cut, crop for socials, tracks, fades (E)" : kind === "audio" ? "Cut, mix tracks, fades, loudness (E)" : "Crop for socials, adjust color, rotate (E)"}
            aria-keyshortcuts="E"
          >
            <SlidersHorizontal size={14} strokeWidth={2} />
            {kind === "video" ? "Edit video" : kind === "audio" ? "Edit audio" : single ? "Edit photo" : `Edit ${files.length}`}
            <kbd>E</kbd>
          </motion.button>
        )}

        {visible.map((target, i) => {
          const isSelected = selected === target.id;
          const q = quality[target.id] ?? target.qualities[0].id;
          const batch = summary.target === target.id ? summary : null;
          const running = Boolean(batch && batch.active > 0);
          const finished = Boolean(batch && batch.active === 0 && batch.done > 0);
          return (
            <motion.div
              key={target.id}
              layout
              className="target-node"
              data-selected={isSelected}
              data-running={running}
              style={{ top: rowTop(i), left: TARGET_X, height: ROW_H }}
              initial={{ opacity: 0, x: -14 }}
              animate={{ opacity: lit && lit !== target.id && !running ? 0.55 : 1, x: 0 }}
              transition={{ ...spring.smooth, delay: 0.42 + i * 0.06, layout: spring.smooth, opacity: { duration: 0.2 } }}
              onHoverStart={() => setHovered(target.id)}
              onHoverEnd={() => setHovered(null)}
            >
              <span className="anchor" aria-hidden />
              <motion.button
                layout="position"
                className="target-main"
                onClick={() => setSelected(target.id)}
                aria-pressed={isSelected}
                disabled={busy && !running}
              >
                <span className="target-label">{target.label}</span>
                <span className="target-hint">{target.hint}</span>
              </motion.button>

              <AnimatePresence mode="popLayout" initial={false}>
                {running && batch && (
                  <motion.div
                    key="progress"
                    className="target-progress"
                    initial={{ opacity: 0, x: -8 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0 }}
                    transition={spring.snappy}
                  >
                    <span className="percent">{Math.round(batch.fraction * 100)}%</span>
                    {batch.total > 1 && (
                      <span className="target-hint">
                        {batch.done} of {batch.total}
                      </span>
                    )}
                  </motion.div>
                )}
                {!running && finished && batch && (
                  <motion.div
                    key="done"
                    className="target-done"
                    initial={{ opacity: 0, scale: 0.8 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0 }}
                    transition={spring.bouncy}
                  >
                    <button className="done-button" onClick={() => batch.revealJobId && revealOutput(batch.revealJobId)}>
                      <Check size={15} strokeWidth={2.4} /> Show in folder
                    </button>
                    <CopyFilesButton jobIds={batch.doneJobIds} />
                    {batch.failed > 0 && <span className="failed-note">{batch.failed} failed</span>}
                  </motion.div>
                )}
                {isSelected && !running && !finished && (
                  <motion.div
                    key="options"
                    className="target-options"
                    initial={{ opacity: 0, x: -10 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: -6, transition: { duration: 0.12 } }}
                    transition={{ ...spring.snappy, delay: 0.05 }}
                  >
                    <div className="quality-chips" role="radiogroup" aria-label={`${target.label} quality`}>
                      {target.qualities.map((option) => (
                        <button
                          key={option.id}
                          role="radio"
                          aria-checked={option.id === q}
                          className="quality-chip"
                          title={option.detail}
                          onClick={() => setQuality((prev) => ({ ...prev, [target.id]: option.id }))}
                        >
                          {option.id === q && (
                            <motion.span layoutId={`quality-${target.id}`} className="quality-pill" transition={spring.snappy} />
                          )}
                          <span className="quality-text">{option.label}</span>
                        </button>
                      ))}
                    </div>
                    <motion.button
                      className="primary-button"
                      whileTap={{ scale: 0.95 }}
                      onClick={() => conversion.start(files, target.id, q)}
                    >
                      Convert
                    </motion.button>
                  </motion.div>
                )}
              </AnimatePresence>

              {running && batch && (
                <span className="node-bar" aria-hidden>
                  <motion.span animate={{ scaleX: batch.fraction }} transition={spring.smooth} />
                </span>
              )}
            </motion.div>
          );
        })}

        {!showMore && hiddenCount > 0 && (
          <motion.button
            className="target-node more-node"
            style={{ top: rowTop(visible.length), left: TARGET_X, height: ROW_H }}
            initial={{ opacity: 0, x: -14 }}
            animate={{ opacity: lit && lit !== "more" ? 0.55 : 1, x: 0 }}
            transition={{ ...spring.smooth, delay: 0.42 + visible.length * 0.06 }}
            onHoverStart={() => setHovered("more")}
            onHoverEnd={() => setHovered(null)}
            onClick={() => {
              setShowMore(true);
              setHovered(null);
            }}
          >
            <span className="anchor" aria-hidden />
            <span className="target-label">{hiddenCount} more</span>
          </motion.button>
        )}
      </div>
    </div>
  );
}

export function FileRow({ file, job }: { file: FileEntry; job?: JobState }) {
  const active = job && (job.status === "queued" || job.status === "running");
  return (
    <li className="file-row" data-status={job?.status ?? "idle"}>
      <div className="file-main">
        <span className="name" title={file.path || file.name}>
          {file.name}
        </span>
        <span className="meta">
          {job?.status === "done" && job.outputName ? `Saved as ${job.outputName}` : formatSize(file.sizeBytes)}
        </span>
      </div>
      <div className="file-status">
        {active && (
          <>
            <span className="percent">{job.status === "queued" ? "Waiting" : `${Math.round(job.fraction * 100)}%`}</span>
            <button className="icon-button" aria-label={`Cancel ${file.name}`} onClick={() => job.jobId && cancelJob(job.jobId)}>
              <X size={14} />
            </button>
          </>
        )}
        {job?.status === "done" && (
          <button className="link done" onClick={() => job.jobId && revealOutput(job.jobId)}>
            <Check size={14} /> Show
          </button>
        )}
        {job?.status === "failed" && (
          <span className="error" title={job.error}>
            {job.error}
          </span>
        )}
        {job?.status === "cancelled" && <span className="meta">Cancelled</span>}
      </div>
      {active && (
        <div className="progress" aria-hidden>
          <div style={{ transform: `scaleX(${job.fraction})` }} />
        </div>
      )}
    </li>
  );
}
