// Every keyboard shortcut in one sheet (press ?), and one-time tips for first steps.

import { useEffect, useState, useRef } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Lightbulb, X } from "lucide-react";

import { spring } from "../lib/motion";
import { shortcut } from "../lib/platform";
import "./Shortcuts.css";

const GROUPS: { title: string; keys: [string, string][] }[] = [
  {
    title: "Anywhere",
    keys: [
      ["?", "Show these shortcuts"],
      ["Ctrl O", "Open a project"],
      ["Ctrl W", "Close the editor in front"],
      ["Esc", "Close a sheet or dialog"],
    ],
  },
  {
    title: "Files",
    keys: [["E", "Edit the dropped photo, video or sound"]],
  },
  {
    title: "Video & Audio Studio",
    keys: [
      ["Space / K", "Play · pause"],
      ["← →", "One frame back · forward"],
      ["Shift ← →", "One second back · forward"],
      ["Home / End", "To the start · end"],
      ["S", "Split at the playhead"],
      ["Delete", "Remove the selected part or clip"],
      ["I / O", "Part starts · ends at the playhead"],
      ["Hold \\", "Compare with the original (video)"],
      ["Ctrl Z / Ctrl Shift Z", "Undo · redo"],
      ["Ctrl S / Ctrl Shift S", "Save project · save as"],
    ],
  },
  {
    title: "Timeline",
    keys: [
      ["Ctrl Wheel", "Zoom around the pointer"],
      ["= / −", "Zoom in · out"],
      ["0", "Show everything"],
      ["Shift Wheel", "Scroll sideways"],
    ],
  },
  {
    title: "Image Studio",
    keys: [
      ["← →", "Previous · next photo"],
      ["Hold \\", "Compare with the original"],
      ["Ctrl Wheel", "Zoom the photo"],
      ["Ctrl 0 / Ctrl 1", "Fit · 100 %"],
      ["Ctrl Z / Ctrl Shift Z", "Undo · redo"],
      ["Ctrl S / Ctrl Shift S", "Save project · save as"],
    ],
  },
];

/** True when a key press belongs to a text field, not to the app. */
export function typing(e: KeyboardEvent) {
  const el = e.target as HTMLElement | null;
  if (!el || typeof el.closest !== "function") return false;
  if (el.isContentEditable || el.tagName === "TEXTAREA") return true;
  return el.tagName === "INPUT" && !["range", "checkbox", "radio"].includes((el as HTMLInputElement).type);
}

export function ShortcutsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div className="shortcuts-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onClose}>
          <motion.section
            className="shortcuts"
            role="dialog"
            aria-label="Keyboard shortcuts"
            initial={{ opacity: 0, y: 14, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.99 }}
            transition={spring.snappy}
            onClick={(e) => e.stopPropagation()}
          >
            <header>
              <h2>Keyboard shortcuts</h2>
              <button className="icon-tool" aria-label="Close" onClick={onClose}>
                <X size={16} />
              </button>
            </header>
            <div className="shortcut-groups">
              {GROUPS.map((g) => (
                <div key={g.title} className="shortcut-group">
                  <h3>{g.title}</h3>
                  <dl>
                    {g.keys.map(([k, what]) => (
                      <div key={k + what} className="shortcut">
                        <dt>
                          {shortcut(k).split(" / ").map((combo, i) => (
                            <span key={combo}>
                              {i > 0 && <span className="or">/</span>}
                              {combo.split(" ").map((part, j) => (
                                <kbd key={`${part}${j}`}>{part}</kbd>
                              ))}
                            </span>
                          ))}
                        </dt>
                        <dd>{what}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              ))}
            </div>
          </motion.section>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** A tip shown once (remembered on this computer), a moment after its screen appears. */
export function Tip({ id, children }: { id: string; children: React.ReactNode }) {
  const key = `mpegio.tip.${id}`;
  // Shown in full for a few seconds, then folded into a small "Tip" in the status bar —
  // out of the way, but there until "Got it". Pointing at it opens it again.
  const [state, setState] = useState<"hidden" | "open" | "folded">("hidden");
  const foldTimer = useRef<number | undefined>(undefined);
  // Once folded, it opens in place (anchored to the status bar), under the pointer.
  const [docked, setDocked] = useState<number | null>(null);
  const foldLater = (ms: number) => {
    window.clearTimeout(foldTimer.current);
    foldTimer.current = window.setTimeout(() => setState((s) => (s === "open" ? "folded" : s)), ms);
  };
  useEffect(() => {
    if (localStorage.getItem(key)) return;
    const timer = window.setTimeout(() => {
      setState("open");
      foldLater(7000);
    }, 1200);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(foldTimer.current);
    };
  }, [key]);
  useEffect(() => {
    if (state === "folded" && docked === null) {
      const slot = document.getElementById("status-tip-slot")?.getBoundingClientRect();
      if (slot) setDocked(slot.left);
    }
  }, [state, docked]);
  const dismiss = () => {
    localStorage.setItem(key, "seen");
    setState("hidden");
  };
  const open = () => {
    window.clearTimeout(foldTimer.current);
    setState("open");
  };
  return (
    <AnimatePresence>
      {state !== "hidden" && (
        <motion.div
          layout
          className="tip"
          data-folded={state === "folded" || undefined}
          data-docked={docked !== null || undefined}
          role="note"
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 6, transition: { duration: 0.15 } }}
          transition={spring.smooth}
          style={{ borderRadius: 12, ...(docked !== null ? ({ "--dock-left": `${docked}px` } as React.CSSProperties) : {}) }}
          onPointerEnter={open}
          onPointerLeave={() => foldLater(1200)}
          onFocus={open}
        >
          {state === "folded" ? (
            <motion.button layout="position" className="tip-fold" onClick={open} aria-label="Show the tip">
              <Lightbulb size={13} />
              Tip
            </motion.button>
          ) : (
            <>
              <motion.span layout="position" className="tip-bulb">
                <Lightbulb size={14} />
              </motion.span>
              <motion.span layout="position" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
                {children}
              </motion.span>
              <button className="tip-close" aria-label="Got it" title="Got it — don't show again" onClick={dismiss}>
                <X size={13} />
              </button>
            </>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
