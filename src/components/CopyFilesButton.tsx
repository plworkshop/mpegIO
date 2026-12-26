// Copies finished files to the clipboard (like Copy in Explorer): then Ctrl+V attaches them
// in a chat, an email or a folder. Says "Copied" for a moment, or why it couldn't.

import { AnimatePresence, motion } from "motion/react";
import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { copyOutputs, shortcut } from "../lib/platform";

export function CopyFilesButton({ jobIds, compact = false }: { jobIds: number[]; compact?: boolean }) {
  const [state, setState] = useState<"idle" | "copied" | "error">("idle");
  const [error, setError] = useState("");
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const many = jobIds.length > 1;
  const copy = async () => {
    window.clearTimeout(timer.current);
    try {
      await copyOutputs(jobIds);
      setState("copied");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setState("error");
    }
    timer.current = window.setTimeout(() => setState("idle"), 1800);
  };

  const label = state === "copied" ? "Copied" : state === "error" ? "Not copied" : many ? `Copy ${jobIds.length}` : "Copy";
  return (
    <button
      className="copy-button"
      data-state={state}
      disabled={!jobIds.length}
      onClick={() => void copy()}
      title={state === "error" ? error : shortcut(`Copy ${many ? "the files" : "the file"} — then paste (Ctrl+V) into a chat, an email or a folder`)}
      aria-label={compact ? label : undefined}
    >
      <AnimatePresence initial={false} mode="wait">
        <motion.span
          key={state === "copied" ? "check" : "copy"}
          className="copy-icon"
          initial={{ opacity: 0, scale: 0.6 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.6 }}
          transition={{ duration: 0.16 }}
        >
          {state === "copied" ? <Check size={15} strokeWidth={2.4} /> : <Copy size={14} strokeWidth={2.1} />}
        </motion.span>
      </AnimatePresence>
      {!compact && <span aria-live="polite">{label}</span>}
    </button>
  );
}
