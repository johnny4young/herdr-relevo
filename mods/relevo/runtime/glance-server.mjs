#!/usr/bin/env node
// Opt-in loopback HTTP + SSE Glance daemon for phone/watch companions (typically fronted by Tailscale Serve).
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout, clearTimeout, setInterval, clearInterval } from "node:timers";
import { URL, fileURLToPath } from "node:url";
import { ASK_ANS_DIR, ASK_REQ_DIR, buildHookDecision, isAskFresh, parsePendingAsk } from "../lib/asks.js";
import { processIdentity, selfProcessIdentity } from "./process.mjs";
import { updateSnoozedFile } from "./snooze-store.mjs";
import {
  CODEX_APPROVALS_SETTING,
  GLANCE_ACTION_MAX_BYTES,
  GLANCE_CALM_MS,
  GLANCE_DEFAULT_PORT,
  GLANCE_DIR,
  GLANCE_FILE,
  GLANCE_MAX_CLIENTS,
  GLANCE_PID_FILE,
  GLANCE_PING_MS,
  GLANCE_SCREEN_ANS_DIR,
  GLANCE_TOKEN_FILE,
  GLANCE_WINDOW_SUPPRESS_MS,
  applyAlertSuppression,
  isLoopbackAddress,
  isSnapshotStale,
  isWindowActive,
  parseScreenAskId,
  shouldPushEvent,
  validateGlanceAction,
  withoutAsks,
} from "../lib/glance.js";

const MAX_SNAPSHOT_READ_BYTES = 65536;
const SSE_MAX_BUFFER_BYTES = 256 * 1024;
const POLL_FALLBACK_MS = 2000;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const START_WAIT_MS = 10_000;
// Linux works a process's start time out from the clock, so correcting the clock can move it.
const START_DRIFT_MS = 2000;
const STALE_SNAPSHOT_ERROR = "Glance snapshot is missing or stale: Reviews is not publishing";

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function sha256(str) {
  return crypto.createHash("sha256").update(String(str ?? ""), "utf8").digest();
}

function timingSafeTextEqual(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function ensurePrivateDir(dir, boundary = null) {
  const target = path.resolve(dir);
  const stop = boundary ? path.resolve(boundary) : null;
  // Walk up to boundary checking existing ancestors are not symlinks before creating/chmodding.
  let cur = target;
  while (cur && (!stop || cur.startsWith(stop))) {
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) throw Error(`Refusing non-directory state path: ${cur}`);
      break;
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(target);
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error(`Refusing non-directory state path: ${target}`);
  fs.chmodSync(target, 0o700);
}

// Returns { status: "ok", text } | { status: "missing" } | { status: "invalid", reason }.
function readRegularFileStrict(file, maxBytes = MAX_SNAPSHOT_READ_BYTES) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { status: "invalid", reason: "not-file" };
    if (st.size > maxBytes) return { status: "invalid", reason: "too-large" };
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { status: "ok", text: buf.subarray(0, offset).toString("utf8") };
  } catch (err) {
    if (err?.code === "ENOENT") return { status: "missing" };
    if (err?.code === "ELOOP" || err?.code === "EISDIR") return { status: "invalid", reason: err.code };
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readRegularFileNoFollow(file, maxBytes = MAX_SNAPSHOT_READ_BYTES) {
  const res = readRegularFileStrict(file, maxBytes);
  return res.status === "ok" ? res.text : null;
}

function writeAtomicPrivate(file, text, boundary = null) {
  const dir = path.dirname(file);
  ensurePrivateDir(dir, boundary);
  const tmp = path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, text, "utf8");
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (err) {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

// Writes ans/<id>.json atomically while refusing to overwrite an existing answer (hard-link fail-closed).
function writeExclusivePrivate(file, text, boundary = null) {
  const dir = path.dirname(file);
  ensurePrivateDir(dir, boundary);
  const tmp = path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  let fd;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, text, "utf8");
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmp, 0o600);
    fs.linkSync(tmp, file);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export function ensureGlanceToken(homeDir = os.homedir()) {
  const base = path.resolve(homeDir);
  const dir = path.join(base, GLANCE_DIR);
  const tokenFile = path.join(base, GLANCE_TOKEN_FILE);
  ensurePrivateDir(dir, base);

  const existing = readRegularFileStrict(tokenFile, 1024);
  if (existing.status === "ok") {
    const trimmed = existing.text.trim();
    if (/^[A-Za-z0-9_-]{32,256}$/.test(trimmed)) {
      fs.chmodSync(tokenFile, 0o600);
      return { token: trimmed, tokenFile };
    }
    // Recover from an empty or corrupted regular file by replacing it atomically.
    const st = fs.lstatSync(tokenFile);
    if (st.isSymbolicLink()) throw Error(`Refusing symlinked token file: ${tokenFile}`);
    const fresh = crypto.randomBytes(32).toString("hex");
    writeAtomicPrivate(tokenFile, `${fresh}\n`, base);
    return { token: fresh, tokenFile };
  }
  if (existing.status === "invalid") throw Error(`Refusing unsafe token file: ${tokenFile} (${existing.reason})`);

  const token = crypto.randomBytes(32).toString("hex");
  try {
    const fd = fs.openSync(tokenFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(fd, `${token}\n`, "utf8"); } finally { fs.closeSync(fd); }
    fs.chmodSync(tokenFile, 0o600);
    return { token, tokenFile };
  } catch (err) {
    if (err?.code === "EEXIST") {
      const raced = readRegularFileNoFollow(tokenFile, 1024)?.trim();
      if (raced && /^[A-Za-z0-9_-]{32,256}$/.test(raced)) return { token: raced, tokenFile };
    }
    throw err;
  }
}

// Blocks DNS rebinding by requiring an explicit loopback Host header (or pinned Tailscale hostname).
export function hostAllowed(hostHeader, { port, tailscale = false, tailscaleHost = "" } = {}) {
  const raw = String(hostHeader ?? "").trim().toLowerCase();
  if (!raw || /[\s/\\@]/.test(raw)) return false;
  const loopbackHosts = port
    ? [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]
    : ["127.0.0.1", "localhost", "[::1]"];
  if (loopbackHosts.includes(raw)) return true;
  if (tailscale && tailscaleHost) {
    const pinned = tailscaleHost.trim().toLowerCase();
    if (raw === pinned || (port && raw === `${pinned}:${port}`) || raw === `${pinned}:443`) return true;
  }
  return false;
}

// Fail-closed auth: always requires loopback socket + Bearer token; Tailscale mode additionally pins Tailscale-User-Login.
export function authenticateRequest(req, { token, tailscale = false, tailscaleUser = "" } = {}) {
  const remote = req.socket?.remoteAddress ?? "";
  if (!remote || !isLoopbackAddress(remote)) return { ok: false, reason: "non-loopback" };

  const auth = String(req.headers?.authorization ?? "");
  if (!token || !auth.startsWith("Bearer ")) return { ok: false, reason: "unauthorized" };
  const presented = auth.slice(7).trim();
  if (!presented || !timingSafeTextEqual(presented, token)) return { ok: false, reason: "unauthorized" };

  if (tailscale) {
    if (!tailscaleUser) return { ok: false, reason: "tailscale-user-required" };
    const login = String(req.headers?.["tailscale-user-login"] ?? "").trim();
    if (!login || /[\r\n\s]/.test(login) || login.toLowerCase() !== tailscaleUser.toLowerCase()) {
      return { ok: false, reason: "tailscale-user-mismatch" };
    }
    return { ok: true, mode: "bearer+tailscale", user: login };
  }
  return { ok: true, mode: "bearer" };
}

function originAllowed(origin, { port, tailscale = false, tailscaleHost = "" }) {
  if (!origin) return true;
  let parsed;
  try { parsed = new URL(origin); } catch { return false; }
  if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")) {
    return !port || Number(parsed.port || 80) === Number(port);
  }
  if (tailscale && tailscaleHost && parsed.protocol === "https:") {
    return parsed.hostname.toLowerCase() === tailscaleHost.trim().toLowerCase();
  }
  return false;
}

function setSecurityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function sendJson(res, status, payload, extraHeaders = {}) {
  setSecurityHeaders(res);
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(`${JSON.stringify(payload)}\n`);
}

function readJsonBody(req, maxBytes = GLANCE_ACTION_MAX_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      chunks.length = 0;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        const err = Error("Payload too large");
        err.statusCode = 413;
        fail(err);
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      const raw = Buffer.concat(chunks).toString("utf8");
      chunks.length = 0;
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = Error("Invalid JSON body");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("close", () => {
      if (!done && !req.complete) {
        const err = Error("Request aborted");
        err.statusCode = 400;
        fail(err);
      }
    });
    req.on("error", fail);
  });
}

function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function createGlanceFeed({
  clock = Date.now,
  calmMs = GLANCE_CALM_MS,
  pingMs = GLANCE_PING_MS,
  maxClients = GLANCE_MAX_CLIENTS,
} = {}) {
  let rawLatest = null;
  let present = true;
  let doc = null;
  let sent = null;
  let sentAt = 0;
  let deferTimer = null;
  let knownAlertKeys = null;
  const seenOnDesktop = new Set();
  const clients = new Set();

  const pingTimer = pingMs > 0 ? setInterval(() => {
    for (const c of [...clients]) c.write(": ping\n\n");
  }, pingMs) : null;
  pingTimer?.unref?.();

  const clearDefer = () => {
    if (deferTimer) { clearTimeout(deferTimer); deferTimer = null; }
  };

  const frame = (d) => `event: glance\ndata: ${JSON.stringify(d)}\n\n`;

  const broadcast = (nextDoc) => {
    clearDefer();
    sent = nextDoc;
    sentAt = clock();
    const payload = frame(nextDoc);
    for (const c of [...clients]) c.write(payload);
  };

  const desktopActive = (rawDoc, now) => {
    // Guard against stale snapshots: windowVisible only counts while the snapshot itself is fresh.
    const fresh = Number.isFinite(rawDoc.at) && now - rawDoc.at < GLANCE_WINDOW_SUPPRESS_MS * 2;
    const windowVisible = Boolean(rawDoc.windowVisible) && fresh;
    const suppressAlerts = isWindowActive({
      windowVisible,
      lastVisibleAt: rawDoc.lastVisibleAt ?? (windowVisible ? rawDoc.at : null),
    }, now);
    return { windowVisible, suppressAlerts };
  };

  const materialize = (rawDoc, now) => {
    const live = desktopActive(rawDoc, now);
    const listed = present && !isSnapshotStale(rawDoc, now) ? rawDoc : withoutAsks(rawDoc);
    const base = { ...listed, windowVisible: live.windowVisible, suppressAlerts: live.suppressAlerts };
    return applyAlertSuppression(base, seenOnDesktop);
  };

  function ingest(rawDoc) {
    if (!rawDoc || typeof rawDoc !== "object" || typeof rawDoc.v !== "string") return false;
    rawLatest = rawDoc;
    const now = clock();
    const activeKeys = new Set([
      ...(rawDoc.items ?? []).filter((i) => i?.alert).map((i) => i.key),
      ...(rawDoc.events ?? []).filter((e) => e?.alert).map((e) => e.key),
    ]);
    const live = desktopActive(rawDoc, now);
    // On first snapshot after daemon start, seed seenOnDesktop when desktop is actively visible; afterward track fresh alerts.
    const freshKeys = knownAlertKeys ? [...activeKeys].filter((k) => !knownAlertKeys.has(k)) : [...activeKeys];
    knownAlertKeys = activeKeys;

    if (freshKeys.length && live.suppressAlerts) {
      for (const k of freshKeys) seenOnDesktop.add(k);
    }
    for (const k of [...seenOnDesktop]) {
      if (!activeKeys.has(k)) seenOnDesktop.delete(k);
    }

    const effective = materialize(rawDoc, now);
    doc = effective;

    const decision = shouldPushEvent(sent, effective, { lastSentAt: sentAt, now, calmMs });
    if (!decision) { clearDefer(); return false; }
    if (decision === "urgent" || decision === "update") {
      broadcast(effective);
      return true;
    }
    if (!deferTimer) {
      const wait = Math.max(10, calmMs - (now - sentAt));
      deferTimer = setTimeout(() => {
        deferTimer = null;
        if (doc && (!sent || doc.v !== sent.v || doc.urgent !== sent.urgent)) broadcast(doc);
      }, wait);
      deferTimer.unref?.();
    }
    return false;
  }

  function currentDoc() {
    if (!rawLatest) return null;
    doc = materialize(rawLatest, clock());
    return doc;
  }

  function attachStream(req, res) {
    if (clients.size >= maxClients) {
      sendJson(res, 503, { error: "Too many active streams" });
      return false;
    }
    req.socket?.setKeepAlive?.(true, 30_000);
    setSecurityHeaders(res);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "X-Accel-Buffering": "no",
      Connection: "keep-alive",
    });
    let backpressured = false;
    const client = {
      write(chunk) {
        try {
          if (res.writableEnded || res.destroyed) return detach();
          if (res.writableLength > SSE_MAX_BUFFER_BYTES || (backpressured && res.writableLength > 0)) {
            detach();
            res.destroy();
            return;
          }
          const ok = res.write(chunk);
          if (!ok) {
            backpressured = true;
            res.once("drain", () => { backpressured = false; });
          }
        } catch {
          detach();
          try { res.destroy(); } catch { /* ignore */ }
        }
      },
      end() {
        try { if (!res.writableEnded) res.end(); } catch { /* ignore */ }
      },
    };
    const detach = () => { clients.delete(client); };
    clients.add(client);
    req.on("close", detach);
    res.on("close", detach);
    res.on("error", detach);
    const snap = currentDoc();
    client.write(`retry: 5000\n\n${snap ? frame(snap) : ""}`);
    return true;
  }

  function close() {
    clearDefer();
    if (pingTimer) clearInterval(pingTimer);
    for (const c of [...clients]) {
      clients.delete(c);
      c.end();
    }
  }

  // The file is gone (Glance turned off, or Herdr cleaned up): keep the rest of the last document, never its asks.
  function setPresent(next) {
    if (present === next) return false;
    present = next;
    return rawLatest ? ingest(rawLatest) : false;
  }

  return {
    get doc() { return currentDoc(); },
    get answerable() { return present && Boolean(rawLatest) && !isSnapshotStale(rawLatest, clock()); },
    setPresent,
    refresh: () => (rawLatest ? ingest(rawLatest) : false),
    get size() { return clients.size; },
    ingest,
    attachStream,
    close,
  };
}

export function createGlanceServer({
  homeDir = os.homedir(),
  port = GLANCE_DEFAULT_PORT,
  host = "127.0.0.1",
  tailscale = false,
  tailscaleUser = "",
  tailscaleHost = "",
  token = null,
  clock = Date.now,
  calmMs = GLANCE_CALM_MS,
  pingMs = GLANCE_PING_MS,
  pollMs = POLL_FALLBACK_MS,
  maxClients = GLANCE_MAX_CLIENTS,
  isPidAlive = defaultPidAlive,
} = {}) {
  const baseHome = path.resolve(homeDir);
  if (host !== "127.0.0.1") throw Error(`Glance server must bind strictly to 127.0.0.1 (got ${host})`);
  if (!Number.isInteger(port) || (port !== 0 && (port < 1024 || port > 65535))) {
    throw Error(`Invalid port: ${port} (expected 1024..65535 or 0)`);
  }
  if (tailscale && !String(tailscaleUser ?? "").trim()) {
    throw Error("--tailscale requires --tailscale-user <login>");
  }
  if (tailscaleHost && !/^[A-Za-z0-9.-]+$/.test(tailscaleHost.trim())) {
    throw Error(`Invalid --tailscale-host: ${tailscaleHost}`);
  }

  const ensured = token ? { token, tokenFile: path.join(baseHome, GLANCE_TOKEN_FILE) } : ensureGlanceToken(baseHome);
  const feed = createGlanceFeed({ clock, calmMs, pingMs, maxClients });
  const snapshotPath = path.join(baseHome, GLANCE_FILE);
  const snapshotDir = path.dirname(snapshotPath);
  ensurePrivateDir(snapshotDir, baseHome);

  let lastRaw = null;
  const reloadSnapshot = () => {
    const raw = readRegularFileNoFollow(snapshotPath, MAX_SNAPSHOT_READ_BYTES);
    if (!raw) {
      lastRaw = null;
      return feed.setPresent(false);
    }
    feed.setPresent(true);
    // Unchanged, but it may have aged past the limit: the stream then drops its asks too.
    if (raw === lastRaw) return feed.refresh();
    lastRaw = raw;
    try {
      const parsed = JSON.parse(raw);
      return feed.ingest(parsed);
    } catch {
      return false;
    }
  };
  reloadSnapshot();

  let watcher = null;
  let debounce = null;
  try {
    watcher = fs.watch(snapshotDir, () => {
      if (debounce) return;
      debounce = setTimeout(() => { debounce = null; reloadSnapshot(); }, 60);
      debounce.unref?.();
    });
    watcher.on("error", () => {
      try { watcher?.close(); } catch { /* ignore */ }
      watcher = null;
    });
    watcher.unref?.();
  } catch {
    watcher = null;
  }
  const pollTimer = pollMs > 0 ? setInterval(reloadSnapshot, pollMs) : null;
  pollTimer?.unref?.();

  let boundPort = port;

  const handleAnswer = (action, res) => {
    reloadSnapshot();
    if (!feed.answerable) return sendJson(res, 410, { error: STALE_SNAPSHOT_ERROR });
    const reqDir = path.join(baseHome, ASK_REQ_DIR);
    const ansDir = path.join(baseHome, ASK_ANS_DIR);
    const reqPath = path.join(reqDir, `${action.askId}.json`);
    const ansPath = path.join(ansDir, `${action.askId}.json`);

    const raw = readRegularFileNoFollow(reqPath, 32768);
    if (!raw) return sendJson(res, 404, { error: "Pending ask not found" });

    let parsedObj;
    try { parsedObj = JSON.parse(raw); } catch { return sendJson(res, 400, { error: "Corrupt ask file" }); }
    const ask = parsePendingAsk(parsedObj, parsedObj?.terminal);
    if (!ask || ask.id !== action.askId || ask.tool === "AskUserQuestion" || ask.tool === "ExitPlanMode") {
      return sendJson(res, 400, { error: "Ask is not eligible for remote answer" });
    }
    if (!isAskFresh(ask, clock() / 1000)) {
      return sendJson(res, 410, { error: "Pending ask expired" });
    }
    if (!isPidAlive(ask.pid)) {
      try {
        const st = fs.lstatSync(reqPath);
        if (st.isFile() && !st.isSymbolicLink()) fs.unlinkSync(reqPath);
      } catch { /* ignore */ }
      return sendJson(res, 410, { error: "Responder process is no longer running" });
    }

    const payload = JSON.stringify(buildHookDecision({
      provider: ask.provider,
      behavior: action.choice,
      message: action.note ?? "",
    }));
    try {
      writeExclusivePrivate(ansPath, `${payload}\n`, baseHome);
    } catch (err) {
      if (err?.code === "EEXIST") return sendJson(res, 409, { error: "Ask already answered" });
      throw err;
    }
    return sendJson(res, 200, { ok: true, type: "answer", askId: ask.id, behavior: action.choice });
  };

  const handleScreenAnswer = (action, res) => {
    reloadSnapshot();
    if (!feed.answerable) return sendJson(res, 410, { error: STALE_SNAPSHOT_ERROR });
    const current = feed.doc;
    // Only Reviews reads config.js, so the snapshot it wrote is what says approvals are on.
    if (current?.codexApprovals !== true) {
      return sendJson(res, 403, { error: `Codex approvals from Glance are off; set ${CODEX_APPROVALS_SETTING} = true in config.js to allow them` });
    }
    const item = current.items?.find(
      (i) => i?.type === "screen-ask" && i?.answer?.type === "screen-answer" && i?.answer?.askId === action.askId,
    );
    if (!item) return sendJson(res, 410, { error: "Pending screen ask not found or no longer active" });

    const now = clock();

    const parsedId = parseScreenAskId(action.askId);
    if (!parsedId || item.answer.terminal !== parsedId.terminal || item.answer.hash !== parsedId.hash) {
      return sendJson(res, 400, { error: "Screen ask metadata mismatch" });
    }

    const ansDir = path.resolve(baseHome, GLANCE_SCREEN_ANS_DIR);
    const ansPath = path.resolve(ansDir, `${parsedId.askId}.json`);
    const claimedPath = path.resolve(ansDir, `${parsedId.askId}.claimed`);
    if (path.dirname(ansPath) !== ansDir || path.dirname(claimedPath) !== ansDir) {
      return sendJson(res, 400, { error: "Invalid screen ask path" });
    }

    try {
      ensurePrivateDir(ansDir, baseHome);
    } catch {
      return sendJson(res, 400, { error: "Refusing unsafe screen answer directory" });
    }

    try {
      const st = fs.lstatSync(claimedPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return sendJson(res, 400, { error: "Refusing unsafe screen answer target" });
      }
      return sendJson(res, 409, { error: "Screen ask already answered" });
    } catch (err) {
      if (err?.code !== "ENOENT") return sendJson(res, 400, { error: "Refusing unsafe screen answer target" });
    }

    const payload = JSON.stringify({
      askId: parsedId.askId,
      terminal: parsedId.terminal,
      hash: parsedId.hash,
      choice: action.choice,
      at: Math.round(now),
    });
    try {
      writeExclusivePrivate(ansPath, `${payload}\n`, baseHome);
    } catch (err) {
      if (err?.code === "EEXIST") {
        try {
          const st = fs.lstatSync(ansPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            return sendJson(res, 400, { error: "Refusing unsafe screen answer target" });
          }
        } catch { /* fall through to conflict */ }
        return sendJson(res, 409, { error: "Screen ask already answered" });
      }
      throw err;
    }
    return sendJson(res, 200, {
      ok: true,
      type: "screen-answer",
      askId: parsedId.askId,
      terminal: parsedId.terminal,
      choice: action.choice,
    });
  };

  const handleSnooze = async (action, res) => {
    const nowSec = clock() / 1000;
    const until = Math.round(nowSec + action.minutes * 60);
    try {
      await updateSnoozedFile(baseHome, {
        set: {
          id: action.id,
          entry: {
            until,
            kind: "glance",
            untilCi: false,
            since: 0,
            label: action.label || action.id,
          },
        },
      }, { nowSec });
      return sendJson(res, 200, { ok: true, type: "snooze", id: action.id, until });
    } catch (err) {
      return sendJson(res, err?.statusCode ?? 500, { error: err?.message ?? "Snooze store unreadable" });
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostAllowed(req.headers.host, { port: boundPort, tailscale, tailscaleHost })) {
        return sendJson(res, 403, { error: "Host not allowed" });
      }
      const auth = authenticateRequest(req, { token: ensured.token, tailscale, tailscaleUser });
      if (!auth.ok) return sendJson(res, 401, { error: "Unauthorized" });

      const url = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort || 80}`);

      if (req.method === "GET" && url.pathname === "/api/glance") {
        reloadSnapshot();
        if (url.searchParams.get("stream") === "1") {
          feed.attachStream(req, res);
          return;
        }
        const current = feed.doc;
        if (!current) return sendJson(res, 503, { error: "Snapshot not ready" });
        const etag = `"${current.v}:${current.urgent}:${current.suppressAlerts ? 1 : 0}"`;
        if (req.headers["if-none-match"] === etag) {
          setSecurityHeaders(res);
          res.setHeader("ETag", etag);
          res.writeHead(304);
          res.end();
          return;
        }
        return sendJson(res, 200, current, { ETag: etag });
      }

      if (req.method === "POST" && url.pathname === "/api/action") {
        const ct = String(req.headers["content-type"] ?? "").toLowerCase();
        if (!ct.startsWith("application/json")) {
          return sendJson(res, 415, { error: "Content-Type must be application/json" });
        }
        if (!originAllowed(req.headers.origin, { port: boundPort, tailscale, tailscaleHost })) {
          return sendJson(res, 403, { error: "Origin not allowed" });
        }
        let body;
        try {
          body = await readJsonBody(req, GLANCE_ACTION_MAX_BYTES);
        } catch (err) {
          const code = err?.statusCode ?? 400;
          const headers = code === 413 ? { Connection: "close" } : {};
          sendJson(res, code, { error: err?.message ?? "Invalid body" }, headers);
          if (code === 413) res.once("finish", () => { try { req.socket?.destroy(); } catch { /* ignore */ } });
          return;
        }
        const checked = validateGlanceAction(body);
        if (!checked.ok) return sendJson(res, 400, { error: checked.error });
        if (checked.action.type === "answer") return handleAnswer(checked.action, res);
        if (checked.action.type === "screen-answer") return handleScreenAnswer(checked.action, res);
        if (checked.action.type === "snooze") return await handleSnooze(checked.action, res);
      }

      return sendJson(res, 404, { error: "Not found" });
    } catch {
      if (!res.headersSent) sendJson(res, 500, { error: "Internal server error" });
    }
  });

  const listen = () => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const addr = server.address();
      boundPort = typeof addr === "object" && addr ? addr.port : port;
      resolve({ host: "127.0.0.1", port: boundPort, tokenFile: ensured.tokenFile });
    });
  });

  const close = () => new Promise((resolve) => {
    if (debounce) { clearTimeout(debounce); debounce = null; }
    if (pollTimer) clearInterval(pollTimer);
    try { watcher?.close(); } catch { /* ignore */ }
    feed.close();
    server.close(() => resolve());
    server.closeAllConnections?.();
  });

  return { server, feed, listen, close, reloadSnapshot, token: ensured.token, tokenFile: ensured.tokenFile, get port() { return boundPort; } };
}

// A pid's command line: "" once it is gone, undefined when `ps` cannot tell.
export function commandOf(pid) {
  if (!defaultPidAlive(pid)) return "";
  const identity = processIdentity(pid);
  return identity === null ? "" : identity?.command;
}

const cannotTell = (pid) => `Cannot tell whether pid ${pid} is the Glance server because \`ps\` failed; retry shortly`;

export function readPidRecord(homeDir) {
  const pidFile = path.join(path.resolve(homeDir), GLANCE_PID_FILE);
  const raw = readRegularFileNoFollow(pidFile, 4096);
  if (!raw) return null;
  try {
    const rec = JSON.parse(raw);
    return Number.isSafeInteger(rec?.pid) && rec.pid > 0 ? rec : null;
  } catch {
    return null;
  }
}

// Whether the live process wrote the record, whatever its command line: only a server writes in its home's private folder.
// Null when `ps` cannot tell.
export function wroteRecord(rec) {
  const live = processIdentity(rec.pid);
  if (live === undefined) return null;
  const at = (started) => Date.parse(`${started} UTC`);
  return Math.abs(at(rec.started) - at(live?.started)) <= START_DRIFT_MS;
}

// Null when `ps` cannot tell.
function isOurGlanceProcess(pid, homeDir, ps = commandOf) {
  const base = path.resolve(homeDir);
  const output = ps(pid);
  if (output === undefined) return null;
  const cmd = String(output);
  const homeMatch = new RegExp(`--home\\s+${escapeRegex(base)}(?:\\s|$)`).test(cmd);
  return cmd.includes("glance-server.mjs") && /\bserve\b/.test(cmd) && homeMatch;
}

export function glanceStatus({ homeDir = os.homedir(), ps = commandOf } = {}) {
  const base = path.resolve(homeDir);
  const rec = readPidRecord(base);
  const tokenFile = path.join(base, GLANCE_TOKEN_FILE);
  if (!rec) return { running: false, pid: null, port: null, host: "127.0.0.1", tokenFile };
  const ours = isOurGlanceProcess(rec.pid, base, ps);
  if (ours === null) return { running: null, pid: rec.pid, port: rec.port ?? null, host: "127.0.0.1", tokenFile };
  if (!ours) {
    return { running: false, stalePid: rec.pid, pid: null, port: rec.port ?? null, host: "127.0.0.1", tokenFile };
  }
  return {
    running: true,
    pid: rec.pid,
    port: rec.port ?? GLANCE_DEFAULT_PORT,
    host: "127.0.0.1",
    tailscale: Boolean(rec.tailscale),
    tokenFile,
  };
}

export function stopGlanceDaemon({ homeDir = os.homedir(), kill = process.kill, ps = commandOf } = {}) {
  const base = path.resolve(homeDir);
  const pidFile = path.join(base, GLANCE_PID_FILE);
  const rec = readPidRecord(base);
  if (!rec) return { stopped: false, reason: "not-running" };
  const ours = isOurGlanceProcess(rec.pid, base, ps);
  const wrote = ours === false && rec.started ? wroteRecord(rec) : false;
  if (ours === null || wrote === null) throw Error(cannotTell(rec.pid));
  if (wrote) throw Error(`Glance (pid ${rec.pid}) was not started with \`glance start\` for this --home; stop it where it runs`);
  if (!ours) {
    try { fs.unlinkSync(pidFile); } catch { /* ignore */ }
    return { stopped: false, reason: "stale-pid" };
  }
  try {
    kill(rec.pid, "SIGTERM");
  } catch (err) {
    if (err?.code !== "ESRCH") throw err;
  }
  try { fs.unlinkSync(pidFile); } catch { /* ignore */ }
  return { stopped: true, pid: rec.pid, port: rec.port ?? null };
}

export async function startGlanceDaemon({
  homeDir = os.homedir(),
  port = GLANCE_DEFAULT_PORT,
  tailscale = false,
  tailscaleUser = "",
  tailscaleHost = "",
  nodePath = process.execPath,
  env = process.env,
  ps = commandOf,
} = {}) {
  const base = path.resolve(homeDir);
  const current = glanceStatus({ homeDir: base, ps });
  if (current.running === null) throw Error(cannotTell(current.pid));
  if (current.running) return { ...current, alreadyRunning: true };
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw Error(`Invalid port: ${port} (expected 1024..65535)`);
  }
  if (tailscale && !String(tailscaleUser ?? "").trim()) {
    throw Error("--tailscale requires --tailscale-user <login>");
  }
  const { tokenFile } = ensureGlanceToken(base);
  const script = fileURLToPath(import.meta.url);
  const args = [script, "serve", "--home", base, "--port", String(port)];
  if (tailscale) args.push("--tailscale", "--tailscale-user", tailscaleUser.trim());
  if (tailscaleHost) args.push("--tailscale-host", tailscaleHost.trim());

  let spawnError = null;
  let exited = false;
  const child = spawn(nodePath, args, { detached: true, stdio: "ignore", env: { ...env, HOME: base } });
  child.on("error", (err) => { spawnError = err; });
  child.on("exit", () => { exited = true; });
  child.unref();

  // Only the server writes its record: one written from here could replace it.
  const deadline = Date.now() + START_WAIT_MS;
  while (!exited && Date.now() < deadline) {
    if (spawnError) throw spawnError;
    if (child.pid) {
      const rec = readPidRecord(base);
      if (rec && rec.pid === child.pid) {
        return { running: true, pid: rec.pid, port: rec.port, host: "127.0.0.1", tailscale: Boolean(rec.tailscale), tokenFile };
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (spawnError) throw spawnError;
  throw Error(exited ? `Glance daemon exited before binding 127.0.0.1:${port}` : "Glance did not confirm its start; check `glance status`");
}

const USAGE = "Usage: relevo-glance <start|stop|status|serve|forward> [--port <n>] [--tailscale --tailscale-user <login> [--tailscale-host <host>]] [--home <dir>]";

function parseArgs(argv, env = process.env) {
  const [sub = "status", ...rest] = argv;
  const opts = {
    sub,
    homeDir: path.resolve(env.HOME || os.homedir()),
    port: Number(env.RELEVO_GLANCE_PORT || GLANCE_DEFAULT_PORT),
    tailscale: false,
    tailscaleUser: "",
    tailscaleHost: "",
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--home" && rest[i + 1]) opts.homeDir = path.resolve(rest[++i]);
    else if (a === "--port" && rest[i + 1]) opts.port = Number(rest[++i]);
    else if (a === "--tailscale") opts.tailscale = true;
    else if (a === "--tailscale-user" && rest[i + 1]) opts.tailscaleUser = rest[++i];
    else if (a === "--tailscale-host" && rest[i + 1]) opts.tailscaleHost = rest[++i];
    else if (a === "--help" || a === "-h") { opts.sub = "help"; return opts; }
    else throw Error(`Unknown option: ${a}`);
  }
  return opts;
}

export async function runGlanceCli(argv, { log = console.log, env = process.env } = {}) {
  if (argv[0] === "forward") {
    const { runGlanceForwardCli } = await import("./glance-forward.mjs");
    return runGlanceForwardCli(argv.slice(1), { log, env });
  }
  let opts;
  try { opts = parseArgs(argv, env); } catch (err) { log(`glance: ${err.message}`); return 2; }
  if (opts.sub === "help" || opts.sub === "--help" || opts.sub === "-h") {
    log(USAGE);
    return 0;
  }
  try {
    if (opts.sub === "serve") {
      const instance = createGlanceServer(opts);
      const info = await instance.listen();
      const pidFile = path.join(opts.homeDir, GLANCE_PID_FILE);
      const record = { pid: process.pid, port: info.port, host: info.host, tailscale: opts.tailscale, startedAt: Date.now() };
      const writeRecord = (started) => writeAtomicPrivate(pidFile, `${JSON.stringify({ ...record, started })}\n`, opts.homeDir);
      const started = selfProcessIdentity()?.started;
      writeRecord(started);
      // `ps` can fail once: without its start time, the forwarder would refuse this server for as long as it runs.
      // Retrying depends on what was written, not on asking `ps` again: it may work by then, with the record still undated.
      const retryStarted = (delay) => setTimeout(() => {
        try {
          if (readPidRecord(opts.homeDir)?.pid !== process.pid) return;
          const found = selfProcessIdentity()?.started;
          if (found) { writeRecord(found); return; }
        } catch { /* try again */ }
        retryStarted(Math.min(10_000, delay * 2));
      }, delay).unref();
      if (!started) retryStarted(1000);
      const shutdown = () => {
        try {
          const rec = readPidRecord(opts.homeDir);
          if (rec?.pid === process.pid) fs.unlinkSync(pidFile);
        } catch { /* ignore */ }
        instance.close().finally(() => process.exit(0));
      };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
      log(`Glance listening on http://${info.host}:${info.port} (token: ${info.tokenFile})`);
      return 0;
    }
    if (opts.sub === "start") {
      const res = await startGlanceDaemon({ ...opts, env });
      log(res.alreadyRunning
        ? `Glance already running on http://${res.host}:${res.port} (pid ${res.pid})`
        : `Glance started on http://${res.host}:${res.port} (pid ${res.pid}, token: ${res.tokenFile})`);
      return 0;
    }
    if (opts.sub === "stop") {
      const res = stopGlanceDaemon({ homeDir: opts.homeDir });
      log(res.stopped ? `Glance stopped (pid ${res.pid})` : "Glance is not running");
      return 0;
    }
    if (opts.sub === "status") {
      const res = glanceStatus({ homeDir: opts.homeDir });
      if (res.running === null) throw Error(cannotTell(res.pid));
      log(res.running
        ? `Glance running on http://${res.host}:${res.port} (pid ${res.pid}, tailscale: ${res.tailscale ? "on" : "off"}, token: ${res.tokenFile})`
        : "Glance is not running");
      return res.running ? 0 : 1;
    }
    log(USAGE);
    return 2;
  } catch (err) {
    log(`glance: ${err.message}`);
    return 1;
  }
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();

if (isEntrypoint) {
  runGlanceCli(process.argv.slice(2))
    .then((code) => { if (code !== 0) process.exitCode = code; })
    .catch((err) => { console.error(`glance: ${err?.message ?? err}`); process.exitCode = 1; });
}
