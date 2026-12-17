// A butterfly resting in the air in the bottom corner of the start screens, drawn as a
// dot-matrix / ASCII field in the app's orange over a faint haze: quiet company with a retro
// screen feel, never a focal point.
//
// It is a small 3D model seen from above and a little to the side: two wings per side, hinged
// along the body, beat with a fast downstroke and a slower upstroke; the hind wings trail the
// fore wings, the trailing edges bend with the stroke, and the body lifts on each downstroke.
// Now and then it glides with the wings held almost still. Points on the wings are projected
// with perspective and splatted into a coarse grid; a wing facing the viewer is lit, one seen
// edge-on is dim. Every cell glows toward its brightness (phosphor), bright cells become
// characters, the rest dots. Scanlines, a light flicker and a rare row shift give the
// old-screen look. ~60 fps, paused when hidden; still under reduced motion.

import { useEffect, useRef } from "react";

import "./AsciiButterfly.css";

const CELL_W = 5;
const CELL_H = 6;
const CHARS = "xX8S#@";
const HAZE_CHARS = ".:+x";
/** Wing beats per second. */
const BEAT_HZ = 0.55;
/** Pace of everything else (hover, shimmer, haze, glides). */
const PACE = 0.55;
/** The view: turned a little to the side (yaw) and looking down at the back (pitch). */
const YAW = 0.42;
const PITCH = -0.62;
/** Perspective strength (smaller: stronger). */
const FOCAL = 3.2;

interface Ellipse {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  rot: number;
}

// One side's wings in the wing plane (u along the span, v along the body, head at −v).
const FOREWING: Ellipse = { cx: 0.5, cy: -0.28, rx: 0.52, ry: 0.36, rot: -0.55 };
const HINDWING: Ellipse = { cx: 0.34, cy: 0.34, rx: 0.34, ry: 0.36, rot: 0.45 };

/** 0 at the centre, 1 on the outline, > 1 outside. */
function ellipseValue(x: number, y: number, e: Ellipse) {
  const dx = x - e.cx;
  const dy = y - e.cy;
  const c = Math.cos(e.rot);
  const s = Math.sin(e.rot);
  const u = (dx * c + dy * s) / e.rx;
  const v = (-dx * s + dy * c) / e.ry;
  return Math.sqrt(u * u + v * v);
}

/** A stable pseudo-random number per cell. */
function hash(i: number, j: number) {
  const h = Math.sin(i * 127.1 + j * 311.7) * 43758.5453;
  return h - Math.floor(h);
}

/** Smooth value noise, 0–1. */
function noise(x: number, y: number) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const fx = x - xi;
  const fy = y - yi;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = hash(xi, yi);
  const b = hash(xi + 1, yi);
  const c = hash(xi, yi + 1);
  const d = hash(xi + 1, yi + 1);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

/** Pattern brightness at wing point (u, v), 0–1 (0: off the wing), and whether it is a hind wing. */
function wingPattern(u: number, v: number, t: number): { b: number; hind: boolean } {
  const fore = ellipseValue(u, v, FOREWING);
  const hindV = ellipseValue(u, v, HINDWING);
  const best = Math.min(fore, hindV);
  if (best > 1) return { b: 0, hind: false };
  // Glowing rim, darker inside, veins fanning out from the body, a band, a slow shimmer.
  const rim = Math.max(0, (best - 0.62) / 0.38) ** 1.6;
  const angle = Math.atan2(v, u);
  const vein = Math.max(0, Math.sin(angle * 9 + Math.hypot(u, v) * 2.2)) ** 6;
  const band = Math.exp(-(((Math.hypot(u - 0.28, v - 0.02) - 0.22) / 0.09) ** 2)) * 0.45;
  const shimmer = 0.1 * Math.sin(t * 1.7 + u * 9 + v * 7);
  return { b: Math.min(1, 0.16 + 0.72 * rim + 0.35 * vein + band + shimmer), hind: hindV < fore };
}

/**
 * Wing angle above the body's plane (radians) at time s: a quick downstroke, a slower lift,
 * the wings nearly meeting overhead at the top. `amp` scales the stroke (gliding: small).
 */
function strokeAngle(s: number, amp: number) {
  const p = (((s * BEAT_HZ) % 1) + 1) % 1;
  // Downstroke over the first 40% of the cycle, upstroke over the rest; w: 1 top, 0 bottom.
  const w = p < 0.4 ? 0.5 + 0.5 * Math.cos((p / 0.4) * Math.PI) : 0.5 - 0.5 * Math.cos(((p - 0.4) / 0.6) * Math.PI);
  const top = 1.25;
  const bottom = -0.32;
  const mid = 0.25;
  return mid + (bottom + (top - bottom) * w - mid) * amp;
}

export function AsciiButterfly({ visible }: { visible: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || !visible) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cols = Math.floor(width / CELL_W);
    const rows = Math.floor(height / CELL_H);
    const cells = cols * rows;
    // This frame's brightness per cell, and what is shown (eases toward it: phosphor).
    const target = new Float32Array(cells);
    const wingCell = new Uint8Array(cells);
    const glow = new Float32Array(cells);
    const seeds = Float32Array.from({ length: cells }, (_, n) => hash(n % cols, Math.floor(n / cols)));
    const scale = Math.min(width * 0.36, height * 0.46);
    // A dense enough grid of points on the wing for the projected size.
    const step = (0.55 * CELL_W) / scale;
    const cyaw = Math.cos(YAW);
    const syaw = Math.sin(YAW);
    const cpitch = Math.cos(PITCH);
    const spitch = Math.sin(PITCH);
    const start = performance.now();
    let frame = 0;
    let last = 0;
    let glitchRow = -1;
    let glitchUntil = 0;

    const draw = (now: number) => {
      frame = requestAnimationFrame(draw);
      if (document.hidden || now - last < 15) return;
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 1 / 60;
      last = now;
      const clock = reduceMotion ? 0.35 : (now - start) / 1000;
      const t = clock * PACE;
      const light = document.documentElement.dataset.theme === "light";

      // Now and then a glide: the stroke shrinks to a slow, small flutter for a while.
      const glide = reduceMotion ? 1 : Math.max(0, Math.min(1, (Math.sin(t * 0.37 - 1) - 0.72) * 5));
      const amp = 1 - 0.85 * glide;
      const fore = strokeAngle(clock, amp);
      // The hind wings trail a little; the stroke's speed bends the trailing edges.
      const hind = strokeAngle(clock - 0.07, amp);
      const speed = (strokeAngle(clock + 0.02, amp) - strokeAngle(clock - 0.02, amp)) / 0.04;
      // The body rises on each downstroke and hovers gently.
      const lift = reduceMotion ? 0 : -speed * 0.018 + Math.sin(t * 0.9) * 0.025;
      const bodyPitch = reduceMotion ? 0 : Math.sin(t * 0.6) * 0.06;
      const cbody = Math.cos(bodyPitch);
      const sbody = Math.sin(bodyPitch);
      const cx = width * 0.5;
      const cy = height * 0.52;

      // World (body along y, head at −y; wings spread along ±x; z up from the back) → canvas.
      const project = (x: number, y: number, z: number) => {
        const y0 = y * cbody - z * sbody;
        const z0 = y * sbody + z * cbody + lift;
        // Turn to the side, then look down at the back.
        const x1 = x * cyaw + z0 * syaw;
        const z1 = -x * syaw + z0 * cyaw;
        const y2 = y0 * cpitch - z1 * spitch;
        const z2 = y0 * spitch + z1 * cpitch;
        const p = FOCAL / (FOCAL - z2);
        return { px: cx + x1 * scale * p, py: cy + y2 * scale * p };
      };
      const splat = (px: number, py: number, b: number) => {
        const i = Math.floor(px / CELL_W);
        const j = Math.floor(py / CELL_H);
        if (i < 0 || j < 0 || i >= cols || j >= rows) return;
        const n = j * cols + i;
        if (b > target[n]) target[n] = b;
        wingCell[n] = 1;
      };

      // Haze first: slow drifting clouds of faint dots, a touch brighter around the butterfly.
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const n = j * cols + i;
          const dx = (i + 0.5) * CELL_W - cx;
          const dy = (j + 0.5) * CELL_H - cy;
          const near = Math.exp(-(dx * dx + dy * dy) / (scale * scale * 2.2));
          target[n] = Math.max(0, noise(i * 0.09 + t * 0.12, j * 0.11 - t * 0.05) - 0.45) * 0.32 + near * 0.06;
          wingCell[n] = 0;
        }
      }

      // Wings: points on each side, lifted by their stroke angle and lit by how they face us.
      for (const side of [1, -1]) {
        for (let v = -0.66; v <= 0.72; v += step) {
          for (let u = 0.03; u <= 1.06; u += step) {
            const { b, hind: isHind } = wingPattern(u, v, t);
            if (b <= 0) continue;
            const a = isHind ? hind : fore;
            const ca = Math.cos(a);
            const sa = Math.sin(a);
            // The trailing edge (toward the tail) lags the stroke a little.
            const bend = -0.12 * u * Math.max(0, v + 0.1) * Math.max(-1, Math.min(1, speed * 0.4));
            const p = project(side * u * ca, v, u * sa + bend);
            // How much this wing faces the viewer (its normal after the same view turn).
            const nz = side * sa * syaw * cpitch + ca * cyaw * cpitch;
            const lit = 0.6 + 0.5 * Math.min(1, Math.abs(nz));
            splat(p.px, p.py, b * lit);
          }
        }
      }
      // Body and antennae.
      for (let v = -0.36; v <= 0.5; v += step * 0.8) {
        for (const x of [-0.03, 0, 0.03]) {
          const p = project(x, v, 0.03);
          splat(p.px, p.py, 0.78);
        }
      }
      for (const side of [1, -1]) {
        for (let k = 0; k <= 1; k += step * 1.5) {
          const curl = 0.06 * k * k * Math.sin(t * 1.4);
          const p = project(side * (0.18 * k + curl), -0.36 - 0.4 * k, 0.05 + 0.22 * k);
          splat(p.px, p.py, 0.55 + 0.3 * k);
        }
      }

      // Phosphor: rises fast, fades a little slower.
      const rise = 1 - Math.exp(-dt * 22);
      const fall = 1 - Math.exp(-dt * 11);
      if (!reduceMotion && now > glitchUntil && Math.random() < dt * 0.2) {
        glitchRow = Math.floor(Math.random() * rows);
        glitchUntil = now + 90;
      }
      const flicker = reduceMotion ? 1 : 0.94 + 0.06 * Math.sin(clock * 37) * Math.sin(clock * 11);

      ctx.clearRect(0, 0, width, height);
      ctx.font = `500 ${CELL_H + 2}px "Geist Mono Variable", ui-monospace, monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let j = 0; j < rows; j++) {
        // Scanlines: every other row a little dimmer.
        const scan = j % 2 ? 0.72 : 1;
        const shift = j === glitchRow && now < glitchUntil ? 3 : 0;
        for (let i = 0; i < cols; i++) {
          const n = j * cols + i;
          const goal = target[n];
          const g = glow[n] + (goal - glow[n]) * (goal > glow[n] ? rise : fall);
          glow[n] = g;
          if (g < 0.045) continue;
          const k = Math.min(1, g);
          const isWing = wingCell[n] === 1 || g > 0.2;
          const green = Math.round(light ? 60 + 50 * k : 80 + 120 * k * k);
          const blue = Math.round(light ? 20 + 30 * k : 26 + 110 * k * k);
          const alpha = 0.75 * (isWing ? 0.25 + 0.75 * k : 0.55 + 0.45 * k) * scan * flicker;
          ctx.fillStyle = `rgba(255, ${green}, ${blue}, ${alpha.toFixed(3)})`;
          const px = (i + 0.5) * CELL_W + shift;
          const py = (j + 0.5) * CELL_H;
          const r = seeds[n];
          if (isWing && g > 0.72 && r > 0.35) {
            ctx.fillText(CHARS[Math.min(CHARS.length - 1, Math.floor((g - 0.72) * 14 + r * 2))] ?? "x", px, py + 0.5);
          } else if (!isWing && g > 0.1 && r > 0.82) {
            // A few characters in the haze, like the clouds in an ASCII sky.
            ctx.fillText(HAZE_CHARS[Math.floor(r * 40) % HAZE_CHARS.length], px, py + 0.5);
          } else {
            ctx.beginPath();
            ctx.arc(px, py, isWing ? 0.55 + 1.15 * k : 0.5 + 0.6 * k, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [visible]);

  return <canvas ref={canvasRef} className="ascii-butterfly" data-visible={visible || undefined} aria-hidden />;
}
