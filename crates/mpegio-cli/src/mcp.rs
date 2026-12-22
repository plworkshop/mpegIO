//! `mpegio mcp`: a Model Context Protocol server on stdin / stdout (JSON-RPC, one message
//! per line), so AI agents (Claude Desktop, Claude Code, …) can convert, crop and edit media.
//!
//! An agent can be talked into things by what it reads, so the server is deliberately
//! narrow:
//! - It only touches files inside the folders it was started with (`--allow`, default: the
//!   current folder). Paths are resolved (`..`, links) before the check; network and device
//!   paths are refused before any file system call (on Windows, merely looking at
//!   `\\server\share` can send the user's credentials to that server).
//! - It only reads media files, and only writes new files: outputs never overwrite anything.
//! - No shell, no arbitrary FFmpeg arguments: only mpegIO's own formats, presets and edits.

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use mpegio_core::{Catalog, InspectLimits, MediaKind, SocialPresets, inspect_paths};
use serde_json::{Value, json};

use crate::Usage;
use crate::engine::{ConvertOptions, Engine, kind_name, locate_toolchain};

/// Protocol revisions this server speaks (newest first).
const PROTOCOL_VERSIONS: [&str; 3] = ["2025-06-18", "2025-03-26", "2024-11-05"];
/// Most files one tool call may touch.
const MAX_FILES: usize = 50;

struct Server {
    roots: Vec<PathBuf>,
    engine: Option<Engine>,
}

pub fn serve(args: &[String]) -> Result<bool, Usage> {
    let mut roots = Vec::new();
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--allow" => {
                let dir = it.next().ok_or_else(|| Usage("--allow needs a folder".into()))?;
                roots.push(PathBuf::from(dir));
            }
            other => return Err(Usage(format!("mcp: unknown option {other} (only --allow <folder>)"))),
        }
    }
    if roots.is_empty() {
        roots.push(std::env::current_dir().map_err(|e| Usage(e.to_string()))?);
    }
    let roots = roots
        .into_iter()
        .map(|r| {
            if !is_local(&r) {
                return Err(Usage(format!("--allow: {} is not a local folder", r.display())));
            }
            r.canonicalize().ok().map(plain).filter(|c| c.is_dir()).ok_or_else(|| Usage(format!("--allow: {} is not a folder", r.display())))
        })
        .collect::<Result<Vec<_>, _>>()?;
    for r in &roots {
        eprintln!("mpegio mcp: allowed folder {}", r.display());
    }

    let mut server = Server { roots, engine: None };
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let reply = match serde_json::from_str::<Value>(&line) {
            Ok(message) => server.handle(&message),
            Err(_) => Some(error(Value::Null, -32700, "Parse error")),
        };
        if let Some(reply) = reply {
            send(&reply);
        }
    }
    Ok(true)
}

/// One JSON-RPC message per line on stdout (replies and progress notifications).
fn send(message: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{message}");
    let _ = out.flush();
}

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn text(content: &Value, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": serde_json::to_string_pretty(content).unwrap_or_default() }], "isError": is_error })
}

impl Server {
    /// A reply for requests; None for notifications.
    fn handle(&mut self, message: &Value) -> Option<Value> {
        let method = message.get("method").and_then(Value::as_str).unwrap_or("");
        let Some(id) = message.get("id").cloned() else {
            return None; // notifications (initialized, cancelled, …) need no answer
        };
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        Some(match method {
            "initialize" => {
                let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or("");
                let version = PROTOCOL_VERSIONS.iter().find(|v| **v == asked).copied().unwrap_or(PROTOCOL_VERSIONS[0]);
                result(
                    id,
                    json!({
                        "protocolVersion": version,
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "mpegio", "title": "mpegIO", "version": env!("CARGO_PKG_VERSION") },
                        "instructions": format!(
                            "Converts, crops and edits images, video and audio with mpegIO. Files must be inside: {}. Outputs are new files (never overwritten) next to the input unless outDir is given.",
                            self.roots.iter().map(|r| r.display().to_string()).collect::<Vec<_>>().join(", ")
                        ),
                    }),
                )
            }
            "ping" => result(id, json!({})),
            "tools/list" => result(id, json!({ "tools": tools() })),
            "tools/call" => {
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                // The client may ask for progress: notifications/progress with its token.
                let token = params.get("_meta").and_then(|m| m.get("progressToken")).cloned();
                match self.call(name, &args, token.as_ref()) {
                    Ok(v) => result(id, text(&v, false)),
                    Err(Call::Tool(e)) => result(id, text(&json!({ "error": e }), true)),
                    Err(Call::Unknown) => error(id, -32602, &format!("Unknown tool: {name}")),
                }
            }
            _ => error(id, -32601, "Method not found"),
        })
    }

    fn call(&mut self, name: &str, args: &Value, progress: Option<&Value>) -> Result<Value, Call> {
        match name {
            "list_formats" => {
                let kinds = [MediaKind::Image, MediaKind::Video, MediaKind::Audio];
                let out: serde_json::Map<_, _> = kinds
                    .iter()
                    .map(|&k| {
                        let cat = Catalog::get().kind(k);
                        let targets: Vec<_> = cat
                            .targets
                            .iter()
                            .map(|t| json!({ "id": t.id, "description": t.hint, "qualities": t.qualities.iter().map(|q| &q.id).collect::<Vec<_>>() }))
                            .collect();
                        (kind_name(k).to_owned(), json!({ "inputs": cat.inputs, "targets": targets }))
                    })
                    .collect();
                Ok(Value::Object(out))
            }
            "list_presets" => Ok(json!(
                SocialPresets::get()
                    .platforms
                    .iter()
                    .flat_map(|p| p.presets.iter().map(move |s| json!({ "preset": format!("{}/{}", p.id, s.id), "label": format!("{} · {}", p.name, s.label), "width": s.width, "height": s.height })))
                    .collect::<Vec<_>>()
            )),
            "inspect_media" => {
                let files = self.files(args)?;
                let toolchain = locate_toolchain();
                Ok(json!(files.iter().map(|f| crate::describe(toolchain.as_ref(), f)).collect::<Vec<_>>()))
            }
            "convert_media" => {
                let files = self.files(args)?;
                let mut options = args.clone();
                if let Some(o) = options.as_object_mut() {
                    o.remove("paths");
                }
                let mut options: ConvertOptions = serde_json::from_value(options).map_err(|e| Call::Tool(format!("Bad options: {e}")))?;
                if let Some(dir) = &options.out_dir {
                    options.out_dir = Some(self.allowed(dir).filter(|d| d.is_dir()).ok_or_else(|| Call::Tool(format!("outDir {} is not a folder inside the allowed folders", dir.display())))?);
                }
                // Music and watermark files are paths too: same rule as the inputs.
                for (what, path) in [("music", &mut options.music), ("watermark", &mut options.watermark)] {
                    if let Some(p) = path.as_ref() {
                        *path = Some(self.allowed(p).ok_or_else(|| Call::Tool(format!("{what} {} is not inside the allowed folders (or doesn't exist)", p.display())))?);
                    }
                }
                if self.engine.is_none() {
                    self.engine = Some(Engine::start(true).map_err(Call::Tool)?);
                }
                let Some(engine) = self.engine.as_ref() else { return Err(Call::Tool("FFmpeg is not available".into())) };
                let count = files.len();
                let results: Vec<_> = files
                    .iter()
                    .enumerate()
                    .map(|(i, f)| {
                        // Progress over all files, sent at most every 5%.
                        let mut last = -1.0f64;
                        let mut report = |fraction: f32| {
                            let Some(token) = progress else { return };
                            #[allow(clippy::cast_precision_loss)]
                            let done = (i as f64 + f64::from(fraction)) / count as f64;
                            if done - last < 0.05 && fraction < 1.0 {
                                return;
                            }
                            last = done;
                            send(&json!({
                                "jsonrpc": "2.0",
                                "method": "notifications/progress",
                                "params": { "progressToken": token, "progress": done, "total": 1.0, "message": format!("{} ({}/{count})", f.name, i + 1) },
                            }));
                        };
                        engine.spec(f, &options).and_then(|spec| engine.run(spec, &mut report))
                    })
                    .zip(&files)
                    .map(|(outcome, f)| match outcome {
                        Ok(output) => json!({ "input": f.path, "output": output }),
                        Err(e) => json!({ "input": f.path, "error": e }),
                    })
                    .collect();
                Ok(json!(results))
            }
            _ => Err(Call::Unknown),
        }
    }

    /// The media files named in `args.paths` — every one inside the allowed folders.
    fn files(&self, args: &Value) -> Result<Vec<mpegio_core::FileEntry>, Call> {
        let paths: Vec<&str> = args
            .get("paths")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .filter(|p: &Vec<&str>| !p.is_empty())
            .ok_or_else(|| Call::Tool("Give \"paths\": a list of files or folders".into()))?;
        if paths.len() > MAX_FILES {
            return Err(Call::Tool(format!("At most {MAX_FILES} paths per call")));
        }
        let resolved = paths
            .iter()
            .map(|p| self.allowed(Path::new(p)).ok_or_else(|| Call::Tool(format!("{p} is not inside the allowed folders (or doesn't exist)"))))
            .collect::<Result<Vec<_>, _>>()?;
        let report = inspect_paths(&resolved, &InspectLimits { max_files: MAX_FILES, max_depth: 2 });
        // A folder may hold links that lead elsewhere: every found file is checked too.
        let files: Vec<_> = report.files.into_iter().filter(|f| self.allowed(&f.path).is_some()).collect();
        if files.is_empty() {
            return Err(Call::Tool("No images, videos or audio files found there".into()));
        }
        Ok(files)
    }

    /// `path` resolved, if it exists and lies inside an allowed folder.
    fn allowed(&self, path: &Path) -> Option<PathBuf> {
        let path = if path.is_absolute() { path.to_path_buf() } else { self.roots.first()?.join(path) };
        // Before any file system call: never resolve a network or device path.
        if !is_local(&path) {
            return None;
        }
        let real = plain(path.canonicalize().ok()?);
        self.roots.iter().any(|r| real.starts_with(r)).then_some(real)
    }
}

/// `\\?\C:\…` (what resolving gives on Windows) as plain `C:\…`, for readable answers.
fn plain(path: PathBuf) -> PathBuf {
    let plain = path.to_string_lossy().strip_prefix(r"\\?\").filter(|rest| rest.as_bytes().get(1) == Some(&b':')).map(PathBuf::from);
    plain.unwrap_or(path)
}

enum Call {
    Tool(String),
    Unknown,
}

/// A path on a local drive (Windows: `C:\…` or `\\?\C:\…`); see the desktop app's project
/// loading for why network paths must never be touched.
fn is_local(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        match path.components().next() {
            Some(Component::Prefix(p)) => matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)),
            _ => false,
        }
    }
    #[cfg(not(windows))]
    {
        path.is_absolute()
    }
}

fn tools() -> Value {
    let paths = json!({ "type": "array", "items": { "type": "string" }, "description": "Files or folders (folders are searched two levels deep), inside the allowed folders.", "maxItems": MAX_FILES });
    json!([
        {
            "name": "list_formats",
            "title": "List formats",
            "description": "Formats mpegIO can convert to, per kind of input (image, video, audio), with their quality levels.",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "list_presets",
            "title": "List social presets",
            "description": "Social-network sizes (\"platform/preset\", e.g. instagram/story) usable as the preset option of convert_media: a centered crop to the preset's aspect ratio, scaled down to its size. Never scaled up: a smaller source keeps its own pixels (a 1280x720 video as 1080x1920 gives 406x720). To get a video at exactly the preset's size, uncropped, add background to convert_media.",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "inspect_media",
            "title": "Inspect media",
            "description": "Kind, size, duration, resolution and codecs of media files.",
            "inputSchema": { "type": "object", "properties": { "paths": paths }, "required": ["paths"] },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "convert_media",
            "title": "Convert / edit media",
            "description": "Converts and edits video, images and audio on this computer. Use it for requests like: make a GIF from a video; trim or cut a video; compress a video for Discord or Telegram (to mp4, quality 720p; it cannot aim for an exact file size); fit a video into an Instagram story with a blurred background (preset + background blur); resize for social networks; extract the audio as MP3; convert HEIC to JPG or MOV to MP4; speed up or slow down a video; add music or a logo; even out the loudness of a recording. Edits, combined freely in one call: crop to a social preset, or the whole video on a black or blurred background with adjustable size (scale) and rounded corners (radius); rotate, flip; trim (keep one or more parts); speed; volume, mute, loudness normalization; fades; colour looks (e.g. cinematic, vintage, noir); background music; a PNG watermark. Images take only preset, rotate and flip; backgrounds, looks and watermarks are for video. Writes new files (never overwrites) and returns their paths.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "paths": paths,
                    "to": { "type": "string", "description": "Target format id from list_formats, e.g. mp4, webm, gif, jpg, png, webp, mp3, wav." },
                    "quality": { "type": "string", "description": "Quality id from list_formats; default: the best." },
                    "outDir": { "type": "string", "description": "Output folder inside the allowed folders; default: next to each input." },
                    "preset": { "type": "string", "description": "platform/preset from list_presets (images, video): cropped to its shape, scaled down to its size, never up." },
                    "background": { "type": "string", "enum": ["black", "blur"], "description": "With preset (video): instead of cropping, put the whole video on a black background or on a blurred copy of itself. The result is exactly the preset's size." },
                    "scale": { "type": "number", "minimum": 0.25, "maximum": 4, "description": "With background: size of the video on it. 1 (default) = the whole video fits the frame; larger is cut off at the frame's edges." },
                    "radius": { "type": "number", "minimum": 0, "maximum": 0.5, "description": "With background: rounded corners of the video, showing the background. Radius as a fraction of the shorter side of its visible part: 0 (default) = square, 0.05 = slightly rounded, 0.5 = fully round." },
                    "rotate": { "type": "integer", "enum": [90, 180, 270] },
                    "flip": { "type": "string", "enum": ["h", "v", "hv"] },
                    "trim": { "type": "array", "description": "Parts to keep, in order (video, audio). Seconds; omit end for 'to the end'.", "items": { "type": "object", "properties": { "start": { "type": "number", "minimum": 0 }, "end": { "type": "number", "minimum": 0 } } } },
                    "speed": { "type": "number", "minimum": 0.25, "maximum": 4 },
                    "volume": { "type": "number", "minimum": 0, "maximum": 2 },
                    "mute": { "type": "boolean" },
                    "normalize": { "type": "boolean", "description": "Even out loudness to −14 LUFS." },
                    "fadeIn": { "type": "number", "minimum": 0, "maximum": 30 },
                    "fadeOut": { "type": "number", "minimum": 0, "maximum": 30 },
                    "stripMetadata": { "type": "boolean", "description": "Drop date and camera info (location is always dropped)." },
                    "look": { "type": "string", "enum": ["original", "vivid", "warm", "cool", "mono", "vintage", "cinematic", "fade", "noir", "vhs"], "description": "Colour look (video)." },
                    "music": { "type": "string", "description": "A sound file (inside the allowed folders) laid under the whole result from the start, fading in and out." },
                    "musicVolume": { "type": "number", "minimum": 0, "maximum": 1, "description": "Default 0.6." },
                    "watermark": { "type": "string", "description": "A PNG logo (inside the allowed folders) in the bottom-right corner of the whole video." },
                    "watermarkSize": { "type": "number", "minimum": 0.05, "maximum": 0.5, "description": "Logo width as a fraction of the frame width; default 0.16." }
                },
                "required": ["paths", "to"]
            },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        }
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(root: &Path) -> Server {
        Server { roots: vec![root.canonicalize().map(plain).unwrap_or_else(|_| root.to_path_buf())], engine: None }
    }

    #[test]
    fn handshake_and_tool_list() {
        let dir = std::env::temp_dir();
        let mut s = server(&dir);
        let init = s.handle(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } }));
        assert_eq!(init.as_ref().and_then(|r| r["result"]["protocolVersion"].as_str()), Some("2025-03-26"));
        assert!(s.handle(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).is_none());
        let list = s.handle(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" })).unwrap_or_default();
        let names: Vec<_> = list["result"]["tools"].as_array().map(|t| t.iter().filter_map(|x| x["name"].as_str()).collect()).unwrap_or_default();
        assert_eq!(names, ["list_formats", "list_presets", "inspect_media", "convert_media"]);
        let unknown = s.handle(&json!({ "jsonrpc": "2.0", "id": 3, "method": "nope" })).unwrap_or_default();
        assert_eq!(unknown["error"]["code"], -32601);
    }

    #[test]
    fn files_outside_the_allowed_folders_are_refused() {
        let base = std::env::temp_dir().join(format!("mpegio-mcp-{}", std::process::id()));
        let inside = base.join("inside");
        let outside = base.join("outside");
        std::fs::create_dir_all(&inside).unwrap_or_default();
        std::fs::create_dir_all(&outside).unwrap_or_default();
        std::fs::write(outside.join("secret.mp3"), b"x").unwrap_or_default();
        std::fs::write(inside.join("song.mp3"), b"x").unwrap_or_default();
        let mut s = server(&inside);

        assert!(s.allowed(&inside.join("song.mp3")).is_some());
        assert!(s.allowed(Path::new("song.mp3")).is_some(), "relative to the first allowed folder");
        assert!(s.allowed(&outside.join("secret.mp3")).is_none());
        assert!(s.allowed(&inside.join("..").join("outside").join("secret.mp3")).is_none(), "`..` is resolved first");
        #[cfg(windows)]
        assert!(s.allowed(Path::new(r"\\attacker\share\x.mp3")).is_none());

        let mut call = |p: &str| s.handle(&json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": { "name": "inspect_media", "arguments": { "paths": [p] } } }));
        let refused = call(&outside.join("secret.mp3").to_string_lossy()).unwrap_or_default();
        drop(call);
        assert_eq!(refused["result"]["isError"], true);
        let listed = s.handle(&json!({ "jsonrpc": "2.0", "id": 10, "method": "tools/call", "params": { "name": "list_formats", "arguments": {} } })).unwrap_or_default();
        assert_eq!(listed["result"]["isError"], false);
        let _ = std::fs::remove_dir_all(base);
    }
}
