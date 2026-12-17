# mpegIO security audit — December 2026 (SEC, before Windows v1.0)

Scope: the seven areas in `SECURITY.md` / ROADMAP "SEC". Method: code review of the Rust
core, the Tauri shell and the UI bridge; `cargo deny`, `cargo audit`, `npm audit`,
`npm audit signatures`; checks of the bundled FFmpeg 9.1 build; new tests for every fix.

## Findings

| # | Severity | Area | Finding | Status |
|---|---|---|---|---|
| 1 | **High** | Files / projects | A `.mpegio` project could list network paths (`\\server\share\…`, `\\?\UNC\…`). Opening it — now possible by double-click — made Windows contact that server and offer the user's NTLM credentials (hash leak / relay). | **Fixed**: only local-drive paths are accepted, checked before any file-system call (`project::is_local`, tests). |
| 2 | Medium | IPC / projects | The editor state inside a project was used as-is by the UI: odd or huge values could freeze or crash the editor (no code execution — React escapes all text). | **Fixed**: `sanitizeSnapshot` rebuilds it field by field (ranges clamped, lists capped, kinds and formats checked). Rust validates every recipe again before export. |
| 3 | Medium | Release chain | Builds are unsigned and there is no update channel, so users can't verify where a build came from and fixes don't reach them. | Open — release blocker: choose a certificate (`npm run build:signed` is ready) and set up signed updates once the repo is public. |
| 4 | Low | Media parsing | FFmpeg runs as a separate process with the user's rights, not in an OS sandbox. Mitigated: pinned, checksum-verified build; `-protocol_whitelist file` and a demuxer allowlist on every file input; `file:` URLs; timeouts and output caps on probes, thumbnails and waveforms. | Open — later: run FFmpeg in an AppContainer / low-integrity job. |
| 5 | Low | Media parsing | If the app crashes, running FFmpeg processes keep going until they finish (normal exit stops them). | Open — later: a Windows job object with kill-on-close. |
| 6 | Low | IPC | The media scheme answers with `Access-Control-Allow-Origin: *` (needed for live sound effects). It is reachable only from the app's own web view and serves only loaded files by id. | Accepted. |
| 7 | Info | Supply chain | `cargo audit` lists unmaintained transitive crates (chrono, paste, zbus_names, zvariant, zvariant_derive — via Tauri, mostly Linux-only). No known vulnerabilities. | Watch on each Tauri update. |
| 8 | Info | UX | A project double-clicked in Explorer replaces the open editor without asking to save. | Open — small fix later. |

## What was checked and holds

**1. Untrusted media.** Every FFmpeg file input is guarded (protocol + format allowlists,
`file:` prefix); the HLS / concat style tricks are blocked (existing test). Image decoders have
size and allocation limits. Folder walks are bounded and don't follow links. Probes,
thumbnails, filmstrips, waveforms and previews have timeouts and output caps. Filter graphs
are built only from validated numbers — no user text reaches them. All filters used are in the
bundled build (verified).

**2. IPC boundary.** Commands are deny-by-default and granted one by one; no fs / shell /
opener / dialog permissions for the page; strict CSP (no remote scripts, frames, forms);
`freezePrototype`; no global Tauri object; devtools off in release. The UI never sends paths:
files are ids, and paths are only accepted from Rust-side pickers, drops and launch arguments.
Every edit recipe is validated in Rust (ranges, counts, finite numbers); counts are clamped
(filmstrip, peaks, previews); crash-report text is capped, rate-limited and scrubbed.

**3. File system.** Outputs never overwrite (free names, `-n`, `create_new`); name suffixes are
sanitized; settings and projects are written atomically; preview copies live in the cache folder
and are removed on change, exit and start (`remove_dir_all` doesn't follow junctions).

**4. Supply chain.** `cargo deny` (advisories, bans, licenses, sources) passes; `npm audit`: 0
vulnerabilities; npm registry signatures verified; npm scripts disabled; exact versions;
FFmpeg pinned by SHA-256.

**5. Update / release.** No auto-updater yet (nothing to attack); signing hook validates its
inputs and runs `signtool` without a shell. See finding 3.

**6. Shell integration.** Per-user registry entries with quoted `"%1"`; option-like launch
arguments are ignored; the `.mpegio` association is removed on uninstall only if it is still
ours; projects opened from Explorer go through the same checks as the Open dialog.

**7. Privacy.** No network use at all (fonts bundled, no telemetry). Crash reports stay local,
with paths and loaded file names removed. Location metadata is removed by default.

## Re-run before C7 (macOS) and C8 (CLI / MCP)
Recheck findings 3–5, add path rules for macOS (network volumes, `smb://`), and audit the MCP
surface (folder allowlist, file metadata never treated as instructions).
