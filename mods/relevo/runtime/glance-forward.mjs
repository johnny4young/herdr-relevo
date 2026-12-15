#!/usr/bin/env node
// Opt-in Glance webhook alert forwarder: subscribes to the local Glance SSE stream and forwards alert transitions.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { setTimeout, clearTimeout } from "node:timers";
import { URL, fileURLToPath } from "node:url";
import {
  GLANCE_DEFAULT_PORT,
  GLANCE_FORWARD_CONFIG_FILE,
  GLANCE_FORWARD_DEFAULT_MAX_PER_MIN,
  GLANCE_FORWARD_MAX_PER_MIN_LIMIT,
  GLANCE_FORWARD_PID_FILE,
  GLANCE_FORWARD_STATE_FILE,
  GLANCE_TOKEN_FILE,
} from "../lib/glance.js";
import { commandOf, readPidRecord, wroteRecord } from "./glance-server.mjs";
import { sameProcessOwner } from "./process.mjs";
import { acquireOwned, alive, atomicText, ensurePrivateDir, readRegularJson, releaseOwned } from "./store.mjs";

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const CTRL_RE = /[\x00-\x1f\x7f]/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const HEADER_VALUE_RE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;
const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade",
  "expect",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
]);
const MAX_URL_LENGTH = 2048;
const MAX_HEADERS = 32;
const MAX_HEADER_NAME_LENGTH = 128;
const MAX_HEADER_VALUE_LENGTH = 4096;
const MAX_CONFIG_BYTES = 32768;
const MAX_STATE_BYTES = 65536;
const KEY_SECRET_RE = /^[0-9a-f]{64}$/;
// Used when no saved secret is given; a running forwarder keeps its own in forward-state.json.
const PROCESS_KEY_SECRET = crypto.randomBytes(32).toString("hex");
const SCREEN_KEY_RE = /^(screen-(?:ask|answer:[a-z]+):)(.+)$/;
const HIDDEN_ASK_KEY = /^(ask|screen-ask):/;
const MAX_SSE_BUFFER_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_RETRY_BASE_MS = 5_000;
const DEFAULT_RETRY_MAX_MS = 60_000;
const START_WAIT_MS = 10_000;
const LOST_START_WAIT_MS = 2_000;
const STOP_WAIT_MS = DEFAULT_TIMEOUT_MS + 2_000;
const BROKEN_LOCK_MS = 15_000;
// Relevo rewrites the snapshot on every change, so an older one most likely means Herdr is closed.
const SNAPSHOT_MAX_AGE_MS = 3_600_000;
// A wall clock can be set back, which would stretch the cap's window.
const steadyClock = () => performance.now();
// These kinds always alert, so `alert: false` on one means the desktop already showed it.
const ALERTING_KINDS = new Set(["needs", "ready", "machine"]);
const LOCK_HELD = "Another Glance forwarder is already running";
const LOCK_ERRORS = { guard: LOCK_HELD, unsafe: "Unsafe Glance forwarder lock", incomplete: LOCK_HELD, held: LOCK_HELD };
// Only what Node needs to run and trust a private CA: `ps eww` shows a daemon's environment.
const DAEMON_ENV = ["PATH", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA"];

export function validateWebhookUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl || rawUrl.length > MAX_URL_LENGTH) {
    throw Error("Webhook URL must be a non-empty string");
  }
  if (CTRL_RE.test(rawUrl) || /\s/.test(rawUrl)) {
    throw Error("Webhook URL must not contain whitespace or control characters");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw Error("Invalid webhook URL");
  }
  const schemeSep = rawUrl.indexOf("://");
  const rawAuthority = schemeSep >= 0 ? rawUrl.slice(schemeSep + 3).split(/[/?#]/, 1)[0] : "";
  if (parsed.username || parsed.password || rawAuthority.includes("@")) {
    throw Error("Webhook URL must not embed credentials");
  }
  if (parsed.protocol === "https:") {
    if (!parsed.hostname) throw Error("Webhook URL requires a hostname");
    return parsed.href;
  }
  if (parsed.protocol === "http:") {
    // Reject http://localhost and alternate numeric forms (e.g. 127.1); allow only explicit 127.0.0.1.
    if (parsed.hostname !== "127.0.0.1" || !/^127\.0\.0\.1(?::\d+)?$/.test(rawAuthority)) {
      throw Error("Plain HTTP webhook URLs are allowed only for http://127.0.0.1");
    }
    return parsed.href;
  }
  throw Error("Webhook URL must use https:// (or http://127.0.0.1 for local testing)");
}

export function parseWebhookHeaders(list = []) {
  if (!Array.isArray(list)) throw Error("Webhook headers must be an array");
  if (list.length > MAX_HEADERS) throw Error(`Too many webhook headers (max ${MAX_HEADERS})`);
  const out = {};
  const seenLower = new Map();
  for (const item of list) {
    if (typeof item !== "string") throw Error("Each webhook header must be a string");
    if (CTRL_RE.test(item)) throw Error("Webhook header must not contain control characters");
    const idx = item.indexOf(":");
    if (idx <= 0) throw Error('Invalid webhook header format (expected "Name: value")');
    const name = item.slice(0, idx);
    if (name.length > MAX_HEADER_NAME_LENGTH || !HEADER_NAME_RE.test(name)) {
      throw Error(`Invalid webhook header name: ${name}`);
    }
    const lower = name.toLowerCase();
    if (FORBIDDEN_HEADERS.has(lower)) {
      throw Error(`Forbidden webhook header: ${name}`);
    }
    const value = item.slice(idx + 1).trim();
    if (!value || value.length > MAX_HEADER_VALUE_LENGTH || !HEADER_VALUE_RE.test(value)) {
      throw Error(`Invalid webhook header value for ${name}`);
    }
    const prevKey = seenLower.get(lower);
    if (prevKey && prevKey !== name) delete out[prevKey];
    seenLower.set(lower, name);
    out[name] = value;
  }
  return out;
}

function validateHeadersObject(obj) {
  if (obj === undefined || obj === null) return {};
  if (typeof obj !== "object" || Array.isArray(obj)) {
    throw Error("Webhook headers config must be an object");
  }
  const entries = Object.entries(obj);
  const list = [];
  for (const [k, v] of entries) {
    if (typeof k !== "string" || k.includes(":") || CTRL_RE.test(k)) {
      throw Error(`Invalid webhook header name: ${String(k)}`);
    }
    if (typeof v !== "string" || CTRL_RE.test(v)) {
      throw Error(`Invalid webhook header value for ${k}`);
    }
    list.push(`${k}: ${v}`);
  }
  return parseWebhookHeaders(list);
}

export function clampMaxPerMinute(value) {
  if (value === undefined || value === null || value === "") return GLANCE_FORWARD_DEFAULT_MAX_PER_MIN;
  const n = Number(value);
  if (!Number.isFinite(n)) throw Error(`Invalid --max-per-minute value: ${value}`);
  return Math.max(1, Math.min(GLANCE_FORWARD_MAX_PER_MIN_LIMIT, Math.trunc(n)));
}

function validatePort(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw Error(`Invalid port: ${port} (expected 1024..65535)`);
  }
  return port;
}

export function validateGlanceStreamUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl || CTRL_RE.test(rawUrl) || /\s/.test(rawUrl)) {
    throw Error("Invalid glanceUrl");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw Error("Invalid glanceUrl");
  }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || parsed.username || parsed.password) {
    throw Error("glanceUrl must target http://127.0.0.1");
  }
  const port = validatePort(Number(parsed.port));
  if (parsed.pathname !== "/api/glance" || parsed.search !== "?stream=1") {
    throw Error("glanceUrl must target /api/glance?stream=1");
  }
  return `http://127.0.0.1:${port}/api/glance?stream=1`;
}

export function forwardConfigPath(homeDir = os.homedir()) {
  return path.join(path.resolve(homeDir), GLANCE_FORWARD_CONFIG_FILE);
}

export function forwardPidPath(homeDir = os.homedir()) {
  return path.join(path.resolve(homeDir), GLANCE_FORWARD_PID_FILE);
}

function forwardStatePath(homeDir) {
  return path.join(path.resolve(homeDir), GLANCE_FORWARD_STATE_FILE);
}

function redactUrlForStatus(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.protocol}//${u.host}`;
  } catch {
    return "(invalid)";
  }
}

export function saveForwardConfig({
  homeDir = os.homedir(),
  url,
  headers = [],
  maxPerMinute = GLANCE_FORWARD_DEFAULT_MAX_PER_MIN,
  port = GLANCE_DEFAULT_PORT,
} = {}) {
  const base = path.resolve(homeDir);
  const validUrl = validateWebhookUrl(url);
  const validHeaders = Array.isArray(headers) ? parseWebhookHeaders(headers) : validateHeadersObject(headers);
  const validMax = clampMaxPerMinute(maxPerMinute);
  const validPort = validatePort(port);
  const glanceUrl = `http://127.0.0.1:${validPort}/api/glance?stream=1`;
  const config = {
    url: validUrl,
    headers: validHeaders,
    maxPerMinute: validMax,
    glanceUrl,
  };
  const configFile = forwardConfigPath(base);
  const dir = ensurePrivateDir(path.dirname(configFile), base);
  fs.chmodSync(dir, 0o700);
  atomicText(configFile, `${JSON.stringify(config, null, 2)}\n`, { boundary: base });
  return { config, configFile };
}

export function readForwardConfig(homeDir = os.homedir()) {
  const base = path.resolve(homeDir);
  const configFile = forwardConfigPath(base);
  const res = readRegularJson(configFile, { maxBytes: MAX_CONFIG_BYTES });
  if (res.status === "missing") return null;
  if (res.status !== "ok" || !res.data || typeof res.data !== "object" || Array.isArray(res.data)) {
    throw Error(`Invalid forwarder config: ${configFile}`);
  }
  return {
    url: validateWebhookUrl(res.data.url),
    headers: validateHeadersObject(res.data.headers),
    maxPerMinute: clampMaxPerMinute(res.data.maxPerMinute),
    glanceUrl: validateGlanceStreamUrl(res.data.glanceUrl),
  };
}

// An unreadable state counts as empty: repeating an alert is better than losing one.
function readForwardState(homeDir) {
  let data = null;
  try { data = readRegularJson(forwardStatePath(homeDir), { maxBytes: MAX_STATE_BYTES }).data; } catch { /* start over */ }
  const handled = data?.handled;
  const failure = data?.lastFailure;
  return {
    handled: handled && typeof handled === "object" && !Array.isArray(handled) ? handled : {},
    waiting: Number.isSafeInteger(data?.waiting) ? data.waiting : 0,
    refused: Number.isSafeInteger(data?.refused) ? data.refused : 0,
    lastFailure: Number.isFinite(failure?.at) && typeof failure.reason === "string" ? failure : null,
    keySecret: typeof data?.keySecret === "string" && KEY_SECRET_RE.test(data.keySecret) ? data.keySecret : null,
  };
}

function readGlanceToken(homeDir) {
  const tokenFile = path.join(path.resolve(homeDir), GLANCE_TOKEN_FILE);
  let fd;
  try {
    fd = fs.openSync(tokenFile, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 1024) return null;
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const trimmed = buf.subarray(0, offset).toString("utf8").trim();
    return /^[A-Za-z0-9_-]{32,256}$/.test(trimmed) ? trimmed : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// Only these types carry Glance's own text: GitHub's for a PR, figures and agent names for the machine, and a
// tool with its terminal for an ask's title. Any other text can come from a screen, a command, a path or a prompt.
const SHARED_TEXT = { pr: ["title", "body"], machine: ["title", "body"], ask: ["title"] };
const TYPE_LABEL = { local: "Agent", run: "Run", secret: "Secret request" };

function genericTitle(type, kind, key) {
  const terminal = type === "local" ? key.replace(/^local:in-/, " ") : "";
  return `${TYPE_LABEL[type] ?? "Relevo"}${terminal} ${kind === "ready" ? "is ready" : "needs you"}`;
}

// A Codex ask's id hashes its command, which a relay could guess and check, so it gets a keyed hash instead.
function sharedKey(key, keySecret) {
  const m = SCREEN_KEY_RE.exec(key);
  return m ? `${m[1]}${crypto.createHmac("sha256", keySecret).update(m[2]).digest("hex").slice(0, 24)}` : key;
}

// Strict minimal payload: a type not listed in SHARED_TEXT, such as a new one, sends a generic title and no body.
export function buildWebhookPayload(entry, fallbackAt = Date.now(), { keySecret = PROCESS_KEY_SECRET } = {}) {
  const key = sharedKey(String(entry?.key ?? "").trim(), keySecret);
  const type = entry?.type ?? (entry?.kind === "machine" ? "machine" : "");
  const shared = Object.hasOwn(SHARED_TEXT, type) ? SHARED_TEXT[type] : [];
  const title = shared.includes("title") ? String(entry.title ?? key).trim() : genericTitle(type, entry?.kind, key);
  const rawAt = entry?.at;
  const at = Number.isFinite(rawAt) && rawAt > 0 ? Math.round(rawAt) : Math.round(fallbackAt);
  return shared.includes("body") ? { title, body: String(entry.body ?? "").trim(), key, at } : { title, key, at };
}

export function createRateLimiter({
  maxPerMinute = GLANCE_FORWARD_DEFAULT_MAX_PER_MIN,
  windowMs = 60_000,
  clock = steadyClock,
} = {}) {
  const limit = clampMaxPerMinute(maxPerMinute);
  const timestamps = [];
  const prune = (now) => {
    const cutoff = now - windowMs;
    while (timestamps.length > 0 && timestamps[0] <= cutoff) timestamps.shift();
  };
  return {
    get limit() { return limit; },
    tryAcquire(now = clock()) {
      prune(now);
      if (timestamps.length >= limit) return false;
      timestamps.push(now);
      return true;
    },
    remaining(now = clock()) {
      prune(now);
      return Math.max(0, limit - timestamps.length);
    },
    msUntilFree(now = clock()) {
      prune(now);
      return timestamps.length < limit ? 0 : Math.min(windowMs, timestamps[0] + windowMs - now);
    },
  };
}

// `handled` maps each key an earlier forwarder delivered, or saw shown on the desktop, to the alert's `at`.
export function createAlertTracker({ handled = {}, keySecret = PROCESS_KEY_SECRET } = {}) {
  let active = new Map();
  let saved = new Map(Object.entries(handled));
  let snapshotAt = null;
  let interrupted = false;
  // A key that moved, or has no date, may have cleared and come back while nothing was watching: send it again.
  const alreadyHandled = (key, at) => at !== null && Number.isFinite(saved.get(key)) && at <= saved.get(key);
  const expired = (expiresAt, now) => Number.isFinite(expiresAt) && expiresAt <= now;
  const stale = (at, now) => Number.isFinite(at) && now - at > SNAPSHOT_MAX_AGE_MS;
  const waiting = (now = Date.now()) => [...active.values()].filter((alert) => !alert.handled && !alert.refused && !expired(alert.expiresAt, now));
  return {
    processSnapshot(doc, now = Date.now()) {
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) return [];
      if (!Array.isArray(doc.items) && !Array.isArray(doc.events)) return [];
      if (stale(doc.at, now)) return [];
      const entries = [...(Array.isArray(doc.items) ? doc.items : []), ...(Array.isArray(doc.events) ? doc.events : [])];
      const runs = new Set(entries.filter((entry) => ALERTING_KINDS.has(entry?.kind)).map((entry) => entry.key));
      // Glance lists a run that needs you again as its result: one alert is enough.
      const repeatsRun = (key) => key.startsWith("entry:result-") && runs.has(key.replace("entry:result-", "run:"));
      const nextActive = new Map();
      const triggered = [];
      const fallbackAt = Number.isFinite(doc.at) && doc.at > 0 ? doc.at : now;
      for (const entry of entries) {
        const muted = entry?.alert === false && ALERTING_KINDS.has(entry.kind);
        if (entry?.alert !== true && !muted) continue;
        const key = typeof entry.key === "string" ? entry.key.trim() : "";
        if (!key || nextActive.has(key) || repeatsRun(key) || expired(entry.expiresAt, now)) continue;
        const at = Number.isFinite(entry.at) ? entry.at : null;
        // The same doubt after the stream dropped, except for an alert with no date: that would repeat on every drop.
        const known = active.get(key);
        const same = known && !(interrupted && at !== null && known.at !== null && at > known.at);
        const alert = same ? known : { handled: alreadyHandled(key, at), refused: false, attempts: 0, held: false, seenAt: fallbackAt };
        // Glance forgets what the desktop showed when it restarts, so remember it here.
        if (muted) alert.handled = true;
        alert.at = at;
        alert.expiresAt = entry.expiresAt;
        alert.payload = buildWebhookPayload(entry, alert.seenAt, { keySecret });
        nextActive.set(key, alert);
        if (!alert.handled && !same) triggered.push(alert.payload);
      }
      // A stale snapshot only hides its asks: keep them active so the same ask is not sent again once Reviews is back.
      if (doc.asksHidden === true) {
        for (const [key, alert] of active) if (!nextActive.has(key) && HIDDEN_ASK_KEY.test(key)) nextActive.set(key, alert);
      }
      active = nextActive;
      saved = new Map();
      snapshotAt = doc.at;
      interrupted = false;
      return triggered;
    },
    // Until the next snapshot nobody knows whether these alerts are still active.
    interrupt() { interrupted = true; },
    waiting,
    // Fewest attempts first, so an alert that keeps failing never blocks the others.
    next(now = Date.now(), { freshOnly = false } = {}) {
      if (interrupted || stale(snapshotAt, now)) return null;
      const alert = waiting(now).sort((a, b) => a.attempts - b.attempts)[0];
      return alert && !(freshOnly && alert.attempts > 0) ? alert : null;
    },
    refusedCount: () => [...active.values()].filter((alert) => alert.refused && !alert.handled).length,
    handledKeys: () => ({ ...Object.fromEntries(saved), ...Object.fromEntries([...active].filter(([, alert]) => alert.handled).map(([key, alert]) => [key, alert.at])) }),
    get activeCount() { return active.size; },
  };
}

export async function sendWebhookAlert({
  url,
  headers = {},
  payload,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchFn = globalThis.fetch,
} = {}) {
  const validUrl = validateWebhookUrl(url);
  const reqHeaders = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === "content-type") continue;
    reqHeaders[k] = v;
  }
  reqHeaders["Content-Type"] = "application/json; charset=utf-8";
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchFn(validUrl, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify(payload),
      redirect: "error",
      signal: controller.signal,
    });
    try { await res.body?.cancel?.(); } catch { /* ignore */ }
    return { ok: Boolean(res.ok), status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

// Never the error message: it can carry the webhook host or path.
function failureReason(err) {
  if (err?.name === "AbortError") return "timed out";
  if (/redirect/i.test(err?.cause?.message ?? "")) return "redirect refused";
  const code = err?.cause?.code;
  return /^[A-Z0-9_]+$/.test(code ?? "") ? code : "network error";
}

// Null once this home's Glance server is known to hold the port, else why not. The token also opens /api/action, so it
// never goes to another process that took the port.
function streamProblem(homeDir, port, readServer) {
  let rec;
  try { rec = readServer(homeDir); } catch (err) { return `Glance's record can't be read (${err?.code ?? "unsafe file"})`; }
  if (!rec) return "Glance is not running";
  if (!rec.started) return "Glance's record has no start time yet; if this stays, restart Glance";
  const wrote = wroteRecord(rec);
  if (wrote === null) return `cannot tell whether pid ${rec.pid} is the Glance server because \`ps\` failed`;
  if (!wrote) return `Glance is not running (its recorded pid ${rec.pid} is gone or is another process)`;
  return rec.port === port ? null : `Glance runs on port ${rec.port}, not ${port}`;
}

export function createGlanceForwarder({
  homeDir = os.homedir(),
  config = null,
  token = null,
  port = null,
  fetchFn = globalThis.fetch,
  readServer = readPidRecord,
  clock = Date.now,
  steady = steadyClock,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  reconnectBaseMs = DEFAULT_RECONNECT_BASE_MS,
  reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  retryMaxMs = DEFAULT_RETRY_MAX_MS,
  onSend = null,
  onHold = null,
  onError = null,
  onConnect = null,
} = {}) {
  const base = path.resolve(homeDir);
  const rawCfg = config ?? readForwardConfig(base);
  if (!rawCfg) throw Error(`No forwarder config found at ${forwardConfigPath(base)}`);
  const cfg = {
    url: validateWebhookUrl(rawCfg.url),
    headers: Array.isArray(rawCfg.headers) ? parseWebhookHeaders(rawCfg.headers) : validateHeadersObject(rawCfg.headers),
    maxPerMinute: clampMaxPerMinute(rawCfg.maxPerMinute),
    glanceUrl: port ? validateGlanceStreamUrl(`http://127.0.0.1:${validatePort(port)}/api/glance?stream=1`) : validateGlanceStreamUrl(rawCfg.glanceUrl),
  };
  const streamUrl = new URL(cfg.glanceUrl);
  const streamPort = Number(streamUrl.port);
  const previous = readForwardState(base);
  const keySecret = previous.keySecret ?? crypto.randomBytes(32).toString("hex");
  const tracker = createAlertTracker({ handled: previous.handled, keySecret });
  const limiter = createRateLimiter({ maxPerMinute: cfg.maxPerMinute, clock: steady });

  let closed = false;
  let activeReq = null;
  let activeRes = null;
  let reconnectTimer = null;
  let reconnectDelay = Math.max(10, reconnectBaseMs);
  let sending = null;
  let holdTimer = null;
  let retryTimer = null;
  let retryDelay = retryBaseMs;
  let lastFailure = previous.lastFailure;
  let savedState = null;
  let sentCount = 0;
  let heldCount = 0;

  const scheduleReconnect = () => {
    if (closed || reconnectTimer) return;
    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectMaxMs, Math.max(delay * 2, reconnectBaseMs));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closed) connect();
    }, delay);
  };

  const saveState = () => {
    const text = `${JSON.stringify({ handled: tracker.handledKeys(), waiting: tracker.waiting(clock()).length, refused: tracker.refusedCount(), lastFailure, keySecret })}\n`;
    if (text === savedState) return;
    try {
      atomicText(forwardStatePath(base), text, { boundary: base });
      savedState = text;
    } catch (err) {
      onError?.(err, null);
    }
  };

  const deliver = async (alert) => {
    const { payload } = alert;
    let failure = null;
    let refused = false;
    try {
      const res = await sendWebhookAlert({ url: cfg.url, headers: cfg.headers, payload, timeoutMs, fetchFn });
      if (!res.ok) failure = `HTTP ${res.status}`;
      // Asking again cannot change these answers; 408 and 429 only mean "later".
      refused = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
    } catch (err) {
      failure = failureReason(err);
    }
    sending = null;
    if (failure) {
      alert.attempts++;
      lastFailure = { at: clock(), reason: failure };
      alert.refused = refused;
      onError?.(Error(`Webhook delivery failed (${failure}), ${refused ? "giving up" : "will retry"}: ${payload.key}`), payload);
      if (!refused && !retryTimer && !closed) {
        retryTimer = setTimeout(() => { retryTimer = null; pump(); }, retryDelay);
        retryDelay = Math.min(retryMaxMs, retryDelay * 2);
      }
    } else {
      alert.handled = true;
      sentCount++;
      const stillFailing = tracker.waiting(clock()).some((a) => a.attempts > 0);
      if (alert.attempts > 0 || !stillFailing) retryDelay = retryBaseMs;
      if (!stillFailing && !tracker.refusedCount()) lastFailure = null;
      onSend?.(payload);
    }
    saveState();
    pump();
  };

  // One request at a time, and only alerts not tried yet while backing off, so a failing endpoint is never flooded.
  const pump = () => {
    if (closed || sending) return;
    const alert = tracker.next(clock(), { freshOnly: Boolean(retryTimer) });
    if (!alert) return;
    if (!limiter.tryAcquire()) {
      for (const held of tracker.waiting(clock()).filter((a) => !a.held)) {
        held.held = true;
        heldCount++;
        onHold?.(held.payload, "rate-limited");
      }
      holdTimer ??= setTimeout(() => { holdTimer = null; pump(); }, Math.max(50, limiter.msUntilFree()));
      return;
    }
    sending = deliver(alert);
  };

  const handleSnapshot = (doc) => {
    const triggered = tracker.processSnapshot(doc, clock());
    saveState();
    pump();
    return triggered.length;
  };

  const parseSseFrame = (rawFrame) => {
    const lines = rawFrame.split("\n");
    let eventName = "message";
    const dataLines = [];
    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (!dataLines.length || (eventName !== "glance" && eventName !== "message")) return;
    try {
      const parsed = JSON.parse(dataLines.join("\n"));
      if (parsed && typeof parsed === "object") handleSnapshot(parsed);
    } catch (err) {
      onError?.(err, null);
    }
  };

  const connect = () => {
    if (closed) return;
    const bearer = token ?? readGlanceToken(base);
    if (!bearer) {
      onError?.(Error(`Glance token missing or unreadable at ${path.join(base, GLANCE_TOKEN_FILE)}`), null);
      scheduleReconnect();
      return;
    }
    const problem = streamProblem(base, streamPort, readServer);
    if (problem) {
      onError?.(Error(`Glance stream is down: ${problem}`), null);
      scheduleReconnect();
      return;
    }
    let settled = false;
    const onDisconnect = () => {
      if (settled) return;
      settled = true;
      tracker.interrupt();
      activeReq = null;
      activeRes = null;
      scheduleReconnect();
    };

    const req = http.request({
      host: "127.0.0.1",
      port: streamPort,
      path: "/api/glance?stream=1",
      method: "GET",
      headers: {
        Host: `127.0.0.1:${streamPort}`,
        Authorization: `Bearer ${bearer}`,
        Accept: "text/event-stream",
      },
    }, (res) => {
      activeRes = res;
      if (res.statusCode !== 200) {
        res.resume();
        onError?.(Error(`Glance stream returned HTTP ${res.statusCode}`), null);
        onDisconnect();
        return;
      }
      reconnectDelay = Math.max(10, reconnectBaseMs);
      onConnect?.();
      res.setEncoding("utf8");
      let buf = "";
      let pendingCr = false;
      res.on("data", (chunk) => {
        let piece = pendingCr ? `\r${chunk}` : chunk;
        pendingCr = piece.endsWith("\r");
        if (pendingCr) piece = piece.slice(0, -1);
        buf += piece.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
        if (Buffer.byteLength(buf, "utf8") > MAX_SSE_BUFFER_BYTES) {
          buf = "";
          pendingCr = false;
          req.destroy();
          return;
        }
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          parseSseFrame(frame);
        }
      });
      res.on("end", onDisconnect);
      res.on("close", onDisconnect);
      res.on("error", (err) => {
        onError?.(err, null);
        onDisconnect();
      });
    });

    activeReq = req;
    req.on("error", (err) => {
      onError?.(err, null);
      onDisconnect();
    });
    req.end();
  };

  const start = () => {
    closed = false;
    connect();
  };

  const flush = async () => {
    await sending;
  };

  const close = async () => {
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    clearTimeout(holdTimer);
    clearTimeout(retryTimer);
    try { activeRes?.destroy(); } catch { /* ignore */ }
    try { activeReq?.destroy(); } catch { /* ignore */ }
    activeRes = null;
    activeReq = null;
    await flush();
  };

  return {
    config: cfg,
    start,
    flush,
    close,
    handleSnapshot,
    get sentCount() { return sentCount; },
    get heldCount() { return heldCount; },
  };
}

function readForwardPidRecord(homeDir) {
  const pidFile = forwardPidPath(homeDir);
  try {
    const res = readRegularJson(pidFile, { maxBytes: 4096 });
    if (res.status !== "ok") return null;
    return Number.isSafeInteger(res.data?.pid) && res.data.pid > 0 ? res.data : null;
  } catch {
    return null;
  }
}

function unlinkRegularFile(file) {
  try {
    const st = fs.lstatSync(file);
    if (st.isFile() && !st.isSymbolicLink()) fs.unlinkSync(file);
  } catch { /* ignore */ }
}

const cannotTell = (pid) => `Cannot tell whether pid ${pid} is the Glance forwarder because \`ps\` failed; retry shortly`;

// Null when `ps` cannot tell. The whole tail of buildForwardDaemonArgs must match, or a home of `/x/a` also claims the forwarder of `/x/a b`.
function isOurForwardProcess(pid, homeDir, ps = commandOf) {
  const output = ps(pid);
  if (output === undefined) return null;
  const cmd = String(output).trim();
  const args = ` run --home ${path.resolve(homeDir)} --port `;
  const at = cmd.lastIndexOf(args);
  return at > 0 && cmd.slice(0, at).endsWith("glance-forward.mjs") && /^\d+$/.test(cmd.slice(at + args.length));
}

const forwardLockDir = (homeDir) => path.dirname(forwardPidPath(homeDir));

function ownerIsBroken(file) {
  try {
    if (Math.abs(Date.now() - fs.lstatSync(file).mtimeMs) < BROKEN_LOCK_MS) return false;
  } catch {
    return false;
  }
  try {
    const { data } = readRegularJson(file, { maxBytes: 4096 });
    return !data || typeof data !== "object";
  } catch {
    return true;
  }
}

// A crash while writing the owner leaves a lock that acquireOwned never reclaims. Its guard keeps other starts out.
function dropBrokenLock(dir) {
  const lock = path.join(dir, "forward.lock"), owner = path.join(lock, "owner.json"), guard = path.join(dir, "forward.acquire");
  if (!ownerIsBroken(owner)) return;
  try { fs.mkdirSync(guard, { mode: 0o700 }); } catch { return; }
  try {
    if (ownerIsBroken(owner)) { fs.unlinkSync(owner); fs.rmdirSync(lock); }
  } finally {
    fs.rmdirSync(guard);
  }
}

// Every mode that sends takes this lock, so two forwarders never send the same alert.
function acquireForwardLock(homeDir) {
  const dir = ensurePrivateDir(forwardLockDir(homeDir), path.resolve(homeDir));
  fs.chmodSync(dir, 0o700);
  dropBrokenLock(dir);
  return acquireOwned(dir, "forward", { reclaimAbandoned: true, errors: LOCK_ERRORS });
}

function forwardLockOwner(homeDir) {
  try {
    const owner = readRegularJson(path.join(forwardLockDir(homeDir), "forward.lock", "owner.json"), { maxBytes: 4096 }).data;
    return alive(owner?.pid) && sameProcessOwner(owner) ? owner.pid : null;
  } catch {
    return null;
  }
}

// A stopping forwarder keeps the lock until its last request ends.
async function waitForRelease(homeDir, pid) {
  const deadline = Date.now() + STOP_WAIT_MS;
  while (forwardLockOwner(homeDir) === pid) {
    if (Date.now() >= deadline) throw Error(`Glance forwarder (pid ${pid}) has not stopped yet; retry shortly`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

// Daemon argv contains only the script path, --home, and --port; webhook URL and headers stay in 0600 forward.json.
export function buildForwardDaemonArgs({
  homeDir = os.homedir(),
  port = GLANCE_DEFAULT_PORT,
  scriptPath = fileURLToPath(import.meta.url),
} = {}) {
  return [scriptPath, "run", "--home", path.resolve(homeDir), "--port", String(validatePort(port))];
}

export function forwardStatus({ homeDir = os.homedir(), ps = commandOf, readServer = readPidRecord } = {}) {
  const base = path.resolve(homeDir);
  const rec = readForwardPidRecord(base);
  const configFile = forwardConfigPath(base);
  let cfg = null;
  try { cfg = readForwardConfig(base); } catch { cfg = null; }
  const { waiting, refused, lastFailure } = readForwardState(base);
  const common = {
    configFile,
    targetOrigin: cfg ? redactUrlForStatus(cfg.url) : null,
    maxPerMinute: cfg?.maxPerMinute ?? null,
    waiting,
    refused,
    lastFailure,
  };
  if (!rec) return { running: false, pid: null, port: null, ...common };
  const ours = isOurForwardProcess(rec.pid, base, ps);
  if (ours === null) return { running: null, pid: rec.pid, port: rec.port ?? null, ...common };
  if (!ours) {
    return { running: false, stalePid: rec.pid, pid: null, port: rec.port ?? null, ...common };
  }
  const port = rec.port ?? GLANCE_DEFAULT_PORT;
  return { running: true, pid: rec.pid, port, streamProblem: streamProblem(base, port, readServer), ...common };
}

export function stopForwardDaemon({ homeDir = os.homedir(), kill = process.kill, ps = commandOf } = {}) {
  const base = path.resolve(homeDir);
  const pidFile = forwardPidPath(base);
  const rec = readForwardPidRecord(base);
  if (!rec) return { stopped: false, reason: "not-running" };
  const ours = isOurForwardProcess(rec.pid, base, ps);
  if (ours === null) throw Error(cannotTell(rec.pid));
  if (!ours) {
    unlinkRegularFile(pidFile);
    return { stopped: false, reason: "stale-pid" };
  }
  try {
    kill(rec.pid, "SIGTERM");
  } catch (err) {
    if (err?.code !== "ESRCH") throw err;
  }
  unlinkRegularFile(pidFile);
  return { stopped: true, pid: rec.pid, port: rec.port ?? null };
}

export async function startForwardDaemon({
  homeDir = os.homedir(),
  port = null,
  restart = false,
  nodePath = process.execPath,
  env = process.env,
  ps = commandOf,
  kill = process.kill,
  spawnFn = spawn,
} = {}) {
  const base = path.resolve(homeDir);
  const cfg = readForwardConfig(base);
  if (!cfg) throw Error(`No forwarder config found at ${forwardConfigPath(base)}; pass --url <https://...>`);
  const resolvedPort = port !== null && port !== undefined
    ? validatePort(port)
    : Number(new URL(cfg.glanceUrl).port);

  const current = forwardStatus({ homeDir: base, ps });
  if (current.running === null) throw Error(cannotTell(current.pid));
  if (current.running) {
    if (!restart) return { ...current, alreadyRunning: true };
    stopForwardDaemon({ homeDir: base, kill, ps });
    await waitForRelease(base, current.pid);
  }
  const holder = forwardLockOwner(base);
  if (holder) throw Error(`${LOCK_HELD} (pid ${holder}); stop it first`);

  const args = buildForwardDaemonArgs({ homeDir: base, port: resolvedPort });
  let spawnError = null;
  let exited = false;
  const daemonEnv = Object.fromEntries(DAEMON_ENV.filter((name) => env[name]).map((name) => [name, env[name]]));
  const child = spawnFn(nodePath, args, { detached: true, stdio: "ignore", env: { ...daemonEnv, HOME: base } });
  child.on?.("error", (err) => { spawnError = err; });
  child.on?.("exit", () => { exited = true; });
  child.unref?.();

  const configFile = forwardConfigPath(base);
  const targetOrigin = redactUrlForStatus(cfg.url);
  let deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    const rec = child.pid ? readForwardPidRecord(base) : null;
    if (rec?.pid === child.pid) {
      return { running: true, pid: rec.pid, port: rec.port, configFile, targetOrigin, maxPerMinute: cfg.maxPerMinute };
    }
    // Our child exits when another start took the lock first; that one may still be writing its record.
    if (exited) {
      const winner = forwardStatus({ homeDir: base, ps });
      if (winner.running) return { ...winner, alreadyRunning: true };
      deadline = Math.min(deadline, Date.now() + LOST_START_WAIT_MS);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Error(exited ? "Glance forwarder exited before starting" : "Glance forwarder did not confirm its start; check `glance forward status`");
}

const FORWARD_USAGE = "Usage: relevo glance forward [--url <https://...> [--header \"Name: value\"] [--header-env Name=ENVVAR] [--max-per-minute N] [--foreground] [--port <n>]] | <stop|status> [--home <dir>]";

function parseForwardArgs(argv, env = process.env) {
  let sub = "start";
  let rest = argv;
  if (argv[0] && !argv[0].startsWith("-")) {
    sub = argv[0];
    rest = argv.slice(1);
  }
  const opts = {
    sub,
    homeDir: path.resolve(env.HOME || os.homedir()),
    port: Number(env.RELEVO_GLANCE_PORT || GLANCE_DEFAULT_PORT),
    portExplicit: false,
    url: null,
    headers: [],
    maxPerMinute: null,
    foreground: false,
  };
  const takeValue = (flag, idx) => {
    if (idx + 1 >= rest.length) throw Error(`Missing value for ${flag}`);
    return rest[idx + 1];
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--home") { opts.homeDir = path.resolve(takeValue(a, i)); i++; }
    else if (a === "--port") { opts.port = Number(takeValue(a, i)); opts.portExplicit = true; i++; }
    else if (a === "--url") { opts.url = takeValue(a, i); i++; }
    else if (a === "--header" || a === "-H") { opts.headers.push(takeValue(a, i)); i++; }
    else if (a === "--header-env") {
      const spec = takeValue(a, i);
      i++;
      const eq = spec.indexOf("=");
      if (eq <= 0 || eq === spec.length - 1) throw Error('Invalid --header-env format (expected "Name=ENVVAR")');
      const name = spec.slice(0, eq).trim();
      const envKey = spec.slice(eq + 1).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey)) throw Error(`Invalid env var name for --header-env: ${envKey}`);
      const val = env[envKey];
      if (typeof val !== "string" || !val.trim()) throw Error(`Environment variable ${envKey} is unset or empty`);
      opts.headers.push(`${name}: ${val}`);
    }
    else if (a === "--max-per-minute") { opts.maxPerMinute = takeValue(a, i); i++; }
    else if (a === "--foreground") { opts.foreground = true; }
    else if (a === "--help" || a === "-h") { opts.sub = "help"; return opts; }
    else throw Error(`Unknown option: ${a}`);
  }
  return opts;
}

function awaitSignalShutdown(onShutdown) {
  return new Promise((resolve) => {
    let finishing = false;
    const handle = () => {
      if (finishing) return;
      finishing = true;
      process.off("SIGTERM", handle);
      process.off("SIGINT", handle);
      Promise.resolve(onShutdown()).finally(() => resolve(0));
    };
    process.on("SIGTERM", handle);
    process.on("SIGINT", handle);
  });
}

async function runForwarder({ homeDir, port = null, daemon = false, log, ...callbacks }) {
  const lock = acquireForwardLock(homeDir);
  const pidFile = forwardPidPath(homeDir);
  try {
    const forwarder = createGlanceForwarder({ homeDir, port, onError: (err) => { log(`glance forward: ${err?.message ?? err}`); }, ...callbacks });
    const { url, maxPerMinute, glanceUrl } = forwarder.config;
    const glancePort = Number(new URL(glanceUrl).port);
    // Only the daemon is recorded: `status` and `stop` recognize it by its command line.
    if (daemon) atomicText(pidFile, `${JSON.stringify({ pid: process.pid, port: glancePort, startedAt: Date.now() })}\n`, { boundary: homeDir });
    forwarder.start();
    log(`Glance forwarder running ${daemon ? `(pid ${process.pid}, ` : "in foreground ("}glance: http://127.0.0.1:${glancePort}, target: ${redactUrlForStatus(url)}, max/min: ${maxPerMinute}, config: ${forwardConfigPath(homeDir)})`);
    return await awaitSignalShutdown(() => forwarder.close());
  } finally {
    if (readForwardPidRecord(homeDir)?.pid === process.pid) unlinkRegularFile(pidFile);
    releaseOwned(lock);
  }
}

// Flags not given keep their saved values, so moving the webhook or the cap never resets the rest.
function updateForwardConfig(opts, log) {
  let existing = null;
  try { existing = readForwardConfig(opts.homeDir); } catch (err) { if (!opts.url) throw err; }
  if (!opts.url && !existing) throw Error("--url <https://...> is required");
  const url = opts.url ? validateWebhookUrl(opts.url) : existing.url;
  let headers = opts.headers;
  if (!headers.length && existing) {
    // A saved Authorization header belongs to the origin it was given for.
    const sameOrigin = new URL(url).origin === new URL(existing.url).origin;
    headers = sameOrigin ? existing.headers : [];
    if (!sameOrigin && Object.keys(existing.headers).length) {
      log("glance forward: the webhook origin changed, so the saved headers were removed; pass --header or --header-env again if the new one needs them");
    }
  }
  return saveForwardConfig({
    homeDir: opts.homeDir,
    url,
    headers,
    maxPerMinute: opts.maxPerMinute ?? existing?.maxPerMinute,
    port: opts.portExplicit || !existing ? opts.port : Number(new URL(existing.glanceUrl).port),
  });
}

export async function runGlanceForwardCli(argv, { log = console.log, env = process.env } = {}) {
  let opts;
  try { opts = parseForwardArgs(argv, env); } catch (err) { log(`glance forward: ${err.message}`); return 2; }
  if (opts.sub === "help" || opts.sub === "--help" || opts.sub === "-h") {
    log(FORWARD_USAGE);
    return 0;
  }
  const { homeDir } = opts;
  try {
    if (opts.sub === "status") {
      const res = forwardStatus({ homeDir });
      if (res.running === null) throw Error(cannotTell(res.pid));
      const failure = res.lastFailure ? `, last failure: ${res.lastFailure.reason} at ${new Date(res.lastFailure.at).toISOString()}` : "";
      const down = res.streamProblem ? `, stream down: ${res.streamProblem}` : "";
      log(res.running
        ? `Glance forwarder running (pid ${res.pid}, glance: http://127.0.0.1:${res.port}, target: ${res.targetOrigin ?? "unknown"}, max/min: ${res.maxPerMinute ?? "?"}, waiting: ${res.waiting}, refused: ${res.refused}${failure}${down}, config: ${res.configFile})`
        : "Glance forwarder is not running");
      return res.running ? 0 : 1;
    }
    if (opts.sub === "stop") {
      const res = stopForwardDaemon({ homeDir });
      if (res.stopped) await waitForRelease(homeDir, res.pid);
      log(res.stopped ? `Glance forwarder stopped (pid ${res.pid})` : "Glance forwarder is not running");
      return 0;
    }
    if (opts.sub === "run") {
      // Daemon entrypoint reads secrets exclusively from 0600 forward.json, never from argv.
      if (opts.url || opts.headers.length > 0) {
        throw Error("Internal run mode does not accept --url or --header in argv");
      }
      return await runForwarder({ homeDir, port: opts.portExplicit ? opts.port : null, daemon: true, log });
    }
    if (opts.sub === "start") {
      const hasConfigUpdate = Boolean(opts.url || opts.headers.length > 0 || opts.maxPerMinute !== null || opts.portExplicit);
      if (hasConfigUpdate) updateForwardConfig(opts, log);
      else if (!readForwardConfig(homeDir)) throw Error("--url <https://...> is required");

      if (opts.foreground) {
        const stopped = stopForwardDaemon({ homeDir });
        if (stopped.stopped) await waitForRelease(homeDir, stopped.pid);
        return await runForwarder({
          homeDir,
          log,
          onSend: (payload) => { log(`glance forward: sent ${payload.key} (${payload.title})`); },
          onHold: (payload, reason) => { log(`glance forward: holding ${payload.key} (${reason})`); },
        });
      }

      const res = await startForwardDaemon({ homeDir, restart: hasConfigUpdate, env });
      log(res.alreadyRunning
        ? `Glance forwarder already running (pid ${res.pid}, target: ${res.targetOrigin ?? "unknown"}, config: ${res.configFile})`
        : `Glance forwarder started (pid ${res.pid}, glance: http://127.0.0.1:${res.port}, target: ${res.targetOrigin ?? "unknown"}, max/min: ${res.maxPerMinute}, config: ${res.configFile})`);
      return 0;
    }
    log(FORWARD_USAGE);
    return 2;
  } catch (err) {
    log(`glance forward: ${err.message}`);
    return 1;
  }
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();

if (isEntrypoint) {
  runGlanceForwardCli(process.argv.slice(2))
    .then((code) => { if (code !== 0) process.exitCode = code; })
    .catch((err) => { console.error(`glance forward: ${err?.message ?? err}`); process.exitCode = 1; });
}
