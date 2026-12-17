//! Photo edits: a declarative "recipe" (rotate, flip, crop, output size, color) applied
//! to an image.
//!
//! The color math here is the reference: the UI's WebGL preview (`src/lib/editShader.ts`)
//! implements the very same formulas and constants, so what you see is what you export.
//! Edits work in sRGB; ICC profiles are resolved before editing (see `photo::to_srgb`).
//!
//! Order: rotate → flip → straighten → crop → noise reduction → resize → color → curves → grain. Crop is in normalized
//! coordinates of the rotated + flipped image. Noise reduction runs at full resolution, so
//! the (downscaled) on-screen preview only approximates it.

use image::imageops::FilterType;
use image::{DynamicImage, RgbaImage};
use serde::{Deserialize, Serialize};

use crate::{Error, Result};

/// Largest output edge an edit may request.
pub const MAX_OUTPUT_EDGE: u32 = 16_384;

#[derive(Debug, Clone, Copy, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct ColorAdjust {
    /// Stops, -3..=3.
    pub exposure: f32,
    /// -1..=1 for all of the following.
    pub contrast: f32,
    pub highlights: f32,
    pub shadows: f32,
    /// Negative = cooler (blue), positive = warmer (amber).
    pub temperature: f32,
    /// Negative = green, positive = magenta.
    pub tint: f32,
    pub saturation: f32,
    /// Saturation that favors muted colors and spares already-vivid ones.
    pub vibrance: f32,
    /// Luminance noise reduction, 0..=1 (edge-preserving).
    pub noise: f32,
    /// Color (chroma) noise reduction, 0..=1.
    pub color_noise: f32,
    /// Film-like grain added at the end, 0..=1.
    pub grain: f32,
}

impl ColorAdjust {
    pub fn is_identity(&self) -> bool {
        *self == Self::default()
    }

    fn sanitized(&self) -> Self {
        let unit = |v: f32| if v.is_finite() { v.clamp(-1.0, 1.0) } else { 0.0 };
        Self {
            exposure: if self.exposure.is_finite() { self.exposure.clamp(-3.0, 3.0) } else { 0.0 },
            contrast: unit(self.contrast),
            highlights: unit(self.highlights),
            shadows: unit(self.shadows),
            temperature: unit(self.temperature),
            tint: unit(self.tint),
            saturation: unit(self.saturation),
            vibrance: unit(self.vibrance),
            noise: positive(self.noise),
            color_noise: positive(self.color_noise),
            grain: positive(self.grain),
        }
    }

    fn has_tone(&self) -> bool {
        Self { noise: 0.0, color_noise: 0.0, grain: 0.0, ..*self } != Self::default()
    }
}

fn positive(v: f32) -> f32 {
    if v.is_finite() { v.clamp(0.0, 1.0) } else { 0.0 }
}

/// Normalized rectangle (0..1) in the rotated + flipped image.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CropRect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl CropRect {
    /// Finite, non-empty and inside the unit square.
    pub fn is_valid(&self) -> bool {
        const EPS: f32 = 1e-4;
        [self.x, self.y, self.width, self.height].iter().all(|v| v.is_finite())
            && self.x >= -EPS
            && self.y >= -EPS
            && self.width >= EPS
            && self.height >= EPS
            && self.x + self.width <= 1.0 + EPS
            && self.y + self.height <= 1.0 + EPS
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OutputSize {
    pub width: u32,
    pub height: u32,
}

/// Most points a single curve may have.
pub const MAX_CURVE_POINTS: usize = 16;

/// Tone curves: `rgb` (master) applies to all channels, then each channel's own curve.
/// Points are (input, output) pairs in 0..1, endpoints included. Empty = unchanged.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Curves {
    pub rgb: Vec<[f32; 2]>,
    pub red: Vec<[f32; 2]>,
    pub green: Vec<[f32; 2]>,
    pub blue: Vec<[f32; 2]>,
}

impl Curves {
    pub fn is_identity(&self) -> bool {
        [&self.rgb, &self.red, &self.green, &self.blue].iter().all(|c| c.len() < 2 || is_diagonal(c))
    }

    fn validate(&self) -> bool {
        [&self.rgb, &self.red, &self.green, &self.blue].iter().all(|c| {
            c.len() <= MAX_CURVE_POINTS && c.iter().flatten().all(|v| v.is_finite() && (0.0..=1.0).contains(v))
        })
    }

    /// Per-channel lookup tables (master curve, then the channel curve), 8-bit in and out.
    pub fn luts(&self) -> [[u8; 256]; 3] {
        let master = Curve::new(&self.rgb);
        let channels = [Curve::new(&self.red), Curve::new(&self.green), Curve::new(&self.blue)];
        let mut luts = [[0u8; 256]; 3];
        for (c, lut) in luts.iter_mut().enumerate() {
            for (i, out) in lut.iter_mut().enumerate() {
                #[allow(clippy::cast_precision_loss)]
                let x = i as f32 / 255.0;
                let y = channels[c].eval(master.eval(x));
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                {
                    *out = (y * 255.0).round() as u8;
                }
            }
        }
        luts
    }
}

fn is_diagonal(points: &[[f32; 2]]) -> bool {
    points.iter().all(|p| (p[0] - p[1]).abs() < 1e-6)
}

/// Monotone cubic (Fritsch–Carlson) interpolation through sorted points: smooth, and never
/// overshoots between points. Keep in sync with `src/lib/curves.ts`.
struct Curve {
    xs: Vec<f32>,
    ys: Vec<f32>,
    ms: Vec<f32>,
}

impl Curve {
    fn new(points: &[[f32; 2]]) -> Self {
        let mut pts: Vec<[f32; 2]> = points.to_vec();
        pts.sort_by(|a, b| a[0].total_cmp(&b[0]));
        // Points closer than 1e-4 in x to the previous one replace it.
        let mut dedup: Vec<[f32; 2]> = Vec::with_capacity(pts.len());
        for p in pts {
            match dedup.last_mut() {
                Some(last) if p[0] - last[0] < 1e-4 => *last = p,
                _ => dedup.push(p),
            }
        }
        if dedup.len() < 2 {
            return Self { xs: vec![0.0, 1.0], ys: vec![0.0, 1.0], ms: vec![1.0, 1.0] };
        }
        let xs: Vec<f32> = dedup.iter().map(|p| p[0]).collect();
        let ys: Vec<f32> = dedup.iter().map(|p| p[1]).collect();
        let n = xs.len();
        let d: Vec<f32> = (0..n - 1).map(|k| (ys[k + 1] - ys[k]) / (xs[k + 1] - xs[k])).collect();
        let mut ms = vec![0.0; n];
        ms[0] = d[0];
        ms[n - 1] = d[n - 2];
        for k in 1..n - 1 {
            ms[k] = if d[k - 1] * d[k] <= 0.0 { 0.0 } else { (d[k - 1] + d[k]) / 2.0 };
        }
        for k in 0..n - 1 {
            if d[k] == 0.0 {
                ms[k] = 0.0;
                ms[k + 1] = 0.0;
            } else {
                let a = ms[k] / d[k];
                let b = ms[k + 1] / d[k];
                let s = a * a + b * b;
                if s > 9.0 {
                    let t = 3.0 / s.sqrt();
                    ms[k] = t * a * d[k];
                    ms[k + 1] = t * b * d[k];
                }
            }
        }
        Self { xs, ys, ms }
    }

    fn eval(&self, x: f32) -> f32 {
        let n = self.xs.len();
        if x <= self.xs[0] {
            return self.ys[0].clamp(0.0, 1.0);
        }
        if x >= self.xs[n - 1] {
            return self.ys[n - 1].clamp(0.0, 1.0);
        }
        let k = self.xs.iter().rposition(|&xk| xk <= x).unwrap_or(0).min(n - 2);
        let h = self.xs[k + 1] - self.xs[k];
        let t = (x - self.xs[k]) / h;
        let (t2, t3) = (t * t, t * t * t);
        let y = (2.0 * t3 - 3.0 * t2 + 1.0) * self.ys[k]
            + (t3 - 2.0 * t2 + t) * h * self.ms[k]
            + (-2.0 * t3 + 3.0 * t2) * self.ys[k + 1]
            + (t3 - t2) * h * self.ms[k + 1];
        y.clamp(0.0, 1.0)
    }
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct EditRecipe {
    /// Clockwise, one of 0, 90, 180, 270.
    pub rotate: u16,
    pub flip_h: bool,
    pub flip_v: bool,
    /// Free-angle rotation after the quarter turns and flips, degrees clockwise (−45 – 45),
    /// around the centre; the corners it uncovers are transparent (the editor crops them away).
    pub straighten: f32,
    pub crop: Option<CropRect>,
    /// Target size (e.g. from a social preset). The result is scaled down to it; it is
    /// never scaled up — a smaller crop keeps its own size.
    pub size: Option<OutputSize>,
    /// Without a preset size: scale down so the longer side is at most this (never up).
    pub long_edge: Option<u32>,
    pub color: ColorAdjust,
    pub curves: Curves,
}

impl EditRecipe {
    pub fn validate(&self) -> Result<()> {
        let bad = |what: &str| Err(Error::Unsupported(format!("Invalid edit: {what}")));
        if ![0, 90, 180, 270].contains(&self.rotate) {
            return bad("rotation must be 0, 90, 180 or 270");
        }
        if !(self.straighten.is_finite() && (-45.0..=45.0).contains(&self.straighten)) {
            return bad("straightening must be within ±45°");
        }
        if self.long_edge.is_some_and(|e| !(16..=MAX_OUTPUT_EDGE).contains(&e)) {
            return bad("the long edge is out of range");
        }
        if self.crop.is_some_and(|c| !c.is_valid()) {
            return bad("crop must lie inside the image");
        }
        if let Some(s) = self.size
            && !((1..=MAX_OUTPUT_EDGE).contains(&s.width) && (1..=MAX_OUTPUT_EDGE).contains(&s.height))
        {
            return bad("output size is out of range");
        }
        if !self.curves.validate() {
            return bad("curve points must be within 0..1, at most 16 per curve");
        }
        Ok(())
    }
}

/// Applies `recipe` to an sRGB image.
pub fn apply(image: RgbaImage, recipe: &EditRecipe) -> Result<RgbaImage> {
    recipe.validate()?;
    let mut img = DynamicImage::ImageRgba8(image);

    img = match recipe.rotate {
        90 => img.rotate90(),
        180 => img.rotate180(),
        270 => img.rotate270(),
        _ => img,
    };
    if recipe.flip_h {
        img = img.fliph();
    }
    if recipe.flip_v {
        img = img.flipv();
    }
    if recipe.straighten.abs() > 0.001 {
        img = DynamicImage::ImageRgba8(straighten(&img.into_rgba8(), recipe.straighten));
    }

    if let Some(c) = recipe.crop {
        let (w, h) = (img.width(), img.height());
        let (x0, y0, cw, ch) = crop_pixels(c, w, h);
        img = img.crop_imm(x0, y0, cw, ch);
    }

    // Noise lives at pixel level, so it is reduced at full resolution, before scaling.
    let color = recipe.color.sanitized();
    if color.noise > 0.0 || color.color_noise > 0.0 {
        img = DynamicImage::ImageRgba8(denoise(&img.into_rgba8(), color.noise, color.color_noise));
    }

    if let Some(s) = recipe.size
        && img.width() >= s.width
        && img.height() >= s.height
        && (img.width(), img.height()) != (s.width, s.height)
    {
        img = img.resize_exact(s.width, s.height, FilterType::Lanczos3);
    } else if let (None, Some(edge)) = (recipe.size, recipe.long_edge) {
        let long = img.width().max(img.height());
        if long > edge {
            let scale = f64::from(edge) / f64::from(long);
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            let fit = |v: u32| ((f64::from(v) * scale).round() as u32).max(1);
            img = img.resize_exact(fit(img.width()), fit(img.height()), FilterType::Lanczos3);
        }
    }

    let mut rgba = img.into_rgba8();
    let luts = (!recipe.curves.is_identity()).then(|| recipe.curves.luts());
    if color.has_tone() || luts.is_some() {
        apply_color(&mut rgba, &color, luts.as_ref());
    }
    if color.grain > 0.0 {
        apply_grain(&mut rgba, color.grain);
    }
    Ok(rgba)
}

/// Rotates by `degrees` clockwise around the centre, same canvas, bilinear; what falls
/// outside the source is transparent. (Same mapping as the preview shader.)
fn straighten(img: &RgbaImage, degrees: f32) -> RgbaImage {
    let (w, h) = img.dimensions();
    let (sin, cos) = degrees.to_radians().sin_cos();
    #[allow(clippy::cast_precision_loss)]
    let (cx, cy) = (w as f32 / 2.0, h as f32 / 2.0);
    let mut out = RgbaImage::new(w, h);
    for (x, y, px) in out.enumerate_pixels_mut() {
        #[allow(clippy::cast_precision_loss)]
        let (dx, dy) = (x as f32 + 0.5 - cx, y as f32 + 0.5 - cy);
        // Destination = rotate(source) → source = rotate⁻¹(destination).
        let sx = cos * dx + sin * dy + cx - 0.5;
        let sy = -sin * dx + cos * dy + cy - 0.5;
        *px = sample(img, sx, sy);
    }
    out
}

/// Bilinear sample at pixel-centre coordinates; transparent beyond half a pixel outside.
fn sample(img: &RgbaImage, x: f32, y: f32) -> image::Rgba<u8> {
    let (w, h) = img.dimensions();
    #[allow(clippy::cast_precision_loss)]
    if x < -0.5 || y < -0.5 || x > w as f32 - 0.5 || y > h as f32 - 0.5 {
        return image::Rgba([0, 0, 0, 0]);
    }
    let (x0, y0) = (x.floor(), y.floor());
    let (fx, fy) = (x - x0, y - y0);
    #[allow(clippy::cast_possible_truncation)]
    let at = |ix: f32, iy: f32| {
        let px = (ix.max(0.0) as u32).min(w - 1);
        let py = (iy.max(0.0) as u32).min(h - 1);
        img.get_pixel(px, py).0
    };
    let (a, b, c, d) = (at(x0, y0), at(x0 + 1.0, y0), at(x0, y0 + 1.0), at(x0 + 1.0, y0 + 1.0));
    let mut out = [0u8; 4];
    for i in 0..4 {
        let top = f32::from(a[i]) * (1.0 - fx) + f32::from(b[i]) * fx;
        let bottom = f32::from(c[i]) * (1.0 - fx) + f32::from(d[i]) * fx;
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let v = (top * (1.0 - fy) + bottom * fy).round().clamp(0.0, 255.0) as u8;
        out[i] = v;
    }
    image::Rgba(out)
}

/// Normalized crop → whole pixels, always inside the image and at least 1×1.
fn crop_pixels(c: CropRect, w: u32, h: u32) -> (u32, u32, u32, u32) {
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let px = |v: f32, size: u32| (v.clamp(0.0, 1.0) * size as f32).round() as u32;
    let x0 = px(c.x, w).min(w - 1);
    let y0 = px(c.y, h).min(h - 1);
    let x1 = px(c.x + c.width, w).clamp(x0 + 1, w);
    let y1 = px(c.y + c.height, h).clamp(y0 + 1, h);
    (x0, y0, x1 - x0, y1 - y0)
}

// ---------- color (keep in sync with src/lib/editShader.ts) ----------

const LUMA: [f32; 3] = [0.2126, 0.7152, 0.0722];

fn srgb_to_linear(c: f32) -> f32 {
    if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

fn linear_to_srgb(c: f32) -> f32 {
    if c <= 0.003_130_8 { c * 12.92 } else { 1.055 * c.powf(1.0 / 2.4) - 0.055 }
}

fn luma(v: [f32; 3]) -> f32 {
    v[0] * LUMA[0] + v[1] * LUMA[1] + v[2] * LUMA[2]
}

/// One pixel, sRGB-encoded 0..1 in and out.
pub fn adjust_pixel(rgb: [f32; 3], a: &ColorAdjust) -> [f32; 3] {
    // 1. Exposure and white balance, in linear light.
    let gain = 2f32.powf(a.exposure);
    let wb = [(0.3 * a.temperature).exp(), (-0.25 * a.tint).exp(), (-0.3 * a.temperature).exp()];
    let mut v = [0.0; 3];
    for i in 0..3 {
        let linear = srgb_to_linear(rgb[i]) * gain * wb[i];
        v[i] = linear_to_srgb(linear.max(0.0));
    }

    // 2. Shadows / highlights: lift or lower dark / bright tones by luminance.
    let l = luma(v);
    let ws = (1.0 - l / 0.6).clamp(0.0, 1.0).powi(2);
    let wh = ((l - 0.4) / 0.6).clamp(0.0, 1.0).powi(2);
    let delta = 0.3 * (a.shadows * ws + a.highlights * wh);
    for c in &mut v {
        *c += delta;
    }

    // 3. Contrast around mid-gray.
    let k = 2f32.powf(a.contrast);
    for c in &mut v {
        *c = (*c - 0.5) * k + 0.5;
    }

    // 4. Saturation, then vibrance (stronger on muted pixels).
    let l = luma(v);
    let sat = 1.0 + a.saturation;
    for c in &mut v {
        *c = l + (*c - l) * sat;
    }
    let chroma = v.iter().copied().fold(f32::MIN, f32::max) - v.iter().copied().fold(f32::MAX, f32::min);
    let vib = 1.0 + a.vibrance * (1.0 - chroma.clamp(0.0, 1.0));
    let l = luma(v);
    for c in &mut v {
        *c = (l + (*c - l) * vib).clamp(0.0, 1.0);
    }
    v
}

// ---------- noise reduction (keep in sync with src/lib/editShader.ts) ----------

/// Kernel radius in pixels (5×5 window).
const NR_RADIUS: i32 = 2;
/// Spatial falloff for luminance and chroma.
const NR_SIGMA_LUMA: f32 = 1.5;
const NR_SIGMA_CHROMA: f32 = 2.0;
/// Chroma smoothing stops at luminance edges this strong.
const NR_CHROMA_EDGE: f32 = 0.08;

/// Range sigma for luminance: how different a neighbor may be and still be averaged in.
pub fn noise_range_sigma(strength: f32) -> f32 {
    0.01 + 0.12 * strength
}

/// Edge-preserving noise reduction in YCbCr (BT.709): a bilateral filter on luminance
/// (`noise`) and an edge-aware blur of the chroma channels (`color_noise`).
fn denoise(image: &RgbaImage, noise: f32, color_noise: f32) -> RgbaImage {
    let (w, h) = image.dimensions();
    let (wi, hi) = (w as usize, h as usize);
    let mut planes = vec![[0f32; 3]; wi * hi];
    for (i, px) in image.pixels().enumerate() {
        let rgb = [f32::from(px[0]) / 255.0, f32::from(px[1]) / 255.0, f32::from(px[2]) / 255.0];
        planes[i] = to_ycbcr(rgb);
    }

    let luma_inv = 1.0 / (2.0 * noise_range_sigma(noise).powi(2));
    let edge_inv = 1.0 / (2.0 * NR_CHROMA_EDGE.powi(2));
    let spatial = |sigma: f32| -> Vec<f32> {
        let mut k = Vec::new();
        for dy in -NR_RADIUS..=NR_RADIUS {
            for dx in -NR_RADIUS..=NR_RADIUS {
                #[allow(clippy::cast_precision_loss)]
                k.push((-((dx * dx + dy * dy) as f32) / (2.0 * sigma * sigma)).exp());
            }
        }
        k
    };
    let (k_luma, k_chroma) = (spatial(NR_SIGMA_LUMA), spatial(NR_SIGMA_CHROMA));

    let mut out = image.clone();
    let threads = std::thread::available_parallelism().map_or(1, std::num::NonZero::get).min(16);
    let rows_per = hi.div_ceil(threads).max(1);
    let row_bytes = wi * 4;

    std::thread::scope(|scope| {
        for (chunk_index, chunk) in out.chunks_mut(rows_per * row_bytes).enumerate() {
            let planes = &planes;
            let (k_luma, k_chroma) = (&k_luma, &k_chroma);
            scope.spawn(move || {
                let first_row = chunk_index * rows_per;
                for (r, row) in chunk.chunks_mut(row_bytes).enumerate() {
                    let y = first_row + r;
                    for x in 0..wi {
                        let center = planes[y * wi + x];
                        let (mut ly, mut lw) = (0.0, 0.0);
                        let (mut cb, mut cr, mut cw) = (0.0, 0.0, 0.0);
                        let mut k = 0;
                        for dy in -NR_RADIUS..=NR_RADIUS {
                            #[allow(clippy::cast_possible_wrap, clippy::cast_sign_loss)]
                            let sy = (y as i32 + dy).clamp(0, hi as i32 - 1) as usize;
                            for dx in -NR_RADIUS..=NR_RADIUS {
                                #[allow(clippy::cast_possible_wrap, clippy::cast_sign_loss)]
                                let sx = (x as i32 + dx).clamp(0, wi as i32 - 1) as usize;
                                let s = planes[sy * wi + sx];
                                let d = s[0] - center[0];
                                let wl = k_luma[k] * (-d * d * luma_inv).exp();
                                ly += s[0] * wl;
                                lw += wl;
                                let wc = k_chroma[k] * (-d * d * edge_inv).exp();
                                cb += s[1] * wc;
                                cr += s[2] * wc;
                                cw += wc;
                                k += 1;
                            }
                        }
                        let yv = if noise > 0.0 { ly / lw } else { center[0] };
                        let cbv = center[1] + (cb / cw - center[1]) * color_noise;
                        let crv = center[2] + (cr / cw - center[2]) * color_noise;
                        let rgb = from_ycbcr([yv, cbv, crv]);
                        for c in 0..3 {
                            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                            {
                                row[x * 4 + c] = (rgb[c].clamp(0.0, 1.0) * 255.0).round() as u8;
                            }
                        }
                    }
                }
            });
        }
    });
    out
}

fn to_ycbcr(rgb: [f32; 3]) -> [f32; 3] {
    let y = luma(rgb);
    [y, (rgb[2] - y) / 1.8556, (rgb[0] - y) / 1.5748]
}

fn from_ycbcr(v: [f32; 3]) -> [f32; 3] {
    let r = v[0] + 1.5748 * v[2];
    let b = v[0] + 1.8556 * v[1];
    let g = (v[0] - LUMA[0] * r - LUMA[2] * b) / LUMA[1];
    [r, g, b]
}

// ---------- grain (keep in sync with src/lib/editShader.ts) ----------

/// Grain cells across the image's longer edge — grain size is relative to the image, so a
/// preview and a full-size export look alike.
const GRAIN_CELLS: f32 = 1500.0;
const GRAIN_AMPLITUDE: f32 = 0.16;

/// Deterministic integer hash → 0..1 (identical in the shader).
fn hash(x: i32, y: i32) -> f32 {
    #[allow(clippy::cast_sign_loss)]
    let mut h = (x as u32).wrapping_mul(0x8da6_b343) ^ (y as u32).wrapping_mul(0xd816_3841);
    h ^= h >> 13;
    h = h.wrapping_mul(0x5bd1_e995);
    h ^= h >> 15;
    #[allow(clippy::cast_precision_loss)]
    let v = h as f32 / u32::MAX as f32;
    v
}

/// Smooth value noise at grid position `g`.
fn value_noise(gx: f32, gy: f32) -> f32 {
    let (ix, iy) = (gx.floor(), gy.floor());
    let smooth = |t: f32| t * t * (3.0 - 2.0 * t);
    let (fx, fy) = (smooth(gx - ix), smooth(gy - iy));
    #[allow(clippy::cast_possible_truncation)]
    let (x, y) = (ix as i32, iy as i32);
    let top = hash(x, y) + (hash(x + 1, y) - hash(x, y)) * fx;
    let bottom = hash(x, y + 1) + (hash(x + 1, y + 1) - hash(x, y + 1)) * fx;
    top + (bottom - top) * fy
}

/// Grain added to one sRGB pixel at normalized position (u, v) of an image whose grid
/// is `grid` cells across.
pub fn grain_pixel(rgb: [f32; 3], u: f32, v: f32, grid: (f32, f32), amount: f32) -> [f32; 3] {
    let n = value_noise(u * grid.0, v * grid.1) * 2.0 - 1.0;
    let l = luma(rgb);
    // Strongest in the midtones, gentle in deep shadows and bright highlights.
    let weight = 1.0 - 0.6 * (2.0 * l - 1.0).powi(2);
    let delta = n * amount * GRAIN_AMPLITUDE * weight;
    [(rgb[0] + delta).clamp(0.0, 1.0), (rgb[1] + delta).clamp(0.0, 1.0), (rgb[2] + delta).clamp(0.0, 1.0)]
}

fn grain_grid(w: u32, h: u32) -> (f32, f32) {
    #[allow(clippy::cast_precision_loss)]
    let (w, h) = (w as f32, h as f32);
    let long = w.max(h);
    (GRAIN_CELLS * w / long, GRAIN_CELLS * h / long)
}

fn apply_grain(image: &mut RgbaImage, amount: f32) {
    let (w, h) = image.dimensions();
    let grid = grain_grid(w, h);
    for (x, y, px) in image.enumerate_pixels_mut() {
        #[allow(clippy::cast_precision_loss)]
        let (u, v) = ((x as f32 + 0.5) / w as f32, (y as f32 + 0.5) / h as f32);
        let rgb = [f32::from(px[0]) / 255.0, f32::from(px[1]) / 255.0, f32::from(px[2]) / 255.0];
        let out = grain_pixel(rgb, u, v, grid, amount);
        for i in 0..3 {
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            {
                px[i] = (out[i] * 255.0).round() as u8;
            }
        }
    }
}

/// Tone adjustments, then curves (looked up on the 8-bit value, exactly as the shader does).
fn apply_color(image: &mut RgbaImage, a: &ColorAdjust, luts: Option<&[[u8; 256]; 3]>) {
    let tone = a.has_tone();
    for px in image.pixels_mut() {
        if tone {
            let rgb = [f32::from(px[0]) / 255.0, f32::from(px[1]) / 255.0, f32::from(px[2]) / 255.0];
            let out = adjust_pixel(rgb, a);
            for i in 0..3 {
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                {
                    px[i] = (out[i] * 255.0).round() as u8;
                }
            }
        }
        if let Some(luts) = luts {
            for i in 0..3 {
                px[i] = luts[i][usize::from(px[i])];
            }
        }
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use image::Rgba;

    use super::*;

    /// 4×2 image with distinct corners: TL red, TR green, BL blue, BR white.
    fn corners() -> RgbaImage {
        RgbaImage::from_fn(4, 2, |x, y| match (x, y) {
            (0, 0) => Rgba([255, 0, 0, 255]),
            (3, 0) => Rgba([0, 255, 0, 255]),
            (0, 1) => Rgba([0, 0, 255, 255]),
            (3, 1) => Rgba([255, 255, 255, 255]),
            _ => Rgba([128, 128, 128, 255]),
        })
    }

    fn gray(v: u8) -> RgbaImage {
        RgbaImage::from_pixel(2, 2, Rgba([v, v, v, 255]))
    }

    #[test]
    fn straightens_and_limits_the_long_edge() {
        // A white square on black, turned 45°: the centre stays white, a corner becomes clear.
        let mut img = RgbaImage::from_pixel(100, 100, image::Rgba([0, 0, 0, 255]));
        for y in 30..70 {
            for x in 30..70 {
                img.put_pixel(x, y, image::Rgba([255, 255, 255, 255]));
            }
        }
        let out = apply(img.clone(), &EditRecipe { straighten: 45.0, ..Default::default() }).unwrap();
        assert_eq!(out.dimensions(), (100, 100));
        assert_eq!(out.get_pixel(50, 50).0, [255, 255, 255, 255]);
        assert_eq!(out.get_pixel(0, 0).0[3], 0, "uncovered corners are transparent");
        // The square's corner (30,30) moves onto the vertical axis, ~28 px above the centre.
        assert!(out.get_pixel(50, 24).0[0] > 200 && out.get_pixel(50, 18).0[0] < 60);

        let small = apply(img.clone(), &EditRecipe { long_edge: Some(40), ..Default::default() }).unwrap();
        assert_eq!(small.dimensions(), (40, 40));
        let same = apply(img, &EditRecipe { long_edge: Some(400), ..Default::default() }).unwrap();
        assert_eq!(same.dimensions(), (100, 100), "never scaled up");
        assert!(EditRecipe { straighten: 50.0, ..Default::default() }.validate().is_err());
        assert!(EditRecipe { long_edge: Some(4), ..Default::default() }.validate().is_err());
    }

    #[test]
    fn identity_is_pixel_exact() {
        let img = corners();
        assert_eq!(apply(img.clone(), &EditRecipe::default()).unwrap(), img);
    }

    #[test]
    fn rotates_clockwise_then_flips() {
        // 90° clockwise: top-left (red) moves to top-right; size becomes 2×4.
        let out = apply(corners(), &EditRecipe { rotate: 90, ..Default::default() }).unwrap();
        assert_eq!(out.dimensions(), (2, 4));
        assert_eq!(out.get_pixel(1, 0).0, [255, 0, 0, 255]);
        assert_eq!(out.get_pixel(0, 0).0, [0, 0, 255, 255]);

        let out = apply(corners(), &EditRecipe { rotate: 90, flip_h: true, ..Default::default() }).unwrap();
        assert_eq!(out.get_pixel(0, 0).0, [255, 0, 0, 255]);
    }

    #[test]
    fn crops_in_normalized_coordinates_of_the_rotated_image() {
        let crop = Some(CropRect { x: 0.5, y: 0.0, width: 0.5, height: 0.5 });
        let out = apply(corners(), &EditRecipe { crop, ..Default::default() }).unwrap();
        assert_eq!(out.dimensions(), (2, 1));
        assert_eq!(out.get_pixel(1, 0).0, [0, 255, 0, 255]);
    }

    #[test]
    fn scales_down_to_preset_size_but_never_up() {
        let big = RgbaImage::from_pixel(400, 500, Rgba([10, 20, 30, 255]));
        let size = Some(OutputSize { width: 80, height: 100 });
        assert_eq!(apply(big, &EditRecipe { size, ..Default::default() }).unwrap().dimensions(), (80, 100));

        let small = RgbaImage::from_pixel(40, 50, Rgba([10, 20, 30, 255]));
        assert_eq!(apply(small, &EditRecipe { size, ..Default::default() }).unwrap().dimensions(), (40, 50));
    }

    #[test]
    fn color_controls_move_in_the_right_direction() {
        let mid = |a: ColorAdjust| apply(gray(118), &EditRecipe { color: a, ..Default::default() }).unwrap().get_pixel(0, 0).0;
        assert!(mid(ColorAdjust { exposure: 1.0, ..Default::default() })[0] > 150);
        assert!(mid(ColorAdjust { exposure: -1.0, ..Default::default() })[0] < 100);
        assert!(mid(ColorAdjust { shadows: 1.0, ..Default::default() })[0] > 118);

        let warm = mid(ColorAdjust { temperature: 1.0, ..Default::default() });
        assert!(warm[0] > warm[2], "warmer = more red than blue: {warm:?}");
        let magenta = mid(ColorAdjust { tint: 1.0, ..Default::default() });
        assert!(magenta[1] < magenta[0], "{magenta:?}");

        let red = RgbaImage::from_pixel(1, 1, Rgba([200, 60, 50, 255]));
        let desat = apply(red, &EditRecipe { color: ColorAdjust { saturation: -1.0, ..Default::default() }, ..Default::default() })
            .unwrap()
            .get_pixel(0, 0)
            .0;
        assert!(desat[0] == desat[1] && desat[1] == desat[2], "{desat:?}");
    }

    #[test]
    fn contrast_spreads_tones_around_mid_gray() {
        let more = ColorAdjust { contrast: 1.0, ..Default::default() };
        let px = |v: u8| adjust_pixel([f32::from(v) / 255.0; 3], &more)[0];
        assert!(px(60) < 60.0 / 255.0 && px(200) > 200.0 / 255.0);
    }

    /// Flat mid-gray with deterministic ±noise (luma) or per-channel noise (chroma).
    fn noisy(chroma: bool) -> RgbaImage {
        let mut seed = 12345u32;
        let mut next = move || {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
            i32::try_from((seed >> 16) % 41).unwrap() - 20
        };
        RgbaImage::from_fn(48, 48, |_, _| {
            let n = next();
            let px = |base: i32, n: i32| u8::try_from((base + n).clamp(0, 255)).unwrap();
            if chroma {
                Rgba([px(128, n), px(128, next()), px(128, -n), 255])
            } else {
                Rgba([px(128, n), px(128, n), px(128, n), 255])
            }
        })
    }

    fn spread(img: &RgbaImage, channel: impl Fn(&Rgba<u8>) -> f32) -> f32 {
        let values: Vec<f32> = img.pixels().map(channel).collect();
        #[allow(clippy::cast_precision_loss)]
        let mean = values.iter().sum::<f32>() / values.len() as f32;
        #[allow(clippy::cast_precision_loss)]
        let var = values.iter().map(|v| (v - mean).powi(2)).sum::<f32>() / values.len() as f32;
        var.sqrt()
    }

    fn with_noise(noise: f32, color_noise: f32) -> EditRecipe {
        EditRecipe { color: ColorAdjust { noise, color_noise, ..Default::default() }, ..Default::default() }
    }

    #[test]
    fn noise_reduction_smooths_grain() {
        let img = noisy(false);
        let luma = |p: &Rgba<u8>| f32::from(p[1]);
        let before = spread(&img, luma);
        let after = spread(&apply(img, &with_noise(1.0, 0.0)).unwrap(), luma);
        assert!(after < before * 0.5, "grain {before:.1} → {after:.1}");
    }

    #[test]
    fn color_noise_reduction_removes_color_blotches() {
        let img = noisy(true);
        let chroma = |p: &Rgba<u8>| f32::from(p[0]) - f32::from(p[2]);
        let before = spread(&img, chroma);
        let after = spread(&apply(img, &with_noise(0.0, 1.0)).unwrap(), chroma);
        assert!(after < before * 0.5, "chroma noise {before:.1} → {after:.1}");
    }

    #[test]
    fn grain_adds_deterministic_texture_mostly_in_midtones() {
        let recipe = EditRecipe { color: ColorAdjust { grain: 1.0, ..Default::default() }, ..Default::default() };
        let mid = apply(RgbaImage::from_pixel(300, 200, Rgba([128, 128, 128, 255])), &recipe).unwrap();
        let again = apply(RgbaImage::from_pixel(300, 200, Rgba([128, 128, 128, 255])), &recipe).unwrap();
        assert_eq!(mid, again, "grain must be deterministic");
        let g = |p: &Rgba<u8>| f32::from(p[1]);
        assert!(spread(&mid, g) > 3.0, "midtone grain {}", spread(&mid, g));
        assert!(mid.pixels().all(|p| p[0] == p[1] && p[1] == p[2]), "grain is monochrome");

        let dark = apply(RgbaImage::from_pixel(300, 200, Rgba([12, 12, 12, 255])), &recipe).unwrap();
        assert!(spread(&dark, g) < spread(&mid, g));
    }

    #[test]
    fn curves_are_identity_by_default_and_follow_points() {
        assert!(Curves::default().is_identity());
        let diagonal = Curves { rgb: vec![[0.0, 0.0], [0.5, 0.5], [1.0, 1.0]], ..Default::default() };
        assert!(diagonal.is_identity());
        assert_eq!(diagonal.luts()[0][77], 77);

        // Classic S-curve: darker shadows, brighter highlights, monotone, endpoints fixed.
        let s = Curves { rgb: vec![[0.0, 0.0], [0.25, 0.18], [0.75, 0.82], [1.0, 1.0]], ..Default::default() };
        let lut = s.luts()[0];
        assert!(lut[64] < 64 && lut[191] > 191, "{} {}", lut[64], lut[191]);
        assert!(lut.windows(2).all(|w| w[0] <= w[1]), "monotone");
        assert_eq!((lut[0], lut[255]), (0, 255));
    }

    #[test]
    fn channel_curves_apply_after_the_master_curve() {
        let curves = Curves { blue: vec![[0.0, 0.0], [1.0, 0.5]], ..Default::default() };
        let out = apply(gray(200), &EditRecipe { curves, ..Default::default() }).unwrap();
        let [r, g, b, _] = out.get_pixel(0, 0).0;
        assert_eq!((r, g), (200, 200));
        assert_eq!(b, 100);
    }

    #[test]
    fn rejects_bad_curves() {
        let outside = Curves { red: vec![[0.0, 0.0], [1.0, 1.5]], ..Default::default() };
        assert!(EditRecipe { curves: outside, ..Default::default() }.validate().is_err());
        let many = Curves { rgb: vec![[0.5, 0.5]; 17], ..Default::default() };
        assert!(EditRecipe { curves: many, ..Default::default() }.validate().is_err());
    }

    #[test]
    fn noise_reduction_keeps_strong_edges() {
        let edge = RgbaImage::from_fn(20, 20, |x, _| if x < 10 { Rgba([20, 20, 20, 255]) } else { Rgba([230, 230, 230, 255]) });
        let out = apply(edge, &with_noise(1.0, 1.0)).unwrap();
        assert!(out.get_pixel(9, 10)[0] < 40 && out.get_pixel(10, 10)[0] > 210);
    }

    #[test]
    fn rejects_invalid_recipes_and_ignores_nan() {
        assert!(EditRecipe { rotate: 45, ..Default::default() }.validate().is_err());
        let outside = Some(CropRect { x: 0.8, y: 0.0, width: 0.5, height: 1.0 });
        assert!(EditRecipe { crop: outside, ..Default::default() }.validate().is_err());
        let huge = Some(OutputSize { width: 100_000, height: 10 });
        assert!(EditRecipe { size: huge, ..Default::default() }.validate().is_err());

        let nan = EditRecipe { color: ColorAdjust { exposure: f32::NAN, ..Default::default() }, ..Default::default() };
        assert_eq!(apply(gray(90), &nan).unwrap(), gray(90));
    }

    #[test]
    fn recipe_json_matches_the_ui_shape() {
        let json = r#"{"rotate":90,"flipH":true,"crop":{"x":0,"y":0.1,"width":1,"height":0.8},
                       "size":{"width":1080,"height":1350},"color":{"exposure":0.5,"vibrance":0.2}}"#;
        let recipe: EditRecipe = serde_json::from_str(json).unwrap();
        assert!(recipe.flip_h && !recipe.flip_v);
        assert_eq!(recipe.color.vibrance, 0.2);
        assert!(serde_json::from_str::<EditRecipe>(r#"{"rotate":0,"evil":1}"#).is_err());
    }
}
