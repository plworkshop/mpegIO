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


## macOS (Apple Silicon)

The macOS build is made on GitHub Actions (`.github/workflows/macos.yml`, free for this public
repository): every push that touches the app leaves `mpegIO_<version>_aarch64.dmg` as an artifact
of the run, and a `v*` tag attaches it to the release. It is ad-hoc signed, not notarized: on first
launch macOS asks to confirm it in *System Settings → Privacy & Security → Open Anyway*.

To build on a Mac yourself (Xcode command line tools, Rust, Node 22+):

```sh
npm ci
npm run setup        # FFmpeg 9.1 for macOS arm64 (static GPL build by Martin Riedl, SHA-256 checked)
npm run build:mac    # target/release/bundle/dmg/mpegIO_<version>_aarch64.dmg
```

`src-tauri/tauri.macos.conf.json` (applied automatically on macOS) switches to the system's
traffic-light window buttons and the .app/.dmg bundle; hardware encoding uses VideoToolbox.
