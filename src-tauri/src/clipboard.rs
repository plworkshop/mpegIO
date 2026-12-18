//! Puts finished files on the clipboard the way Explorer's Copy does (a file list, so Ctrl+V
//! attaches them in chat apps and pastes copies in Explorer). A single still image also goes
//! on as a picture (PNG + DIB), so it pastes into places that take images but not files.

use std::path::{Path, PathBuf};

/// Largest picture put on the clipboard as pixels (the file itself always goes).
#[cfg_attr(not(windows), allow(dead_code))] // Windows puts files on the clipboard itself
const MAX_PICTURE_PIXELS: u64 = 40_000_000;

/// Pixels of a still image, ready for the clipboard: PNG bytes and a bottom-up BGRA DIB.
#[cfg_attr(not(windows), allow(dead_code))] // Windows puts files on the clipboard itself
struct Picture {
    png: Vec<u8>,
    dib: Vec<u8>,
}

/// Reads `path` as a still image (by its extension); None if it isn't one or can't be read.
#[cfg_attr(not(windows), allow(dead_code))] // Windows puts files on the clipboard itself
fn picture(path: &Path) -> Option<Picture> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "webp" | "bmp" | "tif" | "tiff") {
        return None;
    }
    let mut reader = image::ImageReader::open(path).ok()?.with_guessed_format().ok()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(512 * 1024 * 1024);
    reader.limits(limits);
    let (w, h) = reader.into_dimensions().ok()?;
    if u64::from(w) * u64::from(h) > MAX_PICTURE_PIXELS {
        return None;
    }
    let rgba = image::ImageReader::open(path).ok()?.with_guessed_format().ok()?.decode().ok()?.into_rgba8();

    let mut png = Vec::new();
    image::DynamicImage::ImageRgba8(rgba.clone())
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .ok()?;

    // BITMAPINFOHEADER (40 bytes) + 32-bit BGRA rows, bottom-up.
    let (w, h) = rgba.dimensions();
    let mut dib = Vec::with_capacity(40 + (w as usize) * (h as usize) * 4);
    dib.extend_from_slice(&40u32.to_le_bytes());
    dib.extend_from_slice(&(w as i32).to_le_bytes());
    dib.extend_from_slice(&(h as i32).to_le_bytes());
    dib.extend_from_slice(&1u16.to_le_bytes()); // planes
    dib.extend_from_slice(&32u16.to_le_bytes()); // bits per pixel
    dib.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
    dib.extend_from_slice(&(w * h * 4).to_le_bytes());
    dib.extend_from_slice(&[0; 16]); // resolution, palette
    for row in rgba.rows().rev() {
        for p in row {
            dib.extend_from_slice(&[p[2], p[1], p[0], p[3]]);
        }
    }
    Some(Picture { png, dib })
}

/// `DROPFILES` header + the paths as wide strings, each null-terminated, then one more null.
#[cfg_attr(not(windows), allow(dead_code))] // Windows puts files on the clipboard itself
fn drop_files(paths: &[PathBuf]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&20u32.to_le_bytes()); // pFiles: offset of the list
    out.extend_from_slice(&[0; 8]); // pt
    out.extend_from_slice(&0u32.to_le_bytes()); // fNC
    out.extend_from_slice(&1u32.to_le_bytes()); // fWide
    for p in paths {
        for unit in p.as_os_str().to_string_lossy().encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        out.extend_from_slice(&[0, 0]);
    }
    out.extend_from_slice(&[0, 0]);
    out
}

/// Copies `paths` (all existing files) to the clipboard.
#[cfg(windows)]
pub fn copy_files(paths: &[PathBuf]) -> Result<(), String> {
    use windows_sys::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW, SetClipboardData};
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
    use windows_sys::Win32::System::Ole::{CF_DIB, CF_HDROP};

    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let pic = if paths.len() == 1 { picture(&paths[0]) } else { None };

    // SAFETY: plain Win32 clipboard calls. Each buffer is copied into its own movable global
    // block; once SetClipboardData succeeds the system owns the block, otherwise we free it.
    unsafe {
        let put = |format: u32, bytes: &[u8]| -> bool {
            let mem = GlobalAlloc(GMEM_MOVEABLE, bytes.len());
            if mem.is_null() {
                return false;
            }
            let dst = GlobalLock(mem).cast::<u8>();
            if dst.is_null() {
                GlobalFree(mem);
                return false;
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), dst, bytes.len());
            GlobalUnlock(mem);
            if SetClipboardData(format, mem).is_null() {
                GlobalFree(mem);
                return false;
            }
            true
        };

        // Another app may hold the clipboard for a moment.
        let mut opened = false;
        for _ in 0..10 {
            if OpenClipboard(std::ptr::null_mut()) != 0 {
                opened = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        if !opened {
            return Err("The clipboard is busy — try again".into());
        }
        EmptyClipboard();
        let mut ok = put(u32::from(CF_HDROP), &drop_files(paths));
        // "Copy", not "cut": pasting in Explorer must not move the file away.
        let effect = RegisterClipboardFormatW(wide("Preferred DropEffect").as_ptr());
        if effect != 0 {
            put(effect, &1u32.to_le_bytes());
        }
        if let Some(pic) = &pic {
            let png = RegisterClipboardFormatW(wide("PNG").as_ptr());
            if png != 0 {
                put(png, &pic.png);
            }
            ok &= put(u32::from(CF_DIB), &pic.dib);
        }
        CloseClipboard();
        if ok { Ok(()) } else { Err("Couldn't put the file on the clipboard".into()) }
    }
}

/// macOS: Finder-style file copy through AppleScript (`osascript`, part of the system). The
/// paths go in as arguments, never into the script text, so a name can't change the script.
/// A single picture is put on as an image too, so it pastes where only images are accepted.
#[cfg(target_os = "macos")]
pub fn copy_files(paths: &[PathBuf]) -> Result<(), String> {
    let run = |script: &str| {
        std::process::Command::new("/usr/bin/osascript")
            .arg("-e")
            .arg(script)
            .args(paths)
            .output()
            .is_ok_and(|o| o.status.success())
    };
    // One picture: its image data (in its own format) plus the file, like ⌘C on it in Finder.
    let class = (paths.len() == 1)
        .then(|| paths[0].extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase))
        .flatten()
        .and_then(|ext| match ext.as_str() {
            "png" => Some("PNGf"),
            "jpg" | "jpeg" => Some("JPEG"),
            "tif" | "tiff" => Some("TIFF"),
            _ => None,
        });
    if let Some(class) = class {
        let script = format!(
            "on run argv\nset f to POSIX file (item 1 of argv)\nset the clipboard to {{«class furl»:f, «class {class}»:(read f as «class {class}»)}}\nend run"
        );
        if run(&script) {
            return Ok(());
        }
    }
    // Files only (videos, sounds, several files, or a picture that couldn't be read).
    if run("on run argv\nset fs to {}\nrepeat with p in argv\nset end of fs to (POSIX file (p as text))\nend repeat\nset the clipboard to fs\nend run") {
        return Ok(());
    }
    Err("Couldn't put the file on the clipboard".into())
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn copy_files(_paths: &[PathBuf]) -> Result<(), String> {
    Err("Copying files isn't available on this system yet".into())
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn drop_files_lists_wide_paths_after_the_header() {
        let bytes = drop_files(&[PathBuf::from("C:\\a.mp4"), PathBuf::from("C:\\b.jpg")]);
        assert_eq!(&bytes[..4], &20u32.to_le_bytes());
        assert_eq!(&bytes[16..20], &1u32.to_le_bytes(), "wide strings");
        let units: Vec<u16> = bytes[20..].chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        let text = String::from_utf16_lossy(&units);
        assert_eq!(text, "C:\\a.mp4\0C:\\b.jpg\0\0");
    }

    #[test]
    fn a_still_image_becomes_png_and_a_bottom_up_dib() {
        let dir = std::env::temp_dir().join(format!("mpegio-clip-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("two.png");
        let mut img = image::RgbaImage::new(2, 2);
        img.put_pixel(0, 0, image::Rgba([255, 0, 0, 255])); // top-left red
        img.put_pixel(0, 1, image::Rgba([0, 0, 255, 128])); // bottom-left blue, half alpha
        img.save(&path).unwrap();
        let pic = picture(&path).unwrap();
        assert!(pic.png.starts_with(&[0x89, b'P', b'N', b'G']));
        assert_eq!(pic.dib.len(), 40 + 2 * 2 * 4);
        // First row stored is the bottom one: blue as BGRA.
        assert_eq!(&pic.dib[40..44], &[255, 0, 0, 128]);
        // Last row stored is the top one: red as BGRA.
        assert_eq!(&pic.dib[48..52], &[0, 0, 255, 255]);
        assert!(picture(&dir.join("clip.mp4")).is_none(), "videos go as files only");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Touches the real clipboard: run by hand (`cargo test -p mpegio clipboard -- --ignored`).
    #[test]
    #[ignore]
    #[cfg(windows)]
    fn copies_a_real_file_list_and_picture() {
        let dir = std::env::temp_dir().join(format!("mpegio-clip-real-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("photo.png");
        image::RgbaImage::from_pixel(8, 4, image::Rgba([255, 90, 31, 255])).save(&path).unwrap();
        copy_files(std::slice::from_ref(&path)).unwrap();
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", "Add-Type -AssemblyName System.Windows.Forms; $d=[Windows.Forms.Clipboard]::GetDataObject(); ($d.GetFileDropList() -join ';') + '|' + $d.ContainsImage() + '|' + ($d.GetFormats() -join ',')"])
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        assert!(text.starts_with(&path.to_string_lossy().to_string()), "{text}");
        assert!(text.contains("|True|"), "a picture too: {text}");
        assert!(text.contains("PNG") && text.contains("Preferred DropEffect"), "{text}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
