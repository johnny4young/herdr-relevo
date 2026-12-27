import { createHash } from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { accessSync, constants as fsConstants, createReadStream as fileStream, existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { runCheck, loginEnv } from './process.mjs';
import { QUIET, venvReferencesSource } from './worktree.mjs';
import { sandboxGit } from './run-git.mjs';

const execFile = promisify(nodeExecFile);
const hash = (data) => createHash('sha256').update(data).digest('hex');
const inside = (base, path) => { const rel = relative(base, path); return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep)); };
const regular = async (path) => { const s = await lstat(path); if (!s.isFile() || s.isSymbolicLink()) throw new Error(`Expected regular file: ${path}`); return s; };

// env: a run worktree's own git folder (trustedEnv), so a `.git` file its agents rewrote isn't followed. `common`:
// the repository that folder belongs to, as checkoutRepo found it, rather than as git says.
export async function fingerprint(root, env, common = null) {
  root = await realpath(root);
  const run = (options, ...args) => sandboxGit(root, [...QUIET, ...args], { encoding: 'buffer', timeout: 10000, env, ...options });
  const top = (await run({}, 'rev-parse', '--show-toplevel')).stdout.toString().trim();
  if (resolve(top) !== root) throw new Error('Root must be the git checkout root');
  // A file git must hash again reads as Git LFS stores it, which may keep its copy.
  // Without the repository trust was found in, Git LFS may keep nothing.
  const lfs = common ?? env?.common ? join(common ?? env.common, 'lfs') : null, git = (...args) => run({ writes: lfs ? [lfs] : [], lfs: true }, ...args);
  const { stdout: head } = await run({}, 'rev-parse', '--verify', 'HEAD');
  const digest = createHash('sha256').update(head);
  const { stdout: diff } = await git('diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--binary', 'HEAD', '--'); digest.update(diff);
  const { stdout: names } = await run({}, 'ls-files', '--others', '--exclude-standard', '-z');
  let total = 0;
  for (const name of names.toString().split('\0').filter(Boolean).sort()) {
    // A repository an agent made inside the checkout counts by its name; looking inside would run its config.
    if (name.endsWith('/')) { digest.update(name); continue; }
    const path = resolve(root, name);
    if (!inside(root, path)) throw new Error('Untracked path escapes repository');
    const s = await regular(path), real = await realpath(path);
    if (!inside(root, real)) throw new Error('Untracked file escapes repository');
    total += s.size;
    if (total > 32 * 1024 * 1024) throw new Error('Untracked files exceed 32 MiB');
    const bytes = await readFile(path); total += bytes.length - s.size;
    if (total > 32 * 1024 * 1024) throw new Error('Untracked files exceed 32 MiB');
    digest.update(Buffer.from(name)); digest.update(Buffer.from([0])); digest.update(bytes);
  }
  return digest.digest('hex');
}

const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';
const ENV_ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=/;
const PROTECTED_ENV_VARS = new Set([
  'PATH', 'PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV', 'VIRTUAL_ENV_PROMPT',
  'UV_PROJECT_ENVIRONMENT', 'UV_PYTHON', 'PYTHONNOUSERSITE', 'PYTHONSTARTUP', 'CONDA_PREFIX',
]);
const PYTHON_TOOLS = new Set([
  'pytest', 'py.test', 'mypy', 'ruff', 'pyright', 'flake8', 'pylint', 'coverage',
  'unittest', 'nosetests', 'behave', 'django-admin', 'poetry', 'pipenv', 'pdm',
  'flask', 'uvicorn', 'gunicorn', 'celery', 'uv', 'uvx', 'tox', 'nox', 'hatch', 'pixi',
]);

const isEnvBinary = (tok) => basename(tok).toLowerCase().replace(/\.exe$/, '') === 'env';

// Strips leading `env` invocations and benign VAR=VAL assignments; returns null on flags/overrides that can undo sanitization.
export function unwrapEnv(argv) {
  if (!Array.isArray(argv) || !argv.length) return null;
  let i = 0;
  while (i < argv.length && isEnvBinary(argv[i])) {
    i += 1;
    let endOfFlags = false;
    while (i < argv.length) {
      const tok = argv[i];
      if (!endOfFlags) {
        if (tok === '--') { endOfFlags = true; i += 1; continue; }
        if (tok === '-0' || tok === '--null') { i += 1; continue; }
        if (tok === '-u' || tok === '--unset') {
          if (i + 1 >= argv.length || PROTECTED_ENV_VARS.has(argv[i + 1])) return null;
          i += 2; continue;
        }
        if (tok.startsWith('--unset=')) {
          if (PROTECTED_ENV_VARS.has(tok.slice('--unset='.length))) return null;
          i += 1; continue;
        }
        if (tok.startsWith('-')) return null;
      }
      const assign = ENV_ASSIGN.exec(tok);
      if (assign) {
        if (PROTECTED_ENV_VARS.has(assign[1])) return null;
        i += 1; continue;
      }
      break;
    }
  }
  while (i < argv.length) {
    const assign = ENV_ASSIGN.exec(argv[i]);
    if (!assign) break;
    if (PROTECTED_ENV_VARS.has(assign[1])) return null;
    i += 1;
  }
  if (i >= argv.length) return null;
  return { first: argv[i], rest: argv.slice(i + 1) };
}

const stripSep = (p) => (p.length > 1 ? p.replace(/[\\/]+$/, '') : p);
const realNative = (p) => {
  try { return realpathSync.native(p); } catch { return realpathSync(p); }
};
function normalizeExcluded(excludeRoots) {
  const roots = new Set();
  for (const raw of excludeRoots ?? []) {
    if (!raw) continue;
    roots.add(stripSep(resolve(raw)));
    try { roots.add(stripSep(realpathSync(raw))); } catch { /* may not exist */ }
    try { roots.add(stripSep(realpathSync.native(raw))); } catch { /* may not exist */ }
  }
  return [...roots];
}

function rootedIn(candidate, roots) {
  if (!candidate || !roots.length) return false;
  const variants = new Set();
  if (isAbsolute(candidate)) variants.add(stripSep(resolve(candidate)));
  try { variants.add(stripSep(realNative(candidate))); } catch { /* may not exist */ }
  for (const v of variants) {
    const vl = CASE_INSENSITIVE ? v.toLowerCase() : v;
    if (roots.some((r) => {
      const rl = CASE_INSENSITIVE ? r.toLowerCase() : r;
      return vl === rl || vl.startsWith(`${rl}${sep}`);
    })) return true;
  }
  return false;
}

function venvPrefixesForExecutable(exePath) {
  const prefixes = [];
  const seen = new Set();
  const addPrefix = (p) => {
    const norm = stripSep(resolve(p));
    if (!seen.has(norm)) { seen.add(norm); prefixes.push(norm); }
    try {
      const real = stripSep(realNative(p));
      if (!seen.has(real)) { seen.add(real); prefixes.push(real); }
    } catch { /* ignore */ }
  };
  let cur = exePath;
  for (let hop = 0; hop <= 16; hop += 1) {
    addPrefix(cur);
    const parent = dirname(cur), parentName = basename(parent);
    if (parentName === 'bin' || parentName === 'Scripts') addPrefix(dirname(parent));
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st?.isSymbolicLink()) break;
    try { cur = resolve(parent, readlinkSync(cur)); } catch { break; }
  }
  return prefixes.filter((prefix) => existsSync(join(prefix, 'pyvenv.cfg')) || existsSync(join(prefix, 'conda-meta')));
}

export function isPathInVenvPrefix(exeArg, { root } = {}) {
  if (!exeArg || (!exeArg.includes('/') && !exeArg.includes('\\'))) return false;
  const cand = root ? resolve(root, exeArg) : resolve(exeArg);
  return venvPrefixesForExecutable(cand).length > 0;
}

function uvPythonPathArgs(rest) {
  const paths = [];
  for (let i = 0; i < rest.length; i += 1) {
    const tok = rest[i];
    if (tok === '--') break;
    if ((tok === '--python' || tok === '-p') && i + 1 < rest.length) {
      const val = rest[i + 1];
      if (val.includes('/') || val.includes('\\')) paths.push(val);
      i += 1;
    } else if (tok.startsWith('--python=')) {
      const val = tok.slice('--python='.length);
      if (val.includes('/') || val.includes('\\')) paths.push(val);
    } else if (tok.startsWith('-p') && tok.length > 2) {
      const val = tok.startsWith('-p=') ? tok.slice(3) : tok.slice(2);
      if (val.includes('/') || val.includes('\\')) paths.push(val);
    }
  }
  return paths;
}

export function sanitizeCheckEnv(baseEnv, excludeRoots) {
  const out = { ...(baseEnv ?? {}) };
  delete out.VIRTUAL_ENV;
  delete out.VIRTUAL_ENV_PROMPT;
  delete out.PYTHONHOME;
  delete out.UV_PROJECT_ENVIRONMENT;
  delete out.CONDA_PREFIX;
  out.PYTHONNOUSERSITE = '1';
  const roots = normalizeExcluded(excludeRoots);
  if (out.PYTHONSTARTUP && (!isAbsolute(out.PYTHONSTARTUP) || rootedIn(out.PYTHONSTARTUP, roots))) delete out.PYTHONSTARTUP;
  if (out.UV_PYTHON) {
    const uvPy = out.UV_PYTHON;
    const hasSep = uvPy.includes('/') || uvPy.includes('\\');
    const relativePath = hasSep && !isAbsolute(uvPy);
    const unsafeExternal = hasSep && !relativePath
      && venvPrefixesForExecutable(resolve(uvPy)).some((prefix) => (excludeRoots ?? []).some((r) => venvReferencesSource(prefix, r).unsafe));
    if (relativePath || rootedIn(uvPy, roots) || unsafeExternal) delete out.UV_PYTHON;
  }
  if (typeof out.PATH === 'string') {
    out.PATH = out.PATH.split(delimiter).filter((entry) => !entry || !rootedIn(entry, roots)).join(delimiter);
  }
  if (typeof out.PYTHONPATH === 'string') {
    const kept = out.PYTHONPATH.split(delimiter).filter((entry) => !entry || !rootedIn(entry, roots)).join(delimiter);
    if (kept) out.PYTHONPATH = kept; else delete out.PYTHONPATH;
  }
  return out;
}

// Inspects an external Python/conda environment reached via PATH or explicit executable path for editable refs to `source`.
export function externalEnvReferencesSource(argv, env, source, { root, inspectVenv = venvReferencesSource } = {}) {
  const parsed = unwrapEnv(argv);
  if (!parsed) return { unsafe: true, match: argv?.[0] ?? 'env' };
  const first = parsed.first;
  const hasSep = first.includes('/') || first.includes('\\');
  const base = basename(first).toLowerCase().replace(/\.exe$/, '');

  // Inspect explicit --python / -p interpreter paths passed to uv run.
  if (base === 'uv') {
    for (const pyArg of uvPythonPathArgs(parsed.rest)) {
      const cand = root ? resolve(root, pyArg) : resolve(pyArg);
      for (const prefix of venvPrefixesForExecutable(cand)) {
        const check = inspectVenv(prefix, source);
        if (check?.unsafe) return check;
      }
    }
  }

  if (!hasSep && !/^(?:python|pypy)(?:\d+(?:\.\d+)*)?$/.test(base) && !PYTHON_TOOLS.has(base)) return { unsafe: false };

  let exePath = null;
  if (hasSep) {
    const cand = root ? resolve(root, first) : resolve(first);
    if (!lstatSync(cand, { throwIfNoEntry: false })) return { unsafe: false };
    exePath = cand;
  } else {
    for (const dir of String(env?.PATH ?? '').split(delimiter).filter(Boolean)) {
      const cand = join(dir, first);
      try {
        if (!statSync(cand).isFile()) continue;
        accessSync(cand, fsConstants.X_OK);
        exePath = cand;
        break;
      } catch { /* try next PATH entry */ }
    }
  }
  if (!exePath) return { unsafe: false };

  for (const prefix of venvPrefixesForExecutable(exePath)) {
    const check = inspectVenv(prefix, source);
    if (check?.unsafe) return check;
  }
  return { unsafe: false };
}

export async function runChecks(root, checks, { run = runCheck, timeoutMs = 60000, maxOutput = 16384, signal, clock = Date.now, env, excludeRoots } = {}) {
  if (!Array.isArray(checks) || checks.some((x) => !Array.isArray(x) || !x.length || x.some((a) => typeof a !== 'string'))) throw new TypeError('checks must be arrays of argv strings');
  if (!env && run === runCheck && checks.length) env = await loginEnv();
  if (excludeRoots?.length && checks.length) env = sanitizeCheckEnv(env ?? process.env, excludeRoots);
  const results = [];
  const deadline = clock() + timeoutMs;
  for (const argv of checks) {
    if (signal?.aborted || clock() >= deadline) { results.push({ argv, code: signal?.aborted ? 'cancelled' : 'timeout', stdout: '', stderr: 'Check sequence stopped before execution', at: new Date().toISOString() }); break; }
    const at = new Date().toISOString();
    try {
      const remaining = Math.max(1, deadline - clock());
      const result = await run(argv, { cwd: root, timeout: remaining, maxOutput, signal, env });
      results.push({ argv, code: result.code ?? 0, stdout: String(result.stdout ?? '').slice(-maxOutput), stderr: String(result.stderr ?? '').slice(-maxOutput), at });
      if (['timeout', 'cancelled', 124].includes(result.code) || signal?.aborted) break;
    } catch (error) {
      results.push({ argv, code: error.code === 'ETIMEDOUT' || error.killed ? 'timeout' : (error.code ?? 1), stdout: String(error.stdout ?? '').slice(-maxOutput), stderr: String(error.stderr ?? error.message ?? '').slice(-maxOutput), at });
      if (error.code === 'ETIMEDOUT' || error.killed || signal?.aborted) break;
    }
  }
  return results;
}

const types = {
  screenshot: { ext: ['.png', '.jpg', '.jpeg'], magic: (b) => b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) || (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) },
  video: { ext: ['.mp4', '.webm'], magic: (b) => (b.toString('ascii', 4, 8) === 'ftyp') || b.subarray(0, 4).equals(Buffer.from([0x1a,0x45,0xdf,0xa3])) },
  report: { ext: ['.txt', '.md', '.json'], magic: (b) => !b.includes(0) },
};

async function diskUsage(path) {
  let n = 0;
  for (const ent of await readdir(path, { withFileTypes: true }).catch(() => [])) {
    const p = join(path, ent.name); const s = await lstat(p);
    if (s.isSymbolicLink()) throw new Error('Artifact directory contains a symlink');
    if (s.isDirectory()) n += await diskUsage(p); else if (s.isFile()) n += s.size;
  }
  return n;
}

async function noSymlinkPath(path) {
  const full = resolve(path), parts = full.split(sep).filter(Boolean);
  let cursor = full.startsWith(sep) ? sep : '';
  for (const part of parts) {
    cursor = cursor ? join(cursor, part) : part;
    try { if (cursor !== '/var' && (await lstat(cursor)).isSymbolicLink()) throw new Error('Artifact path traverses a symlink'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export async function attachArtifact({ stateDir, taskId, source, kind, revision, label, maxBytes = 20 * 1024 * 1024, maxTotalBytes = 100 * 1024 * 1024 }) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(String(taskId))) throw new Error('Invalid task id');
  if (!types[kind]) throw new Error('Unsupported artifact kind');
  const sourcePath = resolve(source); await noSymlinkPath(sourcePath); const sourceStat = await regular(sourcePath);
  const realSource = await realpath(sourcePath), realState = await realpath(stateDir);
  if (inside(realState, realSource) || /(^|[\\/])\.git([\\/]|$)/.test(realSource) || /(^|[\\/])(?:credentials?|secrets?|id_rsa|\.env)(?:\.|$)/i.test(basename(realSource))) throw new Error('Source is not allowed');
  if (!types[kind].ext.includes(extname(sourcePath).toLowerCase())) throw new Error('File extension does not match artifact kind');
  if (sourceStat.size > maxBytes) throw new Error('Artifact exceeds size limit');
  const bytes = await readFile(sourcePath); if (bytes.length > maxBytes) throw new Error('Artifact exceeds size limit');
  if (!types[kind].magic(bytes)) throw new Error('Artifact content does not match kind');
  const artifactsDir = join(realState, 'artifacts'), base = join(artifactsDir, taskId);
  await noSymlinkPath(artifactsDir); await noSymlinkPath(base);
  if (await diskUsage(artifactsDir) + bytes.length > maxTotalBytes) throw new Error('Artifact quota exceeded');
  await mkdir(base, { recursive: true, mode: 0o700 });
  const id = randomUUID(), path = join(base, `${id}${extname(sourcePath).toLowerCase()}`);
  await writeFile(path, bytes, { flag: 'wx', mode: 0o600 }); return { id, path, kind, revision, label: String(label ?? '').slice(0, 200), bytes: bytes.length, sha256: hash(bytes), at: new Date().toISOString() };
}

export async function verifyArtifact(artifact) {
  try {
    await noSymlinkPath(artifact.path);
    const s = await regular(artifact.path);
    if (s.size > (artifact.maxBytes ?? 20 * 1024 * 1024) || (artifact.bytes !== undefined && s.size !== artifact.bytes)) return false;
    const digest = createHash('sha256');
    for await (const chunk of fileStream(artifact.path)) digest.update(chunk);
    return digest.digest('hex') === artifact.sha256;
  } catch { return false; }
}

export async function removeArtifact(stateDir, artifact) {
  const base = resolve(await realpath(stateDir), 'artifacts');
  await noSymlinkPath(base);
  const path = resolve(artifact.path);
  if (!inside(base, path) || path === base) throw new Error('Artifact path is outside artifact storage');
  let cursor = base;
  for (const part of relative(base, path).split(sep)) { cursor = join(cursor, part); const s = await lstat(cursor); if (s.isSymbolicLink()) throw new Error('Artifact path traverses a symlink'); }
  await regular(path); await rm(path);
}
