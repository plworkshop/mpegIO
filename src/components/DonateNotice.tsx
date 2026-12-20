// A quiet "support the project" card. It appears only right after exports finish (when the
// app has just been useful), first after a few of them, then at most once a month. Never
// while anything is still running, and "Don't show again" turns it off for good.

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Heart } from "lucide-react";

import { spring } from "../lib/motion";
import { openLink, subscribeToJobs } from "../lib/platform";
import "./DonateNotice.css";

const KEY = "mpegio.donate";
const DAY = 24 * 60 * 60 * 1000;
const FIRST_AFTER = 3; // finished exports before the first ask
const PAUSE_LATER = 30 * DAY; // after "Not now", or when it's shown and ignored
const PAUSE_SUPPORTED = 180 * DAY; // after opening Ko-fi
const SHOW_DELAY = 1500; // let the "done" state land first
const AUTO_HIDE = 25_000; // it never waits around for an answer

type Stored = { exports: number; nextAt: number; off: boolean };

function load(): Stored {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Stored>;
    return { exports: s.exports ?? 0, nextAt: s.nextAt ?? 0, off: s.off ?? false };
  } catch {
    return { exports: 0, nextAt: 0, off: false };
  }
}

function save(patch: Partial<Stored>) {
  localStorage.setItem(KEY, JSON.stringify({ ...load(), ...patch }));
}

export function DonateNotice() {
  const [open, setOpen] = useState(false);
  const hovered = useRef(false);

  useEffect(() => {
    const running = new Set<number>();
    let finishedNow = false;
    let timer = 0;
    const unlisten = subscribeToJobs((e) => {
      if (e.type === "started") {
        running.add(e.id);
        window.clearTimeout(timer);
        return;
      }
      if (e.type === "progress") return;
      running.delete(e.id);
      if (e.type === "finished") {
        finishedNow = true;
        save({ exports: load().exports + 1 });
      }
      if (running.size || !finishedNow) return;
      finishedNow = false;
      const s = load();
      if (s.off || s.exports < FIRST_AFTER || Date.now() < s.nextAt) return;
      timer = window.setTimeout(() => {
        if (running.size || document.documentElement.classList.contains("theater-on")) return;
        save({ nextAt: Date.now() + PAUSE_LATER });
        setOpen(true);
      }, SHOW_DELAY);
    });
    return () => {
      unlisten();
      window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => !hovered.current && setOpen(false), AUTO_HIDE);
    return () => window.clearInterval(timer);
  }, [open]);

  const support = () => {
    save({ nextAt: Date.now() + PAUSE_SUPPORTED });
    void openLink("donate");
    setOpen(false);
  };
  const never = () => {
    save({ off: true });
    setOpen(false);
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.aside
          className="donate-notice"
          role="status"
          aria-label="Support mpegIO"
          onPointerEnter={() => (hovered.current = true)}
          onPointerLeave={() => (hovered.current = false)}
          onFocus={() => (hovered.current = true)}
          onBlur={() => (hovered.current = false)}
          initial={{ opacity: 0, y: 16, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 10, transition: { duration: 0.16 } }}
          transition={spring.smooth}
        >
          <span className="donate-mark" aria-hidden>
            <Heart size={15} strokeWidth={2.2} />
          </span>
          <div className="donate-copy">
            <strong>mpegIO is free and made by one person</strong>
            <p>If it saved you some time, a tip on Ko-fi helps keep it free and growing.</p>
          </div>
          <footer className="donate-actions">
            <button className="link quiet donate-never" onClick={never}>
              Don't show again
            </button>
            <span className="donate-spacer" />
            <button className="ghost-button donate-later" onClick={() => setOpen(false)}>
              Not now
            </button>
            <button className="donate-support" onClick={support}>
              Support on Ko-fi
            </button>
          </footer>
        </motion.aside>
      )}
    </AnimatePresence>
  );
}
