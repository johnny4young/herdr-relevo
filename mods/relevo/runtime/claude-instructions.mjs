// Inspects and shares global ~/.claude/CLAUDE.md and ~/.claude/rules across secondary Claude accounts.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { TextDecoder } from 'node:util';
import { readRegularJson, updateLockedAsync } from './store.mjs';

export const IMPORT_LINE = '@~/.claude/CLAUDE.md';
export const DISMISSED_FILE = '.local/state/relevo/claude-instructions.json';
export const MAX_CLAUDE_MD_BYTES = 1024 * 1024;
export const MAX_IMPORT_DEPTH = 4;
export const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

const MAX_IMPORT_NODES = 200;
const CHUNK_BYTES = 64 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

function safeRealpath(target) {
  try { return fs.realpathSync(target); } catch { return null; }
}

export function redactHome(text, userHome) {
  let out = String(text ?? '');
  if (!out || typeof userHome !== 'string' || !path.isAbsolute(userHome)) return out;
  const base = path.resolve(userHome);
  if (base === path.parse(base).root) return out;
  const real = safeRealpath(base);
  const prefixes = [...new Set([real, base].filter((p) => p && p !== path.parse(p).root))].sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`${escaped}(?=[/\\\\'"\\s,;):]|$)`, 'g'), '~');
  }
  return out;
}

export function resolveAccountDir(userHome, claudeDir) {
  if (typeof userHome !== 'string' || !path.isAbsolute(userHome)) return null;
  const baseHome = path.resolve(userHome);
  if (baseHome === path.parse(baseHome).root) return null;
  if (typeof claudeDir !== 'string' || !claudeDir || claudeDir.trim() !== claudeDir || /[\0\r\n]/.test(claudeDir)) return null;
  if (claudeDir.startsWith('/') || claudeDir.startsWith('~')) return null;
  if (claudeDir.split(/[\\/]+/).some((seg) => FORBIDDEN_SEGMENTS.has(seg))) return null;
  const abs = path.resolve(baseHome, claudeDir);
  if (abs === baseHome || !abs.startsWith(`${baseHome}${path.sep}`)) return null;
  const rel = path.relative(baseHome, abs).split(path.sep).join('/');
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('../')) return null;
  if (rel.split('/').some((seg) => FORBIDDEN_SEGMENTS.has(seg))) return null;
  return { abs, rel, display: `~/${rel}` };
}

export function hasNonWhitespaceContent(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return false;
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    const decoder = new TextDecoder('utf-8');
    let first = true;
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, CHUNK_BYTES, null);
      if (n <= 0) break;
      let text = decoder.decode(chunk.subarray(0, n), { stream: true });
      if (first) {
        first = false;
        if (text.startsWith('\uFEFF')) text = text.slice(1);
      }
      if (/\S/.test(text)) return true;
    }
    return /\S/.test(decoder.decode());
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readBoundedRegularFile(filePath, { followSymlinks = false, maxBytes = MAX_CLAUDE_MD_BYTES } = {}) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NONBLOCK | (followSymlinks ? 0 : O_NOFOLLOW));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { kind: 'not-file' };
    if (st.size > maxBytes) return { kind: 'too-large', stat: st };
    const chunks = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, maxBytes - total + 1));
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return { kind: 'too-large', stat: st };
      chunks.push(buf.subarray(0, n));
    }
    return { kind: 'ok', buf: Buffer.concat(chunks, total), stat: st };
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'missing' };
    if (['ELOOP', 'EISDIR', 'ENXIO', 'EOPNOTSUPP'].includes(error?.code)) return { kind: 'not-file' };
    return { kind: 'unreadable', error };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function stripHtmlComments(s) {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const open = s.indexOf('<!--', i);
    if (open < 0) { out += s.slice(i); break; }
    const close = s.indexOf('-->', open + 4);
    if (close < 0) { out += s.slice(i); break; }
    out += `${s.slice(i, open)} `;
    i = close + 3;
  }
  return out;
}

function stripInlineCode(s) {
  if (!s.includes('`')) return s;
  const runsByLen = new Map();
  const lenAt = new Map();
  for (let i = 0; i < s.length;) {
    if (s.charCodeAt(i) !== 96) { i += 1; continue; }
    let j = i + 1;
    while (j < s.length && s.charCodeAt(j) === 96) j += 1;
    const len = j - i;
    let list = runsByLen.get(len);
    if (!list) { list = []; runsByLen.set(len, list); }
    list.push(i);
    lenAt.set(i, len);
    i = j;
  }
  const cursor = new Map();
  let out = '';
  let last = 0;
  for (let i = 0; i < s.length;) {
    const len = lenAt.get(i);
    if (!len) { i += 1; continue; }
    const list = runsByLen.get(len);
    let idx = cursor.get(len) ?? 0;
    while (idx < list.length && list[idx] <= i) idx += 1;
    cursor.set(len, idx);
    if (idx < list.length) {
      const close = list[idx];
      cursor.set(len, idx + 1);
      out += `${s.slice(last, i)} `;
      i = close + len;
      last = i;
    } else {
      i += len;
    }
  }
  return last === 0 ? s : out + s.slice(last);
}

function stripCodeAndComments(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const kept = [];
  let fence = null;
  for (const line of lines) {
    if (!fence) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open && (open[1][0] === '~' || !open[2].includes('`'))) {
        fence = { ch: open[1][0], len: open[1].length };
        continue;
      }
      kept.push(line);
    } else {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1][0] === fence.ch && close[1].length >= fence.len) fence = null;
    }
  }
  return stripInlineCode(stripHtmlComments(kept.join('\n')));
}

export function extractImportTargets(text, { userHome, baseDir }) {
  const cleaned = stripCodeAndComments(text);
  const baseHome = path.resolve(userHome);
  const targets = [];
  const pattern = /(?:^|\s)@((?:\\ |[^\s])+)/g;
  for (const match of cleaned.matchAll(pattern)) {
    const raw = match[1];
    if (!raw || raw.startsWith('"') || raw.startsWith("'")) continue;
    const unescaped = raw.replace(/\\ /g, ' ');
    if (!unescaped || unescaped.includes('\0')) continue;
    targets.push(unescaped.startsWith('~/') ? path.resolve(baseHome, unescaped.slice(2)) : path.resolve(baseDir, unescaped));
  }
  return targets;
}

export function hasGlobalImport(initialText, { userHome, baseDir, globalClaudeMd, globalClaudeMdReal, startReal = null }) {
  const queue = [{ text: initialText, baseDir, depth: 0 }];
  const visited = new Set(startReal ? [startReal] : []);
  for (let head = 0; head < queue.length; head++) {
    const { text, baseDir: curDir, depth } = queue[head];
    for (const target of extractImportTargets(text, { userHome, baseDir: curDir })) {
      if (target === globalClaudeMd) return true;
      const real = safeRealpath(target);
      if (!real) continue;
      if (globalClaudeMdReal && real === globalClaudeMdReal) return true;
      if (depth + 1 < MAX_IMPORT_DEPTH && !visited.has(real) && visited.size < MAX_IMPORT_NODES) {
        visited.add(real);
        const child = readBoundedRegularFile(real, { followSymlinks: true });
        if (child.kind === 'ok') {
          queue.push({ text: child.buf.toString('utf8'), baseDir: path.dirname(real), depth: depth + 1 });
        }
      }
    }
  }
  return false;
}

export function readDismissedMap(userHome) {
  const map = Object.create(null);
  if (typeof userHome !== 'string' || !path.isAbsolute(userHome)) return map;
  try {
    const res = readRegularJson(path.join(path.resolve(userHome), DISMISSED_FILE), { maxBytes: 65536 });
    if (res.status !== 'ok' || !isPlainObject(res.data?.dismissed)) return map;
    for (const [k, v] of Object.entries(res.data.dismissed)) {
      if (v === true && !FORBIDDEN_SEGMENTS.has(k) && !k.split('/').some((seg) => FORBIDDEN_SEGMENTS.has(seg))) map[k] = true;
    }
  } catch {
    // Missing, unreadable, or corrupt dismissal file falls back to empty for reads.
  }
  return map;
}

function hasNonHiddenEntry(dir) {
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return false;
    return fs.readdirSync(dir).some((entry) => !entry.startsWith('.'));
  } catch {
    return false;
  }
}

function inspectClaudeMd(acctClaudeMd, { userHome, globalClaudeMd, globalClaudeMdReal, globalStat }) {
  let lstat;
  try { lstat = fs.lstatSync(acctClaudeMd); }
  catch (error) { return error?.code === 'ENOENT' ? 'missing' : 'unreadable'; }

  if (lstat.isDirectory()) return 'conflict';
  if (lstat.isSymbolicLink()) {
    const real = safeRealpath(acctClaudeMd);
    if (!real) return 'own-symlink';
    if (globalClaudeMdReal && real === globalClaudeMdReal) return 'linked';
    const read = readBoundedRegularFile(acctClaudeMd, { followSymlinks: true });
    if (read.kind === 'ok') {
      const text = read.buf.toString('utf8');
      const linkDir = path.dirname(acctClaudeMd);
      const realDir = path.dirname(real);
      if (hasGlobalImport(text, { userHome, baseDir: linkDir, globalClaudeMd, globalClaudeMdReal, startReal: real })
          || (realDir !== linkDir && hasGlobalImport(text, { userHome, baseDir: realDir, globalClaudeMd, globalClaudeMdReal, startReal: real }))) {
        return 'imported';
      }
    }
    return 'own-symlink';
  }
  if (!lstat.isFile()) return 'conflict';
  if (globalStat && lstat.dev === globalStat.dev && lstat.ino === globalStat.ino && lstat.ino !== 0) return 'linked';
  const read = readBoundedRegularFile(acctClaudeMd, { followSymlinks: false });
  if (read.kind === 'missing') return 'missing';
  if (read.kind === 'not-file') return 'conflict';
  if (read.kind !== 'ok') return 'unreadable';
  const startReal = safeRealpath(acctClaudeMd);
  if (hasGlobalImport(read.buf.toString('utf8'), { userHome, baseDir: path.dirname(acctClaudeMd), globalClaudeMd, globalClaudeMdReal, startReal })) {
    return 'imported';
  }
  return buildPrependedBuffer(read.buf).length > MAX_CLAUDE_MD_BYTES ? 'unreadable' : 'missing-import';
}

function inspectRules(acctRules, globalRulesReal) {
  try { fs.lstatSync(acctRules); }
  catch (error) { return error?.code === 'ENOENT' ? 'missing' : 'own'; }
  const real = safeRealpath(acctRules);
  return real && globalRulesReal && real === globalRulesReal ? 'linked' : 'own';
}

export function inspectClaudeInstructions({ userHome, accounts = [], dismissed = null }) {
  const empty = { hasGlobal: false, global: { claudeMd: false, rules: false }, accounts: [] };
  if (typeof userHome !== 'string' || !path.isAbsolute(userHome)) return empty;
  const baseHome = path.resolve(userHome);
  if (baseHome === path.parse(baseHome).root) return empty;

  const globalDir = path.join(baseHome, '.claude');
  const globalDirReal = safeRealpath(globalDir);
  const globalClaudeMd = path.join(globalDir, 'CLAUDE.md');
  const globalRulesDir = path.join(globalDir, 'rules');

  const hasGlobalClaudeMd = hasNonWhitespaceContent(globalClaudeMd);
  const hasGlobalRules = hasNonHiddenEntry(globalRulesDir);
  if (!hasGlobalClaudeMd && !hasGlobalRules) return empty;

  const globalClaudeMdReal = hasGlobalClaudeMd ? safeRealpath(globalClaudeMd) : null;
  const globalStat = hasGlobalClaudeMd ? (() => { try { return fs.statSync(globalClaudeMd); } catch { return null; } })() : null;
  const globalRulesReal = hasGlobalRules ? safeRealpath(globalRulesDir) : null;

  const dismissedMap = Object.create(null);
  if (dismissed && isPlainObject(dismissed)) {
    for (const [k, v] of Object.entries(dismissed)) {
      if (v && !FORBIDDEN_SEGMENTS.has(k)) dismissedMap[k] = true;
    }
  } else {
    Object.assign(dismissedMap, readDismissedMap(baseHome));
  }

  const seenKeys = new Set();
  const rows = [];
  for (const acct of Array.isArray(accounts) ? accounts : []) {
    if (!acct || typeof acct !== 'object') continue;
    if (acct.provider && acct.provider !== 'claude') continue;
    const key = typeof acct.key === 'string' && acct.key ? acct.key : null;
    if (!key || seenKeys.has(key)) continue;
    const resolved = resolveAccountDir(baseHome, acct.claudeDir);
    if (!resolved) continue;
    if (resolved.abs === globalDir) continue;
    const acctReal = safeRealpath(resolved.abs);
    if (globalDirReal && acctReal === globalDirReal) continue;
    try {
      if (!fs.statSync(resolved.abs).isDirectory()) continue;
    } catch {
      continue;
    }
    seenKeys.add(key);

    const claudeMd = hasGlobalClaudeMd
      ? inspectClaudeMd(path.join(resolved.abs, 'CLAUDE.md'), { userHome: baseHome, globalClaudeMd, globalClaudeMdReal, globalStat })
      : null;
    const rules = hasGlobalRules ? inspectRules(path.join(resolved.abs, 'rules'), globalRulesReal) : null;

    const changes = [];
    if (claudeMd === 'missing') {
      changes.push({ kind: 'create-claude-md', summary: `Create ${resolved.display}/CLAUDE.md with ${IMPORT_LINE}` });
    } else if (claudeMd === 'missing-import') {
      changes.push({ kind: 'prepend-import', summary: `Back up ${resolved.display}/CLAUDE.md and prepend ${IMPORT_LINE}` });
    }
    if (rules === 'missing') {
      changes.push({ kind: 'link-rules', summary: `Link ${resolved.display}/rules -> ~/.claude/rules` });
    }

    const kept = [];
    if (claudeMd === 'own-symlink' || claudeMd === 'conflict' || claudeMd === 'unreadable') {
      kept.push(`Keep existing ${resolved.display}/CLAUDE.md (not replaced)`);
    }
    if (rules === 'own') {
      kept.push(`Keep existing ${resolved.display}/rules (not replaced)`);
    }

    const ok = (!hasGlobalClaudeMd || claudeMd === 'imported' || claudeMd === 'linked')
      && (!hasGlobalRules || rules === 'linked');
    const isDismissed = Boolean(!ok && Object.hasOwn(dismissedMap, resolved.rel) && dismissedMap[resolved.rel]);

    rows.push({
      key,
      label: typeof acct.label === 'string' && acct.label ? acct.label : key,
      claudeDir: resolved.rel,
      displayDir: resolved.display,
      claudeMd,
      rules,
      ok,
      canApply: changes.length > 0,
      changes,
      kept,
      dismissed: isDismissed,
    });
  }

  return {
    hasGlobal: true,
    global: { claudeMd: hasGlobalClaudeMd, rules: hasGlobalRules },
    accounts: rows,
  };
}

function formatBackupStamp(now) {
  const d = now instanceof Date ? now : new Date(now);
  const iso = d.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

function writeBackupFile(target, rawBuf, now) {
  const stamp = formatBackupStamp(now);
  for (let i = 0; i <= 100; i++) {
    const suffix = i === 0 ? stamp : `${stamp}-${i}`;
    const candidate = `${target}.relevo-backup-${suffix}`;
    try {
      fs.writeFileSync(candidate, rawBuf, { flag: 'wx', mode: 0o600 });
      return candidate;
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      throw error;
    }
  }
  throw Error('Could not create a unique backup filename');
}

function buildPrependedBuffer(rawBuf) {
  const hasBom = rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf;
  const bom = hasBom ? rawBuf.subarray(0, 3) : Buffer.alloc(0);
  const body = hasBom ? rawBuf.subarray(3) : rawBuf;
  const eol = body.includes(Buffer.from('\r\n')) ? '\r\n' : '\n';
  const hasContent = body.toString('utf8').trim().length > 0;
  const prefix = Buffer.from(hasContent ? `${IMPORT_LINE}${eol}${eol}` : `${IMPORT_LINE}${eol}`, 'utf8');
  return Buffer.concat([bom, prefix, body]);
}

export function applyClaudeInstructions({ userHome, account, expected = null, now = new Date(), beforeRead = null, beforeRename = null, symlinkImpl = fs.symlinkSync }) {
  if (!account || typeof account !== 'object') return { ok: false, applied: [], backup: null, kept: [], error: 'Invalid account', status: null };
  const resolved = resolveAccountDir(userHome, account.claudeDir);
  if (!resolved) return { ok: false, applied: [], backup: null, kept: [], error: 'Invalid account folder', status: null };

  const baseHome = path.resolve(userHome);
  const globalDir = path.join(baseHome, '.claude');
  const globalDirReal = safeRealpath(globalDir);
  if (resolved.abs === globalDir || (globalDirReal && safeRealpath(resolved.abs) === globalDirReal)) {
    return { ok: false, applied: [], backup: null, kept: [], error: 'Primary ~/.claude folder cannot be modified', status: null };
  }

  const initial = inspectClaudeInstructions({ userHome: baseHome, accounts: [account] });
  const fresh = initial.accounts[0] ?? null;
  if (!fresh) {
    return { ok: false, applied: [], backup: null, kept: [], error: 'Account folder not found or no global instructions to share', status: null };
  }

  if (Array.isArray(expected)) {
    const allowed = new Set(expected);
    if (fresh.changes.some((c) => !allowed.has(c.kind))) {
      return { ok: false, changed: true, applied: [], backup: null, kept: fresh.kept, status: fresh };
    }
  }

  const applied = [];
  const kept = [...fresh.kept];
  let backup = null;
  let stepError = null;

  const acctClaudeMd = path.join(resolved.abs, 'CLAUDE.md');
  const acctRules = path.join(resolved.abs, 'rules');
  const globalClaudeMd = path.join(globalDir, 'CLAUDE.md');
  const globalClaudeMdReal = safeRealpath(globalClaudeMd);
  const globalRulesDir = path.join(globalDir, 'rules');
  const globalRulesReal = safeRealpath(globalRulesDir);

  if (initial.global.claudeMd && fresh.claudeMd === 'missing') {
    try {
      fs.writeFileSync(acctClaudeMd, `${IMPORT_LINE}\n`, { flag: 'wx', mode: 0o600 });
      applied.push('create-claude-md');
    } catch (error) {
      stepError = error;
    }
  } else if (initial.global.claudeMd && fresh.claudeMd === 'missing-import') {
    let tmp = null;
    let fd;
    try {
      if (beforeRead) beforeRead();
      const read = readBoundedRegularFile(acctClaudeMd, { followSymlinks: false });
      if (read.kind !== 'ok') throw Error(`Could not read ${resolved.display}/CLAUDE.md`);
      const origStat = read.stat;
      const startReal = safeRealpath(acctClaudeMd);
      if (!hasGlobalImport(read.buf.toString('utf8'), { userHome: baseHome, baseDir: resolved.abs, globalClaudeMd, globalClaudeMdReal, startReal })) {
        const updatedBuf = buildPrependedBuffer(read.buf);
        if (updatedBuf.length > MAX_CLAUDE_MD_BYTES) {
          throw Error(`Prepending ${IMPORT_LINE} would exceed the 1 MiB limit for ${resolved.display}/CLAUDE.md`);
        }
        const backupAbs = writeBackupFile(acctClaudeMd, read.buf, now);
        backup = redactHome(backupAbs, baseHome);
        const mode = origStat.mode & 0o777;
        tmp = path.join(resolved.abs, `.CLAUDE.md.relevo.${crypto.randomUUID()}.tmp`);
        fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, mode);
        fs.writeFileSync(fd, updatedBuf);
        fs.fchmodSync(fd, mode);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        if (beforeRename) beforeRename();
        const cur = fs.lstatSync(acctClaudeMd);
        if (!cur.isFile() || cur.dev !== origStat.dev || cur.ino !== origStat.ino || cur.size !== origStat.size || cur.mtimeMs !== origStat.mtimeMs) {
          throw Error(`${resolved.display}/CLAUDE.md changed on disk during update`);
        }
        fs.renameSync(tmp, acctClaudeMd);
        tmp = null;
        applied.push('prepend-import');
      }
    } catch (error) {
      stepError = error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (tmp) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      }
    }
  }

  if (!stepError && initial.global.rules && fresh.rules === 'missing') {
    try {
      symlinkImpl(globalRulesDir, acctRules);
      applied.push('link-rules');
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const real = safeRealpath(acctRules);
        if (!real || real !== globalRulesReal) {
          kept.push(`Keep existing ${resolved.display}/rules (not replaced)`);
        }
      } else {
        stepError = error;
      }
    }
  }

  const after = inspectClaudeInstructions({ userHome: baseHome, accounts: [account] });
  const status = after.accounts[0] ?? null;
  if (stepError) {
    return {
      ok: false,
      applied,
      backup,
      kept,
      error: redactHome(String(stepError?.message ?? stepError), baseHome),
      status,
    };
  }
  return { ok: true, applied, backup, kept, status };
}

export async function setClaudeInstructionDismissed({ userHome, claudeDir, dismissed }) {
  const resolved = resolveAccountDir(userHome, claudeDir);
  const want = Boolean(dismissed);
  if (!resolved) return { ok: false, claudeDir: String(claudeDir ?? ''), dismissed: want, error: 'Invalid account folder' };
  const baseHome = path.resolve(userHome);
  const statePath = path.join(baseHome, DISMISSED_FILE);
  try {
    await updateLockedAsync(statePath, (current) => {
      const nextDismissed = {};
      if (isPlainObject(current) && isPlainObject(current.dismissed)) {
        for (const [k, v] of Object.entries(current.dismissed)) {
          if (v === true && !FORBIDDEN_SEGMENTS.has(k) && !k.split('/').some((seg) => FORBIDDEN_SEGMENTS.has(seg))) {
            nextDismissed[k] = true;
          }
        }
      }
      if (want) nextDismissed[resolved.rel] = true;
      else delete nextDismissed[resolved.rel];
      return { version: 1, dismissed: nextDismissed };
    }, {
      boundary: path.dirname(statePath),
      maxBytes: 65536,
      trailingNewline: true,
    });
    return { ok: true, claudeDir: resolved.rel, dismissed: want };
  } catch (error) {
    return {
      ok: false,
      claudeDir: resolved.rel,
      dismissed: want,
      error: redactHome(String(error?.message ?? error), baseHome),
    };
  }
}
