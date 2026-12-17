//! Still-image conversion.
//!
//! Common formats are decoded in-process by memory-safe Rust decoders (`image` crate);
//! HEIC / HEIF / AVIF are decoded by FFmpeg in a separate process. Orientation from EXIF
//! is applied to the pixels. Color: JPEG / PNG / TIFF keep the source ICC profile
//! (no color shift, wide gamut preserved); WebP / AVIF / BMP are converted to sRGB, since
//! they carry no profile here. Other metadata (EXIF, GPS location) is not copied.
//!
//! Output is fully encoded in memory, then written to a brand-new file — a failure never
//! leaves a half-written file behind, and an existing file is never replaced.

use std::fs::OpenOptions;
use std::io::{Cursor, Write};
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use image::codecs::bmp::BmpEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageEncoder, ImageError, ImageFormat, ImageReader, Limits};

use crate::ffmpeg::probe::{MediaInfo, VideoInfo};
use moxcms::{ColorProfile, DataColorSpace, Layout, TransformOptions};

use crate::ffmpeg::{DEMUXER_ALLOWLIST, Toolchain, file_url, last_error_line, read_capped, run_captured_with_cap};
use crate::{Catalog, Error, MediaKind, Result};

/// Largest accepted width / height. Guards against decompression bombs.
pub const MAX_EDGE: u32 = 30_000;
/// Largest memory a single decode may allocate.
const MAX_ALLOC: u64 = 2 << 30;
/// Formats decoded by FFmpeg (not supported by the Rust decoders).
const FFMPEG_DECODED: [&str; 3] = ["heic", "heif", "avif"];

/// Camera RAW formats, developed with rawler (demosaic, white balance, camera colour matrix, sRGB).
pub const RAW_EXTENSIONS: [&str; 20] = ["dng", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "raf", "orf", "rw2", "pef", "srw", "3fr", "iiq", "erf", "mef", "mos", "kdc", "dcr"];
/// Largest RAW file read.
const MAX_RAW_BYTES: u64 = 400 << 20;
const FFMPEG_DECODE_TIMEOUT: Duration = Duration::from_secs(60);
const FFMPEG_DECODE_MAX_BYTES: u64 = 1 << 30;

pub struct Decoded {
    pub image: DynamicImage,
    pub icc: Option<Vec<u8>>,
    /// EXIF as found in the source (unsanitized). Never written as-is.
    pub source_exif: Option<Vec<u8>>,
    /// EXIF to write into the output (JPEG, PNG). `None` by default: a caller opts in
    /// with a sanitized block (see `exif::sanitize`).
    pub exif: Option<Vec<u8>>,
}

fn limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_EDGE);
    limits.max_image_height = Some(MAX_EDGE);
    limits.max_alloc = Some(MAX_ALLOC);
    limits
}

fn read_error(err: ImageError) -> Error {
    match err {
        ImageError::Limits(_) => Error::Unsupported(format!("Image is too large (max {MAX_EDGE} px per side)")),
        other => Error::Probe(other.to_string()),
    }
}

fn save_error(err: impl std::fmt::Display) -> Error {
    Error::Encode(err.to_string())
}

/// Decodes `path`, applying EXIF orientation. `toolchain` is needed for HEIC / HEIF / AVIF.
pub fn decode(toolchain: Option<&Toolchain>, path: &Path) -> Result<Decoded> {
    let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if RAW_EXTENSIONS.contains(&ext.as_str()) {
        return decode_raw(path);
    }
    if FFMPEG_DECODED.contains(&ext.as_str()) {
        let toolchain = toolchain.ok_or_else(|| Error::Unsupported(format!("{ext} files need FFmpeg")))?;
        return decode_with_ffmpeg(toolchain, path);
    }
    // The format is sniffed from the content; the extension is only a hint.
    let reader = ImageReader::open(path)?.with_guessed_format()?;
    decode_reader(reader)
}

fn decode_reader<R: std::io::BufRead + std::io::Seek>(mut reader: ImageReader<R>) -> Result<Decoded> {
    reader.limits(limits());
    let mut decoder = reader.into_decoder().map_err(read_error)?;
    let icc = decoder.icc_profile().ok().flatten();
    let source_exif = decoder.exif_metadata().ok().flatten();
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut image = DynamicImage::from_decoder(decoder).map_err(read_error)?;
    image.apply_orientation(orientation);
    Ok(Decoded { image, icc, source_exif, exif: None })
}

/// Develops a camera RAW file to an sRGB picture (16-bit), turned upright. The RAW parser runs
/// isolated: a malformed file that makes it panic is reported as unreadable.
fn decode_raw(path: &Path) -> Result<Decoded> {
    if std::fs::metadata(path)?.len() > MAX_RAW_BYTES {
        return Err(Error::Unsupported("This RAW file is too large".into()));
    }
    let path = path.to_path_buf();
    let developed = std::panic::catch_unwind(move || -> std::result::Result<(DynamicImage, Option<u16>), String> {
        use rawler::decoders::RawDecodeParams;
        use rawler::imgop::develop::RawDevelop;
        let source = rawler::rawsource::RawSource::new(&path).map_err(|e| e.to_string())?;
        let decoder = rawler::get_decoder(&source).map_err(|e| e.to_string())?;
        let params = RawDecodeParams::default();
        let raw = decoder.raw_image(&source, &params, false).map_err(|e| e.to_string())?;
        if u64::try_from(raw.width).unwrap_or(u64::MAX) * u64::try_from(raw.height).unwrap_or(u64::MAX) > 250_000_000 {
            return Err("too many pixels".into());
        }
        let orientation = decoder.raw_metadata(&source, &params).ok().and_then(|m| m.exif.orientation);
        let image = RawDevelop::default()
            .develop_intermediate(&raw)
            .map_err(|e| e.to_string())?
            .to_dynamic_image()
            .ok_or_else(|| "no picture".to_owned())?;
        Ok((image, orientation))
    });
    let (mut image, orientation) = match developed {
        Ok(Ok(found)) => found,
        Ok(Err(err)) => return Err(Error::Probe(format!("Can't develop this RAW file ({err})"))),
        Err(_) => return Err(Error::Probe("Can't develop this RAW file".into())),
    };
    if let Some(o) = orientation.and_then(|o| u8::try_from(o).ok()).and_then(Orientation::from_exif) {
        image.apply_orientation(o);
    }
    Ok(Decoded { image, icc: None, source_exif: None, exif: None })
}

/// FFmpeg decodes one frame to PNG on stdout (with the usual allowlists), which the
/// Rust PNG decoder then reads under the same limits.
fn decode_with_ffmpeg(toolchain: &Toolchain, path: &Path) -> Result<Decoded> {
    let mut cmd = toolchain.ffmpeg();
    cmd.args(["-hide_banner", "-nostdin", "-loglevel", "error"])
        .args(["-protocol_whitelist", "file", "-format_whitelist", DEMUXER_ALLOWLIST, "-i"])
        .arg(file_url(path))
        .args(["-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1"]);
    let out = run_captured_with_cap(cmd, FFMPEG_DECODE_TIMEOUT, FFMPEG_DECODE_MAX_BYTES)?;
    if !out.status.success() || out.stdout.is_empty() {
        return Err(Error::Probe(last_error_line(&out.stderr)));
    }
    decode_reader(ImageReader::with_format(Cursor::new(out.stdout), ImageFormat::Png))
}

/// Encodes to the catalog image `target` at `quality` and writes a new file at `output`.
/// `toolchain` enables the fast FFmpeg AVIF encoder (otherwise a slower pure-Rust one is used).
pub fn encode_to_file(
    toolchain: Option<&Toolchain>,
    decoded: &Decoded,
    target: &str,
    quality: &str,
    output: &Path,
) -> Result<()> {
    let bytes = encode(toolchain, decoded, target, quality)?;
    // `create_new`: fails if anything appeared at `output` meanwhile — never overwrite.
    let mut file = OpenOptions::new().write(true).create_new(true).open(output).map_err(|err| {
        if err.kind() == std::io::ErrorKind::AlreadyExists {
            Error::OutputExists(output.to_path_buf())
        } else {
            Error::Io(err)
        }
    })?;
    let written = file.write_all(&bytes).and_then(|()| file.sync_all());
    if let Err(err) = written {
        drop(file);
        let _ = std::fs::remove_file(output);
        return Err(Error::Io(err));
    }
    Ok(())
}

/// Encodes to the catalog image `target` at `quality`, in memory.
pub fn encode(toolchain: Option<&Toolchain>, decoded: &Decoded, target: &str, quality: &str) -> Result<Vec<u8>> {
    let known = Catalog::get()
        .target(MediaKind::Image, target)
        .is_some_and(|t| t.qualities.iter().any(|q| q.id == quality));
    if !known {
        return Err(Error::Unsupported(format!("Unknown image format \"{target}\" / \"{quality}\"")));
    }
    let image = &decoded.image;
    let icc = decoded.icc.as_deref();
    match target {
        "jpg" => encode_jpeg(image, icc, decoded.exif.as_deref(), quality),
        "png" => encode_png(image, icc, decoded.exif.as_deref()),
        "webp" => encode_webp(image, icc, quality),
        "avif" => encode_avif(toolchain, image, icc, quality),
        "tiff" => encode_tiff(image, icc),
        "bmp" => encode_bmp(image, icc),
        other => Err(Error::Unsupported(format!("No encoder for \"{other}\""))),
    }
}

/// A small sRGB JPEG for on-screen editing, plus the full image's size.
pub struct Preview {
    /// Size of the full image (after EXIF orientation).
    pub width: u32,
    pub height: u32,
    pub jpeg: Vec<u8>,
}

/// Decodes `path` and returns a preview whose longer edge is at most `max_edge`.
pub fn preview(toolchain: Option<&Toolchain>, path: &Path, max_edge: u32) -> Result<Preview> {
    let decoded = decode(toolchain, path)?;
    let srgb = DynamicImage::ImageRgba8(to_srgb(&decoded));
    let (width, height) = (srgb.width(), srgb.height());
    let small = if width.max(height) > max_edge {
        srgb.resize(max_edge, max_edge, image::imageops::FilterType::Triangle)
    } else {
        srgb
    };
    Ok(Preview { width, height, jpeg: encode_jpeg(&small, None, None, "high")? })
}

// ---------- encoders ----------

fn encode_jpeg(image: &DynamicImage, icc: Option<&[u8]>, exif: Option<&[u8]>, quality: &str) -> Result<Vec<u8>> {
    use jpeg_encoder::{ColorType, Encoder, SamplingFactor};
    let (w, h) = (image.width(), image.height());
    let (Ok(w16), Ok(h16)) = (u16::try_from(w), u16::try_from(h)) else {
        return Err(Error::Unsupported("JPEG supports at most 65 535 px per side".into()));
    };
    let q = match quality {
        "high" => 92,
        "balanced" => 82,
        _ => 70,
    };
    let rgb = flatten_on_white(image);
    let mut out = Vec::new();
    let mut encoder = Encoder::new(&mut out, q);
    encoder.set_progressive(true);
    encoder.set_optimized_huffman_tables(true);
    // Full chroma resolution at high quality keeps red / blue edges crisp.
    encoder.set_sampling_factor(if quality == "high" { SamplingFactor::R_4_4_4 } else { SamplingFactor::R_4_2_0 });
    if let Some(icc) = icc {
        encoder.add_icc_profile(icc).map_err(save_error)?;
    }
    if let Some(exif) = exif {
        let mut app1 = b"Exif\0\0".to_vec();
        app1.extend_from_slice(exif);
        // An oversized block is simply not written (APP1 holds at most 65 533 bytes).
        let _ = encoder.add_app_segment(1, app1);
    }
    encoder.encode(&rgb, w16, h16, ColorType::Rgb).map_err(save_error)?;
    Ok(out)
}

fn encode_png(image: &DynamicImage, icc: Option<&[u8]>, exif: Option<&[u8]>) -> Result<Vec<u8>> {
    // Keep 8- or 16-bit depth; float images become 16-bit.
    let converted;
    let image = match image {
        DynamicImage::ImageRgb32F(_) | DynamicImage::ImageRgba32F(_) => {
            converted = DynamicImage::ImageRgba16(image.to_rgba16());
            &converted
        }
        other => other,
    };
    let mut out = Vec::new();
    let mut encoder = PngEncoder::new_with_quality(&mut out, CompressionType::Best, FilterType::Adaptive);
    if let Some(icc) = icc {
        encoder.set_icc_profile(icc.to_vec()).map_err(save_error)?;
    }
    if let Some(exif) = exif {
        encoder.set_exif_metadata(exif.to_vec()).map_err(save_error)?;
    }
    encoder
        .write_image(image.as_bytes(), image.width(), image.height(), image.color().into())
        .map_err(save_error)?;
    Ok(out)
}

fn encode_webp(image: &DynamicImage, icc: Option<&[u8]>, quality: &str) -> Result<Vec<u8>> {
    const WEBP_MAX_EDGE: u32 = 16_383;
    let (w, h) = (image.width(), image.height());
    if w > WEBP_MAX_EDGE || h > WEBP_MAX_EDGE {
        return Err(Error::Unsupported(format!("WebP supports at most {WEBP_MAX_EDGE} px per side")));
    }
    let rgba = to_srgb_rgba8(image, icc);
    let alpha = has_transparency(&rgba);
    let rgb;
    let encoder = if alpha {
        webp::Encoder::from_rgba(&rgba, w, h)
    } else {
        rgb = drop_alpha(&rgba);
        webp::Encoder::from_rgb(&rgb, w, h)
    };
    let (lossless, q) = match quality {
        "lossless" => (true, 75.0),
        "high" => (false, 90.0),
        _ => (false, 80.0),
    };
    let mut config = webp::WebPConfig::new().map_err(|()| save_error("WebP encoder unavailable"))?;
    config.lossless = i32::from(lossless);
    config.quality = q;
    config.method = if lossless { 4 } else { 5 };
    // "Lossless" must be exact: by default libwebp may alter colors of fully transparent pixels.
    config.exact = i32::from(lossless);
    let encoded = encoder.encode_advanced(&config).map_err(|e| save_error(format!("WebP: {e:?}")))?;
    Ok(encoded.to_vec())
}

/// libaom in FFmpeg (~0.5 s for 12 MP), transparency included (as an AVIF alpha image).
/// Without FFmpeg: ravif, correct but much slower without assembly optimizations.
fn encode_avif(toolchain: Option<&Toolchain>, image: &DynamicImage, icc: Option<&[u8]>, quality: &str) -> Result<Vec<u8>> {
    use ravif::{Encoder, Img, RGB8, RGBA8};
    let rgba = to_srgb_rgba8(image, icc);
    if let Some(toolchain) = toolchain {
        return encode_avif_ffmpeg(toolchain, &rgba, image.width(), image.height(), quality, has_transparency(&rgba));
    }
    let (w, h) = (image.width() as usize, image.height() as usize);
    let q = if quality == "high" { 80.0 } else { 65.0 };
    let encoder = Encoder::new().with_quality(q).with_alpha_quality(q).with_speed(6);
    let encoded = if has_transparency(&rgba) {
        let pixels: Vec<RGBA8> = rgba.as_chunks::<4>().0.iter().map(|p| RGBA8::new(p[0], p[1], p[2], p[3])).collect();
        encoder.encode_rgba(Img::new(&pixels[..], w, h))
    } else {
        let pixels: Vec<RGB8> = rgba.as_chunks::<4>().0.iter().map(|p| RGB8::new(p[0], p[1], p[2])).collect();
        encoder.encode_rgb(Img::new(&pixels[..], w, h))
    }
    .map_err(save_error)?;
    Ok(encoded.avif_file)
}

/// Pipes sRGB RGBA pixels into FFmpeg (libaom AV1, still picture). Full-range BT.709 YUV
/// with matching color tags, so viewers reproduce the original sRGB colors. With `alpha`,
/// the transparency goes in as a second, monochrome AV1 image (the AVIF alpha item).
fn encode_avif_ffmpeg(toolchain: &Toolchain, rgba: &[u8], w: u32, h: u32, quality: &str, alpha: bool) -> Result<Vec<u8>> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let tmp = std::env::temp_dir().join(format!(
        "mpegio-{}-{}.avif",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let crf = if quality == "high" { "22" } else { "30" };
    let mut cmd = toolchain.ffmpeg();
    cmd.args(["-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgba", "-s"])
        .arg(format!("{w}x{h}"))
        .args(["-i", "pipe:0", "-frames:v", "1"]);
    const COLOR: &str = "scale=out_color_matrix=bt709:out_range=full:flags=lanczos+accurate_rnd+full_chroma_int,format=yuv420p";
    if alpha {
        // The alpha image is tagged BT.709 too: libaom refuses monochrome with an RGB matrix.
        cmd.args(["-filter_complex"])
            .arg(format!("[0:v]split[cv][av];[cv]{COLOR}[c];[av]alphaextract,format=gray,setparams=colorspace=bt709:range=pc[a]"))
            .args(["-map", "[c]", "-map", "[a]"]);
    } else {
        cmd.args(["-vf", COLOR]);
    }
    cmd.args(["-c:v", "libaom-av1", "-cpu-used", "6", "-crf", crf, "-still-picture", "1", "-row-mt", "1"])
        .args(["-color_primaries:v:0", "bt709", "-color_trc:v:0", "iec61966-2-1", "-colorspace:v:0", "bt709", "-color_range", "pc"])
        .args(["-f", "avif", "-n"])
        .arg(file_url(&tmp))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let result = (|| {
        let mut child = cmd.spawn().map_err(Error::Spawn)?;
        let stderr = child.stderr.take();
        let stderr = std::thread::spawn(move || read_capped(stderr));
        if let Some(mut stdin) = child.stdin.take() {
            // A write error means FFmpeg exited early; its stderr explains why.
            let _ = stdin.write_all(rgba);
        }
        let status = child.wait()?;
        let stderr = stderr.join().unwrap_or_default();
        if !status.success() {
            return Err(Error::Encode(format!("AVIF: {}", last_error_line(&stderr))));
        }
        Ok(std::fs::read(&tmp)?)
    })();
    let _ = std::fs::remove_file(&tmp);
    result
}

fn encode_tiff(image: &DynamicImage, icc: Option<&[u8]>) -> Result<Vec<u8>> {
    use tiff::encoder::{Compression, Predictor, TiffEncoder, colortype};
    use tiff::tags::Tag;

    let wide = image.color().bytes_per_pixel() / image.color().channel_count() > 1;
    let alpha = image.color().has_alpha();
    let (w, h) = (image.width(), image.height());
    let mut out = Cursor::new(Vec::new());
    let mut encoder = TiffEncoder::new(&mut out)
        .map_err(save_error)?
        .with_compression(Compression::Lzw)
        .with_predictor(Predictor::Horizontal);

    macro_rules! write {
        ($color:ty, $data:expr) => {{
            let mut img = encoder.new_image::<$color>(w, h).map_err(save_error)?;
            if let Some(icc) = icc {
                img.encoder().write_tag(Tag::IccProfile, icc).map_err(save_error)?;
            }
            img.write_data($data).map_err(save_error)?;
        }};
    }
    match (wide, alpha) {
        (false, false) => write!(colortype::RGB8, &image.to_rgb8()),
        (false, true) => write!(colortype::RGBA8, &image.to_rgba8()),
        (true, false) => write!(colortype::RGB16, &image.to_rgb16()),
        (true, true) => write!(colortype::RGBA16, &image.to_rgba16()),
    }
    Ok(out.into_inner())
}

fn encode_bmp(image: &DynamicImage, icc: Option<&[u8]>) -> Result<Vec<u8>> {
    let rgba = to_srgb_rgba8(image, icc);
    let mut out = Vec::new();
    let mut encoder = BmpEncoder::new(&mut out);
    if has_transparency(&rgba) {
        encoder.encode(&rgba, image.width(), image.height(), image::ExtendedColorType::Rgba8)
    } else {
        encoder.encode(&drop_alpha(&rgba), image.width(), image.height(), image::ExtendedColorType::Rgb8)
    }
    .map_err(save_error)?;
    Ok(out)
}

// ---------- pixels & color ----------

/// The decoded image as 8-bit RGBA in sRGB (the working space for edits and previews).
pub fn to_srgb(decoded: &Decoded) -> image::RgbaImage {
    let (w, h) = (decoded.image.width(), decoded.image.height());
    let pixels = to_srgb_rgba8(&decoded.image, decoded.icc.as_deref());
    image::RgbaImage::from_raw(w, h, pixels).unwrap_or_else(|| decoded.image.to_rgba8())
}

/// The source's ICC profile when it describes a wider RGB space than sRGB (Display P3 from
/// phones, Adobe RGB …): edits then run on the pixels as they are and the result keeps the
/// profile, so the extra colours survive. None for sRGB, gray, CMYK or unreadable profiles.
pub fn wide_gamut_icc(icc: Option<&[u8]>) -> Option<Vec<u8>> {
    let bytes = icc?;
    let profile = ColorProfile::new_from_slice(bytes).ok()?;
    if profile.color_space != DataColorSpace::Rgb {
        return None;
    }
    // sRGB's pure green lands elsewhere in a wider space; in sRGB-like profiles it stays put.
    let srgb = ColorProfile::new_srgb();
    let to_profile = srgb.create_transform_8bit(Layout::Rgb, &profile, Layout::Rgb, TransformOptions::default()).ok()?;
    let mut out = [0u8; 3];
    to_profile.transform(&[0, 255, 0], &mut out).ok()?;
    let wide = out[0] > 24 || out[2] > 24;
    wide.then(|| bytes.to_vec())
}

/// 8-bit RGBA in sRGB. Pixels are converted from the embedded ICC profile when there is
/// one; if the profile can't be used (gray / CMYK / broken), pixels pass through as-is.
fn to_srgb_rgba8(image: &DynamicImage, icc: Option<&[u8]>) -> Vec<u8> {
    let rgba = image.to_rgba8().into_raw();
    let Some(src) = icc.and_then(|icc| ColorProfile::new_from_slice(icc).ok()) else {
        return rgba;
    };
    let srgb = ColorProfile::new_srgb();
    let Ok(transform) = src.create_transform_8bit(Layout::Rgba, &srgb, Layout::Rgba, TransformOptions::default())
    else {
        return rgba;
    };
    let mut out = vec![0; rgba.len()];
    match transform.transform(&rgba, &mut out) {
        Ok(()) => out,
        Err(_) => rgba,
    }
}

fn has_transparency(rgba: &[u8]) -> bool {
    rgba.as_chunks::<4>().0.iter().any(|p| p[3] < 255)
}

fn drop_alpha(rgba: &[u8]) -> Vec<u8> {
    rgba.as_chunks::<4>().0.iter().flat_map(|p| [p[0], p[1], p[2]]).collect()
}

/// RGB with any transparency composited over white (JPEG has no alpha).
fn flatten_on_white(image: &DynamicImage) -> Vec<u8> {
    if !image.color().has_alpha() {
        return image.to_rgb8().into_raw();
    }
    image
        .to_rgba8()
        .as_chunks::<4>().0.iter()
        .flat_map(|p| {
            let a = u16::from(p[3]);
            #[allow(clippy::cast_possible_truncation)]
            let blend = |c: u8| ((u16::from(c) * a + 255 * (255 - a) + 127) / 255) as u8;
            [blend(p[0]), blend(p[1]), blend(p[2])]
        })
        .collect()
}

/// Largest edge of a still made by the editor (text, captions).
pub const MAX_STILL_EDGE: u32 = 4096;

/// A PNG made by the interface (rendered text), checked and re-encoded: decoded with size
/// limits, nothing but its pixels kept. Returns the new PNG.
pub fn sanitize_png(bytes: &[u8]) -> Result<Vec<u8>> {
    if bytes.len() > 16 << 20 {
        return Err(Error::Unsupported("The text image is too large".into()));
    }
    let mut reader = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Png);
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_STILL_EDGE);
    limits.max_image_height = Some(MAX_STILL_EDGE);
    limits.max_alloc = Some(128 << 20);
    reader.limits(limits);
    let image = reader.decode().map_err(|e| Error::Unsupported(format!("Not a usable PNG: {e}")))?.into_rgba8();
    let mut out = Vec::new();
    PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::Adaptive)
        .write_image(image.as_raw(), image.width(), image.height(), image::ExtendedColorType::Rgba8)
        .map_err(|e| Error::Encode(e.to_string()))?;
    Ok(out)
}

/// A still PNG described like a probed video (one picture, no sound), for the edit graph.
pub fn still_info(path: &Path) -> Result<MediaInfo> {
    let reader = ImageReader::open(path)?.with_guessed_format()?;
    if reader.format() != Some(ImageFormat::Png) {
        return Err(Error::Unsupported("Text and image clips must be PNG".into()));
    }
    let (width, height) = reader.into_dimensions().map_err(|e| Error::Unsupported(e.to_string()))?;
    if width > MAX_STILL_EDGE || height > MAX_STILL_EDGE {
        return Err(Error::Unsupported("The image clip is too large".into()));
    }
    Ok(MediaInfo {
        format_name: "png_pipe".into(),
        duration_secs: None,
        video: Some(VideoInfo { codec: "png".into(), width, height, rotation: 0, fps: None }),
        audio: None,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use image::{Rgba, RgbaImage};

    use super::*;

    fn sample(alpha: bool) -> Decoded {
        let img = RgbaImage::from_fn(64, 48, |x, y| {
            let a = if alpha && x < 8 { 0 } else { 255 };
            #[allow(clippy::cast_possible_truncation)]
            Rgba([(x * 4) as u8, (y * 5) as u8, 128, a])
        });
        Decoded { image: DynamicImage::ImageRgba8(img), icc: None, source_exif: None, exif: None }
    }

    fn roundtrip(bytes: &[u8], format: ImageFormat) -> DynamicImage {
        image::load_from_memory_with_format(bytes, format).unwrap()
    }

    #[test]
    fn transparent_avif_is_fast_and_keeps_its_alpha() {
        let Some(tc) = Toolchain::from_path_env() else { return };
        // A transparent picture with an opaque orange square in the middle.
        let mut img = image::RgbaImage::new(400, 300);
        for y in 100..200 {
            for x in 150..250 {
                img.put_pixel(x, y, image::Rgba([255, 90, 31, 255]));
            }
        }
        let decoded = Decoded { image: DynamicImage::ImageRgba8(img), icc: None, source_exif: None, exif: None };
        let started = std::time::Instant::now();
        let avif = encode(Some(&tc), &decoded, "avif", "high").unwrap();
        assert!(started.elapsed() < Duration::from_secs(10));

        let dir = std::env::temp_dir().join(format!("mpegio-avif-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("t.avif");
        std::fs::write(&file, avif).unwrap();
        // FFmpeg reads it back with the alpha applied (it pairs the two AV1 images itself).
        let png = dir.join("back.png");
        let mut cmd = tc.ffmpeg();
        cmd.args(["-hide_banner", "-loglevel", "error", "-y", "-i"]).arg(&file).args(["-frames:v", "1"]).arg(&png);
        let out = cmd.output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let back = image::open(&png).unwrap().to_rgba8();
        let pixel = |x: u32, y: u32| back.get_pixel(x, y).0.to_vec();
        assert_eq!(pixel(10, 10).get(3), Some(&0), "corner stays transparent");
        let centre = pixel(200, 150);
        assert_eq!(centre.get(3), Some(&255));
        assert!(centre[0] > 230 && centre[2] < 70, "orange: {centre:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn raw_files_are_recognised_and_bad_ones_fail_cleanly() {
        for ext in RAW_EXTENSIONS {
            assert_eq!(crate::Catalog::get().kind_for_extension(ext), Some(crate::MediaKind::Image), "{ext}");
        }
        let dir = std::env::temp_dir().join(format!("mpegio-raw-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let bad = dir.join("broken.cr3");
        std::fs::write(&bad, b"   ftypcrx not really a raw file").unwrap();
        assert!(matches!(decode(None, &bad), Err(Error::Probe(_))));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn wide_gamut_profiles_are_kept() {
        let p3 = ColorProfile::new_display_p3().encode().unwrap();
        assert_eq!(wide_gamut_icc(Some(&p3)), Some(p3.clone()), "Display P3 is wider than sRGB");
        let srgb = ColorProfile::new_srgb().encode().unwrap();
        assert_eq!(wide_gamut_icc(Some(&srgb)), None);
        assert_eq!(wide_gamut_icc(Some(b"not a profile")), None);
        assert_eq!(wide_gamut_icc(None), None);
    }

    #[test]
    fn every_catalog_image_target_encodes_and_decodes_back() {
        let formats = [
            ("jpg", ImageFormat::Jpeg),
            ("png", ImageFormat::Png),
            ("webp", ImageFormat::WebP),
            ("tiff", ImageFormat::Tiff),
            ("bmp", ImageFormat::Bmp),
        ];
        for target in &Catalog::get().image.targets {
            for quality in &target.qualities {
                let bytes = encode(None, &sample(true), &target.id, &quality.id)
                    .unwrap_or_else(|e| panic!("{}/{}: {e}", target.id, quality.id));
                assert!(!bytes.is_empty());
                if let Some((_, format)) = formats.iter().find(|(id, _)| *id == target.id) {
                    let back = roundtrip(&bytes, *format);
                    assert_eq!((back.width(), back.height()), (64, 48), "{}", target.id);
                } else {
                    assert_eq!(&bytes[4..12], b"ftypavif", "{} is not an AVIF file", target.id);
                }
            }
        }
    }

    #[test]
    fn jpeg_flattens_transparency_on_white() {
        let bytes = encode(None, &sample(true), "jpg", "high").unwrap();
        let px = roundtrip(&bytes, ImageFormat::Jpeg).to_rgb8().get_pixel(2, 10).0;
        assert!(px.iter().all(|&c| c > 240), "{px:?}");
    }

    #[test]
    fn lossless_formats_are_pixel_exact() {
        let source = sample(true);
        for (target, quality, format) in
            [("png", "lossless", ImageFormat::Png), ("webp", "lossless", ImageFormat::WebP), ("tiff", "lossless", ImageFormat::Tiff)]
        {
            let back = roundtrip(&encode(None, &source, target, quality).unwrap(), format).to_rgba8();
            assert_eq!(back.as_raw(), source.image.to_rgba8().as_raw(), "{target}");
        }
    }

    #[test]
    fn keeps_icc_in_jpeg_png_and_converts_for_webp() {
        let mut decoded = sample(false);
        // A Display P3 color: the same numbers mean a more saturated color than in sRGB,
        // so a correct conversion must change them.
        let p3 = ColorProfile::new_display_p3().encode().unwrap();
        decoded.icc = Some(p3.clone());
        decoded.image = DynamicImage::ImageRgba8(RgbaImage::from_pixel(8, 8, Rgba([100, 200, 100, 255])));

        for (target, format) in [("jpg", ImageFormat::Jpeg), ("png", ImageFormat::Png)] {
            let bytes = encode(None, &decoded, target, if target == "jpg" { "high" } else { "lossless" }).unwrap();
            let mut decoder = ImageReader::with_format(Cursor::new(bytes), format).into_decoder().unwrap();
            assert_eq!(decoder.icc_profile().unwrap().as_deref(), Some(&p3[..]), "{target}");
        }

        let webp = roundtrip(&encode(None, &decoded, "webp", "lossless").unwrap(), ImageFormat::WebP).to_rgb8();
        let [r, g, b] = webp.get_pixel(0, 0).0;
        assert!(r < 95 && g > 200 && b < 95, "P3 (100,200,100) should become more saturated in sRGB: {r},{g},{b}");
    }

    /// A JPEG as phones write it: landscape pixels + EXIF "rotate 90° clockwise" (6).
    fn jpeg_with_orientation(width: u16, height: u16, orientation: u8) -> Vec<u8> {
        let pixels = vec![200u8; usize::from(width) * usize::from(height) * 3];
        let mut jpeg = Vec::new();
        jpeg_encoder::Encoder::new(&mut jpeg, 90)
            .encode(&pixels, width, height, jpeg_encoder::ColorType::Rgb)
            .unwrap();
        // APP1 Exif: little-endian TIFF header, IFD0 with one entry 0x0112 (Orientation).
        let mut tiff = b"II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0".to_vec();
        tiff.extend([orientation, 0, 0, 0, 0, 0, 0, 0]);
        let mut app1 = b"Exif\0\0".to_vec();
        app1.extend(tiff);
        let len = u16::try_from(app1.len() + 2).unwrap().to_be_bytes();
        let mut out = jpeg[..2].to_vec(); // SOI
        out.extend([0xFF, 0xE1, len[0], len[1]]);
        out.extend(app1);
        out.extend(&jpeg[2..]);
        out
    }

    #[test]
    fn applies_exif_orientation() {
        let dir = std::env::temp_dir().join(format!("mpegio-orient-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("phone.jpg");
        std::fs::write(&path, jpeg_with_orientation(64, 48, 6)).unwrap();
        let decoded = decode(None, &path).unwrap();
        assert_eq!((decoded.image.width(), decoded.image.height()), (48, 64));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn sniffs_content_not_extension_and_rejects_non_images() {
        let dir = std::env::temp_dir().join(format!("mpegio-sniff-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let png_named_jpg = dir.join("actually-png.jpg");
        std::fs::write(&png_named_jpg, encode(None, &sample(false), "png", "lossless").unwrap()).unwrap();
        assert_eq!(decode(None, &png_named_jpg).unwrap().image.width(), 64);

        let fake = dir.join("fake.png");
        std::fs::write(&fake, b"MZ\x90\0 this is an exe").unwrap();
        assert!(decode(None, &fake).is_err());
        assert!(matches!(decode(None, &dir.join("photo.heic")), Err(Error::Unsupported(_))));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn previews_are_small_srgb_jpegs_with_the_full_size() {
        let dir = std::env::temp_dir().join(format!("mpegio-preview-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("big.png");
        RgbaImage::from_pixel(3000, 2000, Rgba([10, 200, 30, 255])).save(&path).unwrap();
        let p = preview(None, &path, 600).unwrap();
        assert_eq!((p.width, p.height), (3000, 2000));
        let small = roundtrip(&p.jpeg, ImageFormat::Jpeg);
        assert_eq!((small.width(), small.height()), (600, 400));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn carries_sanitized_exif_into_jpeg_and_png() {
        let dir = std::env::temp_dir().join(format!("mpegio-exif-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("phone.jpg");
        std::fs::write(&path, jpeg_with_orientation(64, 48, 6)).unwrap();
        let mut decoded = decode(None, &path).unwrap();
        let raw = decoded.source_exif.clone().expect("source EXIF read");
        decoded.exif = crate::exif::sanitize(&raw, true);

        for (target, quality, format) in [("jpg", "high", ImageFormat::Jpeg), ("png", "lossless", ImageFormat::Png)] {
            let bytes = encode(None, &decoded, target, quality).unwrap();
            let mut d = ImageReader::with_format(Cursor::new(bytes), format).into_decoder().unwrap();
            assert!(d.exif_metadata().unwrap().is_some(), "{target} carries EXIF");
            // Pixels are already upright, so the written orientation must be "as stored".
            assert_eq!(d.orientation().unwrap(), Orientation::NoTransforms, "{target}");
        }

        decoded.exif = None;
        let bytes = encode(None, &decoded, "jpg", "high").unwrap();
        let mut d = ImageReader::with_format(Cursor::new(bytes), ImageFormat::Jpeg).into_decoder().unwrap();
        assert!(d.exif_metadata().unwrap().is_none(), "no EXIF unless opted in");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_unknown_targets() {
        assert!(encode(None, &sample(false), "gif", "high").is_err());
        assert!(encode(None, &sample(false), "jpg", "ultra").is_err());
    }

    #[test]
    fn never_overwrites_existing_files() {
        let dir = std::env::temp_dir().join(format!("mpegio-photo-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("taken.png");
        std::fs::write(&out, b"keep me").unwrap();
        let err = encode_to_file(None, &sample(false), "png", "lossless", &out).unwrap_err();
        assert!(matches!(err, Error::OutputExists(_)));
        assert_eq!(std::fs::read(&out).unwrap(), b"keep me");
        let _ = std::fs::remove_dir_all(dir);
    }
}

