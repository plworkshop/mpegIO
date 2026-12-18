// Downloads the pinned FFmpeg build for this platform, verifies its SHA-256 and places
// ffmpeg/ffprobe where Tauri bundles them (src-tauri/binaries, target-triple suffix).
//
// Windows x64: FFmpeg 9.1 "essentials" by gyan.dev (GPL-3.0),
//   https://github.com/GyanD/codexffmpeg/releases/tag/9.1 (linked from ffmpeg.org).
// macOS arm64: FFmpeg 9.1 static build by Martin Riedl (GPL-3.0, --enable-gpl --enable-version3),
//   https://ffmpeg.martin-riedl.de (linked from ffmpeg.org); build scripts:
//   https://git.martin-riedl.de/ffmpeg/build-script
// To update: change the version, URLs and SHA-256s together.
//
// Usage: node scripts/fetch-ffmpeg.mjs

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "9.1";
const MAC = "https://ffmpeg.martin-riedl.de/download/macos/arm64/1795207104_9.1";
const PLATFORMS = {
  "win32-x64": {
    triple: "x86_64-pc-windows-msvc",
    ext: ".exe",
    archives: [{ url: `https://github.com/GyanD/codexffmpeg/releases/download/${VERSION}/ffmpeg-${VERSION}-essentials_build.zip`, sha256: "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd" }],
    hardware: ["h264_nvenc", "h264_qsv", "h264_amf", "hevc_nvenc", "hevc_qsv", "hevc_amf"],
  },
  "darwin-arm64": {
    triple: "aarch64-apple-darwin",
    ext: "",
    archives: [
      { url: `${MAC}/ffmpeg.zip`, sha256: "1f66e9a690a7f1c9e60b012379f8869c11818d1797f45b21dbb2f2564ba61ae1" },
      { url: `${MAC}/ffprobe.zip`, sha256: "6ef2df5f575042923a28537ab37adf936f28bf3e7b85de23a1447ed447ec1dbd" },
    ],
    hardware: ["h264_videotoolbox", "hevc_videotoolbox"],
  },
};
const REQUIRED_ENCODERS = [
  "libx264", "libx265", "libvpx-vp9", "prores_ks", "gif", "aac", "libmp3lame", "libopus", "libvorbis", "flac",
  "pcm_s16le", "pcm_s24le", "pcm_s24be",
];

const platform = PLATFORMS[`${process.platform}-${process.arch}`];
if (!platform) {
  console.error(`No pinned FFmpeg for ${process.platform}-${process.arch} (Windows x64 and macOS Apple Silicon are).`);
  process.exit(1);
}
const { triple, ext, archives } = platform;
const pin = archives.map((a) => a.sha256).join(" ");

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const binDir = join(root, "src-tauri", "binaries");
const stamp = join(binDir, "VERSION");
if (existsSync(stamp) && readFileSync(stamp, "utf8").trim() === `${VERSION} ${pin}`) {
  console.log(`FFmpeg ${VERSION} already present.`);
  process.exit(0);
}

// Every tool found in the archives, by name ("ffmpeg", "ffprobe").
const found = new Map();
let license = null;
const work = mkdtempSync(join(tmpdir(), "mpegio-ffmpeg-"));
try {
  for (const [i, { url, sha256 }] of archives.entries()) {
    console.log(`Downloading ${url}`);
    const response = await fetch(url, { redirect: "follow" });
    if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
    const zip = Buffer.from(await response.arrayBuffer());
    const actual = createHash("sha256").update(zip).digest("hex");
    if (actual !== sha256) throw new Error(`SHA-256 mismatch for ${url}\n expected ${sha256}\n actual   ${actual}`);
    console.log("SHA-256 verified.");
    const dir = join(work, String(i));
    mkdirSync(dir);
    const zipPath = join(dir, "archive.zip");
    writeFileSync(zipPath, zip);
    // Windows' own bsdtar (System32) extracts zip archives; a "tar" found first on PATH
    // (e.g. GNU tar from Git Bash) does not, and misreads "C:" as a remote host. macOS's tar is bsdtar.
    const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    execFileSync(tar, ["-xf", zipPath, "-C", dir], { stdio: "inherit" });
    const walk = (d) => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name === `ffmpeg${ext}` || entry.name === `ffprobe${ext}`) found.set(entry.name.replace(ext, ""), full);
        else if (entry.name === "LICENSE") license = full;
      }
    };
    walk(dir);
  }
  mkdirSync(binDir, { recursive: true });
  for (const tool of ["ffmpeg", "ffprobe"]) {
    if (!found.has(tool)) throw new Error(`Unexpected archive layout: no ${tool}${ext}`);
    const dest = join(binDir, `${tool}-${triple}${ext}`);
    copyFileSync(found.get(tool), dest);
    if (ext === "") chmodSync(dest, 0o755);
  }
  if (license) copyFileSync(license, join(binDir, "FFMPEG-LICENSE.txt"));
  else {
    // The macOS archives carry no license file: the build is GPL-3.0 (configured with
    // --enable-gpl --enable-version3), whose text is the project's own LICENSE.
    const gpl = readFileSync(join(root, "LICENSE"), "utf8");
    writeFileSync(join(binDir, "FFMPEG-LICENSE.txt"), `FFmpeg ${VERSION} (static build for macOS arm64 by Martin Riedl, https://ffmpeg.martin-riedl.de)\nis licensed under the GNU General Public License version 3. Source: https://ffmpeg.org/releases/ffmpeg-${VERSION}.tar.xz\nBuild scripts: https://git.martin-riedl.de/ffmpeg/build-script\n\n${gpl}`);
  }

  const encoders = execFileSync(join(binDir, `ffmpeg-${triple}${ext}`), ["-hide_banner", "-encoders"], { encoding: "utf8" });
  const listed = new Set(encoders.split(/\r?\n/).map((line) => line.trim().split(/\s+/)[1]));
  const missing = [...REQUIRED_ENCODERS, ...platform.hardware].filter((e) => !listed.has(e));
  if (missing.length) throw new Error(`Build lacks required encoders: ${missing.join(", ")}`);

  writeFileSync(stamp, `${VERSION} ${pin}\n`);
  console.log(`FFmpeg ${VERSION} ready in src-tauri/binaries.`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
