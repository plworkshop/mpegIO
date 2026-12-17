// Downloads the pinned FFmpeg build for bundling, verifies its SHA-256 and places
// ffmpeg/ffprobe where Tauri bundles them (src-tauri/binaries, target-triple suffix).
//
// Pinned build: FFmpeg 9.1 "essentials" for Windows x64 by gyan.dev (GPL-3.0),
// published at https://github.com/GyanD/codexffmpeg/releases/tag/9.1 and linked
// from ffmpeg.org's download page. To update: change VERSION, URL and SHA256 together.
//
// Usage: node scripts/fetch-ffmpeg.mjs

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "9.1";
const URL = `https://github.com/GyanD/codexffmpeg/releases/download/${VERSION}/ffmpeg-${VERSION}-essentials_build.zip`;
const SHA256 = "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd";
const TRIPLE = "x86_64-pc-windows-msvc";
const REQUIRED_ENCODERS = [
  "libx264", "libx265", "h264_nvenc", "h264_qsv", "h264_amf", "hevc_nvenc", "hevc_qsv", "hevc_amf",
  "libvpx-vp9", "prores_ks", "gif", "aac", "libmp3lame", "libopus", "libvorbis", "flac",
  "pcm_s16le", "pcm_s24le", "pcm_s24be",
];

if (process.platform !== "win32") {
  console.error("Only the Windows build is pinned so far (macOS comes in C7).");
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const binDir = join(root, "src-tauri", "binaries");
const stamp = join(binDir, "VERSION");
if (existsSync(stamp) && readFileSync(stamp, "utf8").trim() === `${VERSION} ${SHA256}`) {
  console.log(`FFmpeg ${VERSION} already present.`);
  process.exit(0);
}

console.log(`Downloading ${URL}`);
const response = await fetch(URL, { redirect: "follow" });
if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
const zip = Buffer.from(await response.arrayBuffer());

const actual = createHash("sha256").update(zip).digest("hex");
if (actual !== SHA256) throw new Error(`SHA-256 mismatch!\n expected ${SHA256}\n actual   ${actual}`);
console.log("SHA-256 verified.");

const work = mkdtempSync(join(tmpdir(), "mpegio-ffmpeg-"));
try {
  const zipPath = join(work, "ffmpeg.zip");
  writeFileSync(zipPath, zip);
  // Windows' own bsdtar (System32) extracts zip archives; a "tar" found first on PATH
  // (e.g. GNU tar from Git Bash) does not, and misreads "C:" as a remote host.
  const tar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  execFileSync(tar, ["-xf", zipPath, "-C", work], { stdio: "inherit" });
  const folder = readdirSync(work).find((name) => name.startsWith(`ffmpeg-${VERSION}`));
  if (!folder) throw new Error("Unexpected archive layout");

  mkdirSync(binDir, { recursive: true });
  for (const tool of ["ffmpeg", "ffprobe"]) {
    copyFileSync(join(work, folder, "bin", `${tool}.exe`), join(binDir, `${tool}-${TRIPLE}.exe`));
  }
  copyFileSync(join(work, folder, "LICENSE"), join(binDir, "FFMPEG-LICENSE.txt"));

  const encoders = execFileSync(join(binDir, `ffmpeg-${TRIPLE}.exe`), ["-hide_banner", "-encoders"], { encoding: "utf8" });
  const listed = new Set(encoders.split(/\r?\n/).map((line) => line.trim().split(/\s+/)[1]));
  const missing = REQUIRED_ENCODERS.filter((e) => !listed.has(e));
  if (missing.length) throw new Error(`Build lacks required encoders: ${missing.join(", ")}`);

  writeFileSync(stamp, `${VERSION} ${SHA256}\n`);
  console.log(`FFmpeg ${VERSION} ready in src-tauri/binaries.`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
