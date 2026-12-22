// Video edit model shared by the Video Studio: the recipe (mirrors Rust `VideoRecipe`) and
// pure timeline helpers. Times are seconds in the source; segments are the kept parts.

import catalog from "../../crates/mpegio-core/data/formats.json";
import looksData from "../../crates/mpegio-core/data/looks.json";
import { centeredCrop, findPreset, rotatedSize, sanitizeFraming, type CropRect, type Framing } from "./edit";
import { list, num, obj } from "./sanitize";
import { sanitizeText, type TextStyle } from "./text";

export interface Segment {
  start: number;
  end: number;
  /** Playback speed, 0.25–4 (1 when absent). */
  speed?: number;
}

export const speedOf = (s: Segment) => s.speed ?? 1;
/** Length in the result (source length ÷ speed). */
export const outLen = (s: Segment) => (s.end - s.start) / speedOf(s);

export interface VideoRecipe {
  segments: Segment[];
  rotate: 0 | 90 | 180 | 270;
  flipH: boolean;
  flipV: boolean;
  crop: CropRect | null;
  size: { width: number; height: number } | null;
  /** The whole video on a background of the target size, instead of a crop (presets only). */
  canvas: Canvas | null;
  fadeIn: number;
  fadeOut: number;
  /** 1 = unchanged, 0 = no sound. Up to 2 (+6 dB) in the editor. */
  volume: number;
  /** Even out the final mix to streaming loudness (−14 LUFS). */
  normalize: boolean;
  look: Look;
  audioFx: AudioFx;
  /** Between kept parts: a dip to black or white (never changes the length). */
  transition: Transition;
}

/** Mirrors Rust `Canvas`: what shows around the main video, and how big the video is on it. */
export interface Canvas {
  background: "black" | "blur";
  /** 1 = all of the video just fits the frame, 0.25–4; what reaches past the frame is cut off. */
  scale: number;
  /** Rounded corners: radius as a fraction of the shorter side of the visible video (0–0.5). */
  radius: number;
}

export const CANVAS_SCALE = { min: 0.25, max: 4 };
export const CANVAS_RADIUS = { min: 0, max: 0.5 };
/** Background blur (sigma) as a fraction of the frame's shorter side (matches Rust). */
export const CANVAS_BLUR = 0.04;

/** Scale at which a video of display size `turned` covers the whole frame. */
export function fillScale(turned: { w: number; h: number }, frame: { width: number; height: number }): number {
  const [x, y] = [frame.width / turned.w, frame.height / turned.h];
  return Math.min(CANVAS_SCALE.max, Math.max(x, y) / Math.min(x, y));
}

export interface Transition {
  /** Dips keep the length; crossfade / slide / zoom overlap the parts (shorter result). */
  kind: "none" | "black" | "white" | "crossfade" | "slide" | "zoom";
  /** Whole dip, seconds (half out of one part, half into the next). */
  duration: number;
}

export const NO_TRANSITION: Transition = { kind: "none", duration: 0.5 };

/** Colour look (mirrors Rust `Look`; the preview uses the same math as the export). */
export interface Look {
  brightness: number;
  contrast: number;
  saturation: number;
  sepia: number;
  warmth: number;
  blur: number;
  vignette: number;
  grain: number;
  chroma: number;
  lens: number;
}

export const NEUTRAL_LOOK: Look = { brightness: 1, contrast: 1, saturation: 1, sepia: 0, warmth: 0, blur: 0, vignette: 0, grain: 0, chroma: 0, lens: 0 };

/** One-click looks. */
/** Look presets — shared with the command line (crates/mpegio-core/data/looks.json). */
export const LOOKS: { id: string; label: string; look: Partial<Look> }[] = looksData;

export const lookIsNeutral = (l: Look) => (Object.keys(NEUTRAL_LOOK) as (keyof Look)[]).every((k) => Math.abs(l[k] - NEUTRAL_LOOK[k]) < 1e-3);

const SEPIA = [
  [0.393, 0.769, 0.189],
  [0.349, 0.686, 0.168],
  [0.272, 0.534, 0.131],
];

/** Saturation, then sepia, then warmth — the same matrix Rust gives FFmpeg. */
export function lookMatrix(l: Look): number[][] {
  const s = l.saturation;
  const sat = [
    [0.213 + 0.787 * s, 0.715 - 0.715 * s, 0.072 - 0.072 * s],
    [0.213 - 0.213 * s, 0.715 + 0.285 * s, 0.072 - 0.072 * s],
    [0.213 - 0.213 * s, 0.715 - 0.715 * s, 0.072 + 0.928 * s],
  ];
  const p = l.sepia;
  const sep = SEPIA.map((row, i) => row.map((x, j) => (1 - p) * (i === j ? 1 : 0) + p * x));
  const warm = [1 + 0.12 * l.warmth, 1 + 0.02 * l.warmth, 1 - 0.12 * l.warmth];
  return [0, 1, 2].map((i) => [0, 1, 2].map((j) => warm[i] * [0, 1, 2].reduce((acc, k) => acc + sep[i][k] * sat[k][j], 0)));
}

/** Effects on the main sound (mirrors Rust `AudioFx`). */
export interface AudioFx {
  bass: number;
  mid: number;
  treble: number;
  voice: boolean;
  echo: number;
  denoise: number;
  /** Pitch shift in semitones (−12 – 12); applied on export. */
  pitch: number;
}

export const NEUTRAL_FX: AudioFx = { bass: 0, mid: 0, treble: 0, voice: false, echo: 0, denoise: 0, pitch: 0 };

export const EMPTY_VIDEO_RECIPE: VideoRecipe = {
  segments: [],
  rotate: 0,
  flipH: false,
  flipV: false,
  crop: null,
  size: null,
  canvas: null,
  fadeIn: 0,
  fadeOut: 0,
  volume: 1,
  normalize: false,
  look: NEUTRAL_LOOK,
  audioFx: NEUTRAL_FX,
  transition: NO_TRANSITION,
};

/** Shortest part the timeline allows (matches Rust `MIN_SEGMENT`, with a margin). */
export const MIN_PART = 0.1;

export const videoTargets = catalog.video.targets.filter((t) => t.id !== "mkv");
export const audioTargets = catalog.audio.targets;

/** Kept parts; the whole clip when none were set. */
export function kept(recipe: VideoRecipe, duration: number): Segment[] {
  return recipe.segments.length ? recipe.segments : [{ start: 0, end: duration }];
}

export function outputDuration(recipe: VideoRecipe, duration: number): number {
  const parts = kept(recipe, duration);
  return parts.reduce((sum, s) => sum + outLen(s), 0) - Math.max(0, parts.length - 1) * overlapOf(recipe, parts);
}

/** Transitions that overlap consecutive parts (the result gets shorter). */
export const overlapping = (t: Transition) => t.kind === "crossfade" || t.kind === "slide" || t.kind === "zoom";

/** How long consecutive parts overlap — mirrors Rust `overlap`: the transition, at most half the shortest part. */
export function overlapOf(recipe: VideoRecipe, parts: Segment[]): number {
  if (!overlapping(recipe.transition) || parts.length < 2) return 0;
  const shortest = Math.min(...parts.map(outLen));
  const d = Math.min(recipe.transition.duration, shortest / 2);
  return d >= 0.05 ? d : 0;
}

/** Index of the part that contains `t`, or -1 (in a removed gap). */
export function partAt(parts: Segment[], t: number): number {
  return parts.findIndex((s) => t >= s.start - 1e-3 && t < s.end - 1e-3);
}

/** Splits the part under `t` in two. Unchanged if `t` is in a gap or too close to an edge. */
export function splitAt(parts: Segment[], t: number): Segment[] {
  const i = partAt(parts, t);
  if (i < 0) return parts;
  const s = parts[i];
  if (t - s.start < MIN_PART || s.end - t < MIN_PART) return parts;
  return [...parts.slice(0, i), { ...s, end: t }, { ...s, start: t }, ...parts.slice(i + 1)];
}

/** Source time → time in the output (for fades). Gaps map to the next part's start. */
export function toOutputTime(parts: Segment[], t: number): number {
  let out = 0;
  for (const s of parts) {
    if (t < s.start) return out;
    if (t < s.end) return out + (t - s.start) / speedOf(s);
    out += outLen(s);
  }
  return out;
}

/** Where playback should be at source time `t`: inside a part, the next part, or null (done). */
export function playable(parts: Segment[], t: number): number | null {
  for (const s of parts) {
    if (t < s.end - 0.02) return Math.max(t, s.start);
  }
  return null;
}

/** 0..1 multiplier from fades at output time `o` of total length `total`. */
export function fadeLevel(recipe: VideoRecipe, o: number, total: number): number {
  let level = 1;
  if (recipe.fadeIn > 0) level = Math.min(level, o / recipe.fadeIn);
  if (recipe.fadeOut > 0) level = Math.min(level, (total - o) / recipe.fadeOut);
  return Math.min(1, Math.max(0, level));
}

/**
 * How far the picture has dipped (0–1) at output time `o` for the transition between parts
 * — the same timing as the export: each part fades out over its last half-transition and the
 * next fades in over its first (at most half a part).
 */
export function dipAt(recipe: VideoRecipe, parts: Segment[], o: number): number {
  const t = recipe.transition;
  if (t.kind === "none" || parts.length < 2) return 0;
  if (overlapping(t)) {
    // The preview plays one part at a time: a soft, brief dim where the next one comes in.
    const ov = overlapOf(recipe, parts);
    if (!ov) return 0;
    const { index, into } = partAtOutput(parts, o, ov);
    return index > 0 && into < ov ? 0.3 * Math.sin((Math.PI * into) / ov) : 0;
  }
  let at = 0;
  for (let i = 0; i < parts.length; i++) {
    const len = outLen(parts[i]);
    if (o < at + len || i === parts.length - 1) {
      const into = o - at;
      const half = Math.min(t.duration / 2, len / 2);
      if (half < 0.02) return 0;
      let dip = 0;
      if (i > 0 && into < half) dip = Math.max(dip, 1 - into / half);
      if (i < parts.length - 1 && len - into < half) dip = Math.max(dip, 1 - (len - into) / half);
      return Math.min(1, Math.max(0, dip));
    }
    at += len;
  }
  return 0;
}

/** Applies a framing (original / free / social preset) to a video of display size `size`. */
export function frameVideo(recipe: VideoRecipe, framing: Framing, size: { w: number; h: number }): VideoRecipe {
  const turned = rotatedSize(size, recipe.rotate);
  const found = findPreset(framing);
  if (found) {
    const { width, height } = found.preset;
    return { ...recipe, crop: recipe.canvas ? null : centeredCrop(width / height, turned), size: { width, height } };
  }
  if (framing.kind === "free") return { ...recipe, crop: { x: 0, y: 0, width: 1, height: 1 }, size: null, canvas: null };
  return { ...recipe, crop: null, size: null, canvas: null };
}

/** Recipe for Rust: no parts when the whole clip is kept. */
export function forExport(recipe: VideoRecipe, duration: number): VideoRecipe {
  const parts = recipe.segments;
  const whole = parts.length === 1 && parts[0].start <= 0.001 && parts[0].end >= duration - 0.001 && speedOf(parts[0]) === 1;
  return { ...recipe, segments: whole ? [] : parts };
}

// ---------- output timeline and extra tracks ----------

/** Picture-in-picture window, normalized to the output frame (height follows the clip). */
export interface ClipRect {
  x: number;
  y: number;
  width: number;
  /** Rounded corners: radius as a fraction of the window's width (0–0.5). */
  radius?: number;
}

/** Index of the part playing at output time `o`, and how far into it. */
export function partAtOutput(parts: Segment[], o: number, overlap = 0): { index: number; into: number } {
  let acc = 0;
  for (let i = 0; i < parts.length; i++) {
    const len = outLen(parts[i]);
    // Where parts overlap, the later one is in front.
    if (o < acc + len - overlap || i === parts.length - 1) return { index: i, into: Math.min(Math.max(0, o - acc), len) };
    acc += len - overlap;
  }
  return { index: 0, into: 0 };
}

/** Splits the part under output time `o` in two. Unchanged if too close to an edge. */
export function splitAtOutput(parts: Segment[], o: number, overlap = 0): Segment[] {
  if (!parts.length) return parts;
  const { index, into } = partAtOutput(parts, o, overlap);
  const s = parts[index];
  const cut = s.start + into * speedOf(s);
  if (cut - s.start < MIN_PART || s.end - cut < MIN_PART) return parts;
  return [...parts.slice(0, index), { ...s, end: cut }, { ...s, start: cut }, ...parts.slice(index + 1)];
}

/** A clip on an extra track. `at` is on the output timeline; `start`..`end` in its source. */
export interface TrackClip {
  /** Video: a window over the main picture; null / absent fills the frame. */
  rect?: ClipRect | null;
  id: string;
  fileId: number;
  name: string;
  kind: "video" | "audio";
  /** Video tracks are V2, V3 … (V1 is the main clip); audio tracks A1, A2 … */
  lane: number;
  at: number;
  start: number;
  end: number;
  volume: number;
  /** Length of the whole source, the most a clip can be trimmed out to. */
  sourceDuration: number;
  /** Fade in / out at the clip's own start and end, seconds (sound, and the picture on a video track). */
  fadeIn?: number;
  fadeOut?: number;
  /** A text block (on a video track; no file — drawn by the editor, see lib/text). */
  text?: TextStyle | null;
}

/** The editor as saved in a project: files by their index in the project's file list. */
export interface StudioSnapshot {
  kind: "video" | "audio";
  framing: import("./edit").Framing;
  recipe: VideoRecipe;
  clips: (Omit<TrackClip, "fileId" | "name"> & { fileKey: number })[];
  lanes: { kind: "video" | "audio"; lane: number }[];
  target: string;
  quality: string;
}

/** What Rust takes for a clip (by file id). */
export interface ExportClip {
  fileId: number;
  /** "image": a still PNG (rendered text) laid over the picture. */
  kind: "video" | "audio" | "image";
  lane: number;
  at: number;
  start: number;
  end: number;
  volume: number;
  rect?: ClipRect | null;
  fadeIn?: number;
  fadeOut?: number;
  /** Images (text): how it comes in and goes out. */
  motion?: "fade" | "rise" | "drop" | "pop" | "none";
}

export const clipLength = (c: TrackClip) => c.end - c.start;

/** How loud / visible a clip is `into` seconds after it starts, from its own fades (0–1). */
export function clipFade(c: TrackClip, into: number): number {
  const len = clipLength(c);
  const fi = Math.min(c.fadeIn ?? 0, len / 2);
  const fo = Math.min(c.fadeOut ?? 0, len / 2);
  let v = 1;
  if (fi >= 0.01) v = Math.min(v, into / fi);
  if (fo >= 0.01) v = Math.min(v, (len - into) / fo);
  return Math.max(0, Math.min(1, v));
}
export const clipEnd = (c: TrackClip) => c.at + clipLength(c);

export function toExportClips(clips: TrackClip[], total: number): ExportClip[] {
  return clips
    .filter((c) => !c.text && c.at < total - MIN_PART)
    .map(({ fileId, kind, lane, at, start, end, volume, rect, fadeIn, fadeOut }) => ({
      fileId,
      kind,
      lane,
      at,
      start,
      end,
      volume,
      rect: kind === "video" ? (rect ?? null) : null,
      fadeIn: fadeIn ?? 0,
      fadeOut: fadeOut ?? 0,
    }));
}

/** Output-time position and length of each main part (parts play back to back). */
export function layout(parts: Segment[], overlap = 0): { at: number; len: number }[] {
  let at = 0;
  return parts.map((s) => {
    const item = { at, len: outLen(s) };
    at += item.len - overlap;
    return item;
  });
}

/** Output time → source time of the main clip. */
export function fromOutputTime(parts: Segment[], o: number, overlap = 0): number {
  let acc = 0;
  for (const s of parts) {
    const len = outLen(s);
    if (o < acc + len - overlap) return s.start + Math.max(0, o - acc) * speedOf(s);
    acc += len - overlap;
  }
  return parts.length ? parts[parts.length - 1].end : 0;
}

/** Splits a track clip at output time `o`; null if `o` is not inside it (with room on both sides). */
export function splitClip(c: TrackClip, o: number, newId: string): [TrackClip, TrackClip] | null {
  const cut = c.start + (o - c.at);
  if (o - c.at < MIN_PART || clipEnd(c) - o < MIN_PART) return null;
  return [
    { ...c, end: cut },
    { ...c, id: newId, at: o, start: cut },
  ];
}

export function clock(t: number, precise = false): string {
  const total = Math.max(0, t);
  const m = Math.floor(total / 60);
  const s = Math.floor(total % 60);
  const base = `${m}:${String(s).padStart(2, "0")}`;
  return precise ? `${base}.${String(Math.floor((total % 1) * 10))}` : base;
}

// ---------- reading a project from disk ----------


/**
 * A project file can come from anywhere: its editor state is rebuilt field by field, every
 * number clamped to its range and every list capped, so a broken or hostile file can't
 * break the editor. (Rust validates the recipe again before any export.)
 */
export function sanitizeSnapshot(raw: unknown, kind: "video" | "audio", projectFiles: number): StudioSnapshot | null {
  const s = obj(raw);
  if (s.kind !== kind) return null;
  const r = obj(s.recipe);
  const segments: Segment[] = list(r.segments, 100)
    .map(obj)
    .map((p) => ({ start: num(p.start, 0, 1e6, 0), end: num(p.end, 0, 1e6, 0), speed: num(p.speed, 0.25, 4, 1) }))
    .filter((p) => p.end - p.start >= MIN_PART / 2);
  const crop = obj(r.crop);
  const cropOk = ["x", "y", "width", "height"].every((k) => typeof crop[k] === "number" && Number.isFinite(crop[k] as number));
  const size = obj(r.size);
  const sized = typeof size.width === "number" && typeof size.height === "number";
  const cv = obj(r.canvas);
  // A background needs a frame size, and replaces the crop.
  const canvas: Canvas | null =
    sized && (cv.background === "black" || cv.background === "blur") ? { background: cv.background, scale: num(cv.scale, CANVAS_SCALE.min, CANVAS_SCALE.max, 1), radius: num(cv.radius, CANVAS_RADIUS.min, CANVAS_RADIUS.max, 0) } : null;
  const l = obj(r.look);
  const fx = obj(r.audioFx);
  const recipe: VideoRecipe = {
    segments,
    rotate: ([0, 90, 180, 270] as const).find((d) => d === r.rotate) ?? 0,
    flipH: r.flipH === true,
    flipV: r.flipV === true,
    crop: cropOk && !canvas
      ? {
          x: num(crop.x, 0, 1, 0),
          y: num(crop.y, 0, 1, 0),
          width: num(crop.width, 0.001, 1, 1),
          height: num(crop.height, 0.001, 1, 1),
        }
      : null,
    size: sized ? { width: Math.round(num(size.width, 2, 16384, 1080)), height: Math.round(num(size.height, 2, 16384, 1080)) } : null,
    canvas,
    fadeIn: num(r.fadeIn, 0, 30, 0),
    fadeOut: num(r.fadeOut, 0, 30, 0),
    volume: num(r.volume, 0, 2, 1),
    normalize: r.normalize === true,
    look: {
      brightness: num(l.brightness, 0.5, 1.5, 1),
      contrast: num(l.contrast, 0.5, 1.5, 1),
      saturation: num(l.saturation, 0, 2, 1),
      sepia: num(l.sepia, 0, 1, 0),
      warmth: num(l.warmth, -1, 1, 0),
      blur: num(l.blur, 0, 1, 0),
      vignette: num(l.vignette, 0, 1, 0),
      grain: num(l.grain, 0, 1, 0),
      chroma: num(l.chroma, 0, 1, 0),
      lens: num(l.lens, -1, 1, 0),
    },
    audioFx: {
      bass: num(fx.bass, -12, 12, 0),
      mid: num(fx.mid, -12, 12, 0),
      treble: num(fx.treble, -12, 12, 0),
      voice: fx.voice === true,
      echo: num(fx.echo, 0, 1, 0),
      denoise: num(fx.denoise, 0, 1, 0),
      pitch: Math.round(num(fx.pitch, -12, 12, 0)),
    },
    transition: {
      kind: (["none", "black", "white", "crossfade", "slide", "zoom"] as const).find((k) => k === obj(r.transition).kind) ?? "none",
      duration: num(obj(r.transition).duration, 0.1, 2, 0.5),
    },
  };
  const isText = (c: Record<string, unknown>) => c.kind === "video" && c.text !== null && typeof c.text === "object";
  const clips = list(s.clips, 128)
    .map(obj)
    .filter((c) => (c.kind === "video" || c.kind === "audio") && (isText(c) || (Number.isInteger(c.fileKey) && (c.fileKey as number) >= 0 && (c.fileKey as number) < projectFiles)))
    .map((c) => {
      const start = num(c.start, 0, 1e6, 0);
      const rect = obj(c.rect);
      const text = isText(c) ? sanitizeText(c.text) : null;
      return {
        text,
        id: typeof c.id === "string" && c.id.length <= 64 ? c.id : `${Math.random()}`,
        fileKey: text ? -1 : (c.fileKey as number),
        kind: c.kind as "video" | "audio",
        lane: Math.round(num(c.lane, 1, 16, 1)),
        at: num(c.at, 0, 1e6, 0),
        start,
        end: Math.max(start + MIN_PART, num(c.end, 0, 1e6, start + 1)),
        volume: num(c.volume, 0, 1, 1),
        fadeIn: num(c.fadeIn, 0, 30, 0),
        fadeOut: num(c.fadeOut, 0, 30, 0),
        sourceDuration: num(c.sourceDuration, 0, 1e6, 0),
        rect:
          typeof rect.width === "number"
            ? { x: num(rect.x, 0, 1, 0), y: num(rect.y, 0, 1, 0), width: num(rect.width, 0.05, 1, 0.35), radius: num(rect.radius, 0, 0.5, 0) }
            : text
              ? { x: 0.1, y: 0.72, width: 0.8 }
              : null,
      };
    });
  const lanes = list(s.lanes, 32)
    .map(obj)
    .filter((x) => x.kind === "video" || x.kind === "audio")
    .map((x) => ({ kind: x.kind as "video" | "audio", lane: Math.round(num(x.lane, 1, 16, 1)) }));
  const framing = sanitizeFraming(s.framing);
  const targets = kind === "audio" ? audioTargets : videoTargets;
  const target = targets.find((t) => t.id === s.target);
  return {
    kind,
    framing,
    recipe,
    clips,
    lanes,
    target: target?.id ?? targets[0].id,
    quality: target?.qualities.find((q) => q.id === s.quality)?.id ?? (target ?? targets[0]).qualities[0].id,
  };
}
