// Cached loader for opt-in repository review rules (local file or GitHub contents API).
// Always fails open: an offline remote or unreadable file never blocks a review.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { run } from './process.mjs';
import { privateDir, stateDir } from './store.mjs';
import { MAX_RULES_BYTES, RULES_CACHE_TTL_MS, parseReviewRules, parseReviewRulesSource } from '../lib/review-rules.js';

const MAX_CACHE_ENTRIES = 16;
const MAX_CACHE_BYTES = MAX_RULES_BYTES * MAX_CACHE_ENTRIES + 65536;
const GH_TIMEOUT_MS = 15000;
const MAX_GH_HEADERS = 16384;

function formatFromPath(filePath) {
  const low = String(filePath ?? '').toLowerCase();
  if (low.endsWith('.json')) return 'json';
  if (low.endsWith('.md') || low.endsWith('.markdown')) return 'markdown';
  return null;
}

function cachePathFor(home, cacheFile) {
  if (cacheFile) return cacheFile;
  if (!home) return null;
  return path.join(privateDir(stateDir(home)), 'review-rules-cache.json');
}

function readCache(file, fsImpl) {
  if (!file) return { entries: {} };
  try {
    const stat = fsImpl.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CACHE_BYTES) return { entries: {} };
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') return { entries: {} };
    return { entries: parsed.entries };
  } catch {
    return { entries: {} };
  }
}

function writeCache(file, cache, fsImpl) {
  if (!file) return;
  try {
    if (fsImpl.existsSync(file) && fsImpl.lstatSync(file).isSymbolicLink()) return;
    const trimmed = Object.entries(cache.entries ?? {})
      .filter(([, v]) => v && typeof v.raw === 'string' && Number.isFinite(v.fetchedAt) && Buffer.byteLength(v.raw, 'utf8') <= MAX_RULES_BYTES)
      .sort((a, b) => b[1].fetchedAt - a[1].fetchedAt)
      .slice(0, MAX_CACHE_ENTRIES);
    const body = `${JSON.stringify({ entries: Object.fromEntries(trimmed) })}\n`;
    const dir = path.dirname(file);
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, `.review-rules-cache-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    const fd = fsImpl.openSync(tmp, flags, 0o600);
    try {
      fsImpl.writeFileSync(fd, body, 'utf8');
    } finally {
      fsImpl.closeSync(fd);
    }
    fsImpl.renameSync(tmp, file);
  } catch { /* cache write is best-effort */ }
}

function readBoundedLocalFile(filePath, fsImpl) {
  const stat = fsImpl.lstatSync(filePath);
  if (stat.isSymbolicLink()) throw Error('Refusing symlink for review rules');
  if (!stat.isFile()) throw Error('Review rules path must be a regular file');
  if (stat.size > MAX_RULES_BYTES) throw Error('Review rules file exceeds size limit');
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fsImpl.openSync(filePath, flags);
  try {
    const buf = Buffer.allocUnsafe(MAX_RULES_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const n = fsImpl.readSync(fd, buf, offset, buf.length - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    if (offset > MAX_RULES_BYTES) throw Error('Review rules file exceeds size limit');
    return { raw: buf.subarray(0, offset).toString('utf8'), mtimeMs: stat.mtimeMs };
  } finally {
    fsImpl.closeSync(fd);
  }
}

// A file comes back as application/vnd.github.raw whatever it holds; a folder or a submodule, as application/json.
function readGithubResponse({ stdout, truncated }) {
  const text = String(stdout ?? '');
  const end = /\r?\n\r?\n/.exec(text);
  if (!end) throw Error('Review rules response has no headers');
  if (!/^content-type:\s*application\/vnd\.github\.raw\b/im.test(text.slice(0, end.index))) throw Error('Review rules GitHub path is not a file');
  const raw = text.slice(end.index + end[0].length);
  if (truncated || Buffer.byteLength(raw, 'utf8') > MAX_RULES_BYTES) throw Error('Review rules file exceeds size limit');
  return raw;
}

export async function loadReviewRules({
  source,
  repo = null,
  home = null,
  cacheFile = null,
  ttlMs = RULES_CACHE_TTL_MS,
  clock = Date.now,
  runCommand = run,
  fsImpl = fs,
  userHome = os.homedir(),
} = {}) {
  if (source == null || source === '') {
    return { rules: [], source: null, cached: false, error: null };
  }
  let spec;
  try {
    spec = parseReviewRulesSource(source);
  } catch (error) {
    return { rules: [], source: null, cached: false, error: String(error?.message ?? error) };
  }
  if (!spec) return { rules: [], source: null, cached: false, error: null };

  const format = formatFromPath(spec.path);
  const now = clock();
  const cFile = cachePathFor(home, cacheFile);
  const cache = readCache(cFile, fsImpl);
  const entry = cache.entries?.[spec.key];

  if (spec.kind === 'local') {
    const resolved = spec.path.startsWith('~/') ? path.join(userHome, spec.path.slice(2)) : spec.path;
    try {
      const stat = fsImpl.lstatSync(resolved);
      if (stat.isSymbolicLink()) return { rules: [], source: spec.key, cached: false, error: 'Refusing symlink for review rules' };
      if (!stat.isFile()) return { rules: [], source: spec.key, cached: false, error: 'Review rules path must be a regular file' };
      if (stat.size > MAX_RULES_BYTES) return { rules: [], source: spec.key, cached: false, error: 'Review rules file exceeds size limit' };
      if (entry && typeof entry.raw === 'string' && now >= entry.fetchedAt && now - entry.fetchedAt < ttlMs && entry.mtimeMs === stat.mtimeMs) {
        return { rules: parseReviewRules(entry.raw, { repo, format }), source: spec.key, cached: true, error: null };
      }
      const { raw, mtimeMs } = readBoundedLocalFile(resolved, fsImpl);
      cache.entries[spec.key] = { raw, fetchedAt: now, mtimeMs };
      writeCache(cFile, cache, fsImpl);
      return { rules: parseReviewRules(raw, { repo, format }), source: spec.key, cached: false, error: null };
    } catch (error) {
      return { rules: [], source: spec.key, cached: false, error: String(error?.message ?? error) };
    }
  }

  // GitHub repo source: serve from 24-hour cache while fresh.
  if (entry && typeof entry.raw === 'string' && now >= entry.fetchedAt && now - entry.fetchedAt < ttlMs) {
    return { rules: parseReviewRules(entry.raw, { repo, format }), source: spec.key, cached: true, error: null };
  }

  const encodedPath = spec.path.split('/').map(encodeURIComponent).join('/');
  const endpoint = `repos/${spec.repo}/contents/${encodedPath}${spec.ref ? `?ref=${encodeURIComponent(spec.ref)}` : ''}`;
  let raw;
  try {
    const res = await runCommand(['gh', 'api', '-i', '-H', 'Accept: application/vnd.github.raw', endpoint], {
      timeout: GH_TIMEOUT_MS,
      limit: MAX_RULES_BYTES + MAX_GH_HEADERS,
    });
    if (!res || (res.code !== 0 && !res.truncated)) throw Error(String(res?.stderr || 'gh api failed').trim().slice(0, 200));
    raw = readGithubResponse(res);
  } catch (error) {
    return { rules: [], source: spec.key, cached: false, error: String(error?.message ?? error) };
  }
  cache.entries[spec.key] = { raw, fetchedAt: now };
  writeCache(cFile, cache, fsImpl);
  return { rules: parseReviewRules(raw, { repo, format }), source: spec.key, cached: false, error: null };
}
