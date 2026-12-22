//! `mpegio` — mpegIO on the command line, and (`mpegio mcp`) as an MCP server for AI agents.
//! Same engine as the desktop app: same formats, presets, edits and safety rules (outputs
//! never overwrite anything).

#![forbid(unsafe_code)]

mod engine;
mod mcp;

use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;

use mpegio_core::{Catalog, InspectLimits, MediaKind, SocialPresets, inspect_paths, probe};
use serde_json::json;

use engine::{ConvertOptions, Engine, Range, kind_name, parse_range};

const HELP: &str = "mpegIO — convert, crop and edit images, video and audio

USAGE
  mpegio convert <files or folders…> --to <format> [options]
  mpegio info <files or folders…> [--json]
  mpegio formats [image|video|audio] [--json]
  mpegio presets [--json]
  mpegio mcp [--allow <folder>]…     MCP server on stdin/stdout, for AI agents

CONVERT OPTIONS
  --to <format>          mp4, webm, mov, gif, jpg, png, webp, avif, mp3, wav, … (mpegio formats)
  --quality <id>         default: the format's best
  --out <folder>         default: next to each file (never overwrites: new names get a number)
  --preset <p/s>         social preset: centered crop, scaled down to its size (never up), e.g. instagram/story (mpegio presets)
  --background <b>       with --preset: the whole video on black or blur instead of a crop, at full preset size
  --scale <0.25…4>       with --background: size of the video on it (1 = all of it fits)
  --radius <0…0.5>       with --background: rounded corners, as a part of the video's shorter side (0.5 = fully round)
  --rotate <90|180|270>  --flip <h|v|hv>
  --trim <start-end>     keep a part (repeat to keep several, played in order): 0:05-0:20, 10-, -1:00
  --speed <0.25…4>       --volume <0…2>   --mute   --normalize (−14 LUFS)
  --fade-in <s>          --fade-out <s>
  --look <name>          vivid, warm, cool, mono, vintage, cinematic, fade, noir, vhs (video)
  --music <file>         a sound under the whole result (--music-volume 0…1, default 0.6)
  --watermark <png>      a logo bottom-right (--watermark-size 0.05…0.5 of the width)
  --strip-metadata       drop date, camera and location (location is always dropped)
  --no-gpu               encode on the CPU
  --json                 print results as JSON

FFmpeg is taken from next to mpegio, from MPEGIO_FFMPEG_DIR, or from PATH.";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(command) = args.first() else {
        println!("{HELP}");
        return ExitCode::SUCCESS;
    };
    let rest = &args[1..];
    let result = match command.as_str() {
        "convert" => convert(rest),
        "info" => info(rest),
        "formats" => formats(rest),
        "presets" => presets(rest),
        "mcp" => mcp::serve(rest),
        "-h" | "--help" | "help" => {
            println!("{HELP}");
            Ok(true)
        }
        "-V" | "--version" | "version" => {
            println!("mpegio {}", env!("CARGO_PKG_VERSION"));
            Ok(true)
        }
        other => Err(Usage(format!("Unknown command \"{other}\". Run `mpegio --help`."))),
    };
    match result {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::from(1),
        Err(Usage(message)) => {
            eprintln!("mpegio: {message}");
            ExitCode::from(2)
        }
    }
}

/// A usage error (bad flags, nothing to do): exit code 2.
pub struct Usage(pub String);

impl From<String> for Usage {
    fn from(s: String) -> Self {
        Self(s)
    }
}

/// Flags and plain arguments, in order.
struct Args {
    paths: Vec<PathBuf>,
    json: bool,
    no_gpu: bool,
    options: ConvertOptions,
    /// For `formats`: the kind asked for.
    words: Vec<String>,
}

fn parse(args: &[String]) -> Result<Args, Usage> {
    let mut out = Args { paths: Vec::new(), json: false, no_gpu: false, options: ConvertOptions::default(), words: Vec::new() };
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut value = |name: &str| it.next().cloned().ok_or_else(|| Usage(format!("{name} needs a value")));
        let number = |name: &str, v: String| v.parse::<f64>().ok().filter(|n| n.is_finite()).ok_or_else(|| Usage(format!("{name}: \"{v}\" is not a number")));
        match a.as_str() {
            "--json" => out.json = true,
            "--no-gpu" => out.no_gpu = true,
            "--mute" => out.options.mute = true,
            "--normalize" => out.options.normalize = true,
            "--strip-metadata" => out.options.strip_metadata = true,
            "--to" => out.options.to = value("--to")?.to_lowercase(),
            "--quality" => out.options.quality = Some(value("--quality")?),
            "--out" => out.options.out_dir = Some(PathBuf::from(value("--out")?)),
            "--preset" => out.options.preset = Some(value("--preset")?.to_lowercase()),
            "--background" => out.options.background = Some(value("--background")?.to_lowercase()),
            "--scale" => out.options.scale = Some(number("--scale", value("--scale")?)?),
            "--radius" => out.options.radius = Some(number("--radius", value("--radius")?)?),
            "--flip" => out.options.flip = Some(value("--flip")?.to_lowercase()),
            "--rotate" => {
                let v = value("--rotate")?;
                out.options.rotate = Some(v.parse().map_err(|_| Usage(format!("--rotate: \"{v}\" is not 90, 180 or 270")))?);
            }
            "--speed" => out.options.speed = Some(number("--speed", value("--speed")?)?),
            "--volume" => out.options.volume = Some(number("--volume", value("--volume")?)?),
            "--fade-in" => out.options.fade_in = Some(number("--fade-in", value("--fade-in")?)?),
            "--fade-out" => out.options.fade_out = Some(number("--fade-out", value("--fade-out")?)?),
            "--look" => out.options.look = Some(value("--look")?.to_lowercase()),
            "--music" => out.options.music = Some(PathBuf::from(value("--music")?)),
            "--music-volume" => out.options.music_volume = Some(number("--music-volume", value("--music-volume")?)?),
            "--watermark" => out.options.watermark = Some(PathBuf::from(value("--watermark")?)),
            "--watermark-size" => out.options.watermark_size = Some(number("--watermark-size", value("--watermark-size")?)?),
            "--trim" => {
                let v = value("--trim")?;
                let (start, end) = parse_range(&v).ok_or_else(|| Usage(format!("--trim: \"{v}\" is not start-end, e.g. 0:05-0:20")))?;
                out.options.trim.push(Range { start: start.unwrap_or(0.0), end });
            }
            flag if flag.starts_with("--") => return Err(Usage(format!("Unknown option {flag}. Run `mpegio --help`."))),
            word => {
                out.words.push(word.to_owned());
                out.paths.push(PathBuf::from(word));
            }
        }
    }
    Ok(out)
}

/// The media files among `paths` (folders are searched); reports what was skipped.
fn collect(paths: &[PathBuf]) -> Result<Vec<mpegio_core::FileEntry>, Usage> {
    if paths.is_empty() {
        return Err(Usage("No files given.".into()));
    }
    let report = inspect_paths(paths, &InspectLimits::default());
    for s in &report.skipped {
        eprintln!("skipped {} ({:?})", s.path.display(), s.reason);
    }
    if report.truncated {
        eprintln!("only the first {} files are used", report.files.len());
    }
    if report.files.is_empty() {
        return Err(Usage("No images, videos or audio files found there.".into()));
    }
    Ok(report.files)
}

fn convert(args: &[String]) -> Result<bool, Usage> {
    let a = parse(args)?;
    if a.options.to.is_empty() {
        return Err(Usage("Choose a format with --to, e.g. --to mp4 (see `mpegio formats`).".into()));
    }
    if let Some(dir) = &a.options.out_dir
        && !dir.is_dir()
    {
        return Err(Usage(format!("--out: {} is not a folder", dir.display())));
    }
    let files = collect(&a.paths)?;
    let engine = Engine::start(!a.no_gpu).map_err(Usage)?;
    let mut results = Vec::new();
    let mut ok = true;
    for (i, file) in files.iter().enumerate() {
        let label = format!("[{}/{}] {}", i + 1, files.len(), file.name);
        let outcome = engine.spec(file, &a.options).and_then(|spec| {
            engine.run(spec, |f| {
                if !a.json {
                    eprint!("\r{label}  {:>3}%", (f * 100.0).round());
                    let _ = std::io::stderr().flush();
                }
            })
        });
        match outcome {
            Ok(output) => {
                if !a.json {
                    eprintln!("\r{label}  done → {}", output.display());
                }
                results.push(json!({ "input": file.path, "output": output }));
            }
            Err(error) => {
                ok = false;
                if !a.json {
                    eprintln!("\r{label}  failed: {error}");
                }
                results.push(json!({ "input": file.path, "error": error }));
            }
        }
    }
    if a.json {
        println!("{}", serde_json::to_string_pretty(&results).unwrap_or_default());
    }
    Ok(ok)
}

/// What `info` reports per file (shared with the MCP server).
pub fn describe(toolchain: Option<&mpegio_core::Toolchain>, file: &mpegio_core::FileEntry) -> serde_json::Value {
    let mut v = json!({ "path": file.path, "name": file.name, "kind": kind_name(file.kind), "sizeBytes": file.size_bytes });
    if file.kind == MediaKind::Image {
        // Decoded (orientation applied), so the size is the one edits and presets work with.
        if let Ok(decoded) = mpegio_core::photo::decode(toolchain, &file.path) {
            v["width"] = json!(decoded.image.width());
            v["height"] = json!(decoded.image.height());
        }
        return v;
    }
    if let Some(tc) = toolchain
        && let Ok(info) = probe(tc, &file.path)
    {
        v["durationSecs"] = json!(info.duration_secs);
        if let Some(video) = &info.video {
            let (w, h) = video.display_size();
            v["video"] = json!({ "codec": video.codec, "width": w, "height": h, "fps": video.fps });
        }
        if let Some(audio) = &info.audio {
            v["audio"] = serde_json::to_value(audio).unwrap_or_default();
        }
    }
    v
}

fn info(args: &[String]) -> Result<bool, Usage> {
    let a = parse(args)?;
    let files = collect(&a.paths)?;
    let toolchain = engine::locate_toolchain();
    let all: Vec<_> = files.iter().map(|f| describe(toolchain.as_ref(), f)).collect();
    if a.json {
        println!("{}", serde_json::to_string_pretty(&all).unwrap_or_default());
        return Ok(true);
    }
    for v in &all {
        let mut line = format!("{}  {}  {:.1} MB", v["name"].as_str().unwrap_or(""), v["kind"].as_str().unwrap_or(""), v["sizeBytes"].as_f64().unwrap_or(0.0) / 1e6);
        if let Some(d) = v["durationSecs"].as_f64() {
            line += &format!("  {d:.1} s");
        }
        if v["width"].is_u64() {
            line += &format!("  {}×{}", v["width"], v["height"]);
        }
        if v["video"].is_object() {
            line += &format!("  {} {}×{}", v["video"]["codec"].as_str().unwrap_or(""), v["video"]["width"], v["video"]["height"]);
        }
        if v["audio"].is_object() {
            line += &format!("  {}", v["audio"]["codec"].as_str().unwrap_or(""));
        }
        println!("{line}");
    }
    Ok(true)
}

fn formats(args: &[String]) -> Result<bool, Usage> {
    let a = parse(args)?;
    let kinds: Vec<MediaKind> = match a.words.first().map(String::as_str) {
        None => vec![MediaKind::Image, MediaKind::Video, MediaKind::Audio],
        Some("image" | "images") => vec![MediaKind::Image],
        Some("video" | "videos") => vec![MediaKind::Video],
        Some("audio") => vec![MediaKind::Audio],
        Some(other) => return Err(Usage(format!("formats: \"{other}\" — use image, video or audio"))),
    };
    if a.json {
        let v: serde_json::Map<_, _> = kinds.iter().map(|&k| (kind_name(k).to_owned(), serde_json::to_value(Catalog::get().kind(k)).unwrap_or_default())).collect();
        println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
        return Ok(true);
    }
    for k in kinds {
        let cat = Catalog::get().kind(k);
        println!("{} (from: {})", kind_name(k).to_uppercase(), cat.inputs.join(" "));
        for t in &cat.targets {
            let q: Vec<_> = t.qualities.iter().map(|q| q.id.as_str()).collect();
            println!("  {:<10} {:<34} quality: {}", t.id, t.hint, q.join(", "));
        }
        println!();
    }
    Ok(true)
}

fn presets(args: &[String]) -> Result<bool, Usage> {
    let a = parse(args)?;
    let all = SocialPresets::get();
    if a.json {
        println!("{}", serde_json::to_string_pretty(all).unwrap_or_default());
        return Ok(true);
    }
    for p in &all.platforms {
        println!("{}", p.name);
        for s in &p.presets {
            println!("  {:<28} {:<24} {} × {}", format!("{}/{}", p.id, s.id), s.label, s.width, s.height);
        }
    }
    Ok(true)
}

