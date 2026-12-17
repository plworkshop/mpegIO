// "A new version is ready" — shown after the daily check finds one. Nothing installs until
// the user clicks; the installer is signature-checked in Rust before it runs.

import { useEffect, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Download, X } from "lucide-react";

import { spring } from "../lib/motion";
import { checkUpdate, installUpdate, isTauri, type UpdateStatus } from "../lib/platform";
import "./UpdateNotice.css";

export function UpdateNotice() {
  const [update, setUpdate] = useState<Extract<UpdateStatus, { status: "available" }> | null>(null);
  const [state, setState] = useState<"idle" | "installing" | "failed">("idle");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isTauri) return;
    // A little after start, so it never slows the first screen.
    const timer = window.setTimeout(() => {
      checkUpdate(false).then(
        (s) => s.status === "available" && setUpdate(s),
        () => {}, // offline or GitHub unreachable: try again another day
      );
    }, 4000);
    return () => window.clearTimeout(timer);
  }, []);

  const install = async () => {
    setState("installing");
    try {
      await installUpdate(); // the app restarts into the new version
    } catch (err) {
      setError(String(err));
      setState("failed");
    }
  };

  return (
    <AnimatePresence>
      {update && (
        <motion.aside
          className="update-notice"
          role="status"
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 8 }}
          transition={spring.smooth}
        >
          <Download size={16} className="update-icon" />
          <div className="update-text">
            <strong>mpegIO {update.version} is ready</strong>
            <span>{state === "failed" ? error : update.notes?.split("\n")[0] || `You have ${update.current}.`}</span>
          </div>
          <button className="primary-button" disabled={state === "installing"} onClick={install}>
            {state === "installing" ? "Installing…" : "Install & restart"}
          </button>
          <button className="icon-tool" aria-label="Later" title="Later" onClick={() => setUpdate(null)} disabled={state === "installing"}>
            <X size={15} />
          </button>
        </motion.aside>
      )}
    </AnimatePresence>
  );
}
