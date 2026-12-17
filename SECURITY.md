# Security

## Reporting a vulnerability
Please do not open a public issue. Use GitHub's private vulnerability reporting on this
repository once it is published.

## Threat model (short)
mpegIO opens files from anywhere — downloads, chats, email attachments. **Every input file
is untrusted.** The main risks, in order:

| # | Risk | Where | Mitigation |
|---|---|---|---|
| 1 | Malicious media triggers a memory bug in a C decoder, or a crafted file makes FFmpeg read other files | FFmpeg, libheif, libwebp… | FFmpeg runs as a separate process (never linked); `-protocol_whitelist file` + demuxer allowlist (no playlists); `file:` paths; probe timeout; pinned, hash-verified builds. Planned: OS-level sandbox for the worker |
| 1b | Malicious image (decompression bomb, decoder bug) | Image decoding | Pure-Rust decoders, size + memory limits, content sniffing; HEIC/AVIF only through the isolated FFmpeg process; per-job panic isolation |
| 2 | Compromised web UI abuses native commands | Tauri IPC | Minimal capabilities, strict CSP, no shell plugin, all validation in Rust |
| 2b | Launch arguments (Explorer menu, command line, second instance) | Shell | Treated like dropped files: inspected with the same limits, registered by id; options ignored; nothing is executed |
| 3 | File names / metadata injected into UI | React views | Text only, never `dangerouslySetInnerHTML`, CSP blocks inline script |
| 4 | Writes outside the intended folder or silent overwrites | Export | Paths resolved and checked in Rust, sanitized names, no overwrite without consent |
| 5 | Poisoned dependency | npm, crates.io, FFmpeg build | Pinned versions, lockfiles, `cargo deny`, `npm audit signatures`, no install scripts |
| 6 | Fake update | Updater | Signed update manifests (minisign), HTTPS only, signed binaries |
| 6b | Location leaking through shared files | Metadata | By default GPS is removed: photo GPS directory zeroed byte-for-byte, video location tags deleted; malformed EXIF is dropped, not copied |
| 7 | Future AI-agent access (MCP) | C8 | Local-only by default, explicit folder allowlist, file metadata never treated as instructions |

## Baseline rules (every checkpoint)
- `npm run audit:js` and `cargo deny check` pass before every commit that changes dependencies.
- No new dependency without checking: maintainer, downloads, recent activity, install scripts.
- npm: exact versions, `ignore-scripts=true`.
- Tauri: every new capability / permission is justified in a code comment.
- Release builds use only the bundled FFmpeg, never one found on `PATH`.
- Shipping FFmpeg (GPL) requires its license and a pointer to the exact source in every release.
- The app works offline. The only network use is the update check (on by default, at most once
  a day, can be turned off): one GET of `latest.json` from the GitHub repository, nothing sent.
- Updates are verified against the minisign public key in `tauri.conf.json` before they run; the
  private key lives outside the repo (`~/.mpegio-release-keys/`) and must be backed up offline.

## Crash reports
- Saved locally only (app log folder, `crash-reports/`, newest 10 kept); never sent automatically.
  The user sees the exact text on the next launch and can copy or delete it.
- Every text field is scrubbed in Rust before it is written: paths (`C:\…`, `\\server\…`, `/Users/…`, `~/…`)
  become `<path>`, names of loaded files become `<file>`; panic locations keep only crate-relative
  source paths. Messages are length-capped; UI reports are rate-limited (5 per session).
- Not covered yet: native crashes inside C libraries (no minidumps) — FFmpeg runs in its own
  process, so its crashes only fail the job.

## Media streaming (Video Studio)
- Track files (extra video / audio) come only from the Rust-side picker; the export takes clips
  by file id and Rust fills in the paths (`VideoRecipe.inputs` is never deserialized).
- `mpegio-media://` serves only files the user loaded (by opaque id) and their preview copies;
  images and unknown ids get 404, so the UI still cannot read arbitrary files. Byte ranges are
  capped at 4 MiB per response. CSP allows the scheme for `media-src` only.
- Responses carry `Access-Control-Allow-Origin: *` so the editor can route sound through Web
  Audio (live effects). The scheme is only reachable from this app's own web view and only
  serves files the user loaded, so this exposes nothing new.
- Preview copies live in the app cache folder, are deleted when files change and on exit, and
  the folder is emptied on start.
- Work files for editors handing work to each other (a video's frame, the sound of an edit, a
  mix going back) are written only to the app's cache `work` folder, emptied on start. The UI
  can load a render as a new file (`use_output`) only for jobs it started with
  `export_video(…, toWork)` — never an arbitrary export or path.

## Command line and MCP server (`mpegio`)
- The CLI acts for the person typing the command, on the paths they give; outputs never
  overwrite anything (same naming rule as the app).
- The MCP server acts for an AI agent, which can be steered by what it reads, so it is narrow:
  only files inside the `--allow` folders (default: the current folder), checked after
  resolving `..` and links, and again for every file found inside a folder; network and
  device paths refused before any file system call; only media files read; only new files
  written; no shell and no raw FFmpeg arguments — only mpegIO's formats, presets and edits;
  at most 50 paths per call.

## Text and captions
- Text is drawn by the interface and sent as PNG bytes; Rust decodes it with size limits
  (4096 px, 128 MiB), keeps only the pixels, re-encodes and saves it in the work folder. FFmpeg
  opens such clips with only the PNG demuxer allowed (`-f png_pipe`, `-format_whitelist png_pipe`).
- Caption files are picked in a Rust-side dialog (local paths only), size-capped (4 MiB),
  parsed as text into at most 500 timed lines; markup is dropped.

## Voice recordings
- The microphone is only opened when the user clicks Record (WebView2 asks for permission).
- The interface sends the recorded bytes; Rust accepts only WebM / Ogg (by signature), at most
  512 MiB, writes them to the work folder, converts the sound to WAV with FFmpeg (same demuxer
  whitelist) into the app's recordings folder and deletes the original bytes.

## Recent projects and the last session
- Kept in the app config folder (`recent.json`, `session.json`) and read and written only in
  Rust; the UI gets names and fresh file ids, never paths, and opens a recent project by its
  position in the list.
- Both are read as untrusted: size-capped (16 MiB), lists capped (8 projects, 12 editors, 64
  files each), network / device paths dropped before any file system call, links between
  editors range-checked; files are registered again through the same checks as a project's.
- Start-up cleanup of the work folder keeps only files the saved session still uses.

## Project files (`.mpegio`)
- Written and read only in Rust: the UI sends file ids and an editor state that names files by
  index; paths never reach the interface.
- Opening a project from anywhere is treated as untrusted input: size-capped (4 MiB), format /
  version checked, at most 64 files, and each path is accepted only if it is an existing file
  that passes the normal media inspection (by type) — anything else is reported missing.
- The editor state is validated loosely in the UI (wrong kind or shape → ignored); recipes are
  validated again in Rust before any export.
