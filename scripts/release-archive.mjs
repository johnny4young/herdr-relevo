#!/usr/bin/env node
// Builds checksummed release artifacts: herdr-relevo-<version>.tar.gz, install-release.sh, and SHA256SUMS.txt.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { sourceFiles, versionOf } from "./relevo.mjs";
import { assertNoSymlinks, assertSafeTarListing, normalizeReleaseVersion } from "./lib/release.mjs";

const TOP_LEVEL_FILES = [
  { rel: "keys.json", mode: 0o644 },
  { rel: "install.sh", mode: 0o755 },
  { rel: ".nvmrc", mode: 0o644 },
  { rel: "CHANGELOG.md", mode: 0o644 },
  { rel: "LICENSE", mode: 0o644 },
  { rel: "NOTICE", mode: 0o644 },
  { rel: "README.md", mode: 0o644 },
];

// Curated self-contained CLI scripts shipped inside the archive (omits relevo-layout.mjs).
const SHIPPED_SCRIPTS = [
  { rel: "scripts/relevo.mjs", mode: 0o755 },
  { rel: "scripts/relevo-mcp.mjs", mode: 0o644 },
  { rel: "scripts/relevo-glance.mjs", mode: 0o755 },
  { rel: "scripts/relevo-secret.mjs", mode: 0o644 },
  { rel: "scripts/lib/release.mjs", mode: 0o644 },
];

const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");

function writeFileWithMode(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  fs.chmodSync(file, mode);
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

export function buildReleaseArchive({ repo, version, out, allowVersionMismatch = false }) {
  if (!repo) throw Error("Missing --repo");
  if (!out) throw Error("Missing --out");
  const { version: cleanVersion } = normalizeReleaseVersion(version);
  const repoRoot = path.resolve(repo);
  const outDir = path.resolve(out);

  const repoVersion = versionOf(repoRoot);
  if (!allowVersionMismatch && repoVersion !== cleanVersion) {
    throw Error(`Version mismatch: requested ${cleanVersion}, but ${repoRoot} reports ${repoVersion}`);
  }

  const modAndLayoutFiles = sourceFiles(repoRoot);
  if (modAndLayoutFiles.size === 0) throw Error(`No Relevo files found in ${repoRoot}`);

  const installerSrc = path.join(repoRoot, "scripts/install-release.sh");
  if (!fs.existsSync(installerSrc)) throw Error(`Missing required installer: ${installerSrc}`);
  const installerBytes = fs.readFileSync(installerSrc);
  if (installerBytes.length === 0) throw Error(`Installer is empty: ${installerSrc}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-archive-"));
  fs.chmodSync(tmpDir, 0o700);
  try {
    const rootName = `herdr-relevo-${cleanVersion}`;
    const stagedDir = path.join(tmpDir, rootName);
    fs.mkdirSync(stagedDir, { recursive: true });

    for (const [rel, data] of modAndLayoutFiles) {
      const srcPath = path.join(repoRoot, rel);
      const mode = (fs.statSync(srcPath).mode & 0o111) !== 0 ? 0o755 : 0o644;
      writeFileWithMode(path.join(stagedDir, rel), data, mode);
    }

    for (const { rel, mode } of [...TOP_LEVEL_FILES, ...SHIPPED_SCRIPTS]) {
      const srcPath = path.join(repoRoot, rel);
      if (!fs.existsSync(srcPath)) throw Error(`Missing required release file: ${rel}`);
      writeFileWithMode(path.join(stagedDir, rel), fs.readFileSync(srcPath), mode);
    }

    writeFileWithMode(path.join(stagedDir, "VERSION"), `${cleanVersion}\n`, 0o644);

    // Self-check staged payload before creating the tarball.
    sourceFiles(stagedDir);
    assertNoSymlinks(stagedDir);
    const stagedFiles = listFiles(stagedDir);
    if (stagedFiles.some((rel) => rel.split(path.sep).includes("test"))) {
      throw Error("Staged release archive unexpectedly contains test/ files");
    }

    const archiveName = `${rootName}.tar.gz`;
    const tmpArchive = path.join(tmpDir, archiveName);
    const tarCreate = spawnSync("tar", ["-czf", tmpArchive, "-C", tmpDir, rootName], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
      encoding: "utf8",
    });
    if (tarCreate.status !== 0) {
      throw Error(`tar -czf failed: ${(tarCreate.stderr || "").trim()}`);
    }
    const archiveBytes = fs.readFileSync(tmpArchive);
    if (archiveBytes.length === 0) throw Error("Generated release archive is empty");

    const tv = spawnSync("tar", ["-tvzf", tmpArchive], { encoding: "utf8" });
    const tz = spawnSync("tar", ["-tzf", tmpArchive], { encoding: "utf8" });
    if (tv.status !== 0 || tz.status !== 0) {
      throw Error(`Failed to inspect generated archive: ${(tv.stderr || tz.stderr || "").trim()}`);
    }
    assertSafeTarListing(tv.stdout, tz.stdout, rootName);

    fs.mkdirSync(outDir, { recursive: true });
    const archivePath = path.join(outDir, archiveName);
    const installerPath = path.join(outDir, "install-release.sh");
    const checksumsPath = path.join(outDir, "SHA256SUMS.txt");

    fs.writeFileSync(archivePath, archiveBytes);
    writeFileWithMode(installerPath, installerBytes, 0o755);

    const archiveSha = sha256Hex(archiveBytes);
    const installerSha = sha256Hex(installerBytes);
    const checksumsText = `${archiveSha}  ${archiveName}\n${installerSha}  install-release.sh\n`;
    fs.writeFileSync(checksumsPath, checksumsText);

    return {
      version: cleanVersion,
      archiveName,
      archivePath,
      installerPath,
      checksumsPath,
      sha256: archiveSha,
      installerSha256: installerSha,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl)); }
  catch { return path.resolve(process.argv[1]) === fileURLToPath(metaUrl); }
}

if (isEntrypoint(import.meta.url)) {
  const args = process.argv.slice(2);
  let repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  let version = null;
  let out = null;
  let allowVersionMismatch = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--repo" && args[i + 1]) repo = path.resolve(args[++i]);
    else if (args[i] === "--version" && args[i + 1]) version = args[++i];
    else if (args[i] === "--out" && args[i + 1]) out = path.resolve(args[++i]);
    else if (args[i] === "--allow-version-mismatch") allowVersionMismatch = true;
    else {
      console.error(`Usage: release-archive.mjs --version <X.Y.Z> --out <dir> [--repo <dir>] [--allow-version-mismatch]`);
      process.exitCode = 2;
      break;
    }
  }
  if (!process.exitCode) {
    try {
      const result = buildReleaseArchive({ repo, version, out, allowVersionMismatch });
      console.log(`Built ${result.archiveName} (${result.sha256}) in ${path.dirname(result.archivePath)}`);
    } catch (error) {
      console.error(`release-archive: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
