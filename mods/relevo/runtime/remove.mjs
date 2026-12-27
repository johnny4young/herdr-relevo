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

const isAbs = (p) => typeof p === 'string' && path.isAbsolute(p);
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

function readGitdirTarget(recordDir) {
  const gitdirPath = path.join(recordDir, 'gitdir');
  let st;
  try { st = fs.lstatSync(gitdirPath); } catch { return null; }
  if (!st.isFile() || st.isSymbolicLink() || st.size > 4096) return null;
  let raw;
  try { raw = fs.readFileSync(gitdirPath, 'utf8'); } catch { return null; }
  const target = raw.replace(/\r?\n$/, '');
  if (!target) return null;
  return path.isAbsolute(target) ? target : path.resolve(recordDir, target);
}

async function findWorktreeAdmin(main, wtPath) {
  const realPath = realParent(wtPath);
  const commonRes = await sandboxGit(main, [...QUIET, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  const common = fs.realpathSync(commonRes.stdout.trim());
  const worktreesDir = path.join(common, 'worktrees');
  let entries;
  try { entries = fs.readdirSync(worktreesDir); } catch (err) {
    if (err?.code === 'ENOENT') entries = [];
    else throw err;
  }
  for (const entry of entries) {
    const recordDir = path.join(worktreesDir, entry);
    const target = readGitdirTarget(recordDir);
    if (!target) continue;
    const candidate = target.endsWith('/.git') ? target.slice(0, -5) : target;
    let candReal = null;
    if (candidate !== realPath) {
      try { candReal = realParent(candidate); } catch { candReal = null; }
    }
    if (candidate === realPath || candReal === realPath || sameFile(candidate, realPath)) {
      return { realPath, admin: fs.realpathSync(recordDir) };
    }
  }
  throw Error(`Relevo can't find ${realPath} in its repository's records, so it changed nothing`);
}

function readEntry(entryFile) {
  if (!isAbs(entryFile)) return null;
  try {
    const st = fs.lstatSync(entryFile);
    if (!st.isFile() || st.isSymbolicLink() || st.size > ENTRY_MAX_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(entryFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return JSON.stringify(parsed);
  } catch {
    return null;
  }
}

function dropEntry(entryFile) {
  if (!isAbs(entryFile) || path.basename(entryFile) !== 'entry.json') return;
  try {
    const realTmp = fs.realpathSync(os.tmpdir());
    const realDir = fs.realpathSync(path.dirname(entryFile));
    if (path.dirname(realDir) !== realTmp || !path.basename(realDir).startsWith('relevo-del.')) return;
    const st = fs.lstatSync(realDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return;
    try { fs.unlinkSync(path.join(realDir, 'entry.json')); } catch { /* already gone */ }
    fs.rmdirSync(realDir);
  } catch { /* best-effort */ }
}

function sweepEntries(nowMs = Date.now()) {
  try {
    const realTmp = fs.realpathSync(os.tmpdir());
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
  try {
    fs.mkdirSync(logRoot, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(logRoot, 'deletions.log'), `${line}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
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
    const worktreesDir = path.join(common, 'worktrees');
    let entries;
    try { entries = fs.readdirSync(worktreesDir); } catch (err) {
      if (err?.code === 'ENOENT') entries = [];
      else throw err;
    }
    const records = [];
    for (const entry of entries) {
      const recordDir = path.join(worktreesDir, entry);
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
    if (!match) throw Error('git has no record of it');
    const st = fs.lstatSync(match.recordDir);
    if (!st.isDirectory() || st.isSymbolicLink() || path.dirname(match.recordDir) !== worktreesDir) {
      throw Error('git has no record of it');
    }
    fs.rmSync(match.recordDir, { recursive: true, force: true });
  },
  removeParent(realPath) {
    try { fs.rmdirSync(path.dirname(realPath)); } catch { /* best-effort */ }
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
    if (codexParent && (realPath.includes('/.codex/worktrees/') || wtPath.includes('/.codex/worktrees/'))) {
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
