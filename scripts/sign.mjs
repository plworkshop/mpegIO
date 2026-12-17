// Code signing hook, called by `tauri build` for every Windows binary it produces
// (bundle.windows.signCommand: `node scripts/sign.mjs <file>`).
//
// Off until configured: with no MPEGIO_SIGN set, it prints a note and exits 0, so local
// builds stay unsigned. To turn signing on, set:
//
//   MPEGIO_SIGN=azure   Azure Trusted Signing (Artifact Signing)
//     MPEGIO_SIGN_DLIB      path to Azure.CodeSigning.Dlib.dll
//     MPEGIO_SIGN_METADATA  path to metadata.json (Endpoint, CodeSigningAccountName,
//                           CertificateProfileName); auth via the usual Azure env / login
//
//   MPEGIO_SIGN=cert    a certificate in the Windows certificate store (OV / EV token)
//     MPEGIO_SIGN_THUMBPRINT  SHA-1 thumbprint of the certificate
//
// Optional: MPEGIO_SIGNTOOL (path to signtool.exe; otherwise the newest Windows SDK one),
// MPEGIO_TIMESTAMP_URL (default http://timestamp.acs.microsoft.com for azure,
// http://timestamp.digicert.com for cert).
//
// Arguments are passed as an array (no shell), so file names can't inject commands.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const file = process.argv[2];
if (!file || !existsSync(file)) {
  console.error(`sign: file not found: ${file ?? "(none)"}`);
  process.exit(1);
}

const mode = process.env.MPEGIO_SIGN;
if (!mode) {
  console.log(`sign: MPEGIO_SIGN not set — leaving ${file} unsigned`);
  process.exit(0);
}

function need(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`sign: ${name} is required when MPEGIO_SIGN=${mode}`);
    process.exit(1);
  }
  return value;
}

function findSigntool() {
  if (process.env.MPEGIO_SIGNTOOL) return process.env.MPEGIO_SIGNTOOL;
  const root = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Windows Kits", "10", "bin");
  const versions = existsSync(root)
    ? readdirSync(root)
        .filter((v) => /^10\.\d+\.\d+\.\d+$/.test(v))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
        .reverse()
    : [];
  for (const v of versions) {
    const candidate = join(root, v, "x64", "signtool.exe");
    if (existsSync(candidate)) return candidate;
  }
  console.error("sign: signtool.exe not found — install the Windows SDK or set MPEGIO_SIGNTOOL");
  process.exit(1);
}

let args;
if (mode === "azure") {
  const timestamp = process.env.MPEGIO_TIMESTAMP_URL ?? "http://timestamp.acs.microsoft.com";
  args = [
    "sign", "/v", "/fd", "SHA256", "/tr", timestamp, "/td", "SHA256",
    "/dlib", need("MPEGIO_SIGN_DLIB"), "/dmdf", need("MPEGIO_SIGN_METADATA"),
    file,
  ];
} else if (mode === "cert") {
  const timestamp = process.env.MPEGIO_TIMESTAMP_URL ?? "http://timestamp.digicert.com";
  const thumbprint = need("MPEGIO_SIGN_THUMBPRINT");
  if (!/^[0-9a-fA-F]{40}$/.test(thumbprint)) {
    console.error("sign: MPEGIO_SIGN_THUMBPRINT must be a 40-character SHA-1 thumbprint");
    process.exit(1);
  }
  args = ["sign", "/v", "/fd", "SHA256", "/tr", timestamp, "/td", "SHA256", "/sha1", thumbprint, file];
} else {
  console.error(`sign: unknown MPEGIO_SIGN=${mode} (use "azure" or "cert")`);
  process.exit(1);
}

const result = spawnSync(findSigntool(), args, { stdio: "inherit", shell: false });
if (result.status !== 0) {
  console.error(`sign: signtool failed for ${file}`);
  process.exit(result.status ?? 1);
}
