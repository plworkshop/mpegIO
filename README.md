<a href="https://github.com/plworkshop/mpegIO/releases/latest">
  <img src="site/media/readme-hero.webp" width="100%" alt="mpegIO — Drop it. Convert it. Video, photo and audio converter and editor for Windows">
</a>

<p align="center">
  <a href="https://github.com/plworkshop/mpegIO/releases/latest">
    <img src="site/media/download-button.png" height="64" alt="Download mpegIO for Windows (.exe)">
  </a>
</p>

<p align="center">
  <a href="https://github.com/plworkshop/mpegIO/releases/latest"><img src="https://img.shields.io/github/v/release/plworkshop/mpegIO?style=flat-square&color=FF5A1F&label=release" alt="Latest release"></a>
  <a href="https://github.com/plworkshop/mpegIO/releases"><img src="https://img.shields.io/github/downloads/plworkshop/mpegIO/total?style=flat-square&color=2a2a2e" alt="Downloads"></a>
  <img src="https://img.shields.io/badge/platform-Windows%2011%20x64-2a2a2e?style=flat-square" alt="Windows 11 x64">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0-2a2a2e?style=flat-square" alt="GPL-3.0"></a>
</p>

<p align="center">
  <b>Convert and edit video, photos and audio — open source, offline, no ads, no watermarks.</b><br>
  Drop any file, edit fast, export everywhere.
</p>

<p align="center">
  <a href="https://plworkshop.github.io/mpegIO/">Website</a> ·
  <a href="#features">Features</a> ·
  <a href="docs/cli.md">CLI &amp; AI agents</a> ·
  <a href="https://ko-fi.com/O5O81WN4E4">Support on Ko-fi</a>
</p>

## Why

Most "free converters" upload your files to a server, cover them in ads or stamp a watermark on
the result. mpegIO runs entirely on your computer, on top of FFmpeg, inside an interface that
is pleasant to use. It is open source under the GPL.

## Features

### Convert anything, in batches

<img src="site/media/demo.webp" width="100%" alt="Four files dropped in, MP4 picked, converted, Show in folder">

- Video → MP4 (H.264 / HEVC), WebM, MOV (ProRes), GIF, MKV, MP3
- Photos → JPG, PNG, WebP, AVIF, TIFF, BMP — from HEIC, AVIF, WebP and camera RAW (DNG, CR3, NEF, ARW, RAF…)
- Audio → MP3, WAV, AAC, FLAC, OGG, Opus, AIFF
- GPU encoding (NVIDIA, Intel, AMD) with automatic fallback; never overwrites your files
- Location data removed by default

### Edit video

<img src="site/media/edit-video.webp" width="100%" alt="Video editor: cut a piece out of the timeline, add a second clip on a new track, fade it in, play">

- Timeline: split, trim, reorder, speed 0.25–4×, extra video and audio tracks, picture-in-picture
- Looks (Cinematic, Vintage, Noir, VHS…), film grain, vignette, lens effects
- Crop for every platform, text and captions (.srt / .vtt), crossfades, slides, zooms, fades
- Voice clean-up, noise reduction, EQ, voice-over recording

### Edit photos

<img src="site/media/edit-photo.webp" width="100%" alt="Photo editor: crop for an Instagram 4:5 post, straighten, exposure and contrast, an S-curve, hold to compare with the original, export">

- Crop for X, Instagram, LinkedIn, YouTube, TikTok, Facebook, Pinterest, Reddit, Discord — or free
- Straighten, rotate, flip, resize
- Exposure, contrast, highlights, shadows, temperature, curves, noise reduction, grain
- Live preview with the exact export math; hold to compare; wide-gamut (Display P3) photos stay wide

### Audio editor
- Multitrack mixing, fades, pitch shift, loudness normalisation (−14 LUFS)

### Also
- Projects and sessions — pick up where you left off
- "Convert with mpegIO" in the Explorer right-click menu
- `mpegio` command line and an MCP server, so AI agents can convert and edit for you
- Dark and light themes

<table>
  <tr>
    <td><img src="site/media/photo-adjust-light.webp" alt="Photo adjustments, light theme"></td>
    <td><img src="site/media/video-light.webp" alt="Video editor, light theme"></td>
  </tr>
</table>

## Install

Download `mpegIO_x.y.z_x64-setup.exe` from the [latest release](https://github.com/plworkshop/mpegIO/releases/latest) and run it.
It installs for your user only (no admin rights) and updates itself when you allow it.

> The installer is not code-signed yet, so Windows SmartScreen may say "Windows protected your
> PC". Click **More info → Run anyway**.

Windows 11, x64 (Windows 10 with WebView2 should work too). macOS on Apple Silicon is next.

## Privacy

No account, no telemetry, no uploads. The app only goes online to check for updates (you can
turn that off). Crash reports stay on your computer, without file names or paths.

## Roadmap & docs

[Roadmap](docs/ROADMAP.md) · [Architecture](docs/ARCHITECTURE.md) · [Design system](docs/DESIGN.md) · [Security](SECURITY.md)

## Build from source

Requirements: Node 22+, Rust (stable, via rustup), Visual Studio Build Tools with C++ (Windows).

```sh
npm install
npm run setup        # once: downloads the pinned FFmpeg build (~120 MB, SHA-256 checked)
npm run dev          # UI only, in the browser (http://localhost:1420)
npm run tauri dev    # full desktop app
```

## Command line and AI agents

`mpegio` converts and edits from a terminal, and `mpegio mcp` lets AI agents (Claude and
others, via MCP) do the same inside folders you allow — see [docs/cli.md](docs/cli.md).

Build the installer with the command line included: `npm run build:app` (plain `tauri build`
leaves `mpegio` out).

## Checks

```sh
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo deny check     # vulnerabilities, licenses, sources  (cargo install cargo-deny --locked)
npm run audit:js     # npm vulnerabilities + registry signatures
```

## Code signing

Builds are unsigned by default. `npm run build:signed` adds a signing step
(`scripts/sign.mjs`) that uses Azure Trusted Signing (`MPEGIO_SIGN=azure`) or a certificate from
the Windows store (`MPEGIO_SIGN=cert`); see the script header for the variables. Needs the Windows SDK
(`signtool.exe`).

## Releases and updates

`MPEGIO_REPO=plworkshop/mpegIO npm run release -- "what changed"` builds the installer, signs the update
(key: `~/.mpegio-release-keys/updater.key`, keep it secret and backed up) and writes
`target/release/bundle/latest.json`. Upload both to a GitHub release tagged `v<version>`.

## License

GPL-3.0-or-later.
