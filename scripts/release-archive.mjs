#!/usr/bin/env node
// Builds a release's assets: herdr-relevo-<version>.tar.gz, install-release.sh and SHA256SUMS.txt.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sourceFiles, versionOf } from "./relevo.mjs";

const INSTALLER = "install-release.sh";
const FILES = [
  "keys.json", "install.sh", ".nvmrc", "CHANGELOG.md", "LICENSE", "NOTICE", "README.md",
  "scripts/relevo.mjs", "scripts/doctor-report.mjs", "scripts/relevo-mcp.mjs", "scripts/relevo-glance.mjs", "scripts/relevo-secret.mjs", `scripts/${INSTALLER}`,
];

export function buildReleaseArchive({ repo, version, out }) {
  const found = versionOf(repo);
  if (!/^\d+\.\d+\.\d+$/.test(version) || found !== version) throw Error(`Asked for ${version}, but the newest version in ${repo} is ${found}`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-archive-"));
  try {
    const name = `herdr-relevo-${version}`, archive = `${name}.tar.gz`;
    const put = (rel, data) => {
      const target = path.join(tmp, name, rel), run = fs.statSync(path.join(repo, rel)).mode & 0o111;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      fs.chmodSync(target, run ? 0o755 : 0o644);
    };
    // sourceFiles reads through the links between mods and leaves the tests out.
    for (const [rel, data] of sourceFiles(repo)) put(rel, data);
    for (const rel of FILES) put(rel, fs.readFileSync(path.join(repo, rel)));
    fs.writeFileSync(path.join(tmp, name, "VERSION"), `${version}\n`);
    // An archive has no git to ask which files are Relevo's, and doctor --redact names only those.
    fs.writeFileSync(path.join(tmp, name, "FILES"), [...sourceFiles(repo).keys()].map((rel) => `${rel}\n`).join(""));

    // Without COPYFILE_DISABLE, macOS tar adds a ._ file for each one with extended attributes.
    const tar = spawnSync("tar", ["-czf", path.join(tmp, archive), "-C", tmp, name], { env: { ...process.env, COPYFILE_DISABLE: "1" }, encoding: "utf8" });
    if (tar.status !== 0) throw Error(`tar failed: ${(tar.stderr ?? tar.error?.message ?? "").trim()}`);
    fs.copyFileSync(path.join(repo, "scripts", INSTALLER), path.join(tmp, INSTALLER));
    const sums = [archive, INSTALLER].map((file) => `${createHash("sha256").update(fs.readFileSync(path.join(tmp, file))).digest("hex")}  ${file}\n`).join("");
    fs.mkdirSync(out, { recursive: true });
    for (const file of [archive, INSTALLER]) fs.copyFileSync(path.join(tmp, file), path.join(out, file));
    fs.writeFileSync(path.join(out, "SHA256SUMS.txt"), sums);
    return path.join(out, archive);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [version, out] = process.argv.slice(2);
  if (!version || !out) { console.error("Usage: release-archive.mjs <X.Y.Z> <out dir>"); process.exitCode = 2; }
  else {
    try { console.log(`Built ${buildReleaseArchive({ repo: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), version, out })}`); }
    catch (error) { console.error(`release-archive: ${error.message}`); process.exitCode = 1; }
  }
}
