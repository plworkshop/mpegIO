// Builds a release and the update manifest for GitHub Releases.
//
//   MPEGIO_REPO=owner/name npm run release -- "What's new in one line"
//
// - Signs the update with the key in MPEGIO_UPDATER_KEY (default:
//   ~/.mpegio-release-keys/updater.key — keep it secret, back it up: without it, existing
//   installs can't be updated). The public half is in src-tauri/tauri.conf.json.
// - Also code-signs the installer if MPEGIO_SIGN is set (see scripts/sign.mjs).
// - Writes target/release/bundle/latest.json. Upload it together with the installer to a
//   GitHub release tagged v<version>; the app looks at releases/latest/download/latest.json.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const root = join(import.meta.dirname, "..");
const repo = process.env.MPEGIO_REPO;
if (!repo || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
  console.error("release: set MPEGIO_REPO=owner/name (the GitHub repository that hosts releases)");
  process.exit(1);
}
const keyPath = process.env.MPEGIO_UPDATER_KEY ?? join(homedir(), ".mpegio-release-keys", "updater.key");
if (!existsSync(keyPath)) {
  console.error(`release: update signing key not found at ${keyPath}`);
  process.exit(1);
}
const notes = process.argv.slice(2).join(" ").trim();
const version = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8")).version;

const configs = ["--config", "src-tauri/tauri.cli.conf.json", "--config", "src-tauri/tauri.release.conf.json"];
if (process.env.MPEGIO_SIGN) configs.push("--config", "src-tauri/tauri.signing.conf.json");
const build = spawnSync("npx", ["tauri", "build", ...configs], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32", // npx is a .cmd on Windows; the arguments are fixed
  env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: readFileSync(keyPath, "utf8"), TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.MPEGIO_UPDATER_KEY_PASSWORD ?? "" },
});
if (build.status !== 0) process.exit(build.status ?? 1);

const name = `mpegIO_${version}_x64-setup.exe`;
const installer = join(root, "target/release/bundle/nsis", name);
const signature = readFileSync(`${installer}.sig`, "utf8").trim();
const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": { signature, url: `https://github.com/${repo}/releases/download/v${version}/${name}` },
  },
};
const out = join(root, "target/release/bundle/latest.json");
writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
console.log(`\nrelease: done. Create the GitHub release v${version} in ${repo} and upload:\n  ${installer}\n  ${out}`);
