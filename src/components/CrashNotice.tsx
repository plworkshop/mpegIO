// Shown once on launch when crash reports were saved: what happened, the exact text that
// would be shared, and Copy / Dismiss. Reports stay on this computer.

import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { ChevronDown, X } from "lucide-react";

import { clearCrashReports, crashReports, formatReport, sourceLabel, type CrashReport } from "../lib/crash";
import { spring } from "../lib/motion";
import "./CrashNotice.css";

export function CrashNotice() {
  const [reports, setReports] = useState<CrashReport[]>([]);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    crashReports().then(
      (r) => {
        setReports(r);
        setOpen(r.length > 0);
      },
      () => {},
    );
  }, []);

  const latest = reports[0];
  const text = reports.map(formatReport).join("\n\n———\n\n");

  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      },
      () => {},
    );
  const dismiss = () => {
    setOpen(false);
    clearCrashReports().catch(() => {});
  };

  return (
    <AnimatePresence>
      {open && latest && (
        <motion.aside
          className="crash-notice"
          role="status"
          initial={{ opacity: 0, y: 16, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 10, transition: { duration: 0.16 } }}
          transition={{ ...spring.smooth, delay: 0.6 }}
        >
          <header className="crash-notice-head">
            <span className="crash-dot" aria-hidden />
            <div>
              <strong>{latest.source === "app" ? "mpegIO closed unexpectedly" : "mpegIO ran into a problem"}</strong>
              <span>
                {sourceLabel(latest.source)}
                {reports.length > 1 ? ` · ${reports.length} reports` : ""}
              </span>
            </div>
            <button className="icon-tool" aria-label="Dismiss" onClick={dismiss}>
              <X size={14} />
            </button>
          </header>

          <p>A report was saved on this computer. It has no file names or paths, and is never sent automatically.</p>

          <AnimatePresence initial={false}>
            {expanded && (
              <motion.pre
                className="crash-text"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={spring.smooth}
              >
                {text}
              </motion.pre>
            )}
          </AnimatePresence>

          <footer className="crash-notice-actions">
            <button className="link quiet crash-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
              {expanded ? "Hide report" : "View report"}
              <ChevronDown size={13} style={{ rotate: expanded ? "180deg" : "0deg" }} />
            </button>
            <span className="crash-spacer" />
            <button className="chip" onClick={copy}>
              {copied ? "Copied" : "Copy report"}
            </button>
            <button className="chip" onClick={dismiss}>
              Delete
            </button>
          </footer>
        </motion.aside>
      )}
    </AnimatePresence>
  );
}
