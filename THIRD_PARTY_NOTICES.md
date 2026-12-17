# Third-party notices

mpegIO is free software under the GNU General Public License v3.0 or later (see `LICENSE`).
It includes the following components.

## FFmpeg 9.1 (bundled executables)

- `ffmpeg.exe` and `ffprobe.exe` — FFmpeg 9.1, "essentials" build for Windows x64 by
  gyan.dev, licensed under the **GNU GPL v3** (full text: `FFMPEG-LICENSE.txt`).
- Corresponding source code:
  - FFmpeg 9.1: <https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz>
  - Build configuration and the sources of the bundled external libraries (x264, x265,
    libvpx, libopus, libvorbis, libmp3lame, SVT-AV1, libaom, …) are listed by gyan.dev at
    <https://www.gyan.dev/ffmpeg/builds/> for this build.
- Exact archive used: `ffmpeg-9.1-essentials_build.zip`,
  SHA-256 `b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd`
  (see `scripts/fetch-ffmpeg.mjs`).
- On request we will provide a copy of the corresponding source for three years from the
  date of each mpegIO release, as required by the GPL.

FFmpeg runs as a separate program; mpegIO does not link against it.

## Rust and JavaScript libraries (compiled in)

The full list with versions is in `Cargo.lock` and `package-lock.json`. All are under
licenses compatible with the GPL (MIT, Apache-2.0, BSD, ISC, Zlib, MPL-2.0, Unicode, IJG, LGPL-2.1 …),
enforced by `cargo deny` (`deny.toml`). Notable ones:

| Component | License | Use |
|---|---|---|
| rawler (dnglab) | LGPL-2.1 (used under GPL-3.0, as LGPL-2.1 §3 allows) | camera RAW decoding and development |
| Tauri | MIT / Apache-2.0 | desktop shell |
| image, png, tiff, zune-jpeg, image-webp | MIT / Apache-2.0 | image decoding / encoding |
| jpeg-encoder | MIT / Apache-2.0 + IJG | JPEG encoding |
| libwebp (via libwebp-sys, webp) | BSD-3-Clause (libwebp), MIT | WebP encoding |
| ravif, rav1e | BSD | AVIF encoding (transparent images) |
| moxcms | BSD-3-Clause / Apache-2.0 | color management (ICC) |
| React, Motion, lucide-react | MIT / ISC | user interface |
| Geist, Geist Mono | SIL Open Font License 1.1 | typefaces |

## Website

`site/vendor/lenis.min.js` — [Lenis](https://github.com/darkroomengineering/lenis) 1.3.31
(smooth scrolling), MIT License (`site/vendor/LENIS-LICENSE.txt`).

## Demo media (website and README only, not in the app)

The screenshots and demo videos under `site/media/` show stock footage from
[Pexels](https://www.pexels.com/), used under the [Pexels License](https://www.pexels.com/license/):
photos 12421067 and 40619276, videos 9624491 and 12016294 (pexels.com/photo/… and
pexels.com/video/…). The sunset scene was generated with FFmpeg.
