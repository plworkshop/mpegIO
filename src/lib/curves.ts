// Tone curves — a port of `Curve` / `Curves::luts` in crates/mpegio-core/src/edit.rs.
// Keep the two in sync: the preview's lookup table must equal the export's.

export type Point = [number, number];

export interface Curves {
  rgb: Point[];
  red: Point[];
  green: Point[];
  blue: Point[];
}

export type Channel = keyof Curves;

export const EMPTY_CURVES: Curves = { rgb: [], red: [], green: [], blue: [] };
export const DIAGONAL: Point[] = [
  [0, 0],
  [1, 1],
];
export const MAX_CURVE_POINTS = 16;

export function isIdentityCurve(points: Point[]): boolean {
  return points.length < 2 || points.every(([x, y]) => Math.abs(x - y) < 1e-6);
}

export function curvesAreIdentity(c: Curves): boolean {
  return isIdentityCurve(c.rgb) && isIdentityCurve(c.red) && isIdentityCurve(c.green) && isIdentityCurve(c.blue);
}

/** Monotone cubic (Fritsch–Carlson) interpolation; returns an evaluator for 0..1. */
export function curve(points: Point[]): (x: number) => number {
  const sorted = [...points].sort((a, b) => a[0] - b[0]);
  const pts: Point[] = [];
  for (const p of sorted) {
    if (pts.length && p[0] - pts[pts.length - 1][0] < 1e-4) pts[pts.length - 1] = p;
    else pts.push(p);
  }
  if (pts.length < 2) return (x) => Math.min(1, Math.max(0, x));

  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const n = xs.length;
  const d = Array.from({ length: n - 1 }, (_, k) => (ys[k + 1] - ys[k]) / (xs[k + 1] - xs[k]));
  const ms = new Array<number>(n).fill(0);
  ms[0] = d[0];
  ms[n - 1] = d[n - 2];
  for (let k = 1; k < n - 1; k++) ms[k] = d[k - 1] * d[k] <= 0 ? 0 : (d[k - 1] + d[k]) / 2;
  for (let k = 0; k < n - 1; k++) {
    if (d[k] === 0) {
      ms[k] = 0;
      ms[k + 1] = 0;
    } else {
      const a = ms[k] / d[k];
      const b = ms[k + 1] / d[k];
      const s = a * a + b * b;
      if (s > 9) {
        const t = 3 / Math.sqrt(s);
        ms[k] = t * a * d[k];
        ms[k + 1] = t * b * d[k];
      }
    }
  }

  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return (x: number) => {
    if (x <= xs[0]) return clamp(ys[0]);
    if (x >= xs[n - 1]) return clamp(ys[n - 1]);
    let k = 0;
    for (let i = n - 1; i >= 0; i--) {
      if (xs[i] <= x) {
        k = Math.min(i, n - 2);
        break;
      }
    }
    const h = xs[k + 1] - xs[k];
    const t = (x - xs[k]) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    const y =
      (2 * t3 - 3 * t2 + 1) * ys[k] + (t3 - 2 * t2 + t) * h * ms[k] + (-2 * t3 + 3 * t2) * ys[k + 1] + (t3 - t2) * h * ms[k + 1];
    return clamp(y);
  };
}

/**
 * 256×1 RGBA lookup table (master curve, then each channel's curve), as Rust computes it.
 * Math.fround mirrors Rust's f32 arithmetic closely enough for 8-bit output.
 */
export function curveLut(c: Curves): Uint8Array {
  const master = curve(c.rgb);
  const channels = [curve(c.red), curve(c.green), curve(c.blue)];
  const lut = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const m = master(Math.fround(i / 255));
    for (let ch = 0; ch < 3; ch++) lut[i * 4 + ch] = Math.round(channels[ch](m) * 255);
    lut[i * 4 + 3] = 255;
  }
  return lut;
}
