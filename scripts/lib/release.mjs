// Release download, SHA-256 and tar safety verification, and `relevo update`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { spawnSync } from "node:child_process";
import { setTimeout, clearTimeout } from "node:timers";
import { URL, fileURLToPath } from "node:url";
import { compareSemver, readManifest } from "../relevo.mjs";

export const DEFAULT_REPO = "johnny4young/herdr-relevo";
export const DEFAULT_BASE_URL = "https://github.com";
const MAX_CHECKSUMS_BYTES = 64 * 1024;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_REDIRECTS = 5;

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VERSION_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const ZERO64_RE = /^0{64}$/;

export function normalizeReleaseVersion(raw) {
  if (typeof raw !== "string") throw Error(`Invalid release version: ${String(raw)}`);
  const trimmed = raw.trim();
  const match = VERSION_RE.exec(trimmed);
  if (!match) throw Error(`Invalid release version: ${trimmed || "(empty)"}`);
  const version = `${match[1]}.${match[2]}.${match[3]}`;
  return { version, tag: `v${version}` };
}

function assertValidRepo(repo) {
  if (typeof repo !== "string" || !REPO_RE.test(repo)) {
    throw Error(`Invalid GitHub repository: ${String(repo)}`);
  }
  const [owner, name] = repo.split("/");
  if (owner === "." || owner === ".." || name === "." || name === "..") {
    throw Error(`Invalid GitHub repository: ${repo}`);
  }
}

export function parseSha256Sums(text) {
  if (typeof text !== "string") throw Error("SHA256SUMS.txt is unreadable");
  const sums = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64}) [ *]([^\r\n]+)$/.exec(rawLine);
    if (!match) throw Error(`Malformed SHA256SUMS.txt line: ${line}`);
    const hex = match[1].toLowerCase();
    const filename = match[2];
    if (ZERO64_RE.test(hex)) throw Error(`Refusing placeholder all-zero SHA-256 for ${filename}`);
    if (filename.includes("/") || filename.includes("\\") || filename === "." || filename === "..") {
      throw Error(`Unsafe filename in SHA256SUMS.txt: ${filename}`);
    }
    if (sums.has(filename)) throw Error(`Duplicate SHA256SUMS.txt entry: ${filename}`);
    sums.set(filename, hex);
  }
  if (sums.size === 0) throw Error("SHA256SUMS.txt is empty");
  return sums;
}

export function verifySha256(buffer, expectedHex) {
  if (typeof expectedHex !== "string" || !HEX64_RE.test(expectedHex) || ZERO64_RE.test(expectedHex)) {
    throw Error(`Invalid expected SHA-256: ${String(expectedHex)}`);
  }
  const actual = createHash("sha256").update(buffer).digest();
  const expected = Buffer.from(expectedHex.toLowerCase(), "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw Error(`SHA-256 mismatch: expected ${expectedHex.toLowerCase()}, got ${actual.toString("hex")}`);
  }
  return actual.toString("hex");
}

const splitLines = (text) => {
  if (typeof text !== "string") return [];
  const trimmed = text.replace(/\r?\n$/, "");
  return trimmed ? trimmed.split(/\r?\n/) : [];
};

export function assertSafeTarListing(verboseText, namesText, expectedRoot) {
  if (!expectedRoot || expectedRoot.includes("/") || expectedRoot.includes("\\") || expectedRoot === "." || expectedRoot === "..") {
    throw Error(`Invalid expected archive root: ${String(expectedRoot)}`);
  }
  const verboseLines = splitLines(verboseText);
  const nameLines = splitLines(namesText);
  if (verboseLines.length === 0 || nameLines.length === 0) {
    throw Error("Archive listing is empty");
  }
  if (verboseLines.length !== nameLines.length) {
    throw Error(`Archive listing count mismatch (${verboseLines.length} verbose vs ${nameLines.length} paths)`);
  }
  for (const line of verboseLines) {
    if (!/^[-d]/.test(line)) {
      throw Error(`Archive contains unsupported entry type: ${line}`);
    }
  }
  for (const entry of nameLines) {
    if (!entry || /[\x00-\x1f\x7f]/.test(entry)) {
      throw Error(`Archive contains unsafe control characters in path: ${JSON.stringify(entry)}`);
    }
    if (entry.startsWith("/")) {
      throw Error(`Archive contains absolute path: ${entry}`);
    }
    if (entry.includes("\\")) {
      throw Error(`Archive contains backslash path: ${entry}`);
    }
    const normalized = entry.endsWith("/") ? entry.slice(0, -1) : entry;
    const segments = normalized.split("/");
    if (segments.some((s) => s === "" || s === "." || s === "..")) {
      throw Error(`Archive contains path traversal or empty segment: ${entry}`);
    }
    if (normalized !== expectedRoot && !normalized.startsWith(`${expectedRoot}/`)) {
      throw Error(`Archive entry escapes expected root ${expectedRoot}/: ${entry}`);
    }
  }
}

export function assertNoSymlinks(dir) {
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) throw Error(`Extracted archive contains symlink: ${full}`);
    if (stat.isDirectory()) assertNoSymlinks(full);
    else if (!stat.isFile()) throw Error(`Extracted archive contains non-regular file: ${full}`);
  }
}

function isLoopbackHttp(parsed) {
  return parsed.protocol === "http:" && (
    parsed.hostname === "127.0.0.1"
    || parsed.hostname === "localhost"
    || parsed.hostname === "[::1]"
  );
}

function assertAllowedUrl(rawUrl, allowLoopbackHttp) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw Error(`Invalid release URL: ${String(rawUrl)}`);
  }
  if (parsed.protocol === "https:") return parsed;
  if (allowLoopbackHttp && isLoopbackHttp(parsed)) return parsed;
  throw Error(`Refusing non-HTTPS release URL: ${parsed.protocol}//${parsed.host}`);
}

async function readBoundedBody(res, maxBytes) {
  const headerLen = res.headers?.get?.("content-length");
  if (headerLen && Number(headerLen) > maxBytes) {
    await res.body?.cancel?.().catch(() => {});
    throw Error(`Response exceeds ${maxBytes} bytes`);
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel?.().catch(() => {});
          throw Error(`Response exceeds ${maxBytes} bytes`);
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks, total);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw Error(`Response exceeds ${maxBytes} bytes`);
  return buf;
}

export async function safeFetch(url, {
  fetch: fetchFn = fetch,
  allowLoopbackHttp = false,
  maxBytes = MAX_ARCHIVE_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRedirects = MAX_REDIRECTS,
} = {}) {
  let current = assertAllowedUrl(url, allowLoopbackHttp);
  for (let hops = 0; hops <= maxRedirects; hops++) {
    const controller = new globalThis.AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchFn(current.href, {
        redirect: "manual",
        signal: controller.signal,
        headers: { "User-Agent": "herdr-relevo-updater" },
      });
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel?.().catch(() => {});
        const location = res.headers?.get?.("location");
        if (!location) throw Error(`Redirect (${res.status}) missing Location header`);
        if (hops >= maxRedirects) throw Error(`Too many redirects (>${maxRedirects}) fetching ${url}`);
        const next = new URL(location, current);
        if (current.protocol === "https:" && next.protocol !== "https:") {
          throw Error(`Refusing HTTPS-to-HTTP redirect downgrade to ${next.href}`);
        }
        current = assertAllowedUrl(next.href, allowLoopbackHttp);
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw Error(`Release download failed (${res.status}) for ${current.href}`);
      }
      const buffer = await readBoundedBody(res, maxBytes);
      return { buffer, url: current.href, status: res.status };
    } finally {
      clearTimeout(timer);
    }
  }
  throw Error(`Too many redirects fetching ${url}`);
}

export async function resolveLatestTag({
  repo = DEFAULT_REPO,
  fetch: fetchFn = fetch,
  baseUrl = DEFAULT_BASE_URL,
  allowLoopbackHttp = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  assertValidRepo(repo);
  const startUrl = `${baseUrl.replace(/\/$/, "")}/${repo}/releases/latest`;
  const current = assertAllowedUrl(startUrl, allowLoopbackHttp);
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(current.href, {
      redirect: "manual",
      signal: controller.signal,
      headers: { "User-Agent": "herdr-relevo-updater" },
    });
    await res.body?.cancel?.().catch(() => {});
    if (res.status < 300 || res.status >= 400) {
      throw Error(`Could not resolve latest release for ${repo} (HTTP ${res.status})`);
    }
    const location = res.headers?.get?.("location");
    if (!location) throw Error(`Latest release redirect missing Location header for ${repo}`);
    const next = new URL(location, current);
    if (current.protocol === "https:" && next.protocol !== "https:") {
      throw Error(`Refusing HTTPS-to-HTTP redirect downgrade to ${next.href}`);
    }
    assertAllowedUrl(next.href, allowLoopbackHttp);
    const match = /\/releases\/tag\/(v\d+\.\d+\.\d+)$/.exec(next.pathname);
    if (!match) throw Error(`Latest release redirect did not point to a stable vX.Y.Z tag: ${next.pathname}`);
    return normalizeReleaseVersion(match[1]);
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadRelease({
  repo = DEFAULT_REPO,
  version,
  fetch: fetchFn = fetch,
  baseUrl = DEFAULT_BASE_URL,
  allowLoopbackHttp = false,
  maxBytes = MAX_ARCHIVE_BYTES,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  assertValidRepo(repo);
  const { version: cleanVersion, tag } = normalizeReleaseVersion(version);
  const archiveName = `herdr-relevo-${cleanVersion}.tar.gz`;
  const prefix = `${baseUrl.replace(/\/$/, "")}/${repo}/releases/download/${tag}`;

  const sumsRes = await safeFetch(`${prefix}/SHA256SUMS.txt`, {
    fetch: fetchFn,
    allowLoopbackHttp,
    maxBytes: MAX_CHECKSUMS_BYTES,
    timeoutMs,
  });
  const sums = parseSha256Sums(sumsRes.buffer.toString("utf8"));
  const expectedSha = sums.get(archiveName);
  if (!expectedSha) throw Error(`SHA256SUMS.txt does not list ${archiveName}`);

  const archiveRes = await safeFetch(`${prefix}/${archiveName}`, {
    fetch: fetchFn,
    allowLoopbackHttp,
    maxBytes,
    timeoutMs,
  });
  verifySha256(archiveRes.buffer, expectedSha);
  return { version: cleanVersion, tag, archiveName, sha256: expectedSha, archive: archiveRes.buffer };
}

function emitLines(text, log) {
  if (!text) return;
  for (const line of text.replace(/\r?\n$/, "").split(/\r?\n/)) log(line);
}

function runNodeScript(args, { env, log }) {
  const result = spawnSync(process.execPath, args, { env, encoding: "utf8" });
  emitLines(result.stdout, log);
  emitLines(result.stderr, log);
  if (result.error) throw result.error;
  return result.status ?? 1;
}

export async function update({
  root,
  version,
  dry = false,
  skipDoctor = false,
  panels,
  allowDowngrade = false,
  repo = DEFAULT_REPO,
  fetch: fetchFn = fetch,
  baseUrl = DEFAULT_BASE_URL,
  allowLoopbackHttp = false,
  env = process.env,
  log = () => {},
  scriptPath = fileURLToPath(import.meta.url),
} = {}) {
  const target = version
    ? normalizeReleaseVersion(version)
    : await resolveLatestTag({ repo, fetch: fetchFn, baseUrl, allowLoopbackHttp });

  const installed = root ? readManifest(root) : null;
  if (installed?.version && compareSemver(installed.version, target.version) === 1 && !allowDowngrade) {
    throw Error(`Installed Relevo ${installed.version} is newer than ${target.version}. Pass --allow-downgrade to install it anyway.`);
  }

  const downloaded = await downloadRelease({
    repo,
    version: target.version,
    fetch: fetchFn,
    baseUrl,
    allowLoopbackHttp,
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-update-"));
  fs.chmodSync(tmpDir, 0o700);
  try {
    const archivePath = path.join(tmpDir, downloaded.archiveName);
    fs.writeFileSync(archivePath, downloaded.archive, { mode: 0o600 });

    const tv = spawnSync("tar", ["-tvzf", archivePath], { encoding: "utf8" });
    if (tv.status !== 0) throw Error(`tar -tvzf failed: ${(tv.stderr || "").trim()}`);
    const tz = spawnSync("tar", ["-tzf", archivePath], { encoding: "utf8" });
    if (tz.status !== 0) throw Error(`tar -tzf failed: ${(tz.stderr || "").trim()}`);

    const expectedRoot = `herdr-relevo-${downloaded.version}`;
    assertSafeTarListing(tv.stdout, tz.stdout, expectedRoot);

    const extractDir = path.join(tmpDir, "extract");
    fs.mkdirSync(extractDir, { mode: 0o700 });
    const extract = spawnSync("tar", ["-xzf", archivePath, "-C", extractDir], { encoding: "utf8" });
    if (extract.status !== 0) throw Error(`tar -xzf failed: ${(extract.stderr || "").trim()}`);

    const extracted = path.join(extractDir, expectedRoot);
    if (!fs.existsSync(extracted) || !fs.lstatSync(extracted).isDirectory()) {
      throw Error(`Extracted archive is missing ${expectedRoot}/`);
    }
    assertNoSymlinks(extracted);

    const versionFile = path.join(extracted, "VERSION");
    if (!fs.existsSync(versionFile)) throw Error("Extracted archive is missing VERSION");
    const actualVersion = fs.readFileSync(versionFile, "utf8").trim();
    if (actualVersion !== downloaded.version) {
      throw Error(`Archive VERSION mismatch: expected ${downloaded.version}, got ${actualVersion || "(empty)"}`);
    }

    const extractedCli = path.join(extracted, "scripts", "relevo.mjs");
    if (!fs.existsSync(extractedCli)) throw Error("Extracted archive is missing scripts/relevo.mjs");

    const installArgs = [
      extractedCli,
      "install",
      "--root", root,
      ...(dry ? ["--dry-run"] : []),
      ...(panels?.length ? ["--only", panels.join(",")] : []),
      ...(allowDowngrade ? ["--allow-downgrade"] : []),
    ];
    const installCode = runNodeScript(installArgs, { env, log });
    if (installCode !== 0) return installCode;

    if (/[\\/]Cellar[\\/]relevo[\\/]/.test(scriptPath)) {
      log("tip    To update the Homebrew relevo CLI itself, run: brew upgrade johnny4young/tap/relevo");
    }

    if (!dry && !skipDoctor) {
      return runNodeScript([extractedCli, "doctor", "--root", root], { env, log });
    }
    return 0;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
