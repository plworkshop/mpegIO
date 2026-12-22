// Edit recipe types (mirror crates/mpegio-core/src/edit.rs) and framing helpers.

import catalog from "../../crates/mpegio-core/data/formats.json";
import socialPresets from "../../crates/mpegio-core/data/social-presets.json";
import { EMPTY_CURVES, curvesAreIdentity, type Curves, type Point } from "./curves";
import { list, num, obj } from "./sanitize";

export interface ColorAdjust {
  exposure: number;
  contrast: number;
  highlights: number;
  shadows: number;
  temperature: number;
  tint: number;
  saturation: number;
  vibrance: number;
  /** Luminance noise reduction, 0..1. */
  noise: number;
  /** Color noise reduction, 0..1. */
  colorNoise: number;
  /** Film-like grain, 0..1. */
  grain: number;
}

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface EditRecipe {
  rotate: 0 | 90 | 180 | 270;
  flipH: boolean;
  flipV: boolean;
  /** Free-angle rotation, degrees clockwise (−45 – 45), after quarter turns and flips. */
  straighten: number;
  crop: CropRect | null;
  size: { width: number; height: number } | null;
  /** Without a preset size: the longer side at most this many pixels (never scaled up). */
  longEdge: number | null;
  color: ColorAdjust;
  curves: Curves;
}

export const NEUTRAL_COLOR: ColorAdjust = {
  exposure: 0,
  contrast: 0,
  highlights: 0,
  shadows: 0,
  temperature: 0,
  tint: 0,
  saturation: 0,
  vibrance: 0,
  noise: 0,
  colorNoise: 0,
  grain: 0,
};

export const EMPTY_RECIPE: EditRecipe = {
  rotate: 0,
  flipH: false,
  flipV: false,
  straighten: 0,
  crop: null,
  size: null,
  longEdge: null,
  color: NEUTRAL_COLOR,
  curves: EMPTY_CURVES,
};

/** Mirrors Rust `Preset`. */
export interface Preset {
  id: string;
  label: string;
  width: number;
  height: number;
  /** What the app's own interface leaves free, as margins in pixels (vertical video presets). */
  safe?: { top: number; right: number; bottom: number; left: number; corner?: { width: number; height: number } };
}

export const platforms: { id: string; name: string; presets: Preset[] }[] = socialPresets.platforms;

/** How photos are framed: original, a free crop, or a social preset. */
export type Framing = { kind: "original" } | { kind: "free" } | { kind: "preset"; platformId: string; presetId: string };

export function findPreset(framing: Framing) {
  if (framing.kind !== "preset") return null;
  const platform = platforms.find((p) => p.id === framing.platformId);
  const preset = platform?.presets.find((p) => p.id === framing.presetId);
  return platform && preset ? { platform, preset } : null;
}

/** Size of the image after rotation. */
export function rotatedSize(size: { w: number; h: number }, rotate: number) {
  return rotate % 180 === 0 ? size : { w: size.h, h: size.w };
}

/**
 * Largest centered crop with pixel aspect `aspect` (width / height) — inside the picture
 * turned by `degrees` (straighten), so no empty corner shows.
 */
export function centeredCrop(aspect: number, size: { w: number; h: number }, degrees = 0): CropRect {
  const a = (Math.abs(degrees) * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  // A w×h rectangle fits if its corners, turned back, stay inside the picture.
  const h = Math.min(size.w / (aspect * c + s), size.h / (aspect * s + c), size.h, size.w / aspect);
  const width = Math.min(1, (h * aspect) / size.w);
  const height = Math.min(1, h / size.h);
  return { x: (1 - width) / 2, y: (1 - height) / 2, width, height };
}

/** Recomputes crop + output size for a framing choice on an image of `size` (unrotated). */
export function frame(recipe: EditRecipe, framing: Framing, size: { w: number; h: number }): EditRecipe {
  const turned = rotatedSize(size, recipe.rotate);
  const found = findPreset(framing);
  if (found) {
    const { width, height } = found.preset;
    return { ...recipe, crop: centeredCrop(width / height, turned, recipe.straighten), size: { width, height } };
  }
  // Straightened: the largest crop of the picture's own shape that has no empty corners.
  const inside = recipe.straighten ? centeredCrop(turned.w / turned.h, turned, recipe.straighten) : null;
  if (framing.kind === "free") return { ...recipe, crop: inside ?? { x: 0, y: 0, width: 1, height: 1 }, size: null };
  return { ...recipe, crop: inside, size: null };
}

/** Pixel aspect a crop must keep, or null if free. */
export function lockedAspect(framing: Framing): number | null {
  const found = findPreset(framing);
  return found ? found.preset.width / found.preset.height : null;
}

/** File-name suffix for exports, e.g. "-instagram-story". */
export function nameSuffix(framing: Framing): string {
  const found = findPreset(framing);
  return found ? `-${found.platform.id}-${found.preset.id}` : "-edited";
}

// RAW files, HEIC, GIF and the like become JPG.
const SAME_FORMAT: Record<string, string> = {
  jpg: "jpg",
  jpeg: "jpg",
  jfif: "jpg",
  png: "png",
  webp: "webp",
  avif: "avif",
  tif: "tiff",
  tiff: "tiff",
  bmp: "bmp",
};

/** The image target that matches a source extension (HEIC, GIF, … become JPG). */
export function sameFormatTarget(extension: string): string {
  return SAME_FORMAT[extension] ?? "jpg";
}

export const imageTargets = catalog.image.targets;

export function isNeutral(recipe: EditRecipe): boolean {
  return (
    recipe.rotate === 0 &&
    !recipe.flipH &&
    !recipe.flipV &&
    recipe.crop === null &&
    recipe.size === null &&
    !recipe.straighten &&
    recipe.longEdge === null &&
    Object.values(recipe.color).every((v) => v === 0) &&
    curvesAreIdentity(recipe.curves)
  );
}

// ---------- projects ----------

/** The Image Studio's state in a project; recipes by the project's file order. */
export interface ImageSnapshot {
  kind: "image";
  framing: Framing;
  recipes: (EditRecipe | null)[];
  target: string;
  quality: string;
  /** The photo in front. */
  current: number;
}

export function sanitizeFraming(raw: unknown): Framing {
  const f = obj(raw);
  if (f.kind === "free") return { kind: "free" };
  if (f.kind === "preset" && typeof f.platformId === "string" && typeof f.presetId === "string") {
    return { kind: "preset", platformId: f.platformId.slice(0, 40), presetId: f.presetId.slice(0, 40) };
  }
  return { kind: "original" };
}

const COLOR_RANGE: Record<keyof ColorAdjust, [number, number]> = {
  exposure: [-2, 2],
  contrast: [-1, 1],
  highlights: [-1, 1],
  shadows: [-1, 1],
  temperature: [-1, 1],
  tint: [-1, 1],
  saturation: [-1, 1],
  vibrance: [-1, 1],
  noise: [0, 1],
  colorNoise: [0, 1],
  grain: [0, 1],
};

function sanitizeRecipe(raw: unknown): EditRecipe {
  const r = obj(raw);
  const crop = obj(r.crop);
  const cropOk = ["x", "y", "width", "height"].every((k) => typeof crop[k] === "number" && Number.isFinite(crop[k] as number));
  const size = obj(r.size);
  const c = obj(r.color);
  const k = obj(r.curves);
  const points = (v: unknown): Point[] =>
    list(v, 16)
      .filter((p): p is [number, number] => Array.isArray(p) && p.length === 2)
      .map(([x, y]) => [num(x, 0, 1, 0), num(y, 0, 1, 0)]);
  return {
    rotate: ([0, 90, 180, 270] as const).find((d) => d === r.rotate) ?? 0,
    flipH: r.flipH === true,
    flipV: r.flipV === true,
    straighten: num(r.straighten, -45, 45, 0),
    longEdge: typeof r.longEdge === "number" ? Math.round(num(r.longEdge, 16, 16384, 1920)) : null,
    crop: cropOk ? { x: num(crop.x, 0, 1, 0), y: num(crop.y, 0, 1, 0), width: num(crop.width, 0.001, 1, 1), height: num(crop.height, 0.001, 1, 1) } : null,
    size:
      typeof size.width === "number" && typeof size.height === "number"
        ? { width: Math.round(num(size.width, 1, 16384, 1080)), height: Math.round(num(size.height, 1, 16384, 1080)) }
        : null,
    color: Object.fromEntries(
      (Object.keys(COLOR_RANGE) as (keyof ColorAdjust)[]).map((key) => [key, num(c[key], COLOR_RANGE[key][0], COLOR_RANGE[key][1], 0)]),
    ) as unknown as ColorAdjust,
    curves: { rgb: points(k.rgb), red: points(k.red), green: points(k.green), blue: points(k.blue) },
  };
}

/** A project's Image Studio state, rebuilt field by field (it can come from anywhere). */
export function sanitizeImageSnapshot(raw: unknown, projectFiles: number): ImageSnapshot | null {
  const s = obj(raw);
  if (s.kind !== "image") return null;
  const target = s.target === "original" || imageTargets.some((t) => t.id === s.target) ? (s.target as string) : "original";
  return {
    kind: "image",
    framing: sanitizeFraming(s.framing),
    recipes: list(s.recipes, projectFiles).map((r) => (r === null ? null : sanitizeRecipe(r))),
    target,
    quality: typeof s.quality === "string" && /^[a-z0-9-]{1,16}$/.test(s.quality) ? s.quality : "high",
    current: Math.round(num(s.current, 0, projectFiles - 1, 0)),
  };
}
