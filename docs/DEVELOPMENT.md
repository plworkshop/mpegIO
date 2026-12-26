# Developing mpegIO

Rust core (`crates/mpegio-core`) · Tauri 2 desktop shell (`src-tauri`) · React + Motion UI (`src`) ·
command line and MCP server (`crates/mpegio-cli`) · website (`site`).
See also [Architecture](ARCHITECTURE.md), [Design system](DESIGN.md) and [Security](../SECURITY.md).

## Build from source

Requirements: Node 22+, Rust (stable, via rustup), Visual Studio Build Tools with C++ (Windows).

```sh
npm install
npm run setup        # once: downloads the pinned FFmpeg build (~120 MB, SHA-256 checked)
npm run dev          # UI only, in the browser (http://localhost:1420)
npm run tauri dev    # full desktop app
```

## Build the installer

`npm run build:app` builds the Windows installer with the `mpegio` command line included
(plain `tauri build` leaves it out): `target/release/bundle/nsis/mpegIO_<version>_x64-setup.exe`.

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
Then update the Mac button in `README.md`: its link names the version and the `.dmg` file.


## macOS (Apple Silicon)

GitHub Actions (`.github/workflows/macos.yml`) builds an ad-hoc signed DMG for testing.
It has read-only access and never publishes release files.

On the release Mac, sign in with `gh auth login`, install the project's Developer ID Application
certificate with its private key, and save a local notarytool profile once. Enter the app-specific
password at the prompt. Keep the private key and password off GitHub.

```sh
xcrun notarytool store-credentials mpegIO-notary --team-id 363UD8QBXY --apple-id "YOUR_APPLE_ID"
```

Run `./release-mac.command` or double-click it in Finder. It uses the latest macOS build from
`main`, including any changes since the version tag. Check the printed commit before publishing.
It signs the bundled binaries, app and disk image, submits the DMG to Apple, staples the ticket,
checks Gatekeeper and computes SHA-256. Rerun to resume a submitted build. Files are saved in
`target/mac-release/<artifact-id>/`.

The install window (icon places, background) comes from `scripts/dmg-window.py` and
`src-tauri/dmg/`. The test DMG from GitHub Actions doesn't have it. To see it without Apple:

```sh
D=$(mktemp -d) && cp -R /Applications/mpegIO.app "$D" && ln -s /Applications "$D" && python3 scripts/dmg-window.py "$D" && hdiutil create -volname mpegIO -srcfolder "$D" -fs HFS+ "$D.dmg" && open "$D.dmg"
```

Type the displayed tag to update the DMG and checksum on the existing GitHub release for
that version. Press Enter to cancel. Use `./release-mac.command --check` to sign and submit
to Apple without any release upload or publication prompt.

To build on a Mac yourself (Xcode command line tools, Rust, Node 22+):

```sh
npm ci
npm run setup        # FFmpeg 9.1 for macOS arm64 (static GPL build by Martin Riedl, SHA-256 checked)
npm run build:mac    # target/release/bundle/dmg/mpegIO_<version>_aarch64.dmg
```

`src-tauri/tauri.macos.conf.json` (applied automatically on macOS) switches to the system's
traffic-light window buttons and the .app/.dmg bundle; hardware encoding uses VideoToolbox.
