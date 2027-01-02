// Secret names, scope resolution, streaming output redaction, and terminal ask-label parsing. Pure.
import { isPlainShell, wrappedCommand } from "./terminals.js";

export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
export const SECRET_ASK_PREFIX = "relevo.secret.ask.";
export const KEYCHAIN_SERVICE = "relevo-secret";
export const MASK_MIN = 4;
// Each save hands its value over in a folder of its own here, `ask.XXXXXX`.
export const dropFolder = (home) => `${home}/.local/state/relevo/secrets/drop`;
// 1Password allows spaces in one, and any letter case.
export const OP_REF = /^op:\/\/(?:[^\s"'`]| )+$/i;
export const LIKE_OP_REF = /^[\s"'`]*op:\/\//i;

const REPO_SLUG = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/;
const HOST_NAME = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_SCOPE = /^[A-Za-z0-9._:/-]+$/;

export function isValidSecretName(name) {
  return typeof name === "string" && SECRET_NAME.test(name);
}

// Normalizes and validates a scope identifier: "repo:<slug>", "machine:<host>", or "global".
export function normalizeScope(scope) {
  if (!scope || scope === "global") return "global";
  if (typeof scope !== "string" || !SAFE_SCOPE.test(scope) || scope.includes("..")) {
    throw Error(`Invalid scope: "${scope}"`);
  }
  if (scope.startsWith("repo:")) {
    const slug = scope.slice(5).trim();
    if (REPO_SLUG.test(slug)) return `repo:${slug}`;
    throw Error(`Invalid repo scope: "${scope}"`);
  }
  if (scope.startsWith("machine:")) {
    const host = scope.slice(8).trim();
    if (HOST_NAME.test(host)) return `machine:${host}`;
    throw Error(`Invalid machine scope: "${scope}"`);
  }
  throw Error('Scope must be "global", "repo:<slug>", or "machine:<host>"');
}

// Ordered lookup chain, most specific first: repo > machine > global.
export function scopeChain({ repo = null, machine = null } = {}) {
  const out = [];
  if (repo && REPO_SLUG.test(repo) && !repo.includes("..")) out.push(`repo:${repo}`);
  if (machine && HOST_NAME.test(machine) && !machine.includes("..")) out.push(`machine:${machine}`);
  out.push("global");
  return out;
}

export function keychainAccount(scope, name) {
  if (!isValidSecretName(name)) throw Error("Invalid secret name");
  return `${normalizeScope(scope)}::${name}`;
}

const B64_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function utf8Bytes(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.codePointAt(i);
    if (cp > 0xffff) i++;
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return bytes;
}

function toBase64(str) {
  const bytes = utf8Bytes(str);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
    const hasB = i + 1 < bytes.length, hasC = i + 2 < bytes.length;
    out += B64_ALPHA[a >> 2];
    out += B64_ALPHA[((a & 3) << 4) | ((b ?? 0) >> 4)];
    out += hasB ? B64_ALPHA[(((b ?? 0) & 15) << 2) | ((c ?? 0) >> 6)] : "=";
    out += hasC ? B64_ALPHA[(c ?? 0) & 63] : "=";
  }
  return out;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Streaming redactor: single-pass regex alternation over raw, base64, and URL-encoded forms of every secret >= MASK_MIN,
// with stateful UTF-8 stream decoding and trailing-boundary buffering so split secrets never leak or amplify.
export function buildRedactor(values, replacement = "[REDACTED]") {
  const list = Array.isArray(values) ? values : Object.values(values ?? {});
  const variants = new Set();
  for (const raw of list) {
    if (typeof raw !== "string" || raw.length < MASK_MIN) continue;
    variants.add(raw);
    const b64 = toBase64(raw);
    if (b64.length >= MASK_MIN) variants.add(b64);
    const enc = encodeURIComponent(raw);
    if (enc.length >= MASK_MIN) variants.add(enc);
  }
  const needles = [...variants].sort((a, b) => b.length - a.length);
  const maxLen = needles[0]?.length ?? 0;
  const pattern = needles.length ? new RegExp(needles.map(escapeRe).join("|"), "g") : null;
  const decoder = typeof globalThis.TextDecoder === "function" ? new globalThis.TextDecoder("utf-8") : null;
  let pending = "";

  const scrubAll = (text) => (pattern ? text.replace(pattern, replacement) : text);

  return {
    push(chunk) {
      const str = typeof chunk === "string"
        ? chunk
        : decoder && (chunk instanceof Uint8Array || ArrayBuffer.isView(chunk))
          ? decoder.decode(chunk, { stream: true })
          : chunk?.toString?.("utf8") ?? String(chunk ?? "");
      if (!pattern) return str;
      // Keep `pending` unscrubbed so emitted `[REDACTED]` tokens are never re-scanned on later chunks.
      const raw = pending + str;
      const safeLimit = raw.length - Math.max(0, maxLen - 1);
      if (safeLimit <= 0) {
        pending = raw;
        return "";
      }
      let out = "";
      let cursor = 0;
      pattern.lastIndex = 0;
      for (let m = pattern.exec(raw); m; m = pattern.exec(raw)) {
        const start = m.index;
        const end = start + m[0].length;
        // A match starting where a longer needle could still span the chunk boundary waits for more bytes.
        if (start + maxLen > raw.length) break;
        out += raw.slice(cursor, start) + replacement;
        cursor = end;
        if (cursor >= safeLimit) break;
      }
      if (cursor < safeLimit) {
        out += raw.slice(cursor, safeLimit);
        cursor = safeLimit;
      }
      pending = raw.slice(cursor);
      return out;
    },
    flush() {
      const tail = decoder ? decoder.decode() : "";
      const full = pending + tail;
      pending = "";
      return full ? scrubAll(full) : "";
    },
  };
}

const CODEX_REVIEWER_OVERRIDE = /(?:^|-c=?|--config=)default_permissions="relevo_reviewer(?:_[a-z0-9]+)?"/;

// Detects reviewer CLI launch arguments across Codex, Antigravity, and hookless Claude reviewers.
export function hasReviewerArgs(input) {
  if (!input) return false;
  const isArr = Array.isArray(input);
  if (!isArr) {
    const raw = String(input);
    if (raw.includes('"toolPermission":"request-review"') && raw.includes('"command(*)"')) return true;
  }
  const tokens = isArr
    ? input.map(String)
    : String(input).trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  if (isArr && tokens.some((t) => t.includes('"toolPermission":"request-review"') && t.includes('"command(*)"'))) {
    return true;
  }
  if (tokens.some((t) => CODEX_REVIEWER_OVERRIDE.test(t))) return true;
  let hasDontAsk = false;
  let hasReviewerTools = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === "--permission-mode=dontAsk" || (t === "--permission-mode" && tokens[i + 1] === "dontAsk")) {
      hasDontAsk = true;
    }
    if (t === "--tools=Read,Write,Grep,Glob" || (t === "--tools" && tokens[i + 1] === "Read,Write,Grep,Glob")) {
      hasReviewerTools = true;
    }
  }
  return hasDontAsk && hasReviewerTools;
}

// Identifies reviewer terminals while avoiding false positives after a wrapped reviewer exits back to its shell.
export function isReviewerTerminal(term, { ancestorArgs = null, ancestryComplete = false } = {}) {
  const labels = term?.labels ?? {};
  if (labels["herdr.role"] === "reviewer" || labels["relevo.role"] === "reviewer" || Boolean(labels["relevo.reviewer-session"])) {
    return true;
  }
  if (hasReviewerArgs(term?.foreground?.argv)) return true;
  if (Array.isArray(ancestorArgs) && ancestorArgs.some((entry) => entry && hasReviewerArgs(entry))) return true;
  if (hasReviewerArgs(term?.argv)) {
    if (!wrappedCommand(term.argv)) return true;
    if (term?.foreground?.pid === term?.pid && isPlainShell(term?.foreground?.argv)) return false;
    if (ancestryComplete === true) return false;
    return true;
  }
  return false;
}

// Extracts pending secret requests from Herdr terminal labels (`relevo.secret.ask.<NAME>=<why>`).
export function extractSecretAsks(terminalsList = []) {
  const asks = [];
  for (const k of terminalsList ?? []) {
    if (!k?.address || k.state === "exited" || isReviewerTerminal(k)) continue;
    const labels = k.labels ?? {};
    for (const [key, val] of Object.entries(labels)) {
      if (!key.startsWith(SECRET_ASK_PREFIX)) continue;
      const name = key.slice(SECRET_ASK_PREFIX.length);
      if (!isValidSecretName(name)) continue;
      const why = String(val ?? "").trim();
      if (!why) continue;
      asks.push({
        address: k.address,
        name,
        why: why.slice(0, 240),
        cwd: k.cwd ?? k.foreground?.cwd ?? "",
        machine: k.address.includes("/") ? k.address.split("/")[0] : null,
      });
    }
  }
  return asks.sort((a, b) => a.address.localeCompare(b.address) || a.name.localeCompare(b.name));
}
