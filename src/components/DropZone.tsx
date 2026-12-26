// Home screen drop target: a stack of cards with corner brackets and a glass edge.
// On hover (and more when files are dragged over the window) glowing file icons and format
// badges drift in, slow down near the card and dissolve into its rim, which glows softly as
// it takes them in. The whole stack tilts gently toward the cursor.

import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useAnimate, useReducedMotion, useSpring } from "motion/react";
import {
  ArrowDownToLine,
  AudioLines,
  Clapperboard,
  FileAudio,
  FileImage,
  FileVideo,
  Folder,
  Image as ImageIcon,
  Music,
  type LucideIcon,
} from "lucide-react";

import { easeOut, spring } from "../lib/motion";
import { shortcut } from "../lib/platform";
import { SpecularEdge } from "./SpecularEdge";
import "./DropZone.css";

const ICONS: LucideIcon[] = [ImageIcon, Clapperboard, AudioLines, Folder, FileVideo, FileAudio, FileImage, Music];
const BADGES = ["MP4", "PNG", "WEBP", "MOV", "FLAC", "HEIC", "GIF", "WAV", "AVIF", "MP3", "JPG", "OPUS"];

type Mode = "idle" | "hover" | "drag";
type Point = { x: number; y: number };

interface Particle {
  id: number;
  icon?: LucideIcon;
  badge?: string;
  from: Point;
  mid: Point;
  /** Where it dissolves, just outside the card's rim (relative to the card center). */
  hit: Point;
  rotate: number;
  duration: number;
}

const MAX_PARTICLES = 12;
/** At most one rim glow per this many ms, however many icons arrive. */
const GLOW_INTERVAL = 450;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/** Spawns particles spread evenly around the card (golden-angle steps, small jitter). */
function createSpawner() {
  let id = 0;
  let angle = Math.random() * Math.PI * 2;
  let lastBadge = "";
  let lastIcon = -1;

  return (card: { w: number; h: number }): Particle => {
    angle += GOLDEN_ANGLE + (Math.random() - 0.5) * 0.35;

    // Start well outside the stack, slightly flattened to the window's shape.
    const radius = Math.max(card.w, card.h) * 0.8 + Math.random() * 130;
    const from = { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius * 0.78 };

    // Where the ray from the center toward `from` crosses the rim, nudged slightly outside.
    const toward = Math.atan2(from.y, from.x);
    const cx = Math.cos(toward);
    const cy = Math.sin(toward);
    const t = Math.min(card.w / 2 / Math.max(Math.abs(cx), 1e-3), card.h / 2 / Math.max(Math.abs(cy), 1e-3));
    const hit = { x: cx * (t + 10), y: cy * (t + 10) };

    // A gentle sideways bend so icons drift in on a curve rather than fly straight.
    const bend = (Math.random() < 0.5 ? -1 : 1) * (30 + Math.random() * 45);
    const mid = {
      x: from.x * 0.55 + hit.x * 0.45 - cy * bend,
      y: from.y * 0.55 + hit.y * 0.45 + cx * bend,
    };

    let badge: string | undefined;
    let icon: LucideIcon | undefined;
    if (Math.random() < 0.4) {
      do badge = BADGES[Math.floor(Math.random() * BADGES.length)];
      while (badge === lastBadge);
      lastBadge = badge;
    } else {
      let i: number;
      do i = Math.floor(Math.random() * ICONS.length);
      while (i === lastIcon);
      lastIcon = i;
      icon = ICONS[i];
    }

    return {
      id: id++,
      icon,
      badge,
      from,
      mid,
      hit,
      rotate: (Math.random() - 0.5) * 40,
      duration: 1.5 + Math.random() * 0.6,
    };
  };
}

const cardVariants = {
  idle: { scale: 1 },
  hover: { scale: 1.025 },
  drag: { scale: 1.06 },
};

const backVariants = (side: -1 | 1) => ({
  idle: { rotate: side * 3, x: side * 6, y: 6, opacity: 0.7 },
  hover: { rotate: side * 7, x: side * 26, y: 10, opacity: 1 },
  drag: { rotate: side * 10, x: side * 40, y: 12, opacity: 1 },
});

const corners = [
  { key: "tl", x: -1, y: -1 },
  { key: "tr", x: 1, y: -1 },
  { key: "bl", x: -1, y: 1 },
  { key: "br", x: 1, y: 1 },
];

export function DropZone({
  dragging,
  canBrowse,
  notice,
  onBrowse,
  onOpenProject,
  shelf,
}: {
  dragging: boolean;
  canBrowse: boolean;
  /** Shown instead of the hint, e.g. after dropping only unsupported files. */
  notice?: string;
  onBrowse: () => void;
  /** Opens a saved project (desktop app). */
  onOpenProject?: () => void;
  /** Shown under the card instead of the plain "Open a project" link. */
  shelf?: React.ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  const reduceMotion = useReducedMotion() ?? false;
  const mode: Mode = dragging ? "drag" : hovered ? "hover" : "idle";

  const stackRef = useRef<HTMLDivElement>(null);
  const [card, setCard] = useState({ w: 380, h: 304 });
  useEffect(() => {
    const el = stackRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setCard({ w: entry.contentRect.width, h: entry.contentRect.height }));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // ---- particles + impacts ----
  const [particles, setParticles] = useState<Particle[]>([]);
  const spawn = useRef(createSpawner());
  const previousMode = useRef<Mode>("idle");
  const [flashScope, animateFlash] = useAnimate<HTMLSpanElement>();

  useEffect(() => {
    if (reduceMotion || mode === "idle") {
      previousMode.current = mode;
      return;
    }
    const add = (count: number) =>
      setParticles((list) =>
        [...list, ...Array.from({ length: count }, () => spawn.current(card))].slice(-MAX_PARTICLES),
      );
    if (previousMode.current === "idle") add(mode === "drag" ? 3 : 2);
    previousMode.current = mode;
    const timer = window.setInterval(() => add(1), mode === "drag" ? 200 : 420);
    return () => window.clearInterval(timer);
  }, [mode, reduceMotion, card]);

  const lastGlow = useRef(0);
  function absorb(p: Particle) {
    setParticles((list) => list.filter((x) => x.id !== p.id));
    const now = performance.now();
    if (flashScope.current && now - lastGlow.current > GLOW_INTERVAL) {
      lastGlow.current = now;
      animateFlash(flashScope.current, { opacity: [0.32, 0] }, { duration: 0.9, ease: [0.16, 1, 0.3, 1] });
    }
  }

  // ---- tilt toward the cursor ----
  const rotateX = useSpring(0, { stiffness: 140, damping: 18 });
  const rotateY = useSpring(0, { stiffness: 140, damping: 18 });
  const modeRef = useRef(mode);
  modeRef.current = mode;
  useEffect(() => {
    if (reduceMotion) return;
    const onPointer = (e: { clientX: number; clientY: number }) => {
      const el = stackRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const nx = Math.max(-1, Math.min(1, (e.clientX - (r.left + r.width / 2)) / (window.innerWidth / 2)));
      const ny = Math.max(-1, Math.min(1, (e.clientY - (r.top + r.height / 2)) / (window.innerHeight / 2)));
      const amp = modeRef.current === "hover" ? 6 : modeRef.current === "drag" ? 3.5 : 3;
      rotateY.set(nx * amp);
      rotateX.set(-ny * amp);
    };
    const reset = () => {
      rotateX.set(0);
      rotateY.set(0);
    };
    window.addEventListener("pointermove", onPointer);
    window.addEventListener("dragover", onPointer);
    document.documentElement.addEventListener("pointerleave", reset);
    return () => {
      window.removeEventListener("pointermove", onPointer);
      window.removeEventListener("dragover", onPointer);
      document.documentElement.removeEventListener("pointerleave", reset);
    };
  }, [reduceMotion, rotateX, rotateY]);

  return (
    <div className="dropzone-stage">
      <motion.div
        className="dropzone-glow"
        aria-hidden
        animate={{ opacity: mode === "drag" ? 1 : mode === "hover" ? 0.65 : 0.28, scale: mode === "drag" ? 1.15 : 1 }}
        transition={spring.smooth}
      />

      <motion.div
        ref={stackRef}
        className="card-stack"
        initial={false}
        animate={mode}
        style={{ rotateX, rotateY, transformPerspective: 1000 }}
        onHoverStart={() => setHovered(true)}
        onHoverEnd={() => setHovered(false)}
      >
        <motion.div className="back-card" variants={backVariants(-1)} transition={spring.smooth} />
        <motion.div className="back-card" variants={backVariants(1)} transition={spring.smooth} />

        {/* Above the back cards, below the front card: icons drift over the stack into the rim. */}
        <div className="particles" aria-hidden>
          <AnimatePresence>
            {particles.map((p) => (
              <motion.div
                key={p.id}
                className={p.badge ? "particle badge" : "particle"}
                initial={{ x: p.from.x, y: p.from.y, opacity: 0, scale: 0.8, rotate: p.rotate }}
                animate={{
                  x: [p.from.x, p.mid.x, p.hit.x],
                  y: [p.from.y, p.mid.y, p.hit.y],
                  opacity: [0, 0.85, 0.85, 0],
                  scale: [0.8, 1, 0.6],
                  rotate: [p.rotate, p.rotate * 0.4, 0],
                }}
                transition={{
                  // Ease out: icons slow down as they reach the card and melt into it.
                  default: { duration: p.duration, ease: easeOut, times: [0, 0.45, 1] },
                  opacity: { duration: p.duration, times: [0, 0.22, 0.62, 1] },
                }}
                onAnimationComplete={() => absorb(p)}
              >
                {p.icon ? <p.icon size={28} strokeWidth={1.7} /> : p.badge}
              </motion.div>
            ))}
          </AnimatePresence>
        </div>

        <motion.button
          layoutId="source-card"
          className="front-card"
          data-mode={mode}
          variants={cardVariants}
          transition={spring.smooth}
          whileTap={{ scale: 0.97 }}
          onClick={canBrowse ? onBrowse : undefined}
          aria-label={canBrowse ? "Drop files here or click to choose files" : "Drop files here"}
          style={{ borderRadius: 28 }}
        >
          <SpecularEdge tone={mode === "idle" ? "light" : "accent"} />
          <span ref={flashScope} className="rim-flash" aria-hidden />
          <motion.span
            className="drop-icon"
            animate={mode === "drag" ? { y: [0, 5, 0] } : { y: 0 }}
            transition={mode === "drag" ? { duration: 0.9, repeat: Infinity, ease: "easeInOut" } : spring.snappy}
          >
            <ArrowDownToLine size={26} strokeWidth={1.8} />
          </motion.span>
          <motion.span className="drop-title" layout="position">
            {mode === "drag" ? "Release to add" : "Drop files"}
          </motion.span>
          <span className="drop-hint">
            {notice ?? `Image, video or audio${canBrowse ? " — or click to choose" : ""}`}
          </span>
        </motion.button>


        {corners.map((c) => (
          <motion.span
            key={c.key}
            className={`corner ${c.key}`}
            aria-hidden
            variants={{
              idle: { x: 0, y: 0, opacity: 0.5 },
              hover: { x: c.x * 14, y: c.y * 14, opacity: 1 },
              drag: { x: c.x * 24, y: c.y * 24, opacity: 1 },
            }}
            transition={spring.bouncy}
          />
        ))}
      </motion.div>
      {shelf ?? (onOpenProject && (
        <button className="open-project" onClick={onOpenProject} title={shortcut("Open a saved project (Ctrl+O)")}>
          Open a project…
        </button>
      ))}
    </div>
  );
}
