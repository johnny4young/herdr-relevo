// Compact Glance feed builder, SSE throttling rules, window-visibility suppression, and strict action validation. Pure.
import { alertBadge } from "./machine-health.js";
import { isAskFresh } from "./asks.js";

export const GLANCE_FORMAT = 1;
export const GLANCE_DIR = ".local/state/relevo/glance";
export const GLANCE_FILE = `${GLANCE_DIR}/snapshot.json`;
export const GLANCE_TOKEN_FILE = `${GLANCE_DIR}/token`;
export const GLANCE_PID_FILE = `${GLANCE_DIR}/server.pid`;
export const GLANCE_SCREEN_ANS_DIR = `${GLANCE_DIR}/screen-ans`;
// The config.js flag that lets Glance show and answer Codex command approvals; off unless it is exactly true.
export const CODEX_APPROVALS_SETTING = "GLANCE_CODEX_APPROVALS";
export const GLANCE_FORWARD_CONFIG_FILE = `${GLANCE_DIR}/forward.json`;
export const GLANCE_FORWARD_PID_FILE = `${GLANCE_DIR}/forward.pid`;
export const GLANCE_FORWARD_STATE_FILE = `${GLANCE_DIR}/forward-state.json`;
export const GLANCE_DEFAULT_PORT = 7790;
export const GLANCE_FORWARD_DEFAULT_MAX_PER_MIN = 10;
export const GLANCE_FORWARD_MAX_PER_MIN_LIMIT = 60;
export const GLANCE_MAX_BYTES = 15360;
const GLANCE_PACK_BUDGET = GLANCE_MAX_BYTES - 128;
export const GLANCE_MAX_ITEMS = 40;
export const GLANCE_MAX_EVENTS = 12;
export const GLANCE_ASK_BODY_MAX = 240;
export const GLANCE_WINDOW_SUPPRESS_MS = 15_000;
export const GLANCE_CALM_MS = 60_000;
export const GLANCE_PING_MS = 25_000;
export const GLANCE_MAX_CLIENTS = 16;
export const GLANCE_ACTION_MAX_BYTES = 4096;
export const GLANCE_SCREEN_ASK_TTL_MS = 2 * 60 * 1000;
export const GLANCE_SCREEN_ANSWER_MAX_AGE_MS = GLANCE_SCREEN_ASK_TTL_MS;
export const GLANCE_SCREEN_EVENT_TTL_MS = 5 * 60 * 1000;
// Reviews rewrites the snapshot at least this often while an ask is listed.
export const GLANCE_ASK_HEARTBEAT_MS = 30_000;
// Past a few heartbeats Reviews has stopped publishing, so its asks are neither shown nor answered.
export const GLANCE_ASK_STALE_MS = 3 * GLANCE_ASK_HEARTBEAT_MS;

const KIND_ORDER = ["needs", "ready", "working", "done"];
const KIND_LABEL = { needs: "Needs me", ready: "Ready", working: "In flight", done: "Done" };
const KIND_RANK = { needs: 0, ready: 1, working: 2, done: 3 };
const SAFE_ASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const SAFE_TERMINAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/;
const SAFE_SCREEN_HASH = /^[0-9a-f]{16,32}$/;
const SAFE_SCREEN_ANS_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.json$/;
const SAFE_SNOOZE_ID = /^(pr-https:\/\/[A-Za-z0-9._~:/?#@!+=%-]{1,220}|[A-Za-z0-9][A-Za-z0-9._:@/-]{0,160})$/;
const CTRL_RE = /[\x00-\x1f\x7f]/g;
const ANSWER_KEYS = new Set(["type", "askId", "choice", "note"]);
const SCREEN_ANSWER_KEYS = new Set(["type", "askId", "choice"]);
const SNOOZE_KEYS = new Set(["type", "id", "minutes", "label"]);
const CODEX_RUN_QUESTION = /^would you like to run\b/i;
const CODEX_ALLOW_LABEL = /^yes,\s*proceed\b/i;
const CODEX_PERSISTENT_LABEL = /\b(don['’]t ask|always|for this session|remember)\b/i;
const CODEX_DENY_LABEL = /^(no(?:\s*\([^)]*\))?|no,\s*and\s+tell\b.*|deny|reject|cancel)$/i;
const CODEX_SHORTCUT = /\((esc|[a-z])\)$/;

// Prepares the 0700 glance state directory while refusing symlinks.
export const PREPARE_GLANCE_DIR_SCRIPT = 'umask 077; [ ! -L "$1" ] || exit 1; mkdir -p -m 700 "$1" && [ -d "$1" ] && [ ! -L "$1" ] && chmod 700 "$1"';
export const FINALIZE_GLANCE_SNAPSHOT_SCRIPT = '[ ! -L "$1" ] && [ ! -L "$2" ] && chmod 600 "$1" && mv -f "$1" "$2" || { rm -f "$1"; exit 1; }';
export const READ_SCREEN_ANSWERS_SCRIPT = '[ -d "$1" ] && [ ! -L "$1" ] || exit 0; '
  + 'find "$1" -maxdepth 1 -type f -name "*.claimed" -mmin +10 -exec rm -f -- {} + 2>/dev/null || :; '
  + 'for f in "$1"/*.json; do [ -f "$f" ] && [ ! -L "$f" ] || continue; '
  + 'b=${f##*/}; case "$b" in *[!A-Za-z0-9._-]*) continue;; esac; '
  + 'c=$(head -c 4096 "$f" 2>/dev/null | tr "\\r\\n" "  "); printf "%s\\t%s\\n" "$b" "$c"; done; :';
export const CLAIM_SCREEN_ANSWER_SCRIPT = '[ -d "$1" ] && [ ! -L "$1" ] || exit 1; '
  + 'src="$1/$2"; dst="$1/$3"; [ -f "$src" ] && [ ! -L "$src" ] && [ ! -L "$dst" ] && mv -f -- "$src" "$dst"';
export const REMOVE_SCREEN_ANSWER_SCRIPT = '[ -d "$1" ] && [ ! -L "$1" ] || exit 0; '
  + 'p="$1/$2"; [ ! -L "$p" ] && [ -f "$p" ] && rm -f -- "$p"; :';

const cleanText = (s) => String(s ?? "").replace(CTRL_RE, " ").replace(/\s+/g, " ").trim();

const clip = (s, n) => {
  const t = cleanText(s);
  return t.length <= n ? t : `${t.slice(0, Math.max(1, n - 1)).trimEnd()}…`;
};

// Pure-JS 64-bit FNV-1a pair in base36 so GPUI and Node compute identical deterministic hashes without node:crypto.
export function hashString(str) {
  const s = String(str ?? "");
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(36)}-${h2.toString(36)}`;
}

export function utf8Bytes(str) {
  const s = String(str ?? "");
  if (typeof globalThis.TextEncoder === "function") return new globalThis.TextEncoder().encode(s).length;
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const cp = s.codePointAt(i);
    if (cp > 0xffff) i++;
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
  }
  return bytes;
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function utf8Encode(str) {
  const s = String(str ?? "");
  if (typeof globalThis.TextEncoder === "function") return new globalThis.TextEncoder().encode(s);
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let cp = s.codePointAt(i);
    if (cp > 0xffff) i++;
    else if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
    if (cp <= 0x7f) out.push(cp);
    else if (cp <= 0x7ff) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp <= 0xffff) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return out;
}

// Pure-JS SHA-256 so GPUI mods and Node bind screen prompts to identical cryptographic hashes without node:crypto.
export function sha256Hex(str) {
  const bytes = utf8Encode(str);
  const bitLen = bytes.length * 8;
  const total = ((bytes.length + 9 + 63) & ~63);
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  buf[total - 8] = (hi >>> 24) & 0xff;
  buf[total - 7] = (hi >>> 16) & 0xff;
  buf[total - 6] = (hi >>> 8) & 0xff;
  buf[total - 5] = hi & 0xff;
  buf[total - 4] = (lo >>> 24) & 0xff;
  buf[total - 3] = (lo >>> 16) & 0xff;
  buf[total - 2] = (lo >>> 8) & 0xff;
  buf[total - 1] = lo & 0xff;

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, "0")).join("");
}

// Hash of the displayed Codex approval and the time its agent became blocked, so a repeat of the same command is a new ask.
export function screenAskHash(prompt) {
  if (!prompt || typeof prompt !== "object") return "";
  const body = Array.isArray(prompt.ask?.body) ? prompt.ask.body.map((l) => String(l)) : [];
  const options = Array.isArray(prompt.options) ? prompt.options.map((o) => [o?.n ?? null, cleanText(o?.label ?? "")]) : [];
  return sha256Hex(JSON.stringify([
    "codex-screen-ask-v2",
    Number.isFinite(prompt.blockedAt) ? prompt.blockedAt : null,
    cleanText(prompt.question ?? ""),
    cleanText(prompt.ask?.title ?? ""),
    cleanText(prompt.ask?.about ?? ""),
    body,
    options,
  ])).slice(0, 24);
}

export function screenAskId(terminal, hash) {
  const t = String(terminal ?? "").trim();
  const h = String(hash ?? "").trim().toLowerCase();
  if (!SAFE_TERMINAL_ID.test(t) || !SAFE_SCREEN_HASH.test(h)) return null;
  const id = `${t}.${h}`;
  return SAFE_ASK_ID.test(id) && !id.includes("..") ? id : null;
}

export function parseScreenAskId(askId) {
  const id = String(askId ?? "").trim();
  if (!id || !SAFE_ASK_ID.test(id) || id.includes("..")) return null;
  const dot = id.lastIndexOf(".");
  if (dot <= 0 || dot >= id.length - 1) return null;
  const terminal = id.slice(0, dot);
  const hash = id.slice(dot + 1);
  if (!SAFE_TERMINAL_ID.test(terminal) || !SAFE_SCREEN_HASH.test(hash)) return null;
  return { askId: id, terminal, hash };
}

// Resolves the single-turn Allow and Deny options on a Codex screen approval; persistent choices are never selected.
export function codexApprovalOptions(prompt) {
  if (!prompt || prompt.unparsed || prompt.multi || prompt.trust) return null;
  if (!CODEX_RUN_QUESTION.test(cleanText(prompt.question))) return null;
  if (!prompt.ask || prompt.ask.cut || !Array.isArray(prompt.ask.body) || !prompt.ask.body.length) return null;
  const options = Array.isArray(prompt.options) ? prompt.options : [];
  const allow = options.filter((o) => {
    const label = cleanText(o?.label);
    return Number.isInteger(o?.n) && o.n >= 1 && CODEX_ALLOW_LABEL.test(label) && !CODEX_PERSISTENT_LABEL.test(label) && CODEX_SHORTCUT.test(label);
  });
  const deny = options.filter((o) => {
    const label = cleanText(o?.label);
    return Number.isInteger(o?.n) && o.n >= 1 && CODEX_DENY_LABEL.test(label) && !CODEX_ALLOW_LABEL.test(label) && CODEX_SHORTCUT.test(label);
  });
  if (allow.length !== 1 || deny.length !== 1) return null;
  return { allow: allow[0], deny: deny[0] };
}

export function codexScreenAsk(terminal, prompt, { repo = "", at = null } = {}) {
  const t = String(terminal ?? "").trim();
  if (!SAFE_TERMINAL_ID.test(t)) return null;
  if (!Number.isFinite(prompt?.blockedAt) || !codexApprovalOptions(prompt)) return null;
  const hash = screenAskHash(prompt);
  const id = screenAskId(t, hash);
  if (!id) return null;
  return {
    id,
    terminal: t,
    provider: "codex",
    hash,
    command: prompt.ask.body.join("\n"),
    about: cleanText(prompt.ask.about ?? ""),
    question: cleanText(prompt.question ?? ""),
    repo: cleanText(repo),
    ...(at != null ? { at } : {}),
  };
}

export function parseScreenAnswers(raw) {
  const out = [];
  for (const line of String(raw ?? "").split("\n")) {
    if (!line.trim()) continue;
    const tab = line.indexOf("\t");
    if (tab <= 0) continue;
    const file = line.slice(0, tab).trim();
    if (!SAFE_SCREEN_ANS_FILE.test(file) || file.includes("..")) continue;
    const parsedId = parseScreenAskId(file.slice(0, -5));
    let data = null;
    try { data = JSON.parse(line.slice(tab + 1)); } catch { data = null; }
    if (
      !parsedId
      || !data || typeof data !== "object" || Array.isArray(data)
      || data.askId !== parsedId.askId
      || data.terminal !== parsedId.terminal
      || data.hash !== parsedId.hash
      || (data.choice !== "allow" && data.choice !== "deny")
      || !Number.isFinite(data.at)
    ) {
      out.push({ file, valid: false });
      continue;
    }
    out.push({
      file,
      valid: true,
      askId: data.askId,
      terminal: data.terminal,
      hash: data.hash,
      choice: data.choice,
      at: data.at,
    });
  }
  return out;
}

// Re-verifies a pending remote answer against the live parsed terminal prompt before any keypress is sent.
export function matchScreenAnswer(answer, livePrompt, { now = Date.now(), maxAgeMs = GLANCE_SCREEN_ANSWER_MAX_AGE_MS } = {}) {
  if (!answer || !answer.valid) return { ok: false, reason: "invalid" };
  if (!Number.isFinite(answer.at) || answer.at > now + 60_000 || now - answer.at > maxAgeMs) {
    return { ok: false, reason: "expired" };
  }
  const opts = codexApprovalOptions(livePrompt);
  if (!opts) return { ok: false, reason: "prompt-gone" };
  const liveHash = screenAskHash(livePrompt);
  if (liveHash !== answer.hash) return { ok: false, reason: "hash-mismatch" };
  const option = answer.choice === "allow" ? opts.allow : answer.choice === "deny" ? opts.deny : null;
  if (!option) return { ok: false, reason: "invalid-choice" };
  // Codex's own key for the option, so a cursor moved since the read can't land on another choice.
  return { ok: true, option, keys: [CODEX_SHORTCUT.exec(cleanText(option.label))[1]], liveHash };
}

export function isWindowActive({ windowVisible = false, lastVisibleAt = null } = {}, now = Date.now()) {
  if (windowVisible === true) return true;
  return Number.isFinite(lastVisibleAt) && now >= lastVisibleAt && now - lastVisibleAt < GLANCE_WINDOW_SUPPRESS_MS;
}

// Hashes only alert-worthy signals (needs/ready counts + alert items/events) so working/done churn respects the calm throttle.
export function urgentHash(counts, items, events = []) {
  const urgentCounts = { needs: counts?.needs ?? 0, ready: counts?.ready ?? 0 };
  const alertItems = items.filter((i) => i.alert).map((i) => [i.key, i.title, i.body]);
  const alertEvents = events.filter((e) => e.alert).map((e) => [e.key, e.title, e.body]);
  return hashString(JSON.stringify([GLANCE_FORMAT, urgentCounts, alertItems, alertEvents]));
}

export function snapshotHash(counts, items, events, usage) {
  return hashString(JSON.stringify([GLANCE_FORMAT, counts, items, events, usage ?? null]));
}

function considerWindow(best, account, label, pctRaw, resetsRaw) {
  const pct = Number(pctRaw);
  if (!Number.isFinite(pct)) return best;
  const used = Math.max(0, Math.min(100, Math.round(pct)));
  if (best && used <= best.used) return best;
  const resetsAt = normalizeAt(resetsRaw);
  return {
    account: clip(account, 24),
    window: label,
    used,
    left: 100 - used,
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function accountUsageCandidate(account, data) {
  let best = null;
  best = considerWindow(best, account, "5h", data.h5?.pct, data.h5?.resets);
  best = considerWindow(best, account, "Weekly", data.d7?.pct, data.d7?.resets);
  if (Array.isArray(data.groups)) {
    for (const g of data.groups) {
      const name = g?.label ? `${account}/${g.label}` : account;
      best = considerWindow(best, name, "5h", g?.h5?.pct, g?.h5?.resets);
      best = considerWindow(best, name, "Weekly", g?.d7?.pct, g?.d7?.resets);
    }
  }
  const rl = data.rate_limits ?? data;
  if (rl && typeof rl === "object") {
    best = considerWindow(best, account, "5h", rl.five_hour?.used_percentage, rl.five_hour?.resets_at);
    best = considerWindow(best, account, "Weekly", rl.seven_day?.used_percentage, rl.seven_day?.resets_at);
  }
  const blocked = data.blocked ?? (rl && typeof rl === "object" ? rl.blocked : null);
  if (blocked && typeof blocked === "object") {
    const reason = clip(blocked.reason || "blocked", 80);
    return best
      ? { ...best, blocked: reason }
      : { account: clip(account, 24), window: null, used: null, left: null, blocked: reason };
  }
  return best;
}

// Supports both normalized fromClaude() quota objects (h5/d7/groups) and raw rate_limits payloads.
export function tightestUsage(quotas) {
  if (!quotas || typeof quotas !== "object") return null;
  let best = null;
  for (const [account, data] of Object.entries(quotas)) {
    if (!data || typeof data !== "object") continue;
    const cand = accountUsageCandidate(account, data);
    if (!cand) continue;
    const candBlocked = Boolean(cand.blocked), bestBlocked = Boolean(best?.blocked);
    if (!best || (candBlocked && !bestBlocked) || (candBlocked === bestBlocked && (cand.used ?? -1) > (best.used ?? -1))) {
      best = cand;
    }
  }
  return best;
}

function askDetail(ask) {
  const input = ask?.input ?? {};
  if (ask?.tool === "Bash" && typeof input.command === "string") return input.command;
  const target = input.file_path ?? input.path ?? input.url ?? input.description ?? "";
  return target ? `${ask.tool}: ${target}` : String(ask?.tool ?? "Permission request");
}

function entryKind(turn) {
  if (turn === "me") return "needs";
  if (turn === "ready") return "ready";
  if (turn === "flight") return "working";
  return null;
}

export function normalizeAt(value) {
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
  }
  if (!Number.isFinite(value) || value <= 0) return null;
  // Unix seconds are < 1e12; normalize to milliseconds.
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
}

// Builds a compact <= 15 KiB Glance snapshot with stable v/urgent hashes and window-visibility metadata.
export function buildGlanceSnapshot({
  now = Date.now(),
  windowVisible = false,
  lastVisibleAt = null,
  asks = [],
  codexApprovals = false,
  screenAsks = [],
  screenEvents = [],
  entries = [],
  runs = [],
  quotas = null,
  health = null,
  rebootDropped = [],
} = {}) {
  const items = [];
  const seenKeys = new Set();
  const coveredTerminals = new Set();
  const pushItem = (item) => {
    if (!item?.key || seenKeys.has(item.key)) return;
    seenKeys.add(item.key);
    items.push(item);
  };

  // 1. Live single-turn PermissionRequest hook asks. Remote Allow/Deny is offered only when the full detail is shown untruncated.
  for (const ask of asks ?? []) {
    if (typeof ask?.id !== "string" || !SAFE_ASK_ID.test(ask.id) || ask.id.includes("..")) continue;
    if (ask.tool === "AskUserQuestion" || ask.tool === "ExitPlanMode") continue;
    if (!isAskFresh(ask, now / 1000)) continue;
    const at = normalizeAt(ask.at);
    const expiresAt = normalizeAt(ask.expiresAt);
    if (typeof ask.terminal === "string" && ask.terminal) coveredTerminals.add(ask.terminal);
    const rawDetail = cleanText(askDetail(ask));
    const truncated = rawDetail.length > GLANCE_ASK_BODY_MAX;
    const body = truncated ? clip(rawDetail, GLANCE_ASK_BODY_MAX) : rawDetail;
    pushItem({
      key: `ask:${ask.id}`,
      kind: "needs",
      type: "ask",
      title: clip(`${ask.tool ?? "Permission"} · ${ask.terminal ?? "agent"}`, 40),
      body,
      ...(at ? { at } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      alert: true,
      ...(!truncated ? {
        answer: {
          askId: ask.id,
          choices: [
            { id: "allow", label: "Allow once" },
            { id: "deny", label: "Deny" },
          ],
        },
      } : {}),
    });
  }

  // 1b. Live Codex screen approvals (hash-bound, single-turn allow/deny only, never written to ask-hook/req/).
  for (const raw of codexApprovals === true ? screenAsks ?? [] : []) {
    const sa = raw?.prompt ? codexScreenAsk(raw.terminal, raw.prompt, { repo: raw.repo, at: raw.at }) : raw;
    if (!sa || typeof sa.terminal !== "string" || typeof sa.hash !== "string") continue;
    const askId = screenAskId(sa.terminal, sa.hash);
    if (!askId || (sa.id !== undefined && sa.id !== askId)) continue;
    if (coveredTerminals.has(sa.terminal)) continue;
    const rawDetail = cleanText(sa.command ?? "");
    if (!rawDetail) continue;
    coveredTerminals.add(sa.terminal);
    const at = normalizeAt(sa.at);
    const truncated = rawDetail.length > GLANCE_ASK_BODY_MAX;
    const body = truncated ? clip(rawDetail, GLANCE_ASK_BODY_MAX) : rawDetail;
    // One line only: the body joins screen lines with spaces, so a wrapped or multi-line command would read as another.
    const answerable = !truncated && !String(sa.command).includes("\n");
    pushItem({
      key: `screen-ask:${askId}`,
      kind: "needs",
      type: "screen-ask",
      title: clip(`Codex · ${sa.terminal}`, 40),
      body,
      ...(at ? { at } : {}),
      alert: true,
      ...(answerable ? {
        answer: {
          type: "screen-answer",
          askId,
          terminal: sa.terminal,
          hash: sa.hash,
          choices: [
            { id: "allow", label: "Allow once" },
            { id: "deny", label: "Deny" },
          ],
        },
      } : {}),
    });
  }

  // 2. Reviews entries (PRs, local changes, secret asks, landings, systemic CI summaries).
  for (const entry of entries ?? []) {
    const kind = entryKind(entry?.turn);
    if (!kind || typeof entry?.id !== "string" || !entry.id) continue;
    if (entry.id === "reboot-dropped") continue;
    if (entry.id.startsWith("in-") && coveredTerminals.has(entry.id.slice(3))) continue;
    const id = entry.id;
    const isSecret = id.startsWith("secret-");
    const isPr = id.startsWith("pr-");
    const type = isSecret ? "secret" : isPr ? "pr" : id.startsWith("in-") ? "local" : "entry";
    const title = clip(entry.title || entry.repo?.split("/").pop() || entry.text || id, 40);
    const body = clip(entry.reason || entry.text || title, 100);
    const at = normalizeAt(entry.at ?? entry.snooze?.updatedAt);
    const rawSnoozeId = entry.snooze?.id;
    const snoozeId = typeof rawSnoozeId === "string" && SAFE_SNOOZE_ID.test(rawSnoozeId) && !rawSnoozeId.includes("..")
      ? rawSnoozeId : null;
    pushItem({
      key: `${type}:${id}`,
      kind,
      type,
      title,
      body,
      ...(at ? { at } : {}),
      alert: kind === "needs" || kind === "ready",
      ...(snoozeId ? { snoozeId } : {}),
    });
  }

  // 3. Workflow runs (needs/stuck, working, done today).
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const startMs = dayStart.getTime();
  for (const run of runs ?? []) {
    if (typeof run?.id !== "string" || !run.id || run.archived) continue;
    const turn = run.turn ?? null;
    const updatedMs = normalizeAt(run.updatedAt ?? run.at);
    const isDone = (turn === "done" && (run.state === "accepted" || run.state === "done")) || run.state === "done";
    const kind = turn === "me" || turn === "stuck" ? "needs"
      : turn === "ready" ? "ready"
        : turn === "flight" ? "working"
          : isDone && updatedMs && updatedMs >= startMs ? "done" : null;
    if (!kind) continue;
    const detail = run.stoppedWhy || run.statusLine || run.summary || run.state || kind;
    pushItem({
      key: `run:${run.id}`,
      kind,
      type: "run",
      title: clip(run.title || run.id, 40),
      body: clip(detail, 100),
      ...(updatedMs ? { at: updatedMs } : {}),
      alert: kind === "needs" || kind === "ready",
    });
  }

  items.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind]
    || (a.kind === "done" ? (b.at ?? 0) - (a.at ?? 0) : (a.at ?? 0) - (b.at ?? 0))
    || a.key.localeCompare(b.key));

  const counts = { needs: 0, ready: 0, working: 0, done: 0 };
  for (const item of items) counts[item.kind]++;
  const groups = KIND_ORDER.map((kind) => ({ kind, label: KIND_LABEL[kind], count: counts[kind] }));

  // Machine & reboot events (worth alerting, not a task/PR).
  const events = [];
  const badge = health ? alertBadge(health) : null;
  if (badge) {
    events.push({
      key: `machine:pressure:${badge.level}`,
      kind: "machine",
      title: clip(`Machine ${badge.label}`, 40),
      body: clip(badge.detail || badge.label, 100),
      alert: badge.level === "over",
    });
  }
  if (Array.isArray(rebootDropped) && rebootDropped.length > 0) {
    const n = rebootDropped.length;
    const where = rebootDropped.map((d) => d.kind || d.address).filter(Boolean).slice(0, 3).join(", ");
    events.push({
      key: `machine:reboot:${n}`,
      kind: "machine",
      title: clip(`${n} ${n === 1 ? "agent" : "agents"} stopped by reboot`, 40),
      body: clip(where || "Resume from Reviews", 100),
      alert: true,
    });
  }
  const seenEventKeys = new Set(events.map((e) => e.key));
  const sortedScreenEvents = [...(codexApprovals === true ? screenEvents ?? [] : [])].sort((a, b) => (normalizeAt(b?.at) ?? 0) - (normalizeAt(a?.at) ?? 0));
  for (const ev of sortedScreenEvents) {
    const key = cleanText(ev?.key ?? "");
    if (!key || seenEventKeys.has(key)) continue;
    seenEventKeys.add(key);
    const at = normalizeAt(ev.at);
    events.push({
      key: clip(key, 140),
      kind: "screen-answer",
      title: clip(ev.title || "Ignored stale remote answer", 40),
      body: clip(ev.body || "Prompt changed before answer was applied", 100),
      ...(at ? { at } : {}),
      alert: ev.alert !== false,
    });
  }

  const keptItems = items.slice(0, GLANCE_MAX_ITEMS);
  const keptEvents = events.slice(0, GLANCE_MAX_EVENTS);
  const usage = tightestUsage(quotas);
  const suppressAlerts = isWindowActive({ windowVisible, lastVisibleAt }, now);

  const assemble = (list, evs) => ({
    format: GLANCE_FORMAT,
    v: snapshotHash(counts, list, evs, usage),
    urgent: urgentHash(counts, list, evs),
    at: Math.round(now),
    windowVisible: Boolean(windowVisible),
    ...(Number.isFinite(lastVisibleAt) ? { lastVisibleAt: Math.round(lastVisibleAt) } : {}),
    suppressAlerts,
    // Tells the server, and clients, that a screen-answer may be accepted at all.
    ...(codexApprovals === true ? { codexApprovals: true } : {}),
    counts,
    order: KIND_ORDER,
    groups,
    items: list,
    events: evs,
    usage,
  });

  let doc = assemble(keptItems, keptEvents);
  if (utf8Bytes(JSON.stringify(doc)) <= GLANCE_PACK_BUDGET) return doc;

  // Enforce the 15 KiB cap (leaving headroom for alert suppression flips and trailing newline) by shedding lowest-priority rows first.
  const trimmed = [...keptItems];
  const shedOrder = ["done", "working", "ready", "needs"];
  for (const kind of shedOrder) {
    while (utf8Bytes(JSON.stringify(doc)) > GLANCE_PACK_BUDGET) {
      let idx = -1;
      for (let i = trimmed.length - 1; i >= 0; i--) {
        if (trimmed[i].kind === kind) { idx = i; break; }
      }
      if (idx < 0) break;
      trimmed.splice(idx, 1);
      doc = assemble(trimmed, keptEvents);
    }
  }
  const trimmedEvents = [...keptEvents];
  while (utf8Bytes(JSON.stringify(doc)) > GLANCE_PACK_BUDGET && trimmedEvents.length > 0) {
    trimmedEvents.pop();
    doc = assemble(trimmed, trimmedEvents);
  }
  return doc;
}

const ASK_TYPES = new Set(["ask", "screen-ask"]);

// A snapshot Reviews stopped rewriting, or one dated in the future, can't vouch for its asks.
export function isSnapshotStale(doc, now = Date.now()) {
  return !Number.isFinite(doc?.at) || now - doc.at > GLANCE_ASK_STALE_MS || doc.at > now + 60_000;
}

// The same snapshot without Claude or Codex asks, so a stale one never shows a waiting command.
// asksHidden tells a client the asks may still be waiting, so it keeps their alerts instead of clearing them.
export function withoutAsks(doc) {
  const items = Array.isArray(doc?.items) ? doc.items : [];
  const kept = items.filter((i) => !ASK_TYPES.has(i?.type));
  if (kept.length === items.length) return doc;
  const counts = { ...doc.counts };
  for (const i of items) if (ASK_TYPES.has(i?.type) && counts[i.kind] > 0) counts[i.kind]--;
  const groups = Array.isArray(doc.groups) ? doc.groups.map((g) => ({ ...g, count: counts[g.kind] ?? g.count })) : doc.groups;
  const events = doc.events ?? [];
  return { ...doc, asksHidden: true, counts, groups, items: kept, v: snapshotHash(counts, kept, events, doc.usage), urgent: urgentHash(counts, kept, events) };
}

// Marks alerts that arrived while the desktop window was visible with alert: false so companions list them without buzzing.
export function applyAlertSuppression(doc, suppressedKeys) {
  if (!doc || !suppressedKeys?.size) return doc;
  const muted = (entry) => Boolean(entry?.alert && suppressedKeys.has(entry.key));
  const items = doc.items ?? [];
  const events = doc.events ?? [];
  if (!items.some(muted) && !events.some(muted)) return doc;
  const nextItems = items.map((i) => (muted(i) ? { ...i, alert: false } : i));
  const nextEvents = events.map((e) => (muted(e) ? { ...e, alert: false } : e));
  return {
    ...doc,
    items: nextItems,
    events: nextEvents,
    urgent: urgentHash(doc.counts, nextItems, nextEvents),
  };
}

// Returns "urgent" (push now), "update" (calm push now), "defer" (schedule for calm window), or null (skip).
export function shouldPushEvent(prev, next, { lastSentAt = 0, now = Date.now(), calmMs = GLANCE_CALM_MS } = {}) {
  if (!next) return null;
  if (!prev) return "urgent";
  if (prev.v === next.v && prev.urgent === next.urgent) return null;
  if (prev.urgent !== next.urgent) return "urgent";
  return now - lastSentAt >= calmMs ? "update" : "defer";
}

// Strict allowlist for POST /api/action: single-turn hook/screen permission answers and bounded snoozes only.
export function validateGlanceAction(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Action body must be a JSON object" };
  }
  if (body.type === "answer") {
    for (const key of Object.keys(body)) {
      if (!ANSWER_KEYS.has(key)) return { ok: false, error: `Unexpected field: ${key}` };
    }
    const askId = typeof body.askId === "string" ? body.askId.trim() : "";
    if (!askId || !SAFE_ASK_ID.test(askId) || askId.includes("..")) {
      return { ok: false, error: "Invalid askId" };
    }
    if (body.choice !== "allow" && body.choice !== "deny") {
      return { ok: false, error: "choice must be \"allow\" or \"deny\"" };
    }
    if (body.note !== undefined && typeof body.note !== "string") {
      return { ok: false, error: "note must be a string" };
    }
    if (body.choice === "allow" && body.note && body.note.trim()) {
      return { ok: false, error: "note is only supported when denying" };
    }
    const note = typeof body.note === "string" ? cleanText(body.note).slice(0, 500) : "";
    return { ok: true, action: { type: "answer", askId, choice: body.choice, ...(note ? { note } : {}) } };
  }
  if (body.type === "screen-answer") {
    for (const key of Object.keys(body)) {
      if (!SCREEN_ANSWER_KEYS.has(key)) return { ok: false, error: `Unexpected field: ${key}` };
    }
    const askId = typeof body.askId === "string" ? body.askId.trim() : "";
    if (!parseScreenAskId(askId)) {
      return { ok: false, error: "Invalid askId" };
    }
    if (body.choice !== "allow" && body.choice !== "deny") {
      return { ok: false, error: "choice must be \"allow\" or \"deny\"" };
    }
    return { ok: true, action: { type: "screen-answer", askId, choice: body.choice } };
  }
  if (body.type === "snooze") {
    for (const key of Object.keys(body)) {
      if (!SNOOZE_KEYS.has(key)) return { ok: false, error: `Unexpected field: ${key}` };
    }
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id || !SAFE_SNOOZE_ID.test(id) || id.includes("..")) {
      return { ok: false, error: "Invalid snooze id" };
    }
    let minutes = 30;
    if (body.minutes !== undefined) {
      if (typeof body.minutes !== "number" || !Number.isInteger(body.minutes) || body.minutes < 1 || body.minutes > 1440) {
        return { ok: false, error: "minutes must be an integer between 1 and 1440" };
      }
      minutes = body.minutes;
    }
    if (body.label !== undefined && typeof body.label !== "string") {
      return { ok: false, error: "label must be a string" };
    }
    const label = typeof body.label === "string" ? clip(body.label, 120) : "";
    return { ok: true, action: { type: "snooze", id, minutes, label } };
  }
  return { ok: false, error: "Unsupported action type" };
}

export function isLoopbackAddress(addr) {
  const s = String(addr ?? "").trim();
  return s === "127.0.0.1" || s === "::1" || s === "::ffff:127.0.0.1";
}
