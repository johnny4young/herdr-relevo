// Structured diagnostics, static config.js parsing, symlink checks, and fail-closed redaction for `relevo doctor`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { QUOTA_POLLING_MODES } from '../mods/relevo/lib/settings.js';
import { PROVIDERS } from '../mods/relevo/lib/providers.js';
import { parseIntegrations } from '../mods/relevo/lib/clis.js';
import { buildRedactor } from '../mods/relevo/lib/secrets.js';
import { RELEVO_MODS, SMOKE_FILE, smokeDue } from '../mods/relevo/lib/smoke.js';

export const SCHEMA_VERSION = 1;
export const GIT_MIN_VERSION = '2.40.0';

const PROBE_TIMEOUT_MS = 5000;
const MAX_REGULAR_FILE_BYTES = 4 * 1024 * 1024;
const MAX_PARSER_DEPTH = 64;
const TRACKED_EXPORTS = new Set([
  'QUOTA_POLLING',
  'ACCOUNTS',
  'OTHER_CLIS',
  'CONTEXTS',
  'REPOS_ROOT',
  'BACKUPS_ROOT',
  'REVIEW_OWNERS',
  'REPO_RUNS',
  'REVIEW_RULES_SOURCE',
]);
const IDENTITY_EXPORTS = [
  'ACCOUNTS',
  'OTHER_CLIS',
  'CONTEXTS',
  'REPOS_ROOT',
  'BACKUPS_ROOT',
  'REVIEW_OWNERS',
  'REPO_RUNS',
  'REVIEW_RULES_SOURCE',
];

const BUILTIN_ACCOUNT_KEYS = new Set([...Object.keys(PROVIDERS), 'best']);
const HOOK_STATUS_MAP = new Map([
  ['installed', 'installed'],
  ['outdated', 'outdated'],
  ['not installed', 'not installed'],
  ['no such folder, skipped', 'no such folder, skipped'],
  ['settings.json is not valid JSON, left as it is', 'invalid-json'],
]);
const KNOWN_HOOK_STATES = new Set(HOOK_STATUS_MAP.values());

const EXPLICIT_SECRET_ENV_KEYS = new Set([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'NPM_TOKEN',
  'OP_SERVICE_ACCOUNT_TOKEN',
]);
const SECRET_ENV_KEY_RE = /(?:^|_)(?:TOKEN|SECRET|API_KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH)$/i;

const SYSTEM_NODE_PREFIXES = ['/opt/homebrew/', '/usr/local/', '/usr/bin/', '/bin/'];
const HOME_NODE_SUBDIRS = [
  '/.nvm/',
  '/.local/share/fnm/',
  '/.volta/',
  '/.asdf/',
  '/.mise/',
  '/.local/share/mise/',
];

const DYNAMIC = Symbol('dynamic');

// Non-blocking bounded read of regular files only (refuses FIFOs, devices, directories, and oversized files).
export function readRegularFileSafe(file, maxBytes = MAX_REGULAR_FILE_BYTES) {
  let fd;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(file, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(Math.max(st.size, 4096), 65536));
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// --- Static recursive-descent literal parser for config.js (never executes user JS) ---

function createScanner(src) {
  let i = 0;
  let nestDepth = 0;
  const len = src.length;

  const isIdentStart = (ch) => /[A-Za-z_$]/.test(ch);
  const isIdentPart = (ch) => /[A-Za-z0-9_$]/.test(ch);
  const REGEX_PREV_WORDS = new Set(['return', 'typeof', 'void', 'delete', 'in', 'instanceof', 'new', 'case', 'throw', 'else', 'of', 'await', 'yield']);

  function enterNest() {
    nestDepth++;
    if (nestDepth > MAX_PARSER_DEPTH) throw new SyntaxError('Maximum nesting depth exceeded');
  }

  function leaveNest() {
    nestDepth--;
  }

  function skipWsAndComments() {
    let sawNewline = false;
    while (i < len) {
      const ch = src[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
        i++;
      } else if (ch === '\n') {
        sawNewline = true;
        i++;
      } else if (ch === '/' && src[i + 1] === '/') {
        i += 2;
        while (i < len && src[i] !== '\n') i++;
      } else if (ch === '/' && src[i + 1] === '*') {
        i += 2;
        const end = src.indexOf('*/', i);
        if (end === -1) throw new SyntaxError('Unterminated block comment');
        if (src.slice(i, end).includes('\n')) sawNewline = true;
        i = end + 2;
      } else {
        break;
      }
    }
    return sawNewline;
  }

  function readEscape() {
    if (i >= len) throw new SyntaxError('Unterminated escape');
    const ch = src[i++];
    switch (ch) {
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'b': return '\b';
      case 'f': return '\f';
      case 'v': return '\v';
      case '0': return '\0';
      case '\n': return '';
      case '\r': if (src[i] === '\n') i++; return '';
      case 'x': {
        const hex = src.slice(i, i + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new SyntaxError('Invalid hex escape');
        i += 2;
        return String.fromCharCode(parseInt(hex, 16));
      }
      case 'u': {
        if (src[i] === '{') {
          const close = src.indexOf('}', i + 1);
          if (close === -1) throw new SyntaxError('Unterminated unicode escape');
          const hex = src.slice(i + 1, close);
          if (!/^[0-9a-fA-F]+$/.test(hex)) throw new SyntaxError('Invalid unicode escape');
          const cp = parseInt(hex, 16);
          if (cp > 0x10ffff) throw new SyntaxError('Unicode escape out of range');
          i = close + 1;
          return String.fromCodePoint(cp);
        }
        const hex = src.slice(i, i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new SyntaxError('Invalid unicode escape');
        i += 4;
        return String.fromCharCode(parseInt(hex, 16));
      }
      default: return ch;
    }
  }

  function readString(quote) {
    i++; // opening quote
    let out = '';
    while (i < len) {
      const ch = src[i++];
      if (ch === quote) return out;
      if (ch === '\n' || ch === '\r') throw new SyntaxError('Unterminated string literal');
      if (ch === '\\') out += readEscape();
      else out += ch;
    }
    throw new SyntaxError('Unterminated string literal');
  }

  function skipTemplate() {
    i++; // opening backtick
    while (i < len) {
      const ch = src[i++];
      if (ch === '`') return;
      if (ch === '\\') {
        if (i >= len) throw new SyntaxError('Unterminated template escape');
        i++;
      } else if (ch === '$' && src[i] === '{') {
        i++; // '{'
        skipBalanced('{', '}');
      }
    }
    throw new SyntaxError('Unterminated template literal');
  }

  function skipRegex() {
    i++; // opening '/'
    let inClass = false;
    while (i < len) {
      const ch = src[i++];
      if (ch === '\n' || ch === '\r') throw new SyntaxError('Unterminated regex literal');
      if (ch === '\\') {
        if (i >= len) throw new SyntaxError('Unterminated regex escape');
        i++;
      } else if (ch === '[') {
        inClass = true;
      } else if (ch === ']') {
        inClass = false;
      } else if (ch === '/' && !inClass) {
        while (i < len && /[a-z]/i.test(src[i])) i++;
        return;
      }
    }
    throw new SyntaxError('Unterminated regex literal');
  }

  function readTemplateLiteral() {
    const start = i;
    i++; // opening backtick
    let out = '';
    while (i < len) {
      const ch = src[i++];
      if (ch === '`') return out;
      if (ch === '\\') out += readEscape();
      else if (ch === '$' && src[i] === '{') {
        i = start;
        return DYNAMIC;
      } else {
        out += ch;
      }
    }
    throw new SyntaxError('Unterminated template literal');
  }

  function readIdent() {
    const start = i;
    if (i < len && isIdentStart(src[i])) {
      i++;
      while (i < len && isIdentPart(src[i])) i++;
    }
    return src.slice(start, i);
  }

  function readNumber() {
    const slice = src.slice(i);
    const m = /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?![A-Za-z0-9_$])/.exec(slice);
    if (!m) return DYNAMIC;
    i += m[0].length;
    return Number(m[0]);
  }

  function skipBalanced(open, close) {
    enterNest();
    try {
      let canStartRegex = true;
      while (i < len) {
        skipWsAndComments();
        if (i >= len) throw new SyntaxError(`Unclosed ${open}`);
        const ch = src[i];
        if (ch === close) { i++; return; }
        if (ch === '"' || ch === "'") { readString(ch); canStartRegex = false; continue; }
        if (ch === '`') { skipTemplate(); canStartRegex = false; continue; }
        if (ch === '/' && canStartRegex && src[i + 1] !== '/' && src[i + 1] !== '*') {
          skipRegex();
          canStartRegex = false;
          continue;
        }
        if (ch === '(') { i++; skipBalanced('(', ')'); canStartRegex = false; continue; }
        if (ch === '[') { i++; skipBalanced('[', ']'); canStartRegex = false; continue; }
        if (ch === '{') { i++; skipBalanced('{', '}'); canStartRegex = false; continue; }
        if (ch === ')' || ch === ']' || ch === '}') throw new SyntaxError(`Unexpected ${ch}`);
        if (isIdentStart(ch)) {
          const w = readIdent();
          canStartRegex = REGEX_PREV_WORDS.has(w);
          continue;
        }
        if (ch >= '0' && ch <= '9') {
          while (i < len && /[0-9a-zA-Z._]/.test(src[i])) i++;
          canStartRegex = false;
          continue;
        }
        canStartRegex = !/[)\]}]/.test(ch);
        i++;
      }
      throw new SyntaxError(`Unclosed ${open}`);
    } finally {
      leaveNest();
    }
  }

  function parseValue() {
    skipWsAndComments();
    if (i >= len) throw new SyntaxError('Unexpected end of input');
    const ch = src[i];
    if (ch === '"' || ch === "'") return readString(ch);
    if (ch === '`') return readTemplateLiteral();
    if (ch === '[') return parseArray();
    if (ch === '{') return parseObject();
    if ((ch >= '0' && ch <= '9') || ((ch === '-' || ch === '+') && /[0-9]/.test(src[i + 1] ?? ''))) {
      return readNumber();
    }
    if (isIdentStart(ch)) {
      const save = i;
      const word = readIdent();
      if (word === 'true') return true;
      if (word === 'false') return false;
      if (word === 'null') return null;
      i = save;
      return DYNAMIC;
    }
    if (ch === ')' || ch === ']' || ch === '}' || ch === ';') {
      throw new SyntaxError(`Unexpected token ${ch}`);
    }
    return DYNAMIC;
  }

  function parseArray() {
    enterNest();
    try {
      i++; // '['
      const arr = [];
      while (true) {
        skipWsAndComments();
        if (i >= len) throw new SyntaxError('Unclosed array');
        if (src[i] === ']') { i++; return arr; }
        if (src[i] === '.' && src.slice(i, i + 3) === '...') return DYNAMIC;
        const val = parseValue();
        if (val === DYNAMIC) return DYNAMIC;
        arr.push(val);
        skipWsAndComments();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === ']') { i++; return arr; }
        if (i >= len) throw new SyntaxError('Unclosed array');
        if (/^[+\-*/%?.(|&=!<>]/.test(src[i])) return DYNAMIC;
        throw new SyntaxError(`Expected , or ] in array, got ${src[i]}`);
      }
    } finally {
      leaveNest();
    }
  }

  function parseObject() {
    enterNest();
    try {
      i++; // '{'
      const obj = {};
      while (true) {
        skipWsAndComments();
        if (i >= len) throw new SyntaxError('Unclosed object');
        if (src[i] === '}') { i++; return obj; }
        if (src[i] === '.' && src.slice(i, i + 3) === '...') return DYNAMIC;
        if (src[i] === '[') return DYNAMIC; // computed property key
        let key;
        const ch = src[i];
        if (ch === '"' || ch === "'") key = readString(ch);
        else if (isIdentStart(ch)) key = readIdent();
        else if (ch >= '0' && ch <= '9') {
          const n = readNumber();
          if (n === DYNAMIC) return DYNAMIC;
          key = String(n);
        } else {
          throw new SyntaxError(`Unexpected object key starting with ${ch}`);
        }
        skipWsAndComments();
        if (src[i] !== ':') {
          if (src[i] === ',' || src[i] === '}' || src[i] === '(') return DYNAMIC; // shorthand or method
          throw new SyntaxError(`Expected : after key ${key}`);
        }
        i++; // ':'
        const val = parseValue();
        if (val === DYNAMIC) return DYNAMIC;
        obj[key] = val;
        skipWsAndComments();
        if (src[i] === ',') { i++; continue; }
        if (src[i] === '}') { i++; return obj; }
        if (i >= len) throw new SyntaxError('Unclosed object');
        if (/^[+\-*/%?.(|&=!<>]/.test(src[i])) return DYNAMIC;
        throw new SyntaxError(`Expected , or } in object, got ${src[i]}`);
      }
    } finally {
      leaveNest();
    }
  }

  const STATEMENT_STARTERS = new Set(['export', 'import', 'const', 'let', 'var', 'function', 'class']);

  function peekWord() {
    const save = i;
    const w = readIdent();
    i = save;
    return w;
  }

  function skipDynamicStatement({ stopAtComma = false } = {}) {
    let sawToken = false;
    let prevDot = false;
    let canStartRegex = true;
    while (i < len) {
      const nl = skipWsAndComments();
      if (i >= len) break;
      const ch = src[i];
      if (ch === ';') { i++; return false; }
      if (stopAtComma && ch === ',') return true;
      if (sawToken && !prevDot && isIdentStart(ch)) {
        const w = peekWord();
        if (w === 'export' || (nl && STATEMENT_STARTERS.has(w))) return false;
      }
      sawToken = true;
      prevDot = false;
      if (ch === '"' || ch === "'") { readString(ch); canStartRegex = false; continue; }
      if (ch === '`') { skipTemplate(); canStartRegex = false; continue; }
      if (ch === '/' && canStartRegex && src[i + 1] !== '/' && src[i + 1] !== '*') {
        skipRegex();
        canStartRegex = false;
        continue;
      }
      if (ch === '(') { i++; skipBalanced('(', ')'); canStartRegex = false; continue; }
      if (ch === '[') { i++; skipBalanced('[', ']'); canStartRegex = false; continue; }
      if (ch === '{') { i++; skipBalanced('{', '}'); canStartRegex = false; continue; }
      if (ch === ')' || ch === ']' || ch === '}') throw new SyntaxError(`Unexpected ${ch}`);
      if (isIdentStart(ch)) {
        const w = readIdent();
        canStartRegex = REGEX_PREV_WORDS.has(w);
        continue;
      }
      if (ch >= '0' && ch <= '9') {
        while (i < len && /[0-9a-zA-Z._]/.test(src[i])) i++;
        canStartRegex = false;
        continue;
      }
      prevDot = ch === '.';
      canStartRegex = !/[)\]}]/.test(ch);
      i++;
    }
    return false;
  }

  function collectBindingIdents(open, close, out) {
    enterNest();
    try {
      while (i < len) {
        skipWsAndComments();
        if (i >= len) throw new SyntaxError(`Unclosed ${open}`);
        const ch = src[i];
        if (ch === close) { i++; return; }
        if (ch === '"' || ch === "'") { readString(ch); continue; }
        if (ch === '`') { skipTemplate(); continue; }
        if (ch === '{') { i++; collectBindingIdents('{', '}', out); continue; }
        if (ch === '[') { i++; collectBindingIdents('[', ']', out); continue; }
        if (ch === '(') { i++; skipBalanced('(', ')'); continue; }
        if (ch === ')' || ch === ']' || ch === '}') throw new SyntaxError(`Unexpected ${ch}`);
        if (isIdentStart(ch)) {
          const ident = readIdent();
          skipWsAndComments();
          // Object property key `prop: alias` binds `alias`, not `prop`.
          if (src[i] !== ':') out.push(ident);
          continue;
        }
        i++;
      }
      throw new SyntaxError(`Unclosed ${open}`);
    } finally {
      leaveNest();
    }
  }

  function markAllNonParsedUnparsed(exportStatus) {
    for (const name of TRACKED_EXPORTS) {
      if (exportStatus[name] !== 'parsed') exportStatus[name] = 'unparsed';
    }
  }

  function parseExportClause(exportStatus) {
    i++; // '{'
    while (i < len) {
      skipWsAndComments();
      if (i >= len) throw new SyntaxError('Unclosed export list');
      if (src[i] === '}') { i++; break; }
      const local = src[i] === '"' || src[i] === "'" ? readString(src[i]) : readIdent();
      if (!local) throw new SyntaxError('Expected identifier in export list');
      let exported = local;
      skipWsAndComments();
      if (isIdentStart(src[i]) && peekWord() === 'as') {
        readIdent(); // 'as'
        skipWsAndComments();
        exported = src[i] === '"' || src[i] === "'" ? readString(src[i]) : readIdent();
        if (!exported) throw new SyntaxError('Expected alias in export list');
      }
      exportStatus[exported] = 'unparsed';
      skipWsAndComments();
      if (src[i] === ',') { i++; continue; }
      if (src[i] === '}') { i++; break; }
      throw new SyntaxError(`Expected , or } in export list, got ${src[i]}`);
    }
    skipWsAndComments();
    if (isIdentStart(src[i]) && peekWord() === 'from') {
      readIdent(); // 'from'
      skipWsAndComments();
      if (src[i] === '"' || src[i] === "'") readString(src[i]);
      else throw new SyntaxError('Expected module specifier after from');
      skipWsAndComments();
    }
    if (src[i] === ';') i++;
  }

  function parseAll() {
    const exports = {};
    const exportStatus = {};
    for (const name of TRACKED_EXPORTS) exportStatus[name] = 'absent';

    while (i < len) {
      skipWsAndComments();
      if (i >= len) break;
      if (src[i] === ';') { i++; continue; }
      const ch = src[i];
      if (ch === ')' || ch === ']' || ch === '}') throw new SyntaxError(`Unexpected ${ch}`);

      if (isIdentStart(ch) && peekWord() === 'export') {
        readIdent(); // 'export'
        skipWsAndComments();
        if (src[i] === '{') {
          parseExportClause(exportStatus);
          continue;
        }
        if (src[i] === '*') {
          markAllNonParsedUnparsed(exportStatus);
          skipDynamicStatement();
          continue;
        }
        const kind = readIdent();
        if (kind === 'const' || kind === 'let' || kind === 'var') {
          while (true) {
            skipWsAndComments();
            if (src[i] === '{' || src[i] === '[') {
              const open = src[i++];
              const bound = [];
              collectBindingIdents(open, open === '{' ? '}' : ']', bound);
              for (const b of bound) exportStatus[b] = 'unparsed';
              if (!bound.length) markAllNonParsedUnparsed(exportStatus);
              const more = skipDynamicStatement({ stopAtComma: true });
              if (more) { i++; continue; }
              break;
            }
            const name = readIdent();
            if (!name) throw new SyntaxError('Expected identifier after export declaration');
            skipWsAndComments();
            if (src[i] !== '=') throw new SyntaxError(`Expected = after export ${name}`);
            i++; // '='
            skipWsAndComments();
            if (i >= len || src[i] === ';' || src[i] === ',') throw new SyntaxError(`Missing initializer for ${name}`);
            const valStart = i;
            const val = parseValue();
            let parsed = false;
            if (val !== DYNAMIC) {
              const nl = skipWsAndComments();
              const atComma = src[i] === ',';
              const atExport = isIdentStart(src[i]) && peekWord() === 'export';
              const atEnd = i >= len || src[i] === ';' || atComma || atExport
                || (nl && isIdentStart(src[i]) && STATEMENT_STARTERS.has(peekWord()));
              if (atEnd) {
                exports[name] = val;
                exportStatus[name] = 'parsed';
                parsed = true;
                if (atComma) { i++; continue; }
                if (src[i] === ';') i++;
                break;
              }
            }
            if (!parsed) {
              i = valStart;
              const more = skipDynamicStatement({ stopAtComma: true });
              exportStatus[name] = 'unparsed';
              if (more) { i++; continue; }
              break;
            }
          }
          continue;
        }
        if (kind === 'function' || kind === 'class' || kind === 'async') {
          skipWsAndComments();
          if (kind === 'async' && isIdentStart(src[i]) && peekWord() === 'function') {
            readIdent();
            skipWsAndComments();
          }
          if (src[i] === '*') { i++; skipWsAndComments(); }
          const name = isIdentStart(src[i]) ? readIdent() : '';
          if (name) exportStatus[name] = 'unparsed';
          skipDynamicStatement();
          continue;
        }
        // `export default ...` or unknown export form: fail closed on identity exports.
        markAllNonParsedUnparsed(exportStatus);
        skipDynamicStatement();
        continue;
      }

      if (isIdentStart(ch) || ch === '(' || ch === '[' || ch === '{' || ch === '"' || ch === "'" || ch === '`') {
        skipDynamicStatement();
        continue;
      }
      throw new SyntaxError(`Unexpected character ${ch}`);
    }

    return { exports, exportStatus };
  }

  return { parseAll };
}

export function readConfigSummary(configPath) {
  let exists = false;
  if (configPath) {
    try { fs.lstatSync(configPath); exists = true; } catch { exists = false; }
  }
  if (!exists) {
    return {
      present: false,
      readable: false,
      parseError: false,
      partialParse: false,
      hasUnparsedIdentity: false,
      exports: {},
      exportStatus: {},
      quotaPolling: { configured: null, active: null, source: 'missing-config' },
      accountCount: null,
    };
  }
  const rawBuf = readRegularFileSafe(configPath);
  if (!rawBuf) {
    return {
      present: true,
      readable: false,
      parseError: true,
      partialParse: false,
      hasUnparsedIdentity: true,
      exports: {},
      exportStatus: {},
      quotaPolling: { configured: null, active: null, source: 'unreadable' },
      accountCount: null,
    };
  }
  const raw = rawBuf.toString('utf8');

  try {
    const { exports, exportStatus } = createScanner(raw).parseAll();
    const partialParse = Object.values(exportStatus).includes('unparsed');
    const hasUnparsedIdentity = IDENTITY_EXPORTS.some((k) => exportStatus[k] === 'unparsed');

    let quotaPolling;
    if (exportStatus.QUOTA_POLLING === 'unparsed') {
      quotaPolling = { configured: null, active: null, source: 'unreadable' };
    } else if (exportStatus.QUOTA_POLLING === 'parsed') {
      const val = exports.QUOTA_POLLING;
      if (QUOTA_POLLING_MODES.includes(val)) {
        quotaPolling = { configured: val, active: val, source: 'config' };
      } else if (val == null) {
        quotaPolling = { configured: null, active: 'direct', source: 'default' };
      } else {
        quotaPolling = { configured: null, active: 'direct', source: 'invalid' };
      }
    } else {
      quotaPolling = { configured: null, active: 'direct', source: 'default' };
    }

    const accountCount = exportStatus.ACCOUNTS === 'parsed' && Array.isArray(exports.ACCOUNTS)
      ? exports.ACCOUNTS.length
      : null;

    return {
      present: true,
      readable: true,
      parseError: false,
      partialParse,
      hasUnparsedIdentity,
      exports,
      exportStatus,
      quotaPolling,
      accountCount,
    };
  } catch {
    return {
      present: true,
      readable: false,
      parseError: true,
      partialParse: false,
      hasUnparsedIdentity: true,
      exports: {},
      exportStatus: {},
      quotaPolling: { configured: null, active: null, source: 'unreadable' },
      accountCount: null,
    };
  }
}

// --- Subprocess probing helpers ---

export function onPath(name, env = process.env) {
  return (env.PATH ?? '').split(path.delimiter).filter(Boolean).some((dir) => {
    try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); return true; } catch { return false; }
  });
}

export function extractVersion(text) {
  return /\d+\.\d+\.\d+(?:[.-][0-9A-Za-z]+)*/.exec(text ?? '')?.[0] ?? null;
}

export function compareSemver(a, b) {
  const pa = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(a ?? ''));
  const pb = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(b ?? ''));
  if (!pa || !pb) return null;
  for (let idx = 1; idx <= 3; idx++) {
    const diff = Number(pa[idx]) - Number(pb[idx]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function runProbe(bin, args, env, extraEnv = {}) {
  const r = spawnSync(bin, args, {
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: PROBE_TIMEOUT_MS,
  });
  return {
    ok: !r.error && r.status === 0,
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error ?? null,
  };
}

export function probeVersion(bin, env, args = ['--version']) {
  if (!onPath(bin, env)) return null;
  const r = runProbe(bin, args, env);
  if (!r.ok) return null;
  return extractVersion(r.stdout) ?? extractVersion(r.stderr);
}

export function probeGitLfs(env) {
  const found = onPath('git-lfs', env);
  if (!found) return { onPath: false, version: null };
  let version = probeVersion('git-lfs', env, ['--version']);
  if (!version) version = probeVersion('git-lfs', env, ['version']);
  return { onPath: true, version };
}

export function probeGhAuth(env) {
  if (!onPath('gh', env)) return { onPath: false, authenticated: null };
  const r = runProbe('gh', ['auth', 'status'], env, { NO_COLOR: '1', GH_PROMPT_DISABLED: '1' });
  if (r.error) return { onPath: true, authenticated: null };
  const text = `${r.stdout}\n${r.stderr}`;
  const active = /Logged in to \S+ account [^\s(]+[^\n]*\n\s*- Active account: true/i.test(text);
  return { onPath: true, authenticated: r.status === 0 || active };
}

export function probeHerdrIntegrations(env) {
  if (!onPath('herdr', env)) return null;
  const r = runProbe('herdr', ['integration', 'status'], env);
  if (!r.ok) return null;
  return parseIntegrations(r.stdout);
}

export function parseHookOutput(stdout) {
  const accounts = [];
  for (const raw of (stdout ?? '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^(.+?) \((.+)\): (.+)$/.exec(line);
    if (!match) continue;
    const [, account, dir, rawState] = match;
    const state = HOOK_STATUS_MAP.get(rawState) ?? rawState;
    accounts.push({ account, dir, state });
  }
  return accounts;
}

export function probeClaudeHook(root, env) {
  const hook = path.join(root, 'mods/relevo/hooks/relevo-labels.sh');
  const scriptExists = fs.existsSync(hook);
  if (!scriptExists) return { scriptExists: false, status: 'missing', accounts: [], rawStdout: '', hookPath: hook };
  if (!onPath('jq', env)) return { scriptExists: true, status: 'skipped', accounts: [], rawStdout: '', hookPath: hook };
  const r = runProbe('bash', [hook, '--check'], env);
  if (r.error) return { scriptExists: true, status: 'skipped', accounts: [], rawStdout: '', hookPath: hook };
  const accounts = parseHookOutput(r.stdout);
  return {
    scriptExists: true,
    status: r.status === 0 ? 'ok' : 'warn',
    accounts,
    rawStdout: r.stdout,
    hookPath: hook,
  };
}

export function probeNodeBinary(nodePath, env, customProbe) {
  if (!nodePath) return null;
  if (typeof customProbe === 'function') {
    const out = customProbe(nodePath);
    return typeof out === 'string' ? extractVersion(out) ?? out : null;
  }
  const r = runProbe(nodePath, ['--version'], env);
  if (!r.ok) return null;
  return extractVersion(r.stdout) ?? extractVersion(r.stderr);
}

// --- Symlink inspector ---

function walkSymlinks(dir, rootBase, { ignoreDotfiles = true, onSymlink }) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (ignoreDotfiles && entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      onSymlink(full, path.relative(rootBase, full).split(path.sep).join('/'));
    } else if (entry.isDirectory()) {
      walkSymlinks(full, rootBase, { ignoreDotfiles, onSymlink });
    }
  }
}

export function inspectSymlinks(root, source, mods = RELEVO_MODS) {
  const installedBroken = [];
  for (const mod of mods) {
    const dir = path.join(root, 'mods', mod);
    let st;
    try { st = fs.lstatSync(dir); } catch { continue; }
    if (st.isSymbolicLink()) {
      try { fs.realpathSync(dir); } catch { installedBroken.push(`mods/${mod}`); }
      continue;
    }
    if (!st.isDirectory()) continue;
    walkSymlinks(dir, root, {
      ignoreDotfiles: true,
      onSymlink(full, rel) {
        try { fs.realpathSync(full); } catch { installedBroken.push(rel); }
      },
    });
  }

  let checkoutChecked = false;
  const checkoutBroken = [];
  const checkoutOutOfMods = [];
  if (source && fs.existsSync(path.join(source, 'mods'))) {
    checkoutChecked = true;
    let realModsDir;
    try { realModsDir = fs.realpathSync(path.join(source, 'mods')); } catch { realModsDir = path.resolve(source, 'mods'); }
    for (const mod of mods) {
      const dir = path.join(source, 'mods', mod);
      let st;
      try { st = fs.lstatSync(dir); } catch { continue; }
      if (st.isSymbolicLink()) {
        try {
          const target = fs.realpathSync(dir);
          if (!target.startsWith(`${realModsDir}${path.sep}`)) checkoutOutOfMods.push(`mods/${mod}`);
        } catch {
          checkoutBroken.push(`mods/${mod}`);
        }
        continue;
      }
      if (!st.isDirectory()) continue;
      walkSymlinks(dir, source, {
        ignoreDotfiles: true,
        onSymlink(full, rel) {
          try {
            const target = fs.realpathSync(full);
            if (!target.startsWith(`${realModsDir}${path.sep}`)) checkoutOutOfMods.push(rel);
          } catch {
            checkoutBroken.push(rel);
          }
        },
      });
    }
  }

  let keysSymlink = false;
  let keysTargetExists = null;
  const keysPath = path.join(root, 'keys.json');
  try {
    const st = fs.lstatSync(keysPath);
    if (st.isSymbolicLink()) {
      keysSymlink = true;
      keysTargetExists = fs.existsSync(keysPath);
    }
  } catch { /* absent */ }

  installedBroken.sort();
  checkoutBroken.sort();
  checkoutOutOfMods.sort();
  return { installedBroken, checkoutChecked, checkoutBroken, checkoutOutOfMods, keysSymlink, keysTargetExists };
}

// --- Allowlisted smoke failure classifier (fail-closed) ---

export function classifySmokeFailure(line) {
  const s = String(line ?? '').trim();
  if (s === 'herdr-app does not answer --version') return 'herdr-app-version';
  if (s === 'hc does not answer --version') return 'hc-version';
  if (s.startsWith('no Relevo mod is installed in ')) return 'no-relevo-mods';
  const modMatch = /^mod ([a-z0-9-]+) does not load:/.exec(s);
  if (modMatch) return RELEVO_MODS.includes(modMatch[1]) ? `mod-load:${modMatch[1]}` : 'mod-load:other';
  if (s === 'herdr-app status no longer lists errors') return 'herdr-status-schema';
  const winMatch = /^the window reports (\d+) errors?:/.exec(s);
  if (winMatch) return `window-errors:${winMatch[1]}`;
  if (s.startsWith('hc ls --json no longer lists terminals:')) return 'hc-ls';
  if (s === 'hc ls --json: a terminal lacks address or state') return 'hc-ls-schema';
  if (/^hc get \S+ --json is not JSON$/.test(s)) return 'hc-get';
  if (s.startsWith('hc get --json lacks ')) return 'hc-get-schema';
  if (/^hc read \S+ failed:/.test(s)) return 'hc-read';
  return 'other';
}

// --- Secret scrubbing & template-based field-aware redactor ---

function collectEnvSecrets(env) {
  const out = [];
  for (const [key, val] of Object.entries(env ?? {})) {
    if (typeof val !== 'string' || val.length < 8) continue;
    if (EXPLICIT_SECRET_ENV_KEYS.has(key) || SECRET_ENV_KEY_RE.test(key)) out.push(val);
  }
  return out;
}

export function createSecretScrubber(env = {}) {
  const envRedactor = buildRedactor(collectEnvSecrets(env));
  const scrubEnv = (s) => envRedactor.push(s) + envRedactor.flush();

  return function scrubSecrets(text) {
    if (typeof text !== 'string' || !text) return text ?? '';
    let s = scrubEnv(text);
    s = s.replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/g, 'https://[REDACTED]@');
    s = s.replace(/op:\/\/[^\r\n"'`,;)]+/gi, '[REDACTED]');
    s = s.replace(/\bBearer\s+[\w.~+/-]+=*/g, 'Bearer [REDACTED]');
    s = s.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, 'Basic [REDACTED]');
    s = s.replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{16,}|github_pat_\w{16,}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]');
    return s;
  };
}

function realPathSafe(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

export function createDoctorRedactor({ home, root, source, configInfo, hookAccounts = [], env = {} }) {
  const scrubSecrets = createSecretScrubber(env);
  const resolvedHome = home ? path.resolve(home) : null;
  const realHome = home ? realPathSafe(home) : null;
  const homeBases = [...new Set([resolvedHome, realHome].filter(Boolean))];

  function redactRoot(targetRoot) {
    if (!targetRoot) return '<herdr-root>';
    const resolvedTarget = path.resolve(targetRoot);
    const realTarget = realPathSafe(targetRoot);
    for (const h of homeBases) {
      const def = path.resolve(h, '.config/herdr-app');
      const realDef = realPathSafe(def);
      if (resolvedTarget === def || realTarget === def || realTarget === realDef) {
        return '~/.config/herdr-app';
      }
    }
    return '<herdr-root>';
  }

  function redactNodePath(nodePath) {
    if (!nodePath) return null;
    const resolved = path.resolve(nodePath);
    for (const prefix of SYSTEM_NODE_PREFIXES) {
      if (resolved.startsWith(prefix)) return resolved;
    }
    for (const h of homeBases) {
      for (const sub of HOME_NODE_SUBDIRS) {
        const prefix = `${h}${sub}`;
        if (resolved.startsWith(prefix)) return `~${resolved.slice(h.length)}`;
      }
    }
    return '<node-path>';
  }

  // Deterministic account/dir mapping in config.js order, then any extra hook accounts.
  const accountMap = new Map();
  const dirMap = new Map();
  let nextIdx = 1;

  function registerEntry(rawKey, rawDir) {
    const key = typeof rawKey === 'string' && rawKey.length > 0 ? rawKey : null;
    const dir = typeof rawDir === 'string' && rawDir.length > 0 ? rawDir : null;
    const keyNeedsMap = Boolean(key && !BUILTIN_ACCOUNT_KEYS.has(key) && !accountMap.has(key));
    const dirNeedsMap = Boolean(dir && dir !== '.claude' && !dirMap.has(dir));
    if (!keyNeedsMap && !dirNeedsMap) return;
    const idx = nextIdx++;
    if (keyNeedsMap) accountMap.set(key, `<account-${idx}>`);
    if (dirNeedsMap) dirMap.set(dir, `<account-${idx}-dir>`);
  }

  const exportsObj = configInfo?.exports ?? {};
  if (Array.isArray(exportsObj.ACCOUNTS)) {
    for (const item of exportsObj.ACCOUNTS) {
      if (item && typeof item === 'object') registerEntry(item.key, item.claudeDir);
    }
  }
  if (Array.isArray(exportsObj.OTHER_CLIS)) {
    for (const item of exportsObj.OTHER_CLIS) {
      if (item && typeof item === 'object') registerEntry(item.key, item.claudeDir);
    }
  }
  for (const h of hookAccounts) {
    registerEntry(h?.account, h?.dir);
  }

  const hasUnparsedIdentity = Boolean(configInfo?.parseError || configInfo?.hasUnparsedIdentity);

  function mapAccountKey(key) {
    if (!key) return '<account>';
    if (BUILTIN_ACCOUNT_KEYS.has(key)) return key;
    return accountMap.get(key) ?? '<account>';
  }

  function mapLaunchAccountKey(key) {
    if (!key) return '<account>';
    if (key === 'best') return 'best';
    if (hasUnparsedIdentity) return '<account>';
    if (BUILTIN_ACCOUNT_KEYS.has(key)) return key;
    return accountMap.get(key) ?? '<account>';
  }

  function mapClaudeDir(dir) {
    if (!dir) return '<account-dir>';
    if (dir === '.claude') return '.claude';
    return dirMap.get(dir) ?? '<account-dir>';
  }

  function redactHookAccounts(accounts) {
    return accounts.map((a) => ({
      account: mapAccountKey(a.account),
      dir: mapClaudeDir(a.dir),
      state: KNOWN_HOOK_STATES.has(a.state) ? a.state : 'unknown',
    }));
  }

  function redactLaunchCommand(cmd) {
    return String(cmd ?? '').replace(/\brelevo\.launch-([^\s,)]+)/g, (_, key) => `relevo.launch-${mapLaunchAccountKey(key)}`);
  }

  return {
    root: redactRoot(root),
    source: source ? '<repo>' : null,
    hasUnparsedIdentity,
    scrubSecrets,
    redactRoot,
    redactNodePath,
    mapAccountKey,
    mapClaudeDir,
    redactHookAccounts,
    redactLaunchCommand,
  };
}

// --- Report builder & runner for `relevo doctor` ---

const sha = (data) => createHash('sha256').update(data).digest('hex');
const readBuf = (file) => readRegularFileSafe(file);
const readText = (file) => readBuf(file)?.toString('utf8') ?? null;
const readSmoke = (root) => {
  const raw = readText(path.join(root, SMOKE_FILE));
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
};

export function runDoctorReport({
  source,
  root,
  filesOnly = false,
  json = false,
  redact = false,
  env = process.env,
  log = () => {},
  nodeVersion = process.versions.node,
  probeNode,
  readManifest,
  versionOf,
  plan,
  missingKeys,
  communityMods = ['issues'],
}) {
  const home = env.HOME ?? os.homedir();
  const manifest = readManifest(root);
  const configPath = path.join(root, 'mods/relevo/config.js');
  const configInfo = readConfigSummary(configPath);

  if (!manifest && !json) {
    const redactor = createDoctorRedactor({ home, root, source, configInfo, env });
    const shownRoot = redact ? redactor.root : root;
    const message = `Relevo is not installed in ${shownRoot} (no install record). Run install.`;
    log(`FAIL  ${message}`);
    return { failed: 1, warnings: 0, report: null };
  }

  const symlinks = inspectSymlinks(root, source, RELEVO_MODS);
  const hookProbe = !filesOnly ? probeClaudeHook(root, env) : null;
  const redactor = createDoctorRedactor({
    home,
    root,
    source,
    configInfo,
    hookAccounts: hookProbe?.accounts ?? [],
    env,
  });

  const checks = [];
  const ok = (id, message) => checks.push({ level: 'ok', id, message });
  const warn = (id, message) => checks.push({ level: 'warn', id, message });
  const fail = (id, message) => checks.push({ level: 'fail', id, message });

  const shownRoot = redact ? redactor.root : root;
  const shownSource = source ? (redact ? redactor.source : source) : null;

  const missing = [];
  const changed = [];
  const pending = [];
  let manifestFiles = 0;

  const rawNodePath = readText(path.join(root, 'relevo-install/node'))?.trim() || null;
  let nodeExists = false;
  let nodeExecutable = false;
  if (rawNodePath && path.isAbsolute(rawNodePath)) {
    try {
      nodeExists = fs.statSync(rawNodePath).isFile();
    } catch {
      nodeExists = false;
    }
    if (nodeExists) {
      try {
        fs.accessSync(rawNodePath, fs.constants.X_OK);
        nodeExecutable = true;
      } catch {
        nodeExecutable = false;
      }
    }
  }

  const nvmrcRaw = source ? readText(path.join(source, '.nvmrc'))?.trim() || null : null;
  const nvmrcMajor = nvmrcRaw && /^\d+/.test(nvmrcRaw) ? Number(nvmrcRaw.split('.')[0]) : null;
  const currentMajor = Number(String(nodeVersion).split('.')[0]);
  const currentMeetsNvmrc = nvmrcMajor ? currentMajor >= nvmrcMajor : true;

  const checkoutVersion = source && fs.existsSync(path.join(source, 'CHANGELOG.md')) ? versionOf(source) : null;
  let behindCheckoutFiles = null;
  let nodeRunsVersion = null;
  let nodeRunsMeetsNvmrc = null;

  if (!manifest) {
    fail('not-installed', `Relevo is not installed in ${shownRoot} (no install record). Run install.`);
  } else {
    manifestFiles = Object.keys(manifest.files).length;
    for (const [rel, was] of Object.entries(manifest.files)) {
      const now = readBuf(path.join(root, rel));
      if (!now) missing.push(rel);
      else if (sha(now) !== was) changed.push(rel);
      if (fs.existsSync(path.join(root, `${rel}.new`))) pending.push(rel);
    }
    if (!manifestFiles) fail('manifest-empty', 'The install record lists no files. Run install.');
    for (const rel of missing) fail('file-missing', `missing: ${rel}. Run install.`);
    for (const rel of changed) warn('file-changed', `changed since install (kept as yours): ${rel}`);
    for (const rel of pending) warn('file-pending', `${rel}.new waits: merge it into your file, then delete it`);
    if (manifestFiles && !missing.length) {
      ok('files', `${manifestFiles} files of Relevo ${manifest.version}${changed.length ? `, ${changed.length} changed by you` : ''}`);
    }
    if (configInfo.present) ok('config', 'config.js is there');
    else fail('config', 'mods/relevo/config.js is missing. Run install.');

    const shownNodePath = rawNodePath ? (redact ? redactor.redactNodePath(rawNodePath) : rawNodePath) : null;
    if (!rawNodePath) fail('runs-node', 'Relevo does not know which node runs its Runs. Run install.');
    else if (nodeExecutable) ok('runs-node', `Runs use ${shownNodePath}`);
    else fail('runs-node', `Runs use ${shownNodePath}, which is gone. Run install again.`);

    if (!filesOnly && nodeExecutable) {
      nodeRunsVersion = probeNodeBinary(rawNodePath, env, probeNode);
      nodeRunsMeetsNvmrc = nodeRunsVersion
        ? (nvmrcMajor ? Number(nodeRunsVersion.split('.')[0]) >= nvmrcMajor : true)
        : null;
      if (nodeRunsMeetsNvmrc === false) {
        warn('runs-node-version', `Runs node ${nodeRunsVersion} is older than Node ${nvmrcMajor}`);
      }
    }

    if (checkoutVersion && checkoutVersion !== manifest.version) {
      warn('version-behind', `installed ${manifest.version}, this checkout is ${checkoutVersion}: run install to update`);
    }
    if (checkoutVersion && symlinks.checkoutBroken.length === 0) {
      try {
        behindCheckoutFiles = plan(source, root).filter(
          (step) => ['new', 'update', 'adopt', 'remove'].includes(step.how) && !step.unrecorded,
        ).length;
        if (behindCheckoutFiles > 0) {
          warn('checkout-behind', `the install is behind this checkout: ${behindCheckoutFiles} ${behindCheckoutFiles === 1 ? 'file differs' : 'files differ'}. Run install to update`);
        }
      } catch (err) {
        behindCheckoutFiles = null;
        warn(
          'checkout-incomplete',
          redact ? 'checkout is incomplete; skipped update check' : redactor.scrubSecrets(`could not inspect checkout: ${err.message}`),
        );
      }
    }
  }

  // Symlink checks
  const missingSet = new Set(missing);
  const manifestSet = new Set(Object.keys(manifest?.files ?? {}));
  const extraBroken = symlinks.installedBroken.filter((rel) => !missingSet.has(rel));
  const redactBroken = (list) => (redact
    ? list.map((rel, idx) => (manifestSet.has(rel) ? rel : `<untracked-symlink-${idx + 1}>`))
    : list);
  const reportedInstalledBroken = redactBroken(symlinks.installedBroken);
  const reportedExtraBroken = redactBroken(extraBroken);
  const reportedCheckoutBroken = redactBroken(symlinks.checkoutBroken);
  const reportedCheckoutOutOfMods = redactBroken(symlinks.checkoutOutOfMods);
  if (reportedExtraBroken.length > 0) warn('symlinks-installed-extra', `broken symlink(s) in installed mods: ${reportedExtraBroken.join(', ')}`);
  if (reportedCheckoutBroken.length > 0) fail('symlinks-checkout', `broken symlink(s) in checkout: ${reportedCheckoutBroken.join(', ')}`);
  if (reportedCheckoutOutOfMods.length > 0) warn('symlinks-checkout-escape', `checkout symlink(s) point outside mods/: ${reportedCheckoutOutOfMods.join(', ')}`);
  if (symlinks.keysSymlink && symlinks.keysTargetExists === false) warn('symlinks-keys', 'keys.json is a broken symlink');

  // Config parse / QUOTA_POLLING validation warnings
  if (configInfo.present && configInfo.parseError) {
    warn('config-unreadable', 'mods/relevo/config.js could not be parsed');
  } else if (configInfo.quotaPolling.source === 'invalid') {
    warn('quota-polling', `QUOTA_POLLING in config.js is not one of ${QUOTA_POLLING_MODES.join(', ')}: using ${configInfo.quotaPolling.active}`);
  }

  const modsMap = Object.fromEntries(RELEVO_MODS.map((mod) => [
    mod,
    {
      installed: fs.existsSync(path.join(root, 'mods', mod)),
      modJson: fs.existsSync(path.join(root, 'mods', mod, 'mod.json')),
    },
  ]));

  let herdrObj = null;
  let toolsObj = null;
  let agentsObj = null;
  let communityModsObj = null;
  let deprecatedModsArr = null;
  let keysObj = null;

  if (!filesOnly) {
    communityModsObj = {};
    for (const mod of communityMods) {
      const installed = fs.existsSync(path.join(root, 'mods', mod));
      communityModsObj[mod] = { installed };
      if (manifest) {
        if (installed) ok(`mod-${mod}`, `mod ${mod}`);
        else fail(`mod-${mod}`, `mod ${mod} is missing: install it from herdr.dev`);
      }
    }

    const appVersion = probeVersion('herdr-app', env);
    const hcVersion = probeVersion('hc', env);
    const herdrVers = { app: appVersion, core: hcVersion };
    let smokeObj = null;
    if (manifest) {
      const record = readSmoke(root);
      const due = smokeDue(record, herdrVers);
      const rawFailures = Array.isArray(record?.failures) ? record.failures.map(String) : [];
      const formattedFailures = rawFailures.map((f) => (redact ? classifySmokeFailure(f) : redactor.scrubSecrets(f)));
      const smokeStatus = due ? 'due' : !record ? 'untested' : record.passed ? 'passed' : 'failed';
      smokeObj = {
        status: smokeStatus,
        due,
        testedApp: record?.app ?? null,
        testedCore: record?.core ?? null,
        failures: formattedFailures,
      };
      if (due) warn('smoke', `herdr-app ${appVersion} / hc ${hcVersion} not smoke-tested yet: run smoke`);
      else if (record && !record.passed) fail('smoke', `smoke failed on herdr-app ${record.app} / hc ${record.core}: ${formattedFailures[0] ?? 'see smoke'}`);
      else if (record) ok('smoke', `smoke passed on herdr-app ${record.app} / hc ${record.core}`);
    }
    herdrObj = { appVersion, hcVersion, smoke: smokeObj };

    const hasSpaceFolders = fs.existsSync(path.join(root, 'mods/space-folders'));
    deprecatedModsArr = hasSpaceFolders ? ['space-folders'] : [];
    if (hasSpaceFolders) {
      const sfPath = redact ? `${shownRoot}/mods/space-folders` : path.join(root, 'mods/space-folders');
      warn('deprecated-space-folders', `the space-folders mod is no longer needed: Spaces keeps the same folders. Remove ${sfPath}`);
    }

    if (source) {
      try {
        const keys = missingKeys(source, root);
        if (keys.unreadable) {
          keysObj = { status: 'unreadable', missingCount: 0, movedCount: 0 };
          warn('keys', "keys.json is not plain JSON: check Relevo's keys by hand");
        } else {
          const missingCount = Object.keys(keys.add).length;
          const movedCount = keys.moved.length;
          const totalMissing = missingCount + movedCount;
          if (totalMissing > 0) {
            keysObj = { status: 'warn', missingCount, movedCount };
            if (redact && redactor.hasUnparsedIdentity) {
              warn('keys', `${totalMissing} of Relevo's keys are not in keys.json: run install`);
            } else {
              const items = [...Object.values(keys.add), ...keys.moved].map(
                (item) => (redact ? redactor.redactLaunchCommand(item) : item),
              );
              warn('keys', `${totalMissing} of Relevo's keys are not in keys.json (${items.join(', ')}): run install`);
            }
          } else {
            keysObj = { status: 'ok', missingCount: 0, movedCount: 0 };
            ok('keys', 'keys');
          }
        }
      } catch {
        keysObj = { status: 'skipped', missingCount: 0, movedCount: 0 };
        warn('keys', 'source keys.json is missing or unreadable; skipped key check');
      }
    } else {
      keysObj = { status: 'skipped', missingCount: 0, movedCount: 0 };
    }

    const gitOnPath = onPath('git', env);
    const gitVersion = gitOnPath ? probeVersion('git', env) : null;
    const gitMeetsMin = gitVersion ? compareSemver(gitVersion, GIT_MIN_VERSION) >= 0 : null;
    const gitLfs = probeGitLfs(env);
    const gh = probeGhAuth(env);
    const hcOnPath = onPath('hc', env);
    const jqOnPath = onPath('jq', env);
    const tnOnPath = onPath('terminal-notifier', env);

    toolsObj = {
      git: { onPath: gitOnPath, version: gitVersion, meetsMin: gitMeetsMin },
      gitLfs,
      gh,
      hc: { onPath: hcOnPath, version: hcVersion },
      jq: { onPath: jqOnPath },
      terminalNotifier: { onPath: tnOnPath },
    };

    for (const [name, found] of [['git', gitOnPath], ['gh', gh.onPath], ['hc', hcOnPath], ['jq', jqOnPath]]) {
      if (found) ok(`tool-${name}`, name);
      else fail(`tool-${name}`, `${name} is not on PATH`);
    }
    if (gitOnPath && gitMeetsMin === false) {
      warn('git-version', `git ${gitVersion} is older than ${GIT_MIN_VERSION}: sandboxed git needs ${GIT_MIN_VERSION} or newer`);
    }

    const integrations = probeHerdrIntegrations(env);
    const clisObj = {};
    for (const p of Object.values(PROVIDERS)) {
      const found = onPath(p.bin, env);
      const ver = found ? probeVersion(p.bin, env) : null;
      clisObj[p.key] = { onPath: found, version: ver, herdrHook: integrations?.[p.integration] ?? null };
    }

    if (!clisObj.claude.onPath && !clisObj.codex.onPath) fail('agent-cli', 'neither claude nor codex is on PATH');
    else ok('agent-cli', ['claude', 'codex'].filter((name) => clisObj[name].onPath).join(' and '));

    if (!tnOnPath) warn('terminal-notifier', 'terminal-notifier is not installed: a click on an alert will not land on the agent');

    if (nvmrcMajor && currentMajor < nvmrcMajor) fail('node', `Node ${currentMajor} runs this; Runs need Node ${nvmrcMajor} or newer`);
    else ok('node', `node ${nodeVersion}`);

    if (gh.onPath && gh.authenticated === false) warn('gh-auth', 'gh is not signed in: run gh auth login');

    const reportedHookAccounts = redact ? redactor.redactHookAccounts(hookProbe.accounts) : hookProbe.accounts;
    const claudeHookObj = {
      scriptExists: hookProbe.scriptExists,
      status: hookProbe.status,
      accounts: reportedHookAccounts,
    };
    if (hookProbe.status === 'ok') {
      ok('claude-hook', 'hook installed in every account');
    } else if (hookProbe.status === 'warn') {
      if (redact) {
        const detail = reportedHookAccounts.length
          ? reportedHookAccounts.map((a) => `${a.account} (${a.dir}): ${a.state}`).join('; ')
          : 'check failed';
        warn(
          'claude-hook',
          `the optional hook is not installed in every account (account chips, resumed handoffs, whole permission cards): ${detail}. To set it up: bash ${shownRoot}/mods/relevo/hooks/relevo-labels.sh --install (see hooks/HOOK.md)`,
        );
      } else {
        const hook = hookProbe.hookPath;
        const q = /[^\w./@-]/.test(hook) ? `'${hook.replaceAll("'", "'\\''")}'` : hook;
        const rawDetail = redactor.scrubSecrets((hookProbe.rawStdout ?? '').trim().split('\n').join('; '));
        warn(
          'claude-hook',
          `the optional hook is not installed in every account (account chips, resumed handoffs, whole permission cards): ${rawDetail}. To set it up: bash ${q} --install (see hooks/HOOK.md)`,
        );
      }
    }

    agentsObj = { clis: clisObj, claudeHook: claudeHookObj };
  }

  const summary = {
    ok: checks.filter((c) => c.level === 'ok').length,
    warn: checks.filter((c) => c.level === 'warn').length,
    fail: checks.filter((c) => c.level === 'fail').length,
  };

  const report = {
    schemaVersion: SCHEMA_VERSION,
    ok: summary.fail === 0,
    redacted: Boolean(redact),
    filesOnly: Boolean(filesOnly),
    platform: { os: process.platform, arch: process.arch },
    relevo: {
      installed: Boolean(manifest),
      installedVersion: manifest?.version ?? null,
      checkoutVersion,
      behindCheckoutFiles,
      root: shownRoot,
      source: shownSource,
    },
    herdr: herdrObj,
    node: {
      current: {
        version: nodeVersion,
        nvmrc: nvmrcRaw,
        meetsNvmrc: currentMeetsNvmrc,
        securityFloor: null,
      },
      runs: {
        path: rawNodePath ? (redact ? redactor.redactNodePath(rawNodePath) : rawNodePath) : null,
        exists: nodeExists,
        executable: nodeExecutable,
        version: nodeRunsVersion,
        meetsNvmrc: nodeRunsMeetsNvmrc,
        securityFloor: null,
      },
    },
    tools: toolsObj,
    agents: agentsObj,
    integrity: {
      manifestFiles,
      missingFiles: missing,
      changedFiles: changed,
      pendingNewFiles: pending,
      configPresent: configInfo.present,
      mods: modsMap,
      communityMods: communityModsObj,
      deprecatedMods: deprecatedModsArr,
      symlinks: {
        ...symlinks,
        installedBroken: reportedInstalledBroken,
        checkoutBroken: reportedCheckoutBroken,
        checkoutOutOfMods: reportedCheckoutOutOfMods,
      },
      keys: keysObj,
    },
    config: {
      present: configInfo.present,
      readable: configInfo.readable,
      partialParse: configInfo.partialParse,
      quotaPolling: configInfo.quotaPolling,
      accountCount: configInfo.accountCount,
    },
    summary,
    checks,
  };

  if (json) {
    log(JSON.stringify(report, null, 2));
  } else {
    for (const c of checks) log(`${c.level === 'fail' ? 'FAIL' : c.level.padEnd(4)}  ${c.message}`);
  }

  return { failed: summary.fail, warnings: summary.warn, report };
}

// --- Error envelope builder for `doctor --json` ---

export function buildErrorReport({ error, redact = false, filesOnly = false, env = process.env }) {
  const scrub = createSecretScrubber(env);
  const message = redact
    ? 'Internal error running doctor'
    : scrub(String(error?.message ?? error ?? 'Internal error running doctor'));
  return {
    schemaVersion: SCHEMA_VERSION,
    ok: false,
    redacted: Boolean(redact),
    filesOnly: Boolean(filesOnly),
    platform: { os: process.platform, arch: process.arch },
    relevo: null,
    herdr: null,
    node: null,
    tools: null,
    agents: null,
    integrity: null,
    config: null,
    summary: { ok: 0, warn: 0, fail: 1 },
    checks: [{ level: 'fail', id: 'internal-error', message }],
  };
}
