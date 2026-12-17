//! `mpegio-media://` — streams loaded videos and audio to the editor's player.
//!
//! The URL carries only an opaque file id (`/<id>`, or `/proxy/<id>` for a playable copy),
//! never a path, so the UI still can't name files on disk. Byte ranges are supported, which
//! is what lets the player seek; each response is at most `CHUNK` bytes.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use mpegio_core::MediaKind;
use tauri::http::{Request, Response, StatusCode, header};
use tauri::{AppHandle, Manager};

use crate::{AppState, lock};

pub const SCHEME: &str = "mpegio-media";
const CHUNK: u64 = 4 << 20;

pub fn respond(app: &AppHandle, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let state = app.state::<AppState>();
    let path = request.uri().path().trim_start_matches('/');
    let (is_proxy, id) = path.strip_prefix("proxy/").map_or((false, path), |rest| (true, rest));
    let Ok(id) = id.parse::<u64>() else { return status(StatusCode::NOT_FOUND) };
    let file = if is_proxy {
        lock(&state.proxies).get(&id).cloned()
    } else {
        lock(&state.files).get(&id).filter(|e| e.kind != MediaKind::Image).map(|e| e.path.clone())
    };
    let Some(file) = file else { return status(StatusCode::NOT_FOUND) };
    serve(&file, request.headers().get(header::RANGE).and_then(|v| v.to_str().ok()))
        .unwrap_or_else(|_| status(StatusCode::INTERNAL_SERVER_ERROR))
}

fn serve(path: &Path, range: Option<&str>) -> std::io::Result<Response<Vec<u8>>> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    let requested = range.and_then(|r| parse_range(r, len));
    if range.is_some() && requested.is_none() {
        return Ok(Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::CONTENT_RANGE, format!("bytes */{len}"))
            .body(Vec::new())
            .unwrap_or_default());
    }
    let (start, end) = requested.unwrap_or((0, len.saturating_sub(1)));
    let end = end.min(start + CHUNK - 1);
    let mut body = Vec::new();
    if len > 0 {
        file.seek(SeekFrom::Start(start))?;
        file.take(end - start + 1).read_to_end(&mut body)?;
    }
    let partial = requested.is_some() || (len > 0 && end < len - 1);
    let mut response = Response::builder()
        .status(if partial { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK })
        .header(header::CONTENT_TYPE, mime(path))
        .header(header::ACCEPT_RANGES, "bytes")
        // The editor routes sound through Web Audio (live effects), which needs CORS. The
        // scheme only answers this app's own web view, and only for files the user loaded.
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CONTENT_LENGTH, body.len());
    if partial {
        response = response.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"));
    }
    Ok(response.body(body).unwrap_or_default())
}

fn status(code: StatusCode) -> Response<Vec<u8>> {
    Response::builder().status(code).body(Vec::new()).unwrap_or_default()
}

/// `bytes=a-b`, `bytes=a-`, `bytes=-n` → inclusive (start, end) inside `len`. One range only.
fn parse_range(value: &str, len: u64) -> Option<(u64, u64)> {
    let spec = value.trim().strip_prefix("bytes=")?;
    if spec.contains(',') || len == 0 {
        return None;
    }
    let (a, b) = spec.split_once('-')?;
    let (a, b) = (a.trim(), b.trim());
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        (len.saturating_sub(n), len - 1)
    } else {
        let start: u64 = a.parse().ok()?;
        let end = if b.is_empty() { len - 1 } else { b.parse::<u64>().ok()?.min(len - 1) };
        (start, end)
    };
    (start <= end && start < len).then_some((start, end))
}

/// What the web view should treat the file as. Chromium plays H.264 MOV as MP4 and
/// Matroska as WebM, so those get the playable type.
fn mime(path: &Path) -> &'static str {
    let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    match ext.as_str() {
        "mp4" | "m4v" | "mov" | "3gp" => "video/mp4",
        "webm" | "mkv" => "video/webm",
        "ogv" => "video/ogg",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" | "aac" => "audio/mp4",
        "flac" => "audio/flac",
        "ogg" | "opus" | "oga" => "audio/ogg",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 1000), Some((0, 999)));
        assert_eq!(parse_range("bytes=100-199", 1000), Some((100, 199)));
        assert_eq!(parse_range("bytes=900-5000", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        assert_eq!(parse_range("bytes=1000-", 1000), None);
        assert_eq!(parse_range("bytes=5-1", 1000), None);
        assert_eq!(parse_range("bytes=0-1,5-6", 1000), None);
        assert_eq!(parse_range("items=0-1", 1000), None);
    }

    #[test]
    fn serves_chunks_with_content_range() {
        let dir = std::env::temp_dir().join(format!("mpegio-media-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap_or_default();
        let path = dir.join("clip.mp4");
        std::fs::write(&path, (0..=255u8).collect::<Vec<_>>()).unwrap_or_default();

        let r = serve(&path, Some("bytes=10-19")).unwrap_or_else(|_| status(StatusCode::IM_A_TEAPOT));
        assert_eq!(r.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(r.body(), &(10..=19u8).collect::<Vec<_>>());
        assert_eq!(r.headers()[header::CONTENT_RANGE], "bytes 10-19/256");
        assert_eq!(r.headers()[header::CONTENT_TYPE], "video/mp4");
        assert_eq!(r.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");

        let whole = serve(&path, None).unwrap_or_else(|_| status(StatusCode::IM_A_TEAPOT));
        assert_eq!((whole.status(), whole.body().len()), (StatusCode::OK, 256));

        let bad = serve(&path, Some("bytes=999-")).unwrap_or_else(|_| status(StatusCode::IM_A_TEAPOT));
        assert_eq!(bad.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        let _ = std::fs::remove_dir_all(dir);
    }
}
