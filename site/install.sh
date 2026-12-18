#!/bin/sh
# mpegIO installer for macOS (Apple Silicon).
#
#   curl -fsSL https://mpegio.com/install.sh | sh
#
# Downloads the latest mpegIO .dmg from github.com/plworkshop/mpegIO releases, checks its
# SHA-256, and copies mpegIO.app into /Applications (or ~/Applications if that isn't
# writable). Nothing else on the system is touched. Read it before running it — that's fine.

set -eu

REPO="plworkshop/mpegIO"
APP="mpegIO.app"

say() { printf '\033[1;38;5;202m==>\033[0m %s\n' "$1"; }
fail() { printf '\033[1;31mError:\033[0m %s\n' "$1" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || fail "This installer is for macOS. On Windows, download mpegIO from https://mpegio.com"
[ "$(uname -m)" = "arm64" ] || fail "mpegIO for Mac needs Apple Silicon (M1 or newer)."

say "Looking for the latest mpegIO release"
API="https://api.github.com/repos/$REPO/releases/latest"
DMG_URL=$(curl -fsSL "$API" | grep -o '"browser_download_url": *"[^"]*_aarch64\.dmg"' | head -n 1 | sed 's/.*"\(https[^"]*\)"/\1/')
[ -n "$DMG_URL" ] || fail "No macOS download found in the latest release yet."

TMP=$(mktemp -d "${TMPDIR:-/tmp}/mpegio.XXXXXX")
MOUNT="$TMP/mount"
cleanup() {
  hdiutil detach "$MOUNT" -quiet > /dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT INT TERM

DMG="$TMP/mpegIO.dmg"
say "Downloading $(basename "$DMG_URL")"
curl -fL --progress-bar "$DMG_URL" -o "$DMG"

if curl -fsSL "$DMG_URL.sha256" -o "$TMP/sum" 2> /dev/null; then
  EXPECTED=$(awk '{print $1}' "$TMP/sum")
  ACTUAL=$(shasum -a 256 "$DMG" | awk '{print $1}')
  [ "$EXPECTED" = "$ACTUAL" ] || fail "Checksum mismatch: the download is damaged or was changed."
  say "Checksum verified"
fi

mkdir -p "$MOUNT"
hdiutil attach "$DMG" -nobrowse -readonly -mountpoint "$MOUNT" -quiet
[ -d "$MOUNT/$APP" ] || fail "Unexpected disk image layout."

DEST="/Applications"
[ -w "$DEST" ] || { DEST="$HOME/Applications"; mkdir -p "$DEST"; }

if pgrep -xq mpegio; then
  say "Closing the running mpegIO"
  osascript -e 'tell application "mpegIO" to quit' > /dev/null 2>&1 || true
  sleep 2
fi

say "Installing to $DEST"
rm -rf "$DEST/$APP"
ditto "$MOUNT/$APP" "$DEST/$APP"

say "Done. Opening mpegIO"
open "$DEST/$APP"
