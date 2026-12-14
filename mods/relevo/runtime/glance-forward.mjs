#!/usr/bin/env node
// Opt-in Glance webhook alert forwarder: subscribes to the local Glance SSE stream and forwards alert transitions.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout, clearTimeout } from "node:timers";
import { URL, fileURLToPath } from "node:url";
import {
  GLANCE_DEFAULT_PORT,
  GLANCE_FORWARD_CONFIG_FILE,
  GLANCE_FORWARD_DEFAULT_MAX_PER_MIN,
  GLANCE_FORWARD_MAX_PER_MIN_LIMIT,
  GLANCE_FORWARD_PID_FILE,
  GLANCE_TOKEN_FILE,
} from "../lib/glance.js";
import { atomicText, ensurePrivateDir, readRegularJson } from "./store.mjs";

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
const MAX_SSE_BUFFER_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 30_000;

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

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

// Strict minimal payload: never forward terminal output, raw prompts, tokens, or extra internal fields.
export function buildWebhookPayload(entry, fallbackAt = Date.now()) {
  const key = String(entry?.key ?? "").trim();
  const title = String(entry?.title ?? key).trim();
  const body = String(entry?.body ?? "").trim();
  const rawAt = entry?.at;
  const at = Number.isFinite(rawAt) && rawAt > 0 ? Math.round(rawAt) : Math.round(fallbackAt);
  return { title, body, key, at };
}

export function createRateLimiter({
  maxPerMinute = GLANCE_FORWARD_DEFAULT_MAX_PER_MIN,
  windowMs = 60_000,
  clock = Date.now,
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
  };
}

export function createAlertTracker() {
  let activeAlerts = new Set();
  return {
    processSnapshot(doc, now = Date.now()) {
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) return [];
      if (!Array.isArray(doc.items) && !Array.isArray(doc.events)) return [];
      const entries = [...(Array.isArray(doc.items) ? doc.items : []), ...(Array.isArray(doc.events) ? doc.events : [])];
      const nextActive = new Set();
      const triggered = [];
      const fallbackAt = Number.isFinite(doc.at) && doc.at > 0 ? doc.at : now;
      for (const entry of entries) {
        if (entry?.alert !== true) continue;
        const key = typeof entry.key === "string" ? entry.key.trim() : "";
        if (!key || nextActive.has(key)) continue;
        nextActive.add(key);
        if (!activeAlerts.has(key)) {
          triggered.push(buildWebhookPayload(entry, fallbackAt));
        }
      }
      activeAlerts = nextActive;
      return triggered;
    },
    get activeCount() { return activeAlerts.size; },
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

export function createGlanceForwarder({
  homeDir = os.homedir(),
  config = null,
  token = null,
  port = null,
  fetchFn = globalThis.fetch,
  clock = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  reconnectBaseMs = DEFAULT_RECONNECT_BASE_MS,
  reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
  onSend = null,
  onDrop = null,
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
  const tracker = createAlertTracker();
  const limiter = createRateLimiter({ maxPerMinute: cfg.maxPerMinute, clock });
  const inFlight = new Set();

  let closed = false;
  let activeReq = null;
  let activeRes = null;
  let reconnectTimer = null;
  let reconnectDelay = Math.max(10, reconnectBaseMs);
  let sentCount = 0;
  let droppedCount = 0;

  const scheduleReconnect = () => {
    if (closed || reconnectTimer) return;
    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectMaxMs, Math.max(delay * 2, reconnectBaseMs));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closed) connect();
    }, delay);
  };

  const dispatchPayload = (payload) => {
    if (!limiter.tryAcquire(clock())) {
      droppedCount++;
      onDrop?.(payload, "rate-limited");
      return;
    }
    const task = sendWebhookAlert({
      url: cfg.url,
      headers: cfg.headers,
      payload,
      timeoutMs,
      fetchFn,
    }).then((res) => {
      if (res.ok) {
        sentCount++;
        onSend?.(payload, res);
      } else {
        onError?.(Error(`Webhook returned HTTP ${res.status}`), payload);
      }
    }).catch((err) => {
      onError?.(err, payload);
    }).finally(() => {
      inFlight.delete(task);
    });
    inFlight.add(task);
  };

  const handleSnapshot = (doc) => {
    const triggered = tracker.processSnapshot(doc, clock());
    for (const payload of triggered) dispatchPayload(payload);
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
    let settled = false;
    const onDisconnect = () => {
      if (settled) return;
      settled = true;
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
    await Promise.allSettled([...inFlight]);
  };

  const close = async () => {
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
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
    get droppedCount() { return droppedCount; },
  };
}

function defaultPs(pid) {
  return spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "";
}

function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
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

function isOurForwardProcess(pid, homeDir, ps = defaultPs) {
  const base = path.resolve(homeDir);
  const cmd = String(ps(pid) ?? "");
  const homeMatch = new RegExp(`--home\\s+${escapeRegex(base)}(?:\\s|$)`).test(cmd);
  return cmd.includes("glance-forward.mjs") && /\brun\b/.test(cmd) && homeMatch;
}

// Daemon argv contains only the script path, --home, and --port; webhook URL and headers stay in 0600 forward.json.
export function buildForwardDaemonArgs({
  homeDir = os.homedir(),
  port = GLANCE_DEFAULT_PORT,
  scriptPath = fileURLToPath(import.meta.url),
} = {}) {
  return [scriptPath, "run", "--home", path.resolve(homeDir), "--port", String(validatePort(port))];
}

export function forwardStatus({ homeDir = os.homedir(), ps = defaultPs } = {}) {
  const base = path.resolve(homeDir);
  const rec = readForwardPidRecord(base);
  const configFile = forwardConfigPath(base);
  let cfg = null;
  try { cfg = readForwardConfig(base); } catch { cfg = null; }
  const targetOrigin = cfg ? redactUrlForStatus(cfg.url) : null;
  const maxPerMinute = cfg?.maxPerMinute ?? null;
  if (!rec) {
    return { running: false, pid: null, port: null, configFile, targetOrigin, maxPerMinute };
  }
  if (!isOurForwardProcess(rec.pid, base, ps)) {
    return { running: false, stalePid: rec.pid, pid: null, port: rec.port ?? null, configFile, targetOrigin, maxPerMinute };
  }
  return {
    running: true,
    pid: rec.pid,
    port: rec.port ?? GLANCE_DEFAULT_PORT,
    configFile,
    targetOrigin,
    maxPerMinute,
  };
}

export function stopForwardDaemon({ homeDir = os.homedir(), kill = process.kill, ps = defaultPs } = {}) {
  const base = path.resolve(homeDir);
  const pidFile = forwardPidPath(base);
  const rec = readForwardPidRecord(base);
  if (!rec) return { stopped: false, reason: "not-running" };
  if (!isOurForwardProcess(rec.pid, base, ps)) {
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
  ps = defaultPs,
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
  if (current.running) {
    if (!restart) return { ...current, alreadyRunning: true };
    stopForwardDaemon({ homeDir: base, kill, ps });
  }

  const args = buildForwardDaemonArgs({ homeDir: base, port: resolvedPort });
  let spawnError = null;
  const child = spawnFn(nodePath, args, { detached: true, stdio: "ignore", env: { ...env, HOME: base } });
  child.on?.("error", (err) => { spawnError = err; });
  child.unref?.();

  const pidFile = forwardPidPath(base);
  const configFile = forwardConfigPath(base);
  const targetOrigin = redactUrlForStatus(cfg.url);
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    if (child.pid) {
      const rec = readForwardPidRecord(base);
      if (rec && rec.pid === child.pid) {
        return { running: true, pid: rec.pid, port: rec.port, configFile, targetOrigin, maxPerMinute: cfg.maxPerMinute };
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (spawnError) throw spawnError;
  if (!child.pid || !defaultPidAlive(child.pid)) throw Error("Glance forwarder exited before starting");
  atomicText(pidFile, `${JSON.stringify({ pid: child.pid, port: resolvedPort, startedAt: Date.now() })}\n`, { boundary: base });
  return { running: true, pid: child.pid, port: resolvedPort, configFile, targetOrigin, maxPerMinute: cfg.maxPerMinute };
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

export async function runGlanceForwardCli(argv, { log = console.log, env = process.env } = {}) {
  let opts;
  try { opts = parseForwardArgs(argv, env); } catch (err) { log(`glance forward: ${err.message}`); return 2; }
  if (opts.sub === "help" || opts.sub === "--help" || opts.sub === "-h") {
    log(FORWARD_USAGE);
    return 0;
  }
  try {
    if (opts.sub === "status") {
      const res = forwardStatus({ homeDir: opts.homeDir });
      log(res.running
        ? `Glance forwarder running (pid ${res.pid}, glance: http://127.0.0.1:${res.port}, target: ${res.targetOrigin ?? "unknown"}, max/min: ${res.maxPerMinute ?? "?"}, config: ${res.configFile})`
        : "Glance forwarder is not running");
      return res.running ? 0 : 1;
    }
    if (opts.sub === "stop") {
      const res = stopForwardDaemon({ homeDir: opts.homeDir });
      log(res.stopped ? `Glance forwarder stopped (pid ${res.pid})` : "Glance forwarder is not running");
      return 0;
    }
    if (opts.sub === "run") {
      // Daemon entrypoint reads secrets exclusively from 0600 forward.json, never from argv.
      if (opts.url || opts.headers.length > 0) {
        throw Error("Internal run mode does not accept --url or --header in argv");
      }
      const cfg = readForwardConfig(opts.homeDir);
      if (!cfg) throw Error(`No forwarder config found at ${forwardConfigPath(opts.homeDir)}`);
      const resolvedPort = opts.portExplicit ? validatePort(opts.port) : Number(new URL(cfg.glanceUrl).port);
      const forwarder = createGlanceForwarder({
        homeDir: opts.homeDir,
        config: cfg,
        port: resolvedPort,
        onError: (err) => { log(`glance forward: ${err?.message ?? err}`); },
      });
      const pidFile = forwardPidPath(opts.homeDir);
      const dir = ensurePrivateDir(path.dirname(pidFile), opts.homeDir);
      fs.chmodSync(dir, 0o700);
      atomicText(pidFile, `${JSON.stringify({ pid: process.pid, port: resolvedPort, startedAt: Date.now() })}\n`, { boundary: opts.homeDir });
      forwarder.start();
      log(`Glance forwarder running (pid ${process.pid}, glance: http://127.0.0.1:${resolvedPort}, target: ${redactUrlForStatus(cfg.url)}, max/min: ${cfg.maxPerMinute})`);
      return await awaitSignalShutdown(async () => {
        const rec = readForwardPidRecord(opts.homeDir);
        if (rec?.pid === process.pid) unlinkRegularFile(pidFile);
        await forwarder.close();
      });
    }
    if (opts.sub === "start") {
      const hasConfigUpdate = Boolean(opts.url || opts.headers.length > 0 || opts.maxPerMinute !== null || opts.portExplicit);
      let cfg;
      let configFile = forwardConfigPath(opts.homeDir);
      if (opts.url) {
        const saved = saveForwardConfig({
          homeDir: opts.homeDir,
          url: opts.url,
          headers: opts.headers,
          maxPerMinute: opts.maxPerMinute ?? GLANCE_FORWARD_DEFAULT_MAX_PER_MIN,
          port: opts.port,
        });
        cfg = saved.config;
        configFile = saved.configFile;
      } else {
        const existing = readForwardConfig(opts.homeDir);
        if (!existing) throw Error("--url <https://...> is required");
        if (hasConfigUpdate) {
          const saved = saveForwardConfig({
            homeDir: opts.homeDir,
            url: existing.url,
            headers: opts.headers.length > 0 ? opts.headers : existing.headers,
            maxPerMinute: opts.maxPerMinute ?? existing.maxPerMinute,
            port: opts.portExplicit ? opts.port : Number(new URL(existing.glanceUrl).port),
          });
          cfg = saved.config;
          configFile = saved.configFile;
        } else {
          cfg = existing;
        }
      }

      const resolvedPort = Number(new URL(cfg.glanceUrl).port);
      if (opts.foreground) {
        stopForwardDaemon({ homeDir: opts.homeDir });
        const forwarder = createGlanceForwarder({
          homeDir: opts.homeDir,
          config: cfg,
          port: resolvedPort,
          onSend: (payload) => { log(`glance forward: sent ${payload.key} (${payload.title})`); },
          onDrop: (payload, reason) => { log(`glance forward: dropped ${payload.key} (${reason})`); },
          onError: (err) => { log(`glance forward: ${err?.message ?? err}`); },
        });
        forwarder.start();
        log(`Glance forwarder running in foreground (glance: http://127.0.0.1:${resolvedPort}, target: ${redactUrlForStatus(cfg.url)}, max/min: ${cfg.maxPerMinute}, config: ${configFile})`);
        return await awaitSignalShutdown(() => forwarder.close());
      }

      const res = await startForwardDaemon({
        homeDir: opts.homeDir,
        port: resolvedPort,
        restart: hasConfigUpdate,
        env,
      });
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
