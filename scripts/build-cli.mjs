// Builds the `mpegio` command-line tool in release mode and puts it where the installer
// picks it up (src-tauri/binaries/mpegio.exe → installed as bin\mpegio.exe, on the user's
// PATH). Run by `npm run build:app` / `npm run release` through tauri.cli.conf.json.

import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const root = join(import.meta.dirname, "..");
const ext = process.platform === "win32" ? ".exe" : "";
const build = spawnSync("cargo", ["build", "--release", "-p", "mpegio-cli"], { cwd: root, stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);
mkdirSync(join(root, "src-tauri", "binaries"), { recursive: true });
copyFileSync(join(root, "target", "release", `mpegio-cli${ext}`), join(root, "src-tauri", "binaries", `mpegio${ext}`));
console.log("build-cli: mpegio ready for the installer");
