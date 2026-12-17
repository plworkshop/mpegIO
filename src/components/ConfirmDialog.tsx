// A small in-app question (instead of the browser's confirm()), e.g. "Save changes?".

import { useEffect } from "react";
import { AnimatePresence, motion } from "motion/react";

import { spring } from "../lib/motion";
import "./ConfirmDialog.css";

export interface Confirm {
  title: string;
  body?: string;
  actions: { label: string; primary?: boolean; danger?: boolean; run: () => void | Promise<void> }[];
}

export function ConfirmDialog({ confirm, onDone }: { confirm: Confirm | null; onDone: () => void }) {
  useEffect(() => {
    if (!confirm) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onDone();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [confirm, onDone]);

  return (
    <AnimatePresence>
      {confirm && (
        <motion.div className="confirm-backdrop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={onDone}>
          <motion.div
            className="confirm-card"
            role="alertdialog"
            aria-modal="true"
            aria-label={confirm.title}
            initial={{ opacity: 0, y: 12, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.98 }}
            transition={spring.snappy}
            onClick={(e) => e.stopPropagation()}
          >
            <h2>{confirm.title}</h2>
            {confirm.body && <p>{confirm.body}</p>}
            <div className="confirm-actions">
              {confirm.actions.map((a, i) => (
                <button
                  key={a.label}
                  className={a.primary ? "primary-button" : a.danger ? "chip danger" : "chip"}
                  autoFocus={i === 0}
                  onClick={async () => {
                    onDone();
                    await a.run();
                  }}
                >
                  {a.label}
                </button>
              ))}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
