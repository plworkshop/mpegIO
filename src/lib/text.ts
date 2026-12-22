// Text and captions in the video editor. A text block is drawn on a canvas — the same
// drawing for the preview (as an image over the picture) and for the export (a PNG FFmpeg
// lays over the video), so what you see is exactly what you get.

import { num, obj } from "./sanitize";

export type TextLook = "shadow" | "box" | "outline" | "plain";
export type TextAlign = "left" | "center" | "right";
/** How a text block comes in and goes out (the export uses the same curves: `Motion` in Rust). */
export type TextMotion = "fade" | "rise" | "drop" | "pop" | "none";
export type TextFontId = (typeof TEXT_FONTS)[number]["id"];

/** Fonts for text, A–Z: the app's own, plus common Windows fonts (missing ones are hidden). */
export const TEXT_FONTS = [
  { id: "arial-black", label: "Arial Black", stack: '"Arial Black", Arial, sans-serif' },
  { id: "bahnschrift", label: "Bahnschrift", stack: 'Bahnschrift, "Segoe UI", sans-serif' },
  { id: "calibri", label: "Calibri", stack: 'Calibri, "Segoe UI", sans-serif' },
  { id: "cambria", label: "Cambria", stack: 'Cambria, Georgia, serif' },
  { id: "candara", label: "Candara", stack: 'Candara, "Segoe UI", sans-serif' },
  { id: "comic", label: "Comic Sans", stack: '"Comic Sans MS", "Comic Neue", cursive' },
  { id: "consolas", label: "Consolas", stack: 'Consolas, "Courier New", monospace' },
  { id: "constantia", label: "Constantia", stack: 'Constantia, Georgia, serif' },
  { id: "corbel", label: "Corbel", stack: 'Corbel, "Segoe UI", sans-serif' },
  { id: "courier", label: "Courier", stack: '"Courier New", Courier, monospace' },
  { id: "franklin", label: "Franklin Gothic", stack: '"Franklin Gothic Medium", "Arial Narrow", sans-serif' },
  { id: "gabriola", label: "Gabriola", stack: 'Gabriola, Georgia, serif' },
  { id: "geist", label: "Geist", stack: '"Geist Variable", "Segoe UI", system-ui, sans-serif' },
  { id: "mono", label: "Geist Mono", stack: '"Geist Mono Variable", Consolas, monospace' },
  { id: "georgia", label: "Georgia", stack: 'Georgia, "Times New Roman", serif' },
  { id: "impact", label: "Impact", stack: 'Impact, "Arial Black", sans-serif' },
  { id: "ink-free", label: "Ink Free", stack: '"Ink Free", "Segoe Print", cursive' },
  { id: "palatino", label: "Palatino", stack: '"Palatino Linotype", Palatino, "Book Antiqua", serif' },
  { id: "segoe-print", label: "Segoe Print", stack: '"Segoe Print", "Ink Free", cursive' },
  { id: "script", label: "Segoe Script", stack: '"Segoe Script", "Brush Script MT", cursive' },
  { id: "segoe", label: "Segoe UI", stack: '"Segoe UI", system-ui, sans-serif' },
  { id: "times", label: "Times", stack: '"Times New Roman", Times, serif' },
  { id: "trebuchet", label: "Trebuchet", stack: '"Trebuchet MS", "Segoe UI", sans-serif' },
  { id: "verdana", label: "Verdana", stack: 'Verdana, Tahoma, sans-serif' },
] as const;

export const TEXT_MOTIONS: { id: TextMotion; label: string }[] = [
  { id: "fade", label: "Fade" },
  { id: "rise", label: "Rise" },
  { id: "drop", label: "Drop" },
  { id: "pop", label: "Pop" },
  { id: "none", label: "None" },
];

export interface TextStyle {
  content: string;
  /** Font size as a fraction of the frame height. */
  size: number;
  weight: 400 | 600 | 800;
  color: string;
  look: TextLook;
  align: TextAlign;
  font: TextFontId;
  motion: TextMotion;
  /** Slanted (the font's italic, or a slanted version of it). */
  italic: boolean;
  /** Colour of the box, outline or shadow; null = the classic default (dark, automatic). */
  accent: string | null;
}

export const TEXT_DEFAULT: TextStyle = { content: "Your text", size: 0.075, weight: 800, color: "#FFFFFF", look: "shadow", align: "center", font: "geist", motion: "fade", italic: false, accent: null };
export const CAPTION_DEFAULT: TextStyle = { content: "", size: 0.045, weight: 600, color: "#FFFFFF", look: "box", align: "center", font: "geist", motion: "fade", italic: false, accent: null };
export const TEXT_COLORS = ["#FFFFFF", "#111111", "#FF5A1F", "#FFD43B", "#4CC9F0"];
/** Box / outline / shadow colours offered first (any colour via the picker). */
export const ACCENT_COLORS = ["#000000", "#FFFFFF", "#FF5A1F", "#FFD43B", "#4CC9F0"];
export const TEXT_SIZE = { min: 0.025, max: 0.18 };
export const TEXT_LENGTH = 300;

const fontStack = (id: TextFontId) => (TEXT_FONTS.find((f) => f.id === id) ?? TEXT_FONTS.find((f) => f.id === "geist")!).stack;

/** Whether a font is really there (system fonts can't be asked; compare widths with the fallback). */
export function fontAvailable(id: TextFontId): boolean {
  const f = TEXT_FONTS.find((x) => x.id === id);
  if (!f) return false;
  if (id === "geist" || id === "mono") return true;
  const first = f.stack.split(",")[0];
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return true;
  const sample = "mmmmmmmmmmlli WQ@#0123";
  return ["monospace", "serif", "sans-serif"].some((fallback) => {
    ctx.font = `40px ${fallback}`;
    const base = ctx.measureText(sample).width;
    ctx.font = `40px ${first}, ${fallback}`;
    return Math.abs(ctx.measureText(sample).width - base) > 0.5;
  });
}

/** The reference frame text is drawn for: 1920 px on the long side, the frame's shape. */
function referenceFrame(aspect: number) {
  return aspect >= 1 ? { w: 1920, h: Math.round(1920 / aspect) } : { w: Math.round(1920 * aspect), h: 1920 };
}

function wrap(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (!words.length) {
      lines.push("");
      continue;
    }
    let line = words[0];
    for (const word of words.slice(1)) {
      const next = `${line} ${word}`;
      if (ctx.measureText(next).width <= maxWidth) line = next;
      else {
        lines.push(line);
        line = word;
      }
    }
    lines.push(line);
  }
  // Trailing empty lines add nothing visible.
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export interface TextInk {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Draws `style` for a box `boxWidth` wide (a fraction of the frame width) in a frame of
 * shape `aspect` (width / height). The canvas is exactly the box: its width maps to
 * `boxWidth` of the frame, its height follows from the wrapped lines. `ink` is the part of the
 * box the lines take up, without its padding, as fractions of the box.
 */
export function drawText(style: TextStyle, boxWidth: number, aspect: number): { canvas: HTMLCanvasElement; ink: TextInk } {
  const frame = referenceFrame(aspect);
  const fontPx = Math.max(8, style.size * frame.h);
  const width = Math.max(16, Math.round(boxWidth * frame.w));
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  const font = `${style.italic ? "italic " : ""}${style.weight} ${fontPx}px ${fontStack(style.font)}`;
  ctx.font = font;
  const boxed = style.look === "box";
  const padX = boxed ? fontPx * 0.45 : fontPx * 0.2;
  const padY = boxed ? fontPx * 0.22 : fontPx * 0.2;
  const lines = wrap(ctx, style.content || " ", width - padX * 2);
  const lineH = fontPx * (boxed ? 1.42 : 1.2);
  const height = Math.max(8, Math.round(lines.length * lineH + padY * 2));
  canvas.width = width;
  canvas.height = height;

  ctx.font = font;
  ctx.textBaseline = "middle";
  ctx.textAlign = style.align;
  const x = style.align === "left" ? padX : style.align === "right" ? width - padX : width / 2;
  lines.forEach((line, i) => {
    const y = padY + lineH * (i + 0.5);
    if (!line) return;
    if (boxed) {
      const w = ctx.measureText(line).width + padX * 2;
      const left = style.align === "left" ? 0 : style.align === "right" ? width - w : (width - w) / 2;
      ctx.save();
      // A chosen colour fills the box solidly; the default stays the soft dark box.
      ctx.fillStyle = style.accent ?? "rgba(0, 0, 0, 0.72)";
      ctx.beginPath();
      ctx.roundRect(left, y - lineH / 2 + 1, w, lineH - 2, fontPx * 0.22);
      ctx.fill();
      ctx.restore();
    }
    if (style.look === "shadow") {
      ctx.shadowColor = style.accent ? withAlpha(style.accent, 0.7) : "rgba(0, 0, 0, 0.55)";
      ctx.shadowBlur = fontPx * 0.14;
      ctx.shadowOffsetY = fontPx * 0.04;
    }
    if (style.look === "outline") {
      ctx.lineJoin = "round";
      ctx.lineWidth = fontPx * 0.14;
      ctx.strokeStyle = style.accent ?? (style.color.toUpperCase() === "#111111" ? "#FFFFFF" : "#000000");
      ctx.strokeText(line, x, y);
    }
    ctx.fillStyle = style.color;
    ctx.fillText(line, x, y);
    ctx.shadowColor = "transparent";
  });
  const widest = Math.min(1, (Math.max(...lines.map((line) => ctx.measureText(line).width)) + (boxed ? padX * 2 : 0)) / width);
  const left = style.align === "left" ? 0 : style.align === "right" ? 1 - widest : (1 - widest) / 2;
  return { canvas, ink: { left, right: left + widest, top: padY / height, bottom: 1 - padY / height } };
}

function withAlpha(hex: string, alpha: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/** PNG bytes of a drawn text block, for the export. */
export function textPng(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? blob.arrayBuffer().then((b) => resolve(new Uint8Array(b)), reject) : reject(new Error("Couldn't draw the text"))), "image/png"),
  );
}

/** Length of the way in (and out), seconds, for a clip `len` long; 0 = no animation. */
function motionDuration(motion: TextMotion, len: number): number {
  const d = motion === "none" ? 0 : motion === "fade" ? Math.min(len / 4, 0.25) : Math.min(len / 3, 0.5);
  return d >= 0.04 ? d : 0;
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/**
 * How a text clip looks at `into` seconds of its `len`: opacity, vertical offset (a fraction
 * of the frame height, + is down) and scale (around its centre). The same curves as the export.
 */
export function textMotion(motion: TextMotion, into: number, len: number): { opacity: number; dy: number; scale: number } {
  const d = motionDuration(motion, len);
  if (d === 0) return { opacity: 1, dy: 0, scale: 1 };
  const kIn = clamp01(into / d);
  const kOut = clamp01((into - (len - d)) / d);
  const opacity = Math.min(kIn, 1 - kOut);
  const travel = 0.06;
  if (motion === "rise") return { opacity, dy: travel * (1 - kIn) ** 3 - travel * kOut ** 3, scale: 1 };
  if (motion === "drop") return { opacity, dy: -travel * (1 - kIn) ** 3 + travel * kOut ** 3, scale: 1 };
  if (motion === "pop") {
    const back = 1 + 2.70158 * (kIn - 1) ** 3 + 1.70158 * (kIn - 1) ** 2;
    return { opacity, dy: 0, scale: (0.6 + 0.4 * back) * (1 - 0.2 * kOut ** 2) };
  }
  return { opacity, dy: 0, scale: 1 };
}

/** A text style read from a project (it can come from anywhere). */
export function sanitizeText(raw: unknown): TextStyle {
  const t = obj(raw);
  const looks: TextLook[] = ["shadow", "box", "outline", "plain"];
  const aligns: TextAlign[] = ["left", "center", "right"];
  const motions: TextMotion[] = ["fade", "rise", "drop", "pop", "none"];
  return {
    content: typeof t.content === "string" ? t.content.slice(0, TEXT_LENGTH) : "",
    size: num(t.size, TEXT_SIZE.min, TEXT_SIZE.max, TEXT_DEFAULT.size),
    weight: ([400, 600, 800] as const).find((w) => w === t.weight) ?? 800,
    color: typeof t.color === "string" && /^#[0-9a-fA-F]{6}$/.test(t.color) ? t.color : "#FFFFFF",
    look: looks.find((l) => l === t.look) ?? "shadow",
    align: aligns.find((a) => a === t.align) ?? "center",
    font: TEXT_FONTS.find((f) => f.id === t.font)?.id ?? "geist",
    motion: motions.find((m) => m === t.motion) ?? "fade",
    italic: t.italic === true,
    accent: typeof t.accent === "string" && /^#[0-9a-fA-F]{6}$/.test(t.accent) ? t.accent.toUpperCase() : null,
  };
}

