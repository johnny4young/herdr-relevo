// Loader for opt-in repository review rules (local file, or GitHub contents API with a cache).
// Never blocks a review: what it could not read or left out comes back in `error` and `omitted`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { run } from './process.mjs';
import { privateDir, stateDir } from './store.mjs';
import { GIT_READ } from '../lib/git.js';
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
    return buf.subarray(0, offset).toString('utf8');
  } finally {
    fsImpl.closeSync(fd);
  }
}

// A file comes back as application/vnd.github.raw whatever it holds; a folder or a submodule, as application/json.
// `gone`: GitHub answered that the file is not there to read, so an older copy must not stand in for it.
async function fetchGithubFile(endpoint, runCommand) {
  const fail = (message, gone) => Object.assign(Error(message), { gone });
  const res = await runCommand(['gh', 'api', '-i', '-H', 'Accept: application/vnd.github.raw', endpoint], {
    timeout: GH_TIMEOUT_MS,
    limit: MAX_RULES_BYTES + MAX_GH_HEADERS,
  });
  const text = String(res?.stdout ?? ''), end = /\r?\n\r?\n/.exec(text), status = /^HTTP\/\S+ (\d{3})/.exec(text)?.[1];
  const failed = () => fail(String(res?.stderr || 'GitHub did not answer').trim().slice(0, 200), status === '404');
  if (!end || status !== '200') throw failed();
  if (!/^content-type:\s*application\/vnd\.github\.raw\b/im.test(text.slice(0, end.index))) throw fail('Review rules GitHub path is not a file', true);
  const raw = text.slice(end.index + end[0].length);
  if (Buffer.byteLength(raw, 'utf8') > MAX_RULES_BYTES) throw fail('Review rules file exceeds size limit', true);
  if (res.code !== 0) throw failed();
  return raw;
}

// Worktrees and subfolders of one repository share its common git folder.
async function sameRepository(a, b, runCommand) {
  const common = async (dir) => {
    const r = await runCommand(['git', ...GIT_READ, '-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 5000, limit: 4096 }).catch(() => null);
    return r?.code === 0 ? r.stdout.trim() : '';
  };
  const [left, right] = await Promise.all([common(a), common(b)]);
  return Boolean(left) && left === right;
}

export async function loadReviewRules({
  source,
  repo = null,
  root = null,
  home = null,
  cacheFile = null,
  ttlMs = RULES_CACHE_TTL_MS,
  clock = Date.now,
  runCommand = run,
  fsImpl = fs,
  userHome = os.homedir(),
} = {}) {
  let spec;
  try {
    spec = parseReviewRulesSource(source);
  } catch (error) {
    return { rules: [], source: null, cached: false, error: String(error?.message ?? error) };
  }
  if (!spec) return { rules: [], source: null, cached: false, error: null };

  const format = formatFromPath(spec.path);
  const failed = (error) => ({ rules: [], source: spec.key, cached: false, error: String(error?.message ?? error) });
  // A local file is read each time, never copied into the cache.
  if (spec.kind === 'local') {
    const resolved = spec.path.startsWith('~/') ? path.join(userHome, spec.path.slice(2)) : spec.path;
    try {
      const raw = readBoundedLocalFile(resolved, fsImpl);
      const own = root ? await sameRepository(path.dirname(resolved), root, runCommand) : false;
      return { ...parseReviewRules(raw, { repo, own, format }), source: spec.key, cached: false };
    } catch (error) {
      return failed(error);
    }
  }

  const now = clock();
  const own = typeof repo === 'string' && repo.trim().toLowerCase() === spec.repo.toLowerCase();
  const cFile = cachePathFor(home, cacheFile);
  const cache = readCache(cFile, fsImpl);
  const held = cache.entries[spec.key];
  const entry = typeof held?.raw === 'string' && Number.isFinite(held.fetchedAt) ? held : null;
  const fromCache = () => ({ ...parseReviewRules(entry.raw, { repo, own, format }), source: spec.key, cached: true });
  if (entry && now >= entry.fetchedAt && now - entry.fetchedAt < ttlMs) return fromCache();

  const encodedPath = spec.path.split('/').map(encodeURIComponent).join('/');
  const endpoint = `repos/${spec.repo}/contents/${encodedPath}${spec.ref ? `?ref=${encodeURIComponent(spec.ref)}` : ''}`;
  let raw;
  try {
    raw = await fetchGithubFile(endpoint, runCommand);
  } catch (error) {
    if (entry && error?.gone) {
      delete cache.entries[spec.key];
      writeCache(cFile, cache, fsImpl);
    }
    if (!entry || error?.gone) return failed(error);
    const stale = fromCache(), age = new Date(entry.fetchedAt).toISOString().slice(0, 10);
    return { ...stale, error: [`${failed(error).error} (using the copy from ${age})`, stale.error].filter(Boolean).join(' · ') };
  }
  cache.entries[spec.key] = { raw, fetchedAt: now };
  writeCache(cFile, cache, fsImpl);
  return { ...parseReviewRules(raw, { repo, own, format }), source: spec.key, cached: false };
}
