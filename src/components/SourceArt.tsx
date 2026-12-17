// Pictures of the dropped files inside the graph's source card: one file fills the card,
// several fan out as small cards. Audio (and anything not yet loaded) shows the kind icon.

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Play, type LucideIcon } from "lucide-react";

import { spring } from "../lib/motion";
import { fileThumbnail } from "../lib/platform";
import type { FileEntry } from "../lib/types";

const FAN = 3;

/** Loads thumbnails for the first files (one at a time; cheap on the machine). */
export function useThumbnails(files: FileEntry[]): string[] {
  const [urls, setUrls] = useState<string[]>([]);
  // Keyed by file ids: the caller may pass a fresh array on every render.
  const key = files.map((f) => f.id).join(",");
  const latest = useRef(files);
  latest.current = files;
  useEffect(() => {
    let cancelled = false;
    const made: string[] = [];
    setUrls([]);
    (async () => {
      for (const f of latest.current.filter((f) => f.kind !== "audio").slice(0, FAN)) {
        try {
          const t = await fileThumbnail(f.id, 320);
          made.push(t.url);
          if (cancelled) break;
          setUrls((u) => [...u, t.url]);
        } catch {
          // No picture for this one (unreadable, or no video track): the icon stays.
        }
      }
    })();
    return () => {
      cancelled = true;
      made.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [key]);
  return urls;
}

export function SourceArt({ files, icon: Icon, urls }: { files: FileEntry[]; icon: LucideIcon; urls: string[] }) {
  const single = files.length === 1;
  const video = files[0]?.kind === "video";

  if (single && urls[0]) {
    return (
      <>
        <motion.img
          className="source-cover"
          src={urls[0]}
          alt=""
          draggable={false}
          initial={{ opacity: 0, scale: 1.08 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ ...spring.smooth, opacity: { duration: 0.35 } }}
        />
        {video && (
          <span className="source-play" aria-hidden>
            <Play size={11} fill="currentColor" />
          </span>
        )}
      </>
    );
  }

  return (
    <span className="source-art" aria-hidden>
      <AnimatePresence initial={false} mode="popLayout">
        {urls.length ? (
          <motion.span key="fan" className="source-fan" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
            {urls.map((url, i) => {
              const spread = urls.length === 1 ? 0 : (i - (urls.length - 1) / 2) * 2;
              return (
                <motion.img
                  key={url}
                  src={url}
                  alt=""
                  draggable={false}
                  className="fan-card"
                  initial={{ opacity: 0, y: 10, rotate: 0 }}
                  animate={{ opacity: 1, y: 0, rotate: spread * 7, x: spread * 13 }}
                  transition={{ ...spring.bouncy, delay: i * 0.06 }}
                  style={{ zIndex: i === Math.floor(urls.length / 2) ? 2 : 1 }}
                />
              );
            })}
          </motion.span>
        ) : (
          <motion.span
            key="icon"
            className="source-icon"
            initial={{ opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.8 }}
            transition={{ ...spring.bouncy, delay: 0.18 }}
          >
            <Icon size={26} strokeWidth={1.7} />
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  );
}
