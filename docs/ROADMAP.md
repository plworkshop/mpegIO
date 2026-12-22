# mpegIO — Roadmap

Each checkpoint ends with a working, committed build that can be tried by hand.
Windows 11 ships first; macOS (Apple Silicon) follows on the same core.

## C0 — Foundation ✅ (core + shell done; animated UI next)
- Repo, Cargo workspace (`crates/mpegio-core` + `src-tauri`), React + Vite UI
- Design tokens (dark first, acid orange), typography (Geist), motion system
- Frameless app shell with custom title bar
- Shared format catalog + social presets (one JSON source for Rust and UI)
- Home screen: drop zone with hover / drag-over animation
- Format graph: dropped files → node → format choices (conversion simulated)

## C1 — Drop & Convert (Windows) — video, audio, images ✅
- ✅ FFmpeg as isolated processes; pinned GPL build via `scripts/fetch-ffmpeg.mjs` (SHA-256 verified)
- ✅ Probing: duration, resolution, rotation, codecs (demuxer allowlist, local files only)
- ✅ Video → MP4 (H.264), MP4 (HEVC), WebM (VP9), MOV (ProRes), GIF, MKV (remux), MP3
- ✅ Audio → MP3, WAV, AAC, FLAC, OGG, Opus, AIFF
- ✅ Hardware encoders NVENC / QSV / AMF with automatic software fallback
- ✅ Batch queue, per-file progress, cancel, never overwrite, "Show in folder", output folder choice
- ✅ Copy finished files to the clipboard (like Copy in Explorer: Ctrl+V attaches them in a chat,
  an email or a folder; a single picture also pastes as an image)
- ✅ Images → JPG, PNG, WebP, AVIF, TIFF, BMP from JPG / PNG / WebP / GIF / TIFF / BMP / ICO / HEIC / HEIF / AVIF
- ✅ EXIF orientation applied; ICC kept (JPG / PNG / TIFF) or converted to sRGB (WebP / AVIF / BMP); EXIF + GPS not copied
- ✅ Camera RAW input (DNG, CR2, CR3, NEF, ARW, RAF, ORF, RW2, PEF, SRW and more): developed with
  rawler (demosaic, white balance, camera colour matrix, sRGB), turned upright, then edited and
  exported like any photo. Parser isolated (panics become "can't develop"), 400 MB / 250 MP caps
- ✅ Metadata: EXIF kept in JPG / PNG (orientation reset, GPS wiped by default); video location tags removed by default
- ✅ AVIF with transparency through FFmpeg / libaom too (alpha as a second monochrome AV1
  image): ~0.2 s instead of many seconds; the pure-Rust encoder stays as the fallback without FFmpeg
- ✅ Bundle FFmpeg in the installer (`externalBin`) + ship FFmpeg license and source offer (GPL)
- ✅ Thumbnails for dropped files (photo, video frame)

## C2 — Image Studio — first version ✅
- ✅ Entry: "Edit" drawer that slides out from under the images' source card
- ✅ Crop with social presets (X, Instagram, LinkedIn, YouTube, TikTok, Facebook, Pinterest, Reddit, Discord), free crop, original
- ✅ Batch: one framing + color for all photos, per-photo crop position via the filmstrip
- ✅ Rotate 90°, flip; scale down to the preset size (never up)
- ✅ Color: exposure, contrast, highlights, shadows, temperature, tint, saturation, vibrance
- ✅ Tone curves: RGB master + per-channel, monotone (no overshoot)
- ✅ Detail: luminance noise reduction, color noise reduction, film grain
- ✅ Smooth photo switching (directional slide), neighbors prefetched
- ✅ Smooth zoom (wheel / pinch toward the cursor, double-click fit ↔ 100%, controls, Ctrl +/−/0/1) and pan; sharp canvas at any zoom
- ✅ Live WebGL preview with the exact export math (Rust reference, GLSL port)
- ✅ Undo / redo, hold-to-compare, export to same format or JPG / PNG / WebP / AVIF with preset-named files
- ✅ Straighten ±45° (after quarter turns and flips): the crop becomes the largest one with no
  empty corners; same rotation in the preview shader and the export (bilinear, transparent outside)
- ✅ Size without a preset: longest side 3840 / 2560 / 1920 / 1080 px, never enlarged; the
  resulting size is shown
- ✅ Edge handles on the crop frame (one side at a time; locked shapes grow evenly)
- ✅ Wide gamut kept through edits: photos with a wider RGB profile than sRGB (Display P3 from
  phones, Adobe RGB) are edited in their own space and keep the profile in JPG / PNG / TIFF
  (WebP / AVIF are converted to sRGB, as before). The on-screen preview stays sRGB
- ⏳ Shared-math test: render the shader headless and compare with Rust output

## SEC — Security audit (gate before v1.0; repeated before C7 and C8 releases)
First audit done December 2026 — see `docs/security-audit-2026-12.md` (1 high and 1 medium fixed;
signing / updates remain the release blocker).
Focused on the places that matter most — see `SECURITY.md` for the threat model:
1. Untrusted media parsing (FFmpeg, image decoders): fuzz key inputs, decoder allowlist,
   worker-process isolation, resource limits (decompression bombs, huge dimensions)
2. Tauri IPC boundary: capabilities, CSP, every command validates its input in Rust
3. File system: output paths, overwrite rules, path traversal, symlinks / junctions
4. Supply chain: `cargo deny`, `npm audit`, lockfiles, FFmpeg build provenance, SBOM
5. Update + release chain: signed updater manifests, Authenticode / notarization, key handling
6. Shell integration: Explorer context-menu registry entries, argument quoting
7. Privacy: offline by default, crash reports without file names or paths
Deliverable: written report with findings ranked by severity, all high/critical fixed before release.

## C3 — Windows v1.0 release — in progress
- ✅ NSIS installer (per user, no admin), FFmpeg 9.1 + licenses bundled
- ✅ Explorer "Convert with mpegIO" for all supported files (generated from the catalog)
- ✅ Open files from Explorer / command line; multi-select batched; single instance
- ✅ Settings: default output folder (remembered), metadata (keep date/camera, remove location), GPU on/off
- ✅ File previews in the format graph (photo, video frame)
- ✅ Light theme (System / Dark / Light, remembered); all colors go through tokens
- ✅ Desktop-app layout: breadcrumbs in the title bar, status bar (engine, progress, save folder, file tray), centered graph
- ✅ Crash reports: local only, scrubbed of paths and file names; notice on next launch (view / copy / delete), Settings entry, UI error boundary
- ✅ Code signing hook ready (`npm run build:signed`, Azure Trusted Signing or OV/EV certificate) — certificate to be chosen before release
- ✅ Onboarding: keyboard shortcuts sheet (? or the keyboard button), one-time tips on the
  home screen, the format graph and in the studios
- ✅ Performance: studios load on first use (start bundle 428 kB / 139 kB gzip); UI first
  paint ≈ 85 ms, drop → graph ≈ 20 ms in the UI (budget: start < 1 s, drop → graph < 100 ms)
- Decided: no Mica backdrop — the window paints its own branded background (grid, ambience,
  waves), which Mica would replace with the wallpaper tint. Snap-layout flyout on hovering
  the custom maximize button needs native hit-testing under WebView2 — later (dragging to
  screen edges works)
- ✅ Auto-update: daily check (Settings toggle, Check now), "Install & restart" only on click, minisign-verified;
  `npm run release` makes the signed installer + latest.json; releases come from github.com/plworkshop/mpegIO (`REPOSITORY` in `src-tauri/src/update.rs`)
- ⏳ "Report on GitHub" button (prefilled issue) — once the repo is public

Original plan:
- Settings, light theme, onboarding hints
- Explorer context menu: "Convert with mpegIO" / "Open in mpegIO"
- Installer (MSI/NSIS), code signing, auto-update, crash reporting
- Win 11 polish: Mica backdrop, snap layouts on custom title bar
- Performance budget: cold start < 1 s, drop → graph < 100 ms

## C4 — Video Studio — first version ✅ (moved ahead of audio)
- ✅ Entry: "Edit video" drawer under a single video's source card (E)
- ✅ Player streams the file by id over `mpegio-media://` (byte ranges, no paths in the UI);
  codecs the web view can't play (ProRes, HEVC, MPEG-2 …) get a light H.264 preview copy
- ✅ Timeline in output time (removed parts close up, like CapCut): filmstrip, ruler, split (S),
  delete (Delete), trim by dragging edges, part start / end at playhead (I / O)
- ✅ Extra tracks: videos above (V2, V3 … cover the main picture), audio below (A1, A2 … music,
  voice-over) with waveform; move with snapping (playhead, edges), hop between tracks, trim,
  split, per-clip volume; previewed in sync; exported via FFmpeg overlay + amix
- ✅ Playhead: click or drag anywhere on the ruler / tracks, or grab its handle — it grows,
  lights up and shows the time while held
- ✅ Empty tracks first, then choose a file for them; tracks have add / remove tools
- ✅ Drag fragments along their own track (main parts reorder) or onto other tracks (main
  parts go up onto video tracks; clips hop between tracks of their kind)
- ✅ Timeline zoom: Ctrl + wheel around the pointer, = / − / 0, slider; overview bar to scroll;
  follows the playhead while playing
- ✅ Looks: Vivid, Warm, Cool, Mono, Vintage, Cinematic, Fade, Noir, VHS (thumbnails show the
  real frame); brightness, contrast, saturation, warmth, sepia; film grain (changes every
  frame), chromatic aberration, lens distortion (barrel / pincushion), vignette, blur — the
  preview uses the export's own colour math (SVG filter ↔ FFmpeg lutrgb + colorchannelmixer)
- ✅ Speed per part, 0.25–4×, sound keeps its pitch (also in the Audio Studio)
- ✅ Sound effects on the main track: clear voice, noise reduction, echo, 3-band EQ (live
  preview through Web Audio; noise reduction on export)
- ✅ The result runs to the end of the longest track (black after V1, silence under the tracks)
- ✅ Room to edit: drag the bar above the timeline to resize it (remembered); hide the side panel
- ✅ Picture in picture: a track video as a window (size, five quick places, drag / resize in
  the preview), exported via FFmpeg overlay
- ✅ Frame: social presets (same as photos), free crop, rotate 90°, flip
- ✅ Fit for presets: crop, or the whole video on black / a blurred copy of itself at the full
  preset size, with the video's size on it (25–400%) and rounded corners; CLI `--background`,
  `--scale`, `--radius`
- ✅ Safe zones for vertical presets (Instagram, TikTok, Shorts, Facebook): a guide over the
  preview, never exported; new text and captions land inside it, dragged ones catch on its edges
- ✅ Fades in / out (picture and sound), volume, sound off
- ✅ Export to MP4 / HEVC / WebM / MOV / GIF or MP3 (sound only) via one FFmpeg filter graph;
  undo / redo; progress in the status bar
- ✅ Frame → Image Studio (C6)
- ✅ Text: styles (shadow, box, outline, plain), size, weight, colour, alignment, top / middle /
  bottom or drag in the preview; a short fade in and out. Drawn once on a canvas — the preview
  and the export use the same picture (a PNG FFmpeg lays over the video)
- ✅ Text fonts (Geist, Geist Mono and common Windows fonts — missing ones are hidden), any colour
  (colour picker), animations: Fade, Rise, Drop, Pop, None — the preview and the export share the
  timing and curves (overlay position / scale expressions in FFmpeg)
- ✅ Full-screen viewing (F, Esc to leave): just the exported picture, edge to edge, with play /
  scrub controls that fade away while it plays; the app window goes full screen too
- ✅ Captions from .srt / .vtt: one text clip per line, at the bottom, editable like any text
- ✅ Transitions between parts: cut, dip to black, dip to white (0.1–2 s, picture and sound;
  the length stays the same), same timing in the preview
- ✅ Rounded corners for picture-in-picture windows (anti-aliased alpha mask; the preview matches)
- ✅ Crossfade, slide and zoom between parts: the next part comes in over the end of the last
  (xfade + acrossfade, parts normalised to one frame rate), the result shorter by the overlap at
  each join; the timeline, playback and splitting use the same overlap; the preview hints at it

## C5 — Audio Studio — first version ✅
- ✅ Entry: "Edit audio" drawer under a single audio file's source card (E); same studio and
  timeline as video, so every editing gesture works the same way
- ✅ Stage: the whole result as one waveform (played part lit), click / drag to move, big time
- ✅ Main track A1: split, delete, reorder, trim edges, drag parts onto other tracks
- ✅ Extra tracks A2…: music, voice-over, effects; per-clip volume; snapping; result runs to
  the longest track
- ✅ Volume up to 200 %, fades, loudness normalization (EBU R128, −14 LUFS, true peak −1.5 dB)
- ✅ Mix-down export to MP3 / WAV / AAC / FLAC / OGG / Opus / AIFF via one FFmpeg graph
- ✅ Per-clip fades (sound, and the picture on video tracks): overlap two clips on different
  tracks for a crossfade; the preview fades the same way
- ✅ Pitch −12…+12 semitones without changing the speed (applied on export)
- ✅ Voice-over: Record from the playhead while the edit plays; saved as WAV in the app's
  recordings folder (kept, so projects can use it) and laid on a new audio track
- (Noise reduction, EQ, speed were done in C4/C5)

## C6 — Linked workspaces + sessions
- ✅ Title-bar tabs (home · files · one tab per editor): several editors open at once, each
  stays open while you look elsewhere and closes with its × or Ctrl+W (asks to save unsaved
  changes); new files and projects open next to them instead of replacing them
- ✅ Projects (`.mpegio`): save (Ctrl+S) / save as (Ctrl+Shift+S) / open (Ctrl+O) the Video and
  Audio Studio — cuts, tracks, framing, sound, export choice; missing files are reported
- ✅ `.mpegio` files open in mpegIO from Explorer (double-click; installer registers the type per user)
- ✅ Video frame → Image Studio: the frame under the playhead, full size, in a new tab
- ✅ Video → Audio Studio and back: the edit's whole sound (cuts, speed, tracks, effects) opens
  in the Audio Studio; "Use in video" renders the mix and lays it on a new track of the video,
  muting the sounds it replaces
- ✅ Work files (frames, sounds, mixes) are made in the app's cache, never among your files;
  exports of them go next to the video they came from
- ✅ Image Studio projects: a photo set with each photo's crop, color and curves, the framing
  and export choice
- ✅ Recent projects under the drop card (kind icon, open with a click, remove from the list)
- ✅ Sessions: open editors (with unsaved changes, links between them and their work files)
  are remembered and offered on the next start — "Pick up where you left off"

## C7 — macOS (Apple Silicon)
- VideoToolbox encoders, Finder Quick Action, vibrancy, notarized DMG

## C8 — Automation & AI agents — first version ✅
- ✅ `mpegio` CLI on the same core: convert (files and folders), info, formats, presets; edits:
  social presets, rotate / flip, trim (several parts), speed, volume / mute, loudness, fades;
  JSON output, exit codes — see [cli.md](cli.md)
- ✅ `mpegio mcp`: MCP server (stdio) with list_formats, list_presets, inspect_media,
  convert_media; works only inside `--allow` folders
- ✅ Installed with the app (`bin\mpegio.exe`), its folder added to the user's PATH and removed
  on uninstall (PATH edited entry by entry; a PATH too long to edit safely is left alone)
- ✅ Colour looks (--look, shared preset file with the editor), music under the whole result
  (--music) and a PNG watermark (--watermark) from the CLI and MCP; MCP progress notifications
- Paid tier (subscription) — licensing model to be decided before this starts
