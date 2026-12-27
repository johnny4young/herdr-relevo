// Single-process worktree and branch removal: runs the destructive git step, appends deletions.log,
// and cleans up the local branch even if the Herdr view closes mid-flight.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { outsideGit, sandboxGit } from './run-git.mjs';
import { QUIET } from '../lib/trusted-git.js';
import { originDefault } from '../lib/git.js';
import { REMOVE_TIMEOUT } from '../lib/deletion-log.js';

const ENTRY_MAX_BYTES = 256 * 1024;
const STALE_ENTRY_MS = 3600_000;
const CODEX_WORKTREE_RE = /\/\.codex\/worktrees\/[^/]+\/[^/]+$/;

const isAbs = (p) => typeof p === 'string' && path.isAbsolute(p);
const stagingTmpBase = () => fs.realpathSync(os.tmpdir());
const firstLine = (err, fallback = '') => {
  const text = String(err?.stderr ?? '').trim() || String(err?.message ?? err ?? '').trim();
  return text.split('\n')[0] || fallback;
};

function realParent(p) {
  let realDir;
  try { realDir = fs.realpathSync(path.dirname(p)); } catch (err) {
    if (err && ['ENOENT', 'EACCES', 'EPERM'].includes(err.code)) return p;
    throw err;
  }
  const resolved = path.join(realDir, path.basename(p));
  let st;
  try { st = fs.lstatSync(resolved); } catch (err) {
    if (err && ['ENOENT', 'EACCES', 'EPERM'].includes(err.code)) return resolved;
    throw err;
  }
  if (st.isSymbolicLink()) throw Error(`Relevo can't let git change ${p}`);
  return resolved;
}

function sameFile(a, b) {
  try {
    const sa = fs.statSync(a), sb = fs.statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

function readBoundedRegularFile(filePath, maxBytes, { requireUid = false } = {}) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    if (requireUid && typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset <= maxBytes) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset > maxBytes) return null;
    return buf.subarray(0, offset).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readWorktreesDir(common) {
  const worktreesDir = path.join(common, 'worktrees');
  let st;
  try { st = fs.lstatSync(worktreesDir); } catch (err) {
    if (err?.code === 'ENOENT') return { worktreesDir, entries: [] };
    throw err;
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return { worktreesDir, entries: [] };
  let entries;
  try { entries = fs.readdirSync(worktreesDir); } catch (err) {
    if (err?.code === 'ENOENT') entries = [];
    else throw err;
  }
  return { worktreesDir, entries };
}

function nonSymlinkRecordDir(worktreesDir, entry) {
  const recordDir = path.join(worktreesDir, entry);
  if (path.dirname(recordDir) !== worktreesDir) return null;
  let st;
  try { st = fs.lstatSync(recordDir); } catch { return null; }
  if (!st.isDirectory() || st.isSymbolicLink()) return null;
  try { if (fs.realpathSync(recordDir) !== recordDir) return null; } catch { return null; }
  return recordDir;
}

function readGitdirTarget(recordDir) {
  const raw = readBoundedRegularFile(path.join(recordDir, 'gitdir'), 4096);
  if (raw === null) return null;
  const target = raw.replace(/\r?\n$/, '');
  if (!target) return null;
  return path.isAbsolute(target) ? target : path.resolve(recordDir, target);
}

async function findWorktreeAdmin(main, wtPath) {
  const realPath = realParent(wtPath);
  const commonRes = await sandboxGit(main, [...QUIET, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  const common = fs.realpathSync(commonRes.stdout.trim());
  const { worktreesDir, entries } = readWorktreesDir(common);
  for (const entry of entries) {
    const recordDir = nonSymlinkRecordDir(worktreesDir, entry);
    if (!recordDir) continue;
    const target = readGitdirTarget(recordDir);
    if (!target) continue;
    const candidate = target.endsWith('/.git') ? target.slice(0, -5) : target;
    let candReal = null;
    if (candidate !== realPath) {
      try { candReal = realParent(candidate); } catch { candReal = null; }
    }
    if (candidate === realPath || candReal === realPath || sameFile(candidate, realPath)) {
      return { realPath, admin: recordDir };
    }
  }
  throw Error(`Relevo can't find ${realPath} in its repository's records, so it changed nothing`);
}

function validatedEntryPath(entryFile) {
  if (!isAbs(entryFile) || path.basename(entryFile) !== 'entry.json') return null;
  try {
    const realTmp = stagingTmpBase();
    const dir = path.dirname(entryFile);
    const dirName = path.basename(dir);
    if (!dirName.startsWith('relevo-del.')) return null;
    if (fs.realpathSync(path.dirname(dir)) !== realTmp) return null;
    const candidateDir = path.join(realTmp, dirName);
    const st = fs.lstatSync(candidateDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    if (fs.realpathSync(dir) !== candidateDir) return null;
    return { realDir: candidateDir, filePath: path.join(candidateDir, 'entry.json') };
  } catch {
    return null;
  }
}

function readEntry(entryFile) {
  const loc = validatedEntryPath(entryFile);
  if (!loc) return null;
  const raw = readBoundedRegularFile(loc.filePath, ENTRY_MAX_BYTES, { requireUid: true });
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

function dropEntry(entryFile) {
  const loc = validatedEntryPath(entryFile);
  if (!loc) return;
  try {
    try { fs.unlinkSync(loc.filePath); } catch { /* already gone */ }
    fs.rmdirSync(loc.realDir);
  } catch { /* best-effort */ }
}

function sweepEntries(nowMs = Date.now()) {
  try {
    const realTmp = stagingTmpBase();
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    for (const name of fs.readdirSync(realTmp)) {
      if (!name.startsWith('relevo-del.')) continue;
      const dir = path.join(realTmp, name);
      try {
        const st = fs.lstatSync(dir);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
        if (uid !== null && st.uid !== uid) continue;
        if (nowMs - st.mtimeMs <= STALE_ENTRY_MS) continue;
        fs.rmSync(dir, { recursive: true, force: true });
      } catch { /* best-effort */ }
    }
  } catch { /* best-effort */ }
}

function appendLog(logRoot, line) {
  if (!isAbs(logRoot) || !line) return false;
  let fd;
  try {
    fs.mkdirSync(logRoot, { recursive: true, mode: 0o700 });
    const logFile = path.join(logRoot, 'deletions.log');
    fd = fs.openSync(
      logFile,
      fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      0o600,
    );
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return false;
    const data = Buffer.from(`${line}\n`, 'utf8');
    let written = 0;
    while (written < data.length) {
      written += fs.writeSync(fd, data, written, data.length - written);
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

const realDeps = {
  readEntry,
  dropEntry,
  sweepEntries,
  appendLog,
  async removeWorktree(main, wtPath, { force, timeout }) {
    const { realPath, admin } = await findWorktreeAdmin(main, wtPath);
    await sandboxGit(
      main,
      [...QUIET, 'worktree', 'remove', ...(force ? ['--force'] : []), realPath],
      { writes: [realPath, admin], timeout, lfs: false },
    );
    return { realPath };
  },
  async forgetRecord(main, wtPath) {
    let common;
    try {
      const commonRes = await sandboxGit(main, [...QUIET, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
      common = fs.realpathSync(commonRes.stdout.trim());
    } catch {
      throw Error('could not read the repo');
    }
    const { worktreesDir, entries } = readWorktreesDir(common);
    const records = [];
    for (const entry of entries) {
      const recordDir = nonSymlinkRecordDir(worktreesDir, entry);
      if (!recordDir) continue;
      const target = readGitdirTarget(recordDir);
      if (target) records.push({ recordDir, target });
    }
    const literal = `${wtPath}/.git`;
    let match = records.find((r) => r.target === literal);
    if (!match) {
      let alt = null;
      try { alt = `${realParent(wtPath)}/.git`; } catch { /* ignore */ }
      if (alt) match = records.find((r) => r.target === alt);
    }
    if (!match || !nonSymlinkRecordDir(worktreesDir, path.basename(match.recordDir))) {
      throw Error('git has no record of it');
    }
    fs.rmSync(match.recordDir, { recursive: true, force: true });
  },
  removeParent(realPath) {
    try {
      const parent = path.dirname(realPath);
      const st = fs.lstatSync(parent);
      if (!st.isDirectory() || st.isSymbolicLink()) return;
      fs.rmdirSync(parent);
    } catch { /* best-effort */ }
  },
  git(main, args) {
    return outsideGit(main, args);
  },
};

export async function removeWorktreeAction(payload, deps = realDeps) {
  const { main, path: wtPath, branch, merged = null, force = false, forceBranch = false, silent = false, codexParent = false, logRoot = null, entryFile = null } = payload ?? {};
  try { deps.sweepEntries(); } catch { /* best-effort */ }
  try {
    if (!isAbs(main) || !isAbs(wtPath)) return { ok: false, error: 'invalid worktree path' };
    let realPath = wtPath;
    try {
      const removed = await deps.removeWorktree(main, wtPath, { force: Boolean(force), timeout: REMOVE_TIMEOUT });
      if (removed?.realPath) realPath = removed.realPath;
    } catch (err) {
      if (forceBranch && branch && !branch.startsWith('-')) {
        try { await deps.git(main, ['branch', '-D', branch]); } catch { /* best-effort */ }
      }
      return { ok: false, error: firstLine(err, 'git worktree remove failed') };
    }
    let logFailed = false;
    if (logRoot) {
      const line = entryFile ? deps.readEntry(entryFile) : null;
      if (!line || !(await deps.appendLog(logRoot, line))) logFailed = true;
    }
    if (codexParent && CODEX_WORKTREE_RE.test(realPath)) {
      try { await deps.removeParent(realPath); } catch { /* best-effort */ }
    }
    let branchKept = null;
    if (branch && !branch.startsWith('-')) {
      if (forceBranch) {
        try { await deps.git(main, ['branch', '-D', branch]); } catch (err) {
          if (!silent) branchKept = firstLine(err);
        }
      } else if (force) {
        const base = (await originDefault(async (args) => {
          try { return (await deps.git(main, args)).stdout; } catch { return null; }
        })).replace(/^origin\//, '');
        if (branch !== base) {
          try { await deps.git(main, ['branch', '-D', branch]); } catch { /* ignore */ }
        }
      } else {
        let tip = '';
        if (merged) {
          try { tip = (await deps.git(main, ['rev-parse', `refs/heads/${branch}`])).stdout.trim(); } catch { tip = ''; }
        }
        try {
          await deps.git(main, ['branch', tip && tip === merged ? '-D' : '-d', branch]);
        } catch (err) {
          branchKept = firstLine(err);
        }
      }
    }
    return { ok: true, ...(logFailed ? { logFailed: true } : {}), ...(branchKept ? { branchKept } : {}) };
  } finally {
    if (entryFile) deps.dropEntry(entryFile);
  }
}

export async function forgetWorktreeAction(payload, deps = realDeps) {
  const { main, path: wtPath, branch, logRoot = null, entryFile = null } = payload ?? {};
  try { deps.sweepEntries(); } catch { /* best-effort */ }
  try {
    if (!isAbs(main) || !isAbs(wtPath)) return { ok: false, error: 'invalid worktree path' };
    try {
      await deps.forgetRecord(main, wtPath);
    } catch (err) {
      return { ok: false, error: firstLine(err, 'could not forget it') };
    }
    let logFailed = false;
    if (logRoot) {
      const line = entryFile ? deps.readEntry(entryFile) : null;
      if (!line || !(await deps.appendLog(logRoot, line))) logFailed = true;
    }
    let branchKept = null;
    if (branch && !branch.startsWith('-')) {
      try { await deps.git(main, ['branch', '-d', branch]); } catch (err) {
        branchKept = firstLine(err);
      }
    }
    return { ok: true, ...(logFailed ? { logFailed: true } : {}), ...(branchKept ? { branchKept } : {}) };
  } finally {
    if (entryFile) deps.dropEntry(entryFile);
  }
}

export async function deleteBranchAction(payload, deps = realDeps) {
  const { main, name, sure, logRoot = null, entryFile = null } = payload ?? {};
  try { deps.sweepEntries(); } catch { /* best-effort */ }
  try {
    if (!isAbs(main) || !name || name.startsWith('-') || typeof sure !== 'string' || !sure.length) {
      return { ok: false, error: 'invalid branch name' };
    }
    let tip = '';
    try { tip = (await deps.git(main, ['rev-parse', '-q', '--verify', `refs/heads/${name}`])).stdout.trim(); } catch { tip = ''; }
    if (tip !== sure) return { ok: false, error: 'changed, look again' };
    let said = '';
    try {
      said = (await deps.git(main, ['branch', '-D', name])).stdout.trim();
    } catch (err) {
      return { ok: false, error: firstLine(err, 'git branch -D failed') };
    }
    let logFailed = false;
    if (logRoot) {
      const line = entryFile ? deps.readEntry(entryFile) : null;
      if (!line || !(await deps.appendLog(logRoot, line))) logFailed = true;
    }
    return { ok: true, said, ...(logFailed ? { logFailed: true } : {}) };
  } finally {
    if (entryFile) deps.dropEntry(entryFile);
  }
}
