// Release archive builder, checksum/tar verification, `relevo update`, install-release.sh, Homebrew formula and tap updater.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  normalizeReleaseVersion,
  parseSha256Sums,
  verifySha256,
  assertSafeTarListing,
  assertNoSymlinks,
  safeFetch,
  resolveLatestTag,
  update,
} from "../lib/release.mjs";
import { buildReleaseArchive } from "../release-archive.mjs";
import { install, readManifest, versionOf } from "../relevo.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const INSTALL_SH = path.join(REPO, "scripts/install-release.sh");
const FORMULA = path.join(REPO, "packaging/Formula/relevo.rb");
const TAP_SCRIPT = path.join(REPO, "scripts/update-homebrew-tap.sh");

let base;
const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");
const put = (dir, rel, body, mode) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
  if (mode !== undefined) fs.chmodSync(full, mode);
};

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-release-test-")));
});

afterEach(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

function createFakeBin(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ["git", "gh", "hc", "jq", "claude"]) {
    put(dir, name, "#!/bin/sh\nexit 0\n", 0o755);
  }
  return dir;
}

function createTarball(stagingParent, rootName, outPath) {
  const res = spawnSync("tar", ["-czf", outPath, "-C", stagingParent, rootName], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  return fs.readFileSync(outPath);
}

async function startReleaseServer(routes) {
  const server = http.createServer((req, res) => {
    const handler = routes[req.url];
    if (!handler) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function buildMinimalRepo(dir, version, extraMod = false) {
  const mods = ["relevo", "relevo-agents", "relevo-files", "relevo-spaces", "relevo-tabs", ...(extraMod ? ["relevo-extra"] : [])];
  for (const mod of mods) {
    put(dir, `mods/${mod}/mod.json`, "{}");
    put(dir, `mods/${mod}/main.js`, `// ${mod} ${version}\n`);
  }
  put(dir, "mods/relevo/lib/engine.js", fs.readFileSync(path.join(REPO, "mods/relevo/lib/engine.js")));
  put(dir, "mods/relevo/lib/smoke.js", fs.readFileSync(path.join(REPO, "mods/relevo/lib/smoke.js")));
  put(dir, "mods/relevo/lib/panels.js", fs.readFileSync(path.join(REPO, "mods/relevo/lib/panels.js")));
  put(dir, "mods/relevo/lib/usage.js", fs.readFileSync(path.join(REPO, "mods/relevo/lib/usage.js")));
  put(dir, "mods/relevo/lib/stuck-stats.js", fs.readFileSync(path.join(REPO, "mods/relevo/lib/stuck-stats.js")));
  put(dir, "mods/relevo/lib/run-folder.js", fs.readFileSync(path.join(REPO, "mods/relevo/lib/run-folder.js")));
  put(dir, "mods/relevo/lib/land-train.js", fs.readFileSync(path.join(REPO, "mods/relevo/lib/land-train.js")));
  put(dir, "mods/relevo/config.js", 'export const ACCOUNTS = [{ key: "personal" }];\n');
  put(dir, "mods/relevo/hooks/relevo-labels.sh", "#!/bin/sh\nexit 0\n", 0o755);
  put(dir, "layouts/relevo.json", "{}\n");
  put(dir, "layouts/relevo.svg", "<svg/>\n");
  put(dir, "keys.json", JSON.stringify({ "layout:relevo": { "cmd-j": "relevo.next-waiting" } }));
  put(dir, "CHANGELOG.md", `# Changelog\n\n## ${version} · today\n`);
  put(dir, "VERSION", `${version}\n`);
  put(dir, ".nvmrc", "26\n");
  put(dir, "LICENSE", "Apache-2.0\n");
  put(dir, "NOTICE", "Relevo\n");
  put(dir, "README.md", "# Relevo\n");
  put(dir, "install.sh", fs.readFileSync(path.join(REPO, "install.sh")), 0o755);
  for (const rel of [
    "scripts/relevo.mjs",
    "scripts/relevo-mcp.mjs",
    "scripts/relevo-glance.mjs",
    "scripts/relevo-secret.mjs",
    "scripts/lib/release.mjs",
    "scripts/install-release.sh",
  ]) {
    const mode = rel.endsWith(".sh") || rel.endsWith("relevo.mjs") || rel.endsWith("relevo-glance.mjs") ? 0o755 : 0o644;
    put(dir, rel, fs.readFileSync(path.join(REPO, rel)), mode);
  }
  if (extraMod) {
    // Teach this archive's own smoke.js about the 6th mod so only the archive's installer knows it.
    const smokeFile = path.join(dir, "mods/relevo/lib/smoke.js");
    const smokeSrc = fs.readFileSync(smokeFile, "utf8").replace(
      '"relevo-tabs"]',
      '"relevo-tabs", "relevo-extra"]',
    );
    fs.writeFileSync(smokeFile, smokeSrc);
  }
}

test("normalizeReleaseVersion validates strict vX.Y.Z and rejects prereleases and traversal", () => {
  assert.deepEqual(normalizeReleaseVersion("0.31.0"), { version: "0.31.0", tag: "v0.31.0" });
  assert.deepEqual(normalizeReleaseVersion("v1.2.3"), { version: "1.2.3", tag: "v1.2.3" });
  for (const bad of ["", "  ", "v1.2", "1.2.3-rc.1", "../1.2.3", "01.2.3", "v1.2.3/foo", null]) {
    assert.throws(() => normalizeReleaseVersion(bad), /Invalid release version/);
  }
});

test("parseSha256Sums and verifySha256 reject malformed, duplicate, all-zero, and mismatched digests", () => {
  const validHex = "a".repeat(64);
  const map = parseSha256Sums(`${validHex}  herdr-relevo-0.31.0.tar.gz\n${"b".repeat(64)} *install-release.sh\n`);
  assert.equal(map.get("herdr-relevo-0.31.0.tar.gz"), validHex);
  assert.equal(map.get("install-release.sh"), "b".repeat(64));

  assert.throws(() => parseSha256Sums(""), /empty/i);
  assert.throws(() => parseSha256Sums(`${"0".repeat(64)}  herdr-relevo-0.31.0.tar.gz\n`), /all-zero|placeholder/i);
  assert.throws(() => parseSha256Sums(`${validHex}  a.tar.gz\n${validHex}  a.tar.gz\n`), /duplicate/i);
  assert.throws(() => parseSha256Sums("not-a-checksum  file.tar.gz\n"), /malformed/i);
  assert.throws(() => parseSha256Sums(`${validHex}  ../escape.tar.gz\n`), /unsafe|malformed/i);

  const payload = Buffer.from("hello release\n");
  const digest = sha256Hex(payload);
  assert.equal(verifySha256(payload, digest), digest);
  assert.throws(() => verifySha256(payload, "f".repeat(64)), /SHA-256 mismatch/);
});

test("assertSafeTarListing accepts bsdtar and GNU tar listings and rejects symlinks, hard links, traversal, and desync", () => {
  const bsdVerbose = [
    "drwxr-xr-x  0 staff wheel 0 Dec 26 21:00 herdr-relevo-0.31.0/",
    "-rw-r--r--  0 staff wheel 7 Dec 26 21:00 herdr-relevo-0.31.0/VERSION",
    "-rwxr-xr-x  0 staff wheel 9 Dec 26 21:00 herdr-relevo-0.31.0/install.sh",
  ].join("\n");
  const gnuVerbose = [
    "drwxr-xr-x runner/docker 0 2026-12-26 21:00 herdr-relevo-0.31.0/",
    "-rw-r--r-- runner/docker 7 2026-12-26 21:00 herdr-relevo-0.31.0/VERSION",
    "-rwxr-xr-x runner/docker 9 2026-12-26 21:00 herdr-relevo-0.31.0/install.sh",
  ].join("\n");
  const names = [
    "herdr-relevo-0.31.0/",
    "herdr-relevo-0.31.0/VERSION",
    "herdr-relevo-0.31.0/install.sh",
  ].join("\n");

  assert.doesNotThrow(() => assertSafeTarListing(bsdVerbose, names, "herdr-relevo-0.31.0"));
  assert.doesNotThrow(() => assertSafeTarListing(gnuVerbose, names, "herdr-relevo-0.31.0"));

  assert.throws(() => assertSafeTarListing("", "", "herdr-relevo-0.31.0"), /empty/i);
  assert.throws(
    () => assertSafeTarListing("lrwxr-xr-x 0 a b 0 Jan 1 00:00 herdr-relevo-0.31.0/x -> /tmp/outside-target", "herdr-relevo-0.31.0/x", "herdr-relevo-0.31.0"),
    /unsupported entry type|symlink|link/i,
  );
  assert.throws(
    () => assertSafeTarListing("hrw-r--r-- 0 a b 0 Jan 1 00:00 herdr-relevo-0.31.0/b link to herdr-relevo-0.31.0/a", "herdr-relevo-0.31.0/b", "herdr-relevo-0.31.0"),
    /unsupported entry type|symlink|link/i,
  );
  assert.throws(
    () => assertSafeTarListing("-rw-r--r-- 0 a b 1 Jan 1 00:00 ../evil", "../evil", "herdr-relevo-0.31.0"),
    /unsafe|traversal|outside/i,
  );
  assert.throws(
    () => assertSafeTarListing("-rw-r--r-- 0 a b 1 Jan 1 00:00 /tmp/outside-target", "/tmp/outside-target", "herdr-relevo-0.31.0"),
    /unsafe|absolute|outside/i,
  );
  assert.throws(
    () => assertSafeTarListing("-rw-r--r-- 0 a b 1 Jan 1 00:00 herdr-relevo-0.31.0/a", "herdr-relevo-0.31.0/a\nherdr-relevo-0.31.0/b", "herdr-relevo-0.31.0"),
    /mismatch|count/i,
  );
});

test("safeFetch rejects HTTPS-to-HTTP downgrade redirects and oversized streaming responses", async () => {
  const downgradeFetch = async (url) => {
    if (url.startsWith("https://")) {
      return {
        status: 302,
        ok: false,
        headers: { get: (k) => (k.toLowerCase() === "location" ? "http://127.0.0.1/downgraded.tar.gz" : null) },
        body: null,
      };
    }
    throw Error("should never follow downgrade");
  };
  await assert.rejects(
    () => safeFetch("https://github.com/johnny4young/herdr-relevo/releases/latest", { fetch: downgradeFetch, allowLoopbackHttp: true }),
    /HTTPS/i,
  );

  let cancelled = false;
  const hugeFetch = async () => ({
    status: 200,
    ok: true,
    headers: { get: () => null },
    body: {
      getReader() {
        let sent = 0;
        return {
          async read() {
            if (sent++ < 10) return { done: false, value: new Uint8Array(4096) };
            return { done: true, value: undefined };
          },
          async cancel() { cancelled = true; },
        };
      },
    },
  });
  await assert.rejects(
    () => safeFetch("https://github.com/test/file", { fetch: hugeFetch, maxBytes: 8192 }),
    /exceeds/i,
  );
  assert.equal(cancelled, true);
});

test("release-archive.mjs builds verified checksummed release assets with zero symlinks, no test/ or AppleDouble entries, and resolvable script imports", () => {
  const currentVersion = versionOf(REPO);
  const outDir = path.join(base, "dist");
  const result = buildReleaseArchive({ repo: REPO, version: currentVersion, out: outDir });
  assert.ok(fs.existsSync(result.archivePath));
  assert.ok(fs.existsSync(result.installerPath));
  assert.ok(fs.existsSync(result.checksumsPath));

  const sums = parseSha256Sums(fs.readFileSync(result.checksumsPath, "utf8"));
  verifySha256(fs.readFileSync(result.archivePath), sums.get(`herdr-relevo-${currentVersion}.tar.gz`));
  verifySha256(fs.readFileSync(result.installerPath), sums.get("install-release.sh"));

  const tv = spawnSync("tar", ["-tvzf", result.archivePath], { encoding: "utf8" });
  const tz = spawnSync("tar", ["-tzf", result.archivePath], { encoding: "utf8" });
  assert.equal(tv.status, 0, tv.stderr);
  assert.equal(tz.status, 0, tz.stderr);
  assertSafeTarListing(tv.stdout, tz.stdout, `herdr-relevo-${currentVersion}`);

  const entries = tz.stdout.trim().split("\n");
  assert.equal(entries.some((e) => /(^|\/)test\//.test(e)), false, "no test/ files shipped");
  assert.equal(entries.some((e) => /(^|\/)\._/.test(e)), false, "no AppleDouble ._* entries");
  assert.equal(entries.some((e) => e.endsWith("scripts/relevo-layout.mjs")), false, "omits relevo-layout.mjs");

  const extractDir = path.join(base, "extracted");
  fs.mkdirSync(extractDir);
  assert.equal(spawnSync("tar", ["-xzf", result.archivePath, "-C", extractDir]).status, 0);
  const rootDir = path.join(extractDir, `herdr-relevo-${currentVersion}`);
  assertNoSymlinks(rootDir);
  assert.equal(fs.readFileSync(path.join(rootDir, "VERSION"), "utf8").trim(), currentVersion);
  assert.equal((fs.statSync(path.join(rootDir, "mods/relevo/hooks/relevo-labels.sh")).mode & 0o111) !== 0, true);

  // Verify every relative import in every shipped scripts/**/*.mjs resolves inside the extracted archive.
  const collectMjs = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? collectMjs(full) : entry.name.endsWith(".mjs") ? [full] : [];
  });
  const shippedScripts = collectMjs(path.join(rootDir, "scripts"));
  assert.ok(shippedScripts.length >= 5);
  const importRe = /(?:from\s+["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\))/g;
  for (const file of shippedScripts) {
    const src = fs.readFileSync(file, "utf8");
    for (const match of src.matchAll(importRe)) {
      const spec = match[1] ?? match[2];
      const target = path.resolve(path.dirname(file), spec);
      assert.equal(fs.existsSync(target), true, `${path.relative(rootDir, file)} imports missing ${spec}`);
    }
  }

  // Fails hard on version mismatch or missing mod files without creating an empty artifact.
  const badOut = path.join(base, "bad-out");
  assert.throws(() => buildReleaseArchive({ repo: REPO, version: "9.9.9", out: badOut }), /mismatch/i);
  assert.equal(fs.existsSync(badOut), false);

  const brokenRepo = path.join(base, "broken-repo");
  fs.mkdirSync(brokenRepo);
  assert.throws(() => buildReleaseArchive({ repo: brokenRepo, version: currentVersion, out: badOut, allowVersionMismatch: true }), /not a Relevo checkout/);
  assert.equal(fs.existsSync(badOut), false);

  const cliMissing = spawnSync(process.execPath, [path.join(REPO, "scripts/release-archive.mjs")], { encoding: "utf8" });
  assert.notEqual(cliMissing.status, 0);
});

test("relevo update verifies checksums, tar safety, VERSION, preserves user customizations, and spawns extracted installer", async () => {
  const repoV1Parent = path.join(base, "repo-v1-parent");
  const repoV1 = path.join(repoV1Parent, "herdr-relevo-1.0.0");
  const repoV2Parent = path.join(base, "repo-v2-parent");
  const repoV2 = path.join(repoV2Parent, "herdr-relevo-1.1.0");
  buildMinimalRepo(repoV1, "1.0.0", false);
  buildMinimalRepo(repoV2, "1.1.0", true);

  const archiveV1 = createTarball(repoV1Parent, "herdr-relevo-1.0.0", path.join(base, "herdr-relevo-1.0.0.tar.gz"));
  const sumsV1 = `${sha256Hex(archiveV1)}  herdr-relevo-1.0.0.tar.gz\n`;
  let v1DownloadCount = 0;

  const archiveV2 = createTarball(repoV2Parent, "herdr-relevo-1.1.0", path.join(base, "herdr-relevo-1.1.0.tar.gz"));
  const sumsV2 = `${sha256Hex(archiveV2)}  herdr-relevo-1.1.0.tar.gz\n`;

  // Malicious fixtures: symlink, hard link, and version spoof.
  const symStage = path.join(base, "sym-stage");
  put(symStage, "herdr-relevo-1.2.0/VERSION", "1.2.0\n");
  fs.symlinkSync("/tmp/outside-target", path.join(symStage, "herdr-relevo-1.2.0/link"));
  const symArchive = createTarball(symStage, "herdr-relevo-1.2.0", path.join(base, "sym.tar.gz"));

  const hardStage = path.join(base, "hard-stage");
  put(hardStage, "herdr-relevo-1.3.0/VERSION", "1.3.0\n");
  fs.linkSync(path.join(hardStage, "herdr-relevo-1.3.0/VERSION"), path.join(hardStage, "herdr-relevo-1.3.0/hard"));
  const hardArchive = createTarball(hardStage, "herdr-relevo-1.3.0", path.join(base, "hard.tar.gz"));

  const spoofStage = path.join(base, "spoof-stage");
  put(spoofStage, "herdr-relevo-1.4.0/VERSION", "1.3.9\n");
  const spoofArchive = createTarball(spoofStage, "herdr-relevo-1.4.0", path.join(base, "spoof.tar.gz"));

  const server = await startReleaseServer({
    "/owner/repo/releases/latest": (_req, res) => {
      res.writeHead(302, { Location: "/owner/repo/releases/tag/v1.1.0" });
      res.end();
    },
    "/owner/repo/releases/download/v1.0.0/SHA256SUMS.txt": (_req, res) => { v1DownloadCount++; res.writeHead(200); res.end(sumsV1); },
    "/owner/repo/releases/download/v1.0.0/herdr-relevo-1.0.0.tar.gz": (_req, res) => { v1DownloadCount++; res.writeHead(200); res.end(archiveV1); },
    "/owner/repo/releases/download/v1.1.0/SHA256SUMS.txt": (_req, res) => { res.writeHead(200); res.end(sumsV2); },
    "/owner/repo/releases/download/v1.1.0/herdr-relevo-1.1.0.tar.gz": (_req, res) => { res.writeHead(200); res.end(archiveV2); },
    "/owner/repo/releases/download/v1.1.1/SHA256SUMS.txt": (_req, res) => {
      res.writeHead(200);
      res.end(`${"e".repeat(64)}  herdr-relevo-1.1.1.tar.gz\n`);
    },
    "/owner/repo/releases/download/v1.1.1/herdr-relevo-1.1.1.tar.gz": (_req, res) => { res.writeHead(200); res.end(archiveV2); },
    "/owner/repo/releases/download/v1.2.0/SHA256SUMS.txt": (_req, res) => {
      res.writeHead(200);
      res.end(`${sha256Hex(symArchive)}  herdr-relevo-1.2.0.tar.gz\n`);
    },
    "/owner/repo/releases/download/v1.2.0/herdr-relevo-1.2.0.tar.gz": (_req, res) => { res.writeHead(200); res.end(symArchive); },
    "/owner/repo/releases/download/v1.3.0/SHA256SUMS.txt": (_req, res) => {
      res.writeHead(200);
      res.end(`${sha256Hex(hardArchive)}  herdr-relevo-1.3.0.tar.gz\n`);
    },
    "/owner/repo/releases/download/v1.3.0/herdr-relevo-1.3.0.tar.gz": (_req, res) => { res.writeHead(200); res.end(hardArchive); },
    "/owner/repo/releases/download/v1.4.0/SHA256SUMS.txt": (_req, res) => {
      res.writeHead(200);
      res.end(`${sha256Hex(spoofArchive)}  herdr-relevo-1.4.0.tar.gz\n`);
    },
    "/owner/repo/releases/download/v1.4.0/herdr-relevo-1.4.0.tar.gz": (_req, res) => { res.writeHead(200); res.end(spoofArchive); },
  });

  try {
    const resolved = await resolveLatestTag({ repo: "owner/repo", baseUrl: server.baseUrl, allowLoopbackHttp: true });
    assert.deepEqual(resolved, { version: "1.1.0", tag: "v1.1.0" });

    const root = path.join(base, "app");
    fs.mkdirSync(root);
    install({ source: repoV1, root });
    put(root, "mods/relevo/config.js", "// custom config\n");
    put(root, "mods/relevo/icons/me.png", "icon-bytes");
    put(root, "mods/relevo/main.js", "// my local edit\n");

    const beforeManifest = fs.readFileSync(path.join(root, "relevo-install/installed.json"), "utf8");

    // Tampered checksum, symlink, hard link, and spoofed VERSION all fail before touching root.
    for (const [ver, pattern] of [
      ["1.1.1", /SHA-256 mismatch/],
      ["1.2.0", /unsupported entry type|symlink/i],
      ["1.3.0", /unsupported entry type|link/i],
      ["1.4.0", /VERSION mismatch/],
    ]) {
      await assert.rejects(
        () => update({ root, version: ver, repo: "owner/repo", baseUrl: server.baseUrl, allowLoopbackHttp: true }),
        pattern,
      );
      assert.equal(fs.readFileSync(path.join(root, "relevo-install/installed.json"), "utf8"), beforeManifest);
    }

    // Dry run writes nothing.
    const dryLogs = [];
    const dryCode = await update({
      root,
      dry: true,
      repo: "owner/repo",
      baseUrl: server.baseUrl,
      allowLoopbackHttp: true,
      log: (l) => dryLogs.push(l),
    });
    assert.equal(dryCode, 0, dryLogs.join("\n"));
    assert.equal(fs.readFileSync(path.join(root, "relevo-install/installed.json"), "utf8"), beforeManifest);
    assert.ok(dryLogs.some((l) => l.includes("Would install Relevo 1.1.0")));

    // Real upgrade without mods/issues -> installs v1.1.0 + 6th mod, preserves config/icons/edits/backups, doctor exits 1.
    const fakeBin = createFakeBin(path.join(base, "fake-bin"));
    const env = { ...process.env, PATH: `${fakeBin}${path.delimiter}/bin${path.delimiter}/usr/bin`, HOME: base };
    const upLogs = [];
    const failDocCode = await update({
      root,
      repo: "owner/repo",
      baseUrl: server.baseUrl,
      allowLoopbackHttp: true,
      env,
      log: (l) => upLogs.push(l),
    });
    assert.equal(failDocCode, 1, upLogs.join("\n"));
    assert.equal(readManifest(root).version, "1.1.0");
    assert.equal(fs.readFileSync(path.join(root, "mods/relevo/config.js"), "utf8"), "// custom config\n");
    assert.equal(fs.readFileSync(path.join(root, "mods/relevo/icons/me.png"), "utf8"), "icon-bytes");
    assert.equal(fs.readFileSync(path.join(root, "mods/relevo/main.js"), "utf8"), "// my local edit\n");
    assert.equal(fs.readFileSync(path.join(root, "mods/relevo/main.js.new"), "utf8"), "// relevo 1.1.0\n");
    assert.equal(fs.existsSync(path.join(root, "mods/relevo-extra/main.js")), true, "spawned extracted installer installed the 6th mod");
    assert.equal(fs.existsSync(path.join(root, "relevo-install/backups")), true);

    // With --skip-doctor returns 0 even without mods/issues.
    const skipCode = await update({
      root,
      skipDoctor: true,
      repo: "owner/repo",
      baseUrl: server.baseUrl,
      allowLoopbackHttp: true,
      env,
    });
    assert.equal(skipCode, 0);

    // With mods/issues present, full update + doctor returns 0, and Cellar path logs Homebrew upgrade tip.
    fs.mkdirSync(path.join(root, "mods/issues"), { recursive: true });
    const passLogs = [];
    const passCode = await update({
      root,
      repo: "owner/repo",
      baseUrl: server.baseUrl,
      allowLoopbackHttp: true,
      env,
      log: (l) => passLogs.push(l),
      scriptPath: "/opt/homebrew/Cellar/relevo/0.30.0/libexec/scripts/lib/release.mjs",
    });
    assert.equal(passCode, 0, passLogs.join("\n"));
    assert.ok(passLogs.some((l) => l.includes("brew upgrade johnny4young/tap/relevo")), passLogs.join("\n"));

    // Downgrade via explicit --version without --allow-downgrade is refused BEFORE downloading the older archive.
    v1DownloadCount = 0;
    await assert.rejects(
      () => update({ root, version: "1.0.0", repo: "owner/repo", baseUrl: server.baseUrl, allowLoopbackHttp: true, env }),
      /Installed Relevo 1\.1\.0 is newer than 1\.0\.0\. Pass --allow-downgrade/,
    );
    assert.equal(v1DownloadCount, 0, "older archive must not be downloaded without --allow-downgrade");
    assert.equal(readManifest(root).version, "1.1.0");

    // With explicit --allow-downgrade, rollback downloads and installs cleanly.
    const downCode = await update({
      root,
      version: "1.0.0",
      allowDowngrade: true,
      skipDoctor: true,
      repo: "owner/repo",
      baseUrl: server.baseUrl,
      allowLoopbackHttp: true,
      env,
    });
    assert.equal(downCode, 0);
    assert.ok(v1DownloadCount > 0);
    assert.equal(readManifest(root).version, "1.0.0");

    // Rejects dot-segment repo values.
    await assert.rejects(() => resolveLatestTag({ repo: "owner/..", baseUrl: server.baseUrl, allowLoopbackHttp: true }), /Invalid GitHub repository/);
    await assert.rejects(() => resolveLatestTag({ repo: "./repo", baseUrl: server.baseUrl, allowLoopbackHttp: true }), /Invalid GitHub repository/);
  } finally {
    await server.close();
  }
});

test("install-release.sh verifies checksums and tar safety, works piped via stdin, handles spaces in --root, and applies subcommand exit codes", async () => {
  const repo = path.join(base, "sh-repo");
  buildMinimalRepo(repo, "1.5.0", false);
  const dist = path.join(base, "sh-dist");
  const built = buildReleaseArchive({ repo, version: "1.5.0", out: dist });
  const archive = fs.readFileSync(built.archivePath);
  const sums = fs.readFileSync(built.checksumsPath, "utf8");

  const symStage = path.join(base, "sh-sym");
  put(symStage, "herdr-relevo-1.5.1/VERSION", "1.5.1\n");
  fs.symlinkSync("/tmp/outside-target", path.join(symStage, "herdr-relevo-1.5.1/link"));
  const symArchive = createTarball(symStage, "herdr-relevo-1.5.1", path.join(base, "sh-sym.tar.gz"));

  const hardStage = path.join(base, "sh-hard");
  put(hardStage, "herdr-relevo-1.5.2/VERSION", "1.5.2\n");
  fs.linkSync(path.join(hardStage, "herdr-relevo-1.5.2/VERSION"), path.join(hardStage, "herdr-relevo-1.5.2/hard"));
  const hardArchive = createTarball(hardStage, "herdr-relevo-1.5.2", path.join(base, "sh-hard.tar.gz"));

  const spoofStage = path.join(base, "sh-spoof");
  put(spoofStage, "herdr-relevo-1.5.3/VERSION", "1.5.0\n");
  const spoofArchive = createTarball(spoofStage, "herdr-relevo-1.5.3", path.join(base, "sh-spoof.tar.gz"));

  const server = await startReleaseServer({
    "/owner/repo/releases/latest": (_req, res) => {
      res.writeHead(302, { Location: "/owner/repo/releases/tag/v1.5.0" });
      res.end();
    },
    "/owner/repo/releases/download/v1.5.0/SHA256SUMS.txt": (_req, res) => { res.writeHead(200); res.end(sums); },
    "/owner/repo/releases/download/v1.5.0/herdr-relevo-1.5.0.tar.gz": (_req, res) => { res.writeHead(200); res.end(archive); },
    "/owner/repo/releases/download/v1.5.9/SHA256SUMS.txt": (_req, res) => {
      res.writeHead(200);
      res.end(`${"c".repeat(64)}  herdr-relevo-1.5.9.tar.gz\n`);
    },
    "/owner/repo/releases/download/v1.5.9/herdr-relevo-1.5.9.tar.gz": (_req, res) => { res.writeHead(200); res.end(archive); },
    "/owner/repo/releases/download/v1.5.1/SHA256SUMS.txt": (_req, res) => {
      res.writeHead(200);
      res.end(`${sha256Hex(symArchive)}  herdr-relevo-1.5.1.tar.gz\n`);
    },
    "/owner/repo/releases/download/v1.5.1/herdr-relevo-1.5.1.tar.gz": (_req, res) => { res.writeHead(200); res.end(symArchive); },
    "/owner/repo/releases/download/v1.5.2/SHA256SUMS.txt": (_req, res) => {
      res.writeHead(200);
      res.end(`${sha256Hex(hardArchive)}  herdr-relevo-1.5.2.tar.gz\n`);
    },
    "/owner/repo/releases/download/v1.5.2/herdr-relevo-1.5.2.tar.gz": (_req, res) => { res.writeHead(200); res.end(hardArchive); },
    "/owner/repo/releases/download/v1.5.3/SHA256SUMS.txt": (_req, res) => {
      res.writeHead(200);
      res.end(`${sha256Hex(spoofArchive)}  herdr-relevo-1.5.3.tar.gz\n`);
    },
    "/owner/repo/releases/download/v1.5.3/herdr-relevo-1.5.3.tar.gz": (_req, res) => { res.writeHead(200); res.end(spoofArchive); },
  });

  try {
    const scriptText = fs.readFileSync(INSTALL_SH, "utf8");
    const fakeBin = createFakeBin(path.join(base, "sh-bin"));
    const baseEnv = {
      ...process.env,
      RELEVO_RELEASE_BASE_URL: server.baseUrl,
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${fakeBin}${path.delimiter}${process.env.PATH}`,
      HOME: base,
    };
    const runPiped = (args, extraEnv = {}) => new Promise((resolve, reject) => {
      const child = spawn("sh", ["-s", "--", ...args], {
        env: { ...baseEnv, ...extraEnv },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
      child.stdin.end(scriptText);
    });

    const badRoot = path.join(base, "untouched app");
    fs.mkdirSync(badRoot);
    for (const ver of ["1.5.9", "1.5.1", "1.5.2", "1.5.3"]) {
      const r = await runPiped(["--repo", "owner/repo", "--version", ver, "--root", badRoot]);
      assert.notEqual(r.status, 0, `expected failure for ${ver}: ${r.stdout}\n${r.stderr}`);
      assert.deepEqual(fs.readdirSync(badRoot), [], `${ver} must not touch root`);
    }

    // Clean first install without mods/issues -> installs and prints doctor notice, exits 0.
    const spacedRoot = path.join(base, "herdr app dir");
    fs.mkdirSync(spacedRoot);
    const first = await runPiped(["--repo", "owner/repo", "--root", spacedRoot]);
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    assert.match(first.stdout, /Relevo 1\.5\.0 is installed; doctor found items to finish\./);
    assert.equal(readManifest(spacedRoot).version, "1.5.0");

    // Explicit doctor without mods/issues exits 1.
    const docFail = await runPiped(["doctor", "--repo", "owner/repo", "--root", spacedRoot]);
    assert.equal(docFail.status, 1, `${docFail.stdout}\n${docFail.stderr}`);

    // Clean install with mods/issues passes doctor without the "items to finish" notice.
    fs.mkdirSync(path.join(spacedRoot, "mods/issues"), { recursive: true });
    const second = await runPiped(["install", "--repo", "owner/repo", "--root", spacedRoot]);
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    assert.equal(second.stdout.includes("doctor found items to finish"), false, second.stdout);

    // --skip-doctor skips doctor entirely.
    const skipped = await runPiped(["--repo", "owner/repo", "--skip-doctor", "--root", spacedRoot]);
    assert.equal(skipped.status, 0, `${skipped.stdout}\n${skipped.stderr}`);
    assert.equal(skipped.stdout.includes("ok    "), false, skipped.stdout);

    // uninstall removes installed files cleanly.
    const removed = await runPiped(["uninstall", "--repo", "owner/repo", "--root", spacedRoot]);
    assert.equal(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
    assert.equal(fs.existsSync(path.join(spacedRoot, "mods/relevo-tabs")), false);

    // --root=<dir> form forwards two tokens to relevo.mjs and rejects empty --root=.
    const eqRoot = path.join(base, "eq root dir");
    fs.mkdirSync(eqRoot);
    const eqRun = await runPiped(["--repo", "owner/repo", "--skip-doctor", `--root=${eqRoot}`]);
    assert.equal(eqRun.status, 0, `${eqRun.stdout}\n${eqRun.stderr}`);
    assert.equal(readManifest(eqRoot).version, "1.5.0");

    const emptyRoot = await runPiped(["--repo", "owner/repo", "--root="]);
    assert.equal(emptyRoot.status, 2);

    // Rejects loopback userinfo bypass URLs and dot-segment repo values.
    for (const badBase of ["http://localhost:@evil.com", "http://127.0.0.1:@evil.com", "http://evil.com"]) {
      const badUrlRun = await runPiped(["--repo", "owner/repo", "--root", eqRoot], { RELEVO_RELEASE_BASE_URL: badBase });
      assert.notEqual(badUrlRun.status, 0, `must reject ${badBase}`);
      assert.match(badUrlRun.stderr, /refusing non-HTTPS/i);
    }
    for (const badRepo of ["owner/..", "./repo", "../repo", "owner/."]) {
      const badRepoRun = await runPiped(["--repo", badRepo, "--root", eqRoot]);
      assert.equal(badRepoRun.status, 2, `must reject --repo ${badRepo}`);
    }
  } finally {
    await server.close();
  }
});

test("packaging/Formula/relevo.rb is valid Ruby, omits version stanza, declares Apache-2.0, and matches sync-readme URL extraction", () => {
  const rb = fs.readFileSync(FORMULA, "utf8");
  assert.match(rb, /^\s*license\s+"Apache-2\.0"/m);
  assert.match(rb, /^\s*depends_on\s+"node"/m);
  assert.equal(/^\s*version\s+"/m.test(rb), false, "omits redundant version stanza");
  const urlMatch = /^\s*url\s+"([^"]+)"/m.exec(rb);
  assert.ok(urlMatch, "formula has url stanza");
  const versionMatch = /(?:\/v|[-_])(\d+\.\d+\.\d+)(?=[./_-]|$)/.exec(urlMatch[1]);
  assert.ok(versionMatch, `sync-readme URL regex extracts version from ${urlMatch[1]}`);

  const ruby = spawnSync("ruby", ["-c", FORMULA], { encoding: "utf8" });
  if (!ruby.error) assert.equal(ruby.status, 0, ruby.stderr);
});

test("scripts/update-homebrew-tap.sh updates a bare tap repo and warns cleanly when TAP_DEPLOY_KEY is unset", () => {
  const newSha = "a1b2c3d4".repeat(8);

  // Unset TAP_DEPLOY_KEY without RELEVO_TAP_REMOTE warns and exits 0.
  const summaryFile = path.join(base, "step-summary.md");
  const warnRun = spawnSync(TAP_SCRIPT, ["--version", "0.31.0", "--sha256", newSha], {
    env: {
      ...process.env,
      TAP_DEPLOY_KEY: "",
      RELEVO_TAP_REMOTE: "",
      GITHUB_ACTIONS: "true",
      GITHUB_STEP_SUMMARY: summaryFile,
    },
    encoding: "utf8",
  });
  assert.equal(warnRun.status, 0, warnRun.stderr);
  assert.match(warnRun.stdout + warnRun.stderr, /::warning::.*TAP_DEPLOY_KEY/);
  assert.match(fs.readFileSync(summaryFile, "utf8"), /TAP_DEPLOY_KEY/);

  // Local bare git tap repo update via RELEVO_TAP_REMOTE.
  const bare = path.join(base, "tap.git");
  const seed = path.join(base, "tap-seed");
  assert.equal(spawnSync("git", ["init", "--bare", "--initial-branch=main", bare]).status, 0);
  assert.equal(spawnSync("git", ["clone", bare, seed]).status, 0);
  put(seed, "README.md", "# tap\n");
  assert.equal(spawnSync("git", ["-C", seed, "config", "user.name", "Test"]).status, 0);
  assert.equal(spawnSync("git", ["-C", seed, "config", "user.email", "test@example.com"]).status, 0);
  assert.equal(spawnSync("git", ["-C", seed, "add", "README.md"]).status, 0);
  assert.equal(spawnSync("git", ["-C", seed, "commit", "-m", "init"]).status, 0);
  assert.equal(spawnSync("git", ["-C", seed, "push", "origin", "HEAD:main"]).status, 0);

  const pushRun = spawnSync(TAP_SCRIPT, ["--version", "0.31.0", "--sha256", newSha], {
    env: { ...process.env, RELEVO_TAP_REMOTE: bare, TAP_DEPLOY_KEY: "" },
    encoding: "utf8",
  });
  assert.equal(pushRun.status, 0, `${pushRun.stdout}\n${pushRun.stderr}`);

  const check = path.join(base, "tap-check");
  assert.equal(spawnSync("git", ["clone", "--branch", "main", bare, check]).status, 0);
  const updated = fs.readFileSync(path.join(check, "Formula/relevo.rb"), "utf8");
  assert.match(updated, /url "https:\/\/github\.com\/johnny4young\/herdr-relevo\/releases\/download\/v0\.31\.0\/herdr-relevo-0\.31\.0\.tar\.gz"/);
  assert.match(updated, new RegExp(`sha256 "${newSha}"`));
  assert.equal(/^\s*version\s+"/m.test(updated), false);

  // Rejects Ruby interpolation/backslash injection in --url and dot-segment repo/tap values.
  for (const badUrl of [
    'https://github.com/johnny4young/herdr-relevo/releases/download/v0.31.0/herdr-relevo-0.31.0.tar.gz#{system("id")}',
    "https://github.com/johnny4young/herdr-relevo/releases/download/v0.31.0/herdr-relevo-0.31.0.tar.gz\\x",
  ]) {
    const bad = spawnSync(TAP_SCRIPT, ["--version", "0.31.0", "--sha256", newSha, "--url", badUrl], {
      env: { ...process.env, RELEVO_TAP_REMOTE: bare, TAP_DEPLOY_KEY: "" },
      encoding: "utf8",
    });
    assert.equal(bad.status, 2, `must reject unsafe --url: ${badUrl}`);
  }
  for (const flagArgs of [["--repo", "owner/.."], ["--tap", "../tap"]]) {
    const bad = spawnSync(TAP_SCRIPT, ["--version", "0.31.0", "--sha256", newSha, ...flagArgs], {
      env: { ...process.env, RELEVO_TAP_REMOTE: bare, TAP_DEPLOY_KEY: "" },
      encoding: "utf8",
    });
    assert.equal(bad.status, 2, `must reject ${flagArgs.join(" ")}`);
  }
});

test(".github/workflows/release.yml changelog extractor captures full section bullets", () => {
  const workflow = fs.readFileSync(path.join(REPO, ".github/workflows/release.yml"), "utf8");
  const match = /node -e '([^']*)' "\$VERSION" "\$notes_file"/.exec(workflow);
  assert.ok(match, "release.yml contains changelog extractor snippet");
  const outNotes = path.join(base, "notes.md");
  const run = spawnSync(process.execPath, ["-e", match[1], versionOf(REPO), outNotes], { cwd: REPO, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const notes = fs.readFileSync(outNotes, "utf8");
  assert.ok(notes.startsWith(`## ${versionOf(REPO)}`), notes);
  assert.ok(notes.includes("\n- "), `expected release note bullets, got:\n${notes}`);
});

test("install-release.sh exits with signal status and cleans up temp dir on SIGTERM", { timeout: 5000 }, async () => {
  let reqArrived;
  const arrived = new Promise((resolve) => { reqArrived = resolve; });
  const server = http.createServer((_req, _res) => { reqArrived(); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const tmpParent = path.join(base, "sig-tmp");
  fs.mkdirSync(tmpParent);
  try {
    const child = spawn("sh", [INSTALL_SH, "--repo", "owner/repo", "--root", base], {
      env: { ...process.env, RELEVO_RELEASE_BASE_URL: `http://127.0.0.1:${port}`, TMPDIR: tmpParent },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    await arrived;
    process.kill(-child.pid, "SIGTERM");
    const result = await new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
    assert.ok(result.code === 143 || result.signal === "SIGTERM", JSON.stringify(result));
    assert.deepEqual(fs.readdirSync(tmpParent), [], "temp dir must be cleaned up on SIGTERM");
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
