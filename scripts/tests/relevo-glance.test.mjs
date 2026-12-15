import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout, clearTimeout } from "node:timers";
import { URL, fileURLToPath } from "node:url";
import { ASK_ANS_DIR, ASK_REQ_DIR } from "../../mods/relevo/lib/asks.js";
import {
  CLAIM_SCREEN_ANSWER_SCRIPT,
  CODEX_APPROVALS_SETTING,
  GLANCE_ASK_BODY_MAX,
  GLANCE_ASK_STALE_MS,
  GLANCE_FILE,
  GLANCE_FORWARD_CONFIG_FILE,
  GLANCE_FORWARD_PID_FILE,
  GLANCE_FORWARD_STATE_FILE,
  GLANCE_PID_FILE,
  GLANCE_SCREEN_ANS_DIR,
  GLANCE_SCREEN_ASK_TTL_MS,
  GLANCE_TOKEN_FILE,
  READ_SCREEN_ANSWERS_SCRIPT,
  REMOVE_SCREEN_ANSWER_SCRIPT,
  buildGlanceSnapshot,
  codexScreenAsk,
  parseScreenAnswers,
} from "../../mods/relevo/lib/glance.js";
import { readPrompt } from "../../mods/relevo/lib/prompt.js";
import { createGlanceServer, ensureGlanceToken, glanceStatus, startGlanceDaemon, stopGlanceDaemon } from "../../mods/relevo/runtime/glance-server.mjs";
import {
  buildForwardDaemonArgs,
  clampMaxPerMinute,
  createAlertTracker,
  createGlanceForwarder,
  createRateLimiter,
  forwardStatus,
  parseWebhookHeaders,
  readForwardConfig,
  saveForwardConfig,
  sendWebhookAlert,
  startForwardDaemon,
  stopForwardDaemon,
  validateWebhookUrl,
} from "../../mods/relevo/runtime/glance-forward.mjs";
import { selfProcessIdentity } from "../../mods/relevo/runtime/process.mjs";
import { main as relevoMain } from "../relevo.mjs";

// A server the test itself runs has no glance-server process to find.
const servedOn = (port) => () => ({ pid: process.pid, started: selfProcessIdentity().started, port });

function mkHome() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "relevo-glance-test-")));
}

function req(port, urlPath, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    r.on("error", reject);
    if (body !== null) r.write(body);
    r.end();
  });
}

function openSse(port, token) {
  return new Promise((resolve, reject) => {
    const events = [];
    let buf = "";
    const waiters = [];
    const flushWaiters = () => {
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(events)) {
          const w = waiters.splice(i, 1)[0];
          clearTimeout(w.timer);
          w.resolve([...events]);
        }
      }
    };
    const r = http.request({
      host: "127.0.0.1",
      port,
      path: "/api/glance?stream=1",
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n\n")) !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLine = raw.split("\n").find((l) => l.startsWith("data: "));
          if (dataLine) events.push(JSON.parse(dataLine.slice(6)));
          flushWaiters();
        }
      });
      resolve({
        status: res.statusCode,
        headers: res.headers,
        events,
        waitFor(pred, timeoutMs = 2000) {
          if (pred(events)) return Promise.resolve([...events]);
          return new Promise((resW, rejW) => {
            const timer = setTimeout(() => rejW(Error(`SSE timeout (${events.length} events)`)), timeoutMs);
            waiters.push({ pred, resolve: resW, timer });
          });
        },
        close() { r.destroy(); },
      });
    });
    r.on("error", reject);
    r.end();
  });
}

test("Glance server rejects non-loopback host, DNS-rebinding Host, and enforces Bearer + Tailscale pinning + ETag 304", async () => {
  const homeDir = mkHome();
  try {
    assert.throws(() => createGlanceServer({ homeDir, host: "0.0.0.0", port: 0 }), /127\.0\.0\.1/);
    assert.throws(() => createGlanceServer({ homeDir, tailscale: true, port: 0 }), /--tailscale-user/);

    // Corrupt regular token file is recovered automatically.
    const tokenPath = path.join(homeDir, GLANCE_TOKEN_FILE);
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tokenPath, "bad\n", { mode: 0o644 });
    const recovered = ensureGlanceToken(homeDir);
    assert.match(recovered.token, /^[0-9a-f]{64}$/);
    assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);

    let now = 1_750_000_000_000;
    const srv = createGlanceServer({ homeDir, port: 0, clock: () => now, pollMs: 0, pingMs: 0 });
    const { port } = await srv.listen();
    try {
      // DNS rebinding Host header rejected BEFORE auth even with valid Bearer token.
      assert.equal((await req(port, "/api/glance", {
        headers: { Host: `rebind.evil.test:${port}`, Authorization: `Bearer ${srv.token}` },
      })).status, 403);

      // Missing/wrong auth -> 401; Tailscale header alone never authenticates.
      assert.equal((await req(port, "/api/glance")).status, 401);
      assert.equal((await req(port, "/api/glance", { headers: { Authorization: "Bearer wrong" } })).status, 401);
      assert.equal((await req(port, "/api/glance", { headers: { "Tailscale-User-Login": "alice@example.com" } })).status, 401);

      // Before first snapshot -> 503.
      const before = await req(port, "/api/glance", { headers: { Authorization: `Bearer ${srv.token}` } });
      assert.equal(before.status, 503);
      assert.equal(before.headers["x-content-type-options"], "nosniff");
      assert.equal(before.headers["cache-control"], "no-store");
      assert.equal(before.headers["access-control-allow-origin"], undefined);

      // Write snapshot -> 200 + ETag -> 304 on If-None-Match.
      const snap = buildGlanceSnapshot({ now, entries: [{ id: "in-s1:t1", turn: "me", title: "app", text: "1 file" }] });
      fs.writeFileSync(path.join(homeDir, GLANCE_FILE), JSON.stringify(snap), { mode: 0o600 });
      srv.reloadSnapshot();
      const first = await req(port, "/api/glance", { headers: { Authorization: `Bearer ${srv.token}` } });
      assert.equal(first.status, 200);
      assert.equal(first.json.counts.needs, 1);
      assert.ok(first.headers.etag);

      const cached = await req(port, "/api/glance", {
        headers: { Authorization: `Bearer ${srv.token}`, "If-None-Match": first.headers.etag },
      });
      assert.equal(cached.status, 304);
    } finally {
      await srv.close();
    }

    // Tailscale mode requires BOTH Bearer token AND matching Tailscale-User-Login (plus pinned Host).
    const tsSrv = createGlanceServer({
      homeDir,
      port: 0,
      tailscale: true,
      tailscaleUser: "alice@example.com",
      tailscaleHost: "mac-mini.tailnet.ts.net",
      pollMs: 0,
      pingMs: 0,
    });
    const { port: tsPort } = await tsSrv.listen();
    try {
      // Header alone without Bearer -> 401 (prevents local process spoofing).
      assert.equal((await req(tsPort, "/api/glance", {
        headers: { Host: "mac-mini.tailnet.ts.net", "Tailscale-User-Login": "alice@example.com" },
      })).status, 401);
      // Bearer alone without Tailscale-User-Login -> 401.
      assert.equal((await req(tsPort, "/api/glance", {
        headers: { Host: "mac-mini.tailnet.ts.net", Authorization: `Bearer ${tsSrv.token}` },
      })).status, 401);
      // Wrong Tailscale user -> 401.
      assert.equal((await req(tsPort, "/api/glance", {
        headers: { Host: "mac-mini.tailnet.ts.net", Authorization: `Bearer ${tsSrv.token}`, "Tailscale-User-Login": "bob@example.com" },
      })).status, 401);
      // Unpinned other .ts.net host -> 403.
      assert.equal((await req(tsPort, "/api/glance", {
        headers: { Host: "other.tailnet.ts.net", Authorization: `Bearer ${tsSrv.token}`, "Tailscale-User-Login": "alice@example.com" },
      })).status, 403);
      // Bearer + matching Tailscale-User-Login + pinned Host -> 200.
      assert.equal((await req(tsPort, "/api/glance", {
        headers: { Host: "mac-mini.tailnet.ts.net", Authorization: `Bearer ${tsSrv.token}`, "Tailscale-User-Login": "Alice@Example.com" },
      })).status, 200);
    } finally {
      await tsSrv.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Glance SSE stream pushes urgent immediately, defers routine updates across real time, and suppresses desktop alerts", async () => {
  const homeDir = mkHome();
  try {
    let now = 1_750_000_000_000;
    const srv = createGlanceServer({ homeDir, port: 0, clock: () => now, calmMs: 160, pollMs: 0, pingMs: 0, maxClients: 1 });
    const { port } = await srv.listen();
    const writeSnap = (opts) => {
      const doc = buildGlanceSnapshot({ now, ...opts });
      fs.writeFileSync(path.join(homeDir, GLANCE_FILE), JSON.stringify(doc), { mode: 0o600 });
      srv.reloadSnapshot();
      return doc;
    };

    try {
      writeSnap({ windowVisible: true, lastVisibleAt: now, entries: [] });
      const sse = await openSse(port, srv.token);
      try {
        assert.equal(sse.status, 200);
        const initial = await sse.waitFor((e) => e.length >= 1);
        assert.equal(initial[0].counts.needs, 0);

        // Max client cap enforced (maxClients: 1).
        const second = await req(port, "/api/glance?stream=1", { headers: { Authorization: `Bearer ${srv.token}` } });
        assert.equal(second.status, 503);

        // New alert arrives while desktop window is visible -> pushed immediately (count moved), alert: false.
        now += 1000;
        writeSnap({
          windowVisible: true,
          lastVisibleAt: now,
          asks: [{ id: "t1.1.77", terminal: "t1", provider: "claude", pid: 77, tool: "Bash", input: { command: "echo hi" }, at: now / 1000 }],
        });
        const afterVisible = await sse.waitFor((e) => e.length >= 2);
        assert.equal(afterVisible[1].items[0].key, "ask:t1.1.77");
        assert.equal(afterVisible[1].items[0].alert, false);

        // Routine quota + working change -> must stay deferred after real 60ms wait, then arrive after calmMs.
        now += 10;
        writeSnap({
          windowVisible: false,
          lastVisibleAt: now - 30_000,
          asks: [{ id: "t1.1.77", terminal: "t1", provider: "claude", pid: 77, tool: "Bash", input: { command: "echo hi" }, at: now / 1000 }],
          runs: [{ id: "r1", title: "Work", state: "running", turn: "flight", updatedAt: now }],
          quotas: { personal: { h5: { pct: 42 } } },
        });
        await new Promise((r) => setTimeout(r, 60));
        assert.equal(sse.events.length, 2, "routine change stayed deferred during calm window");
        now += 200;
        const afterCalm = await sse.waitFor((e) => e.length >= 3, 1000);
        assert.equal(afterCalm[2].usage?.used, 42);
        assert.equal(afterCalm[2].counts.working, 1);

        // New alert arrives while desktop window is unseen (>15s ago) -> pushed immediately with alert: true.
        now += 500;
        writeSnap({
          windowVisible: false,
          lastVisibleAt: now - 30_000,
          asks: [
            { id: "t1.1.77", terminal: "t1", provider: "claude", pid: 77, tool: "Bash", input: { command: "echo hi" }, at: now / 1000 },
            { id: "t2.2.88", terminal: "t2", provider: "claude", pid: 88, tool: "Bash", input: { command: "git status" }, at: now / 1000 },
          ],
        });
        const afterUnseen = await sse.waitFor((e) => e.length >= 4);
        const seenItem = afterUnseen[3].items.find((i) => i.key === "ask:t1.1.77");
        const unseenItem = afterUnseen[3].items.find((i) => i.key === "ask:t2.2.88");
        assert.equal(seenItem.alert, false, "still muted for alert seen on desktop");
        assert.equal(unseenItem.alert, true, "alerts arriving while unseen notify");

        // Stale windowVisible snapshot flips to false automatically on GET once grace expires.
        writeSnap({ windowVisible: true, lastVisibleAt: now, entries: [] });
        now += 40_000;
        const staleGet = await req(port, "/api/glance", { headers: { Authorization: `Bearer ${srv.token}` } });
        assert.equal(staleGet.json.windowVisible, false);
        assert.equal(staleGet.json.suppressAlerts, false);
      } finally {
        sse.close();
      }
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("POST /api/action handles WP1 answer (live PID, no double-answer, dead PID 410, symlink reject) and safe snooze", async () => {
  const homeDir = mkHome();
  try {
    let now = 1_750_000_000_000;
    const alive = new Set([12345]);
    const srv = createGlanceServer({
      homeDir,
      port: 0,
      clock: () => now,
      pollMs: 0,
      pingMs: 0,
      isPidAlive: (pid) => alive.has(pid),
    });
    const { port } = await srv.listen();
    const post = (body, extraHeaders = {}) => req(port, "/api/action", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${srv.token}`,
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

    try {
      // Security rejections: non-JSON, disallowed Origin, oversized payload, disallowed action.
      assert.equal((await post("{}", { "Content-Type": "text/plain" })).status, 415);
      assert.equal((await post({ type: "snooze", id: "in-s1:t1" }, { Origin: "https://evil.example" })).status, 403);
      assert.equal((await post("x".repeat(5000))).status, 413);
      assert.equal((await post({ type: "send", text: "ls" })).status, 400);

      // Answers need a snapshot Reviews is still rewriting.
      fs.writeFileSync(path.join(homeDir, GLANCE_FILE), JSON.stringify(buildGlanceSnapshot({ now })), { mode: 0o600 });

      // Prepare live req file that is already 120s old but still well before its 590s expiresAt.
      const reqDir = path.join(homeDir, ASK_REQ_DIR);
      fs.mkdirSync(reqDir, { recursive: true, mode: 0o700 });
      const askId = "t1.1750000000.12345";
      fs.writeFileSync(path.join(reqDir, `${askId}.json`), JSON.stringify({
        id: askId,
        terminal: "t1",
        provider: "claude",
        pid: 12345,
        tool: "Bash",
        input: { command: "npm test" },
        at: now / 1000 - 120,
        expiresAt: now / 1000 + 470,
      }), { mode: 0o600 });

      // Valid allow answer -> writes WP1 ans/<id>.json even past the old 55s/120s window.
      const ok = await post({ type: "answer", askId, choice: "allow" });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.ok, true);
      const ansFile = path.join(homeDir, ASK_ANS_DIR, `${askId}.json`);
      const decision = JSON.parse(fs.readFileSync(ansFile, "utf8"));
      assert.equal(decision.hookSpecificOutput.decision.behavior, "allow");

      // Duplicate answer -> 409 Conflict.
      assert.equal((await post({ type: "answer", askId, choice: "deny" })).status, 409);

      // Expired ask (now > expiresAt) -> 410 Gone.
      const expiredId = "t1.1749999000.12345";
      fs.writeFileSync(path.join(reqDir, `${expiredId}.json`), JSON.stringify({
        id: expiredId,
        terminal: "t1",
        provider: "claude",
        pid: 12345,
        tool: "Bash",
        input: { command: "npm test" },
        at: now / 1000 - 595,
        expiresAt: now / 1000 - 5,
      }), { mode: 0o600 });
      assert.equal((await post({ type: "answer", askId: expiredId, choice: "allow" })).status, 410);

      // Dead PID -> 410 Gone and cleans up stale req.
      const deadId = "t2.1750000000.99999";
      const deadReq = path.join(reqDir, `${deadId}.json`);
      fs.writeFileSync(deadReq, JSON.stringify({
        id: deadId, terminal: "t2", provider: "claude", pid: 99999, tool: "Bash", input: { command: "pwd" }, at: now / 1000,
      }), { mode: 0o600 });
      assert.equal((await post({ type: "answer", askId: deadId, choice: "allow" })).status, 410);
      assert.equal(fs.existsSync(deadReq), false);

      // Symlinked req file -> refused (404).
      const outside = path.join(homeDir, "outside.json");
      fs.writeFileSync(outside, JSON.stringify({
        id: "t3.1750000000.12345", terminal: "t3", provider: "claude", pid: 12345, tool: "Bash", input: { command: "pwd" }, at: now / 1000,
      }));
      fs.symlinkSync(outside, path.join(reqDir, "t3.1750000000.12345.json"));
      assert.equal((await post({ type: "answer", askId: "t3.1750000000.12345", choice: "allow" })).status, 404);

      // Snooze action -> writes snoozed.json atomically.
      const snz = await post({ type: "snooze", id: "pr-https://github.com/org/app/pull/7", minutes: 60, label: "app #7" });
      assert.equal(snz.status, 200);
      const snoozePath = path.join(homeDir, ".local/state/relevo/snoozed.json");
      const snoozed = JSON.parse(fs.readFileSync(snoozePath, "utf8"));
      assert.equal(snoozed["pr-https://github.com/org/app/pull/7"].label, "app #7");
      assert.equal(snoozed["pr-https://github.com/org/app/pull/7"].until, Math.round(now / 1000 + 3600));

      // Corrupt snoozed.json -> returns 500 and NEVER silently wipes the file.
      fs.writeFileSync(snoozePath, "{corrupt", { mode: 0o600 });
      assert.equal((await post({ type: "snooze", id: "in-s1:t2", minutes: 30 })).status, 500);
      assert.equal(fs.readFileSync(snoozePath, "utf8"), "{corrupt");
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Glance daemon status/stop enforces exact --home boundary and integrates cleanly with relevo.mjs", async () => {
  const homeDir = mkHome();
  try {
    const pidFile = path.join(homeDir, GLANCE_PID_FILE);
    fs.mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(pidFile, JSON.stringify({ pid: 44444, port: 7790, host: "127.0.0.1", tailscale: false }), { mode: 0o600 });

    // Prefix collision (--home <homeDir>-other) must NOT match or kill another home's daemon!
    let killed = null;
    const prefixCollision = stopGlanceDaemon({
      homeDir,
      ps: () => `node /app/mods/relevo/runtime/glance-server.mjs serve --home ${homeDir}-other --port 7790`,
      kill: (pid, sig) => { killed = [pid, sig]; },
    });
    assert.equal(prefixCollision.stopped, false);
    assert.equal(prefixCollision.reason, "stale-pid");
    assert.equal(killed, null);
    assert.equal(fs.existsSync(pidFile), false);

    // Matching glance-server serve command -> reported running and killed cleanly.
    fs.writeFileSync(pidFile, JSON.stringify({ pid: 55555, port: 7791, host: "127.0.0.1", tailscale: true }), { mode: 0o600 });
    const psMatch = () => `node /app/mods/relevo/runtime/glance-server.mjs serve --home ${homeDir} --port 7791`;
    const st = glanceStatus({ homeDir: `${homeDir}/`, ps: psMatch });
    assert.equal(st.running, true);
    assert.equal(st.port, 7791);
    assert.equal(st.tailscale, true);

    const stopped = stopGlanceDaemon({ homeDir, ps: psMatch, kill: (pid, sig) => { killed = [pid, sig]; } });
    assert.equal(stopped.stopped, true);
    assert.deepEqual(killed, [55555, "SIGTERM"]);

    // `relevo.mjs glance --help`, `status`, and invalid port return clean exit codes without throwing.
    const helpLines = [];
    assert.equal(await relevoMain(["glance", "--help"], { log: (l) => helpLines.push(l), env: { HOME: homeDir } }), 0);
    assert.ok(helpLines.some((l) => l.includes("relevo-glance")));

    const errLines = [];
    assert.equal(await relevoMain(["glance", "start", "--port", "80", "--home", homeDir], { log: (l) => errLines.push(l), env: { HOME: homeDir } }), 1);
    assert.ok(errLines.some((l) => l.includes("Invalid port")));

    const statusLines = [];
    assert.equal(await relevoMain(["glance", "status", "--home", homeDir], { log: (l) => statusLines.push(l), env: { HOME: homeDir } }), 1);
    assert.ok(statusLines.some((l) => l.includes("Glance is not running")));
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("concurrent Glance snoozes and runtime CLI snooze-update serialize with zero lost updates and preserve corrupt files", async () => {
  const homeDir = mkHome();
  const appHome = path.join(homeDir, ".config", "herdr-app");
  fs.mkdirSync(appHome, { recursive: true, mode: 0o700 });
  const cliPath = fileURLToPath(new URL("../../mods/relevo/runtime/cli.mjs", import.meta.url));
  const now = 1_750_000_000_000;
  const nowSec = now / 1000;

  const runCli = (payload) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, "--home", appHome, "command", JSON.stringify(payload)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });

  const srv = createGlanceServer({ homeDir, port: 0, clock: () => now, pollMs: 0, pingMs: 0 });
  const { port } = await srv.listen();
  try {
    const postSnooze = (id, label) => req(port, "/api/action", {
      method: "POST",
      headers: { Authorization: `Bearer ${srv.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ type: "snooze", id, minutes: 60, label }),
    });

    const glanceBatch = Array.from({ length: 10 }, (_, i) =>
      postSnooze(`pr-https://github.com/org/app/pull/${i + 1}`, `glance #${i + 1}`));
    const cliBatch = Array.from({ length: 10 }, (_, i) =>
      runCli({
        action: "snooze-update",
        homeDir,
        now: nowSec,
        set: {
          id: `pr-https://github.com/org/app/pull/${i + 101}`,
          entry: { until: Math.round(nowSec + 3600), kind: "30m", untilCi: false, since: 0, label: `reviews #${i + 101}` },
        },
      }));

    const [glanceResults, cliResults] = await Promise.all([Promise.all(glanceBatch), Promise.all(cliBatch)]);
    for (const r of glanceResults) assert.equal(r.status, 200, `glance snooze failed: ${r.text}`);
    for (const r of cliResults) assert.equal(r.code, 0, `cli snooze-update failed: ${r.stdout} ${r.stderr}`);

    const snoozePath = path.join(homeDir, ".local/state/relevo/snoozed.json");
    assert.equal(fs.statSync(snoozePath).mode & 0o777, 0o600);
    const saved = JSON.parse(fs.readFileSync(snoozePath, "utf8"));
    assert.equal(Object.keys(saved).length, 20);
    for (let i = 1; i <= 10; i++) {
      assert.equal(saved[`pr-https://github.com/org/app/pull/${i}`]?.label, `glance #${i}`);
      assert.equal(saved[`pr-https://github.com/org/app/pull/${i + 100}`]?.label, `reviews #${i + 100}`);
    }

    // Corrupt snoozed.json is preserved by both Glance and runtime CLI.
    fs.writeFileSync(snoozePath, "{corrupt", { mode: 0o600 });
    assert.equal((await postSnooze("in-s1:t9", "t9")).status, 500);
    const cliCorrupt = await runCli({
      action: "snooze-update",
      homeDir,
      now: nowSec,
      set: { id: "in-s1:t9", entry: { until: Math.round(nowSec + 3600), label: "t9" } },
    });
    assert.equal(cliCorrupt.code, 1);
    assert.equal(fs.readFileSync(snoozePath, "utf8"), "{corrupt");

    // Symlinked snoozed.json is rejected without touching target.
    const outside = path.join(homeDir, "outside-snooze.json");
    fs.writeFileSync(outside, '{"keep":true}');
    fs.unlinkSync(snoozePath);
    fs.symlinkSync(outside, snoozePath);
    assert.equal((await postSnooze("in-s1:t10", "t10")).status, 500);
    assert.equal((await runCli({ action: "snooze-update", homeDir, now: nowSec, del: "in-s1:t10" })).code, 1);
    assert.equal(fs.readFileSync(outside, "utf8"), '{"keep":true}');
  } finally {
    await srv.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("POST /api/action handles screen-answer (0600 exclusive write, 409 duplicate, 410 unknown/expired/truncated, symlink reject)", async () => {
  const homeDir = mkHome();
  try {
    let now = 1_750_000_000_000;
    const srv = createGlanceServer({ homeDir, port: 0, clock: () => now, pollMs: 0, pingMs: 0 });
    const { port } = await srv.listen();
    const post = (body) => req(port, "/api/action", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${srv.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    const codexPrompt = (cmd) => Object.assign(readPrompt([
      "  Would you like to run the following command?",
      "  Reason: check",
      `  $ ${cmd}`,
      "› 1. Yes, proceed (y)",
      "  2. Yes, and don't ask again for commands that start with npm test (p)",
      "  3. No, and tell Codex what to do differently (esc)",
    ].join("\n")), { blockedAt: 1000 });

    try {
      const activeAsk = codexScreenAsk("t1", codexPrompt("npm test"), { repo: "app", at: now / 1000 });
      const truncatedAsk = codexScreenAsk("t2", codexPrompt(`echo ${"x".repeat(GLANCE_ASK_BODY_MAX + 50)}`), { repo: "app", at: now / 1000 });
      const symAsk = codexScreenAsk("t3", codexPrompt("git status"), { repo: "app", at: now / 1000 });
      assert.ok(activeAsk && truncatedAsk && symAsk);

      // Before snapshot exists -> 410 Gone.
      assert.equal((await post({ type: "screen-answer", askId: activeAsk.id, choice: "allow" })).status, 410);

      // Publish live snapshot containing activeAsk, truncatedAsk (read-only), and symAsk.
      const snap = buildGlanceSnapshot({ now, codexApprovals: true, screenAsks: [activeAsk, truncatedAsk, symAsk] });
      fs.writeFileSync(path.join(homeDir, GLANCE_FILE), JSON.stringify(snap), { mode: 0o600 });

      // Valid active screen-ask -> 200 and writes 0600 JSON file in screen-ans/ without touching ask-hook/.
      const ok = await post({ type: "screen-answer", askId: activeAsk.id, choice: "allow" });
      assert.equal(ok.status, 200);
      assert.equal(ok.json.ok, true);
      assert.equal(ok.json.type, "screen-answer");
      assert.equal(ok.json.askId, activeAsk.id);
      assert.equal(ok.json.choice, "allow");

      const ansDir = path.join(homeDir, GLANCE_SCREEN_ANS_DIR);
      const ansFile = path.join(ansDir, `${activeAsk.id}.json`);
      assert.equal(fs.statSync(ansDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(ansFile).mode & 0o777, 0o600);
      const saved = JSON.parse(fs.readFileSync(ansFile, "utf8"));
      assert.deepEqual(saved, {
        askId: activeAsk.id,
        terminal: "t1",
        hash: activeAsk.hash,
        choice: "allow",
        at: now,
      });
      assert.equal(fs.existsSync(path.join(homeDir, ASK_REQ_DIR)), false, "never writes to ask-hook/req/");

      // Duplicate answer -> 409 Conflict; original file untouched.
      const dup = await post({ type: "screen-answer", askId: activeAsk.id, choice: "deny" });
      assert.equal(dup.status, 409);
      assert.equal(JSON.parse(fs.readFileSync(ansFile, "utf8")).choice, "allow");

      // Truncated screen-ask (no answer object in snapshot) -> 410 Gone.
      assert.equal((await post({ type: "screen-answer", askId: truncatedAsk.id, choice: "allow" })).status, 410);

      // Unknown askId -> 410 Gone.
      assert.equal((await post({ type: "screen-answer", askId: "t9.0123456789abcdef01234567", choice: "allow" })).status, 410);

      // Pre-planted symlink at screen-ans/<askId>.json -> rejected (400), target file untouched.
      const outside = path.join(homeDir, "outside-screen-ans.json");
      fs.writeFileSync(outside, '{"untouched":true}');
      const symLinkPath = path.join(ansDir, `${symAsk.id}.json`);
      fs.symlinkSync(outside, symLinkPath);
      const symRes = await post({ type: "screen-answer", askId: symAsk.id, choice: "deny" });
      assert.equal(symRes.status, 400);
      assert.equal(fs.readFileSync(outside, "utf8"), '{"untouched":true}');

      // Real sh scripts read only regular non-symlink answer files and atomically claim into .claimed tombstones.
      const readSh = spawnSync("sh", ["-c", READ_SCREEN_ANSWERS_SCRIPT, "sh", ansDir], { encoding: "utf8" });
      assert.equal(readSh.status, 0);
      const parsed = parseScreenAnswers(readSh.stdout);
      assert.equal(parsed.length, 1, "symlinked json file is skipped by READ_SCREEN_ANSWERS_SCRIPT");
      assert.equal(parsed[0].valid, true);
      assert.equal(parsed[0].askId, activeAsk.id);
      assert.equal(parsed[0].choice, "allow");

      const claimSym = spawnSync("sh", ["-c", CLAIM_SCREEN_ANSWER_SCRIPT, "sh", ansDir, `${symAsk.id}.json`, `${symAsk.id}.claimed`], { encoding: "utf8" });
      assert.notEqual(claimSym.status, 0, "CLAIM_SCREEN_ANSWER_SCRIPT refuses symlinks");
      assert.equal(fs.lstatSync(symLinkPath).isSymbolicLink(), true);

      const claimReal = spawnSync("sh", ["-c", CLAIM_SCREEN_ANSWER_SCRIPT, "sh", ansDir, `${activeAsk.id}.json`, `${activeAsk.id}.claimed`], { encoding: "utf8" });
      assert.equal(claimReal.status, 0, "CLAIM_SCREEN_ANSWER_SCRIPT atomically claims regular file");
      assert.equal(fs.existsSync(ansFile), false);
      assert.equal(fs.existsSync(path.join(ansDir, `${activeAsk.id}.claimed`)), true);

      // Even after .json is claimed and before snapshot refreshes, retries still receive 409 Conflict via .claimed tombstone.
      assert.equal((await post({ type: "screen-answer", askId: activeAsk.id, choice: "deny" })).status, 409);

      const rmSym = spawnSync("sh", ["-c", REMOVE_SCREEN_ANSWER_SCRIPT, "sh", ansDir, `${symAsk.id}.json`], { encoding: "utf8" });
      assert.equal(rmSym.status, 0);
      assert.equal(fs.lstatSync(symLinkPath).isSymbolicLink(), true, "REMOVE_SCREEN_ANSWER_SCRIPT refuses to unlink symlinks");

      // Expired Glance snapshot (past GLANCE_SCREEN_ASK_TTL_MS) -> 410 Gone even while item is still listed.
      const staleAsk = codexScreenAsk("t4", codexPrompt("git diff"), { repo: "app", at: now / 1000 });
      const freshSnap = buildGlanceSnapshot({ now, codexApprovals: true, screenAsks: [staleAsk] });
      fs.writeFileSync(path.join(homeDir, GLANCE_FILE), JSON.stringify(freshSnap), { mode: 0o600 });
      now += GLANCE_SCREEN_ASK_TTL_MS + 1000;
      assert.equal((await post({ type: "screen-answer", askId: staleAsk.id, choice: "allow" })).status, 410);

      // Snapshot updated without activeAsk (cleared/expired) -> 410 Gone.
      const cleared = buildGlanceSnapshot({ now: now + 5000, codexApprovals: true, screenAsks: [] });
      fs.writeFileSync(path.join(homeDir, GLANCE_FILE), JSON.stringify(cleared), { mode: 0o600 });
      assert.equal((await post({ type: "screen-answer", askId: symAsk.id, choice: "allow" })).status, 410);

      // Symlinked screen-ans directory -> 400 (not 500).
      const liveAsk = codexScreenAsk("t5", codexPrompt("npm run lint"), { repo: "app", at: now / 1000 });
      const liveSnap = buildGlanceSnapshot({ now, codexApprovals: true, screenAsks: [liveAsk] });
      fs.writeFileSync(path.join(homeDir, GLANCE_FILE), JSON.stringify(liveSnap), { mode: 0o600 });
      const decoyDir = path.join(homeDir, "decoy-screen-ans");
      fs.mkdirSync(decoyDir, { mode: 0o700 });
      fs.rmSync(ansDir, { recursive: true, force: true });
      fs.symlinkSync(decoyDir, ansDir);
      assert.equal((await post({ type: "screen-answer", askId: liveAsk.id, choice: "allow" })).status, 400);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("with Codex approvals off, the feed and stream carry no Codex command and Allow/Deny is refused", async () => {
  const homeDir = mkHome();
  try {
    const now = 1_750_000_000_000;
    const srv = createGlanceServer({ homeDir, port: 0, clock: () => now, pollMs: 0, pingMs: 0 });
    const { port } = await srv.listen();
    const auth = { Authorization: `Bearer ${srv.token}` };
    const post = (body) => req(port, "/api/action", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const prompt = Object.assign(readPrompt([
      "  Would you like to run the following command?",
      "  $ cat ~/.ssh/SECRET_TOKEN_42",
      "› 1. Yes, proceed (y)",
      "  2. No, and tell Codex what to do differently (esc)",
    ].join("\n")), { blockedAt: 1000 });
    const ask = codexScreenAsk("t1", prompt, { repo: "app", at: now / 1000 });
    assert.ok(ask);
    const writeSnap = (doc) => fs.writeFileSync(path.join(homeDir, GLANCE_FILE), JSON.stringify(doc), { mode: 0o600 });
    try {
      writeSnap(buildGlanceSnapshot({ now, screenAsks: [ask], entries: [{ id: "in-t1", turn: "me", title: "app", reason: prompt.question }] }));
      const got = await req(port, "/api/glance", { headers: auth });
      assert.equal(got.status, 200);
      assert.doesNotMatch(got.text, /SECRET_TOKEN_42|screen-ask|screen-answer/);
      const sse = await openSse(port, srv.token);
      try {
        const [first] = await sse.waitFor((evs) => evs.length > 0);
        assert.doesNotMatch(JSON.stringify(first), /SECRET_TOKEN_42|screen-ask|screen-answer/);
      } finally {
        sse.close();
      }

      const ansDir = path.join(homeDir, GLANCE_SCREEN_ANS_DIR);
      const refused = await post({ type: "screen-answer", askId: ask.id, choice: "allow" });
      assert.equal(refused.status, 403);
      assert.match(refused.json?.error ?? "", new RegExp(`${CODEX_APPROVALS_SETTING} = true`));
      // A snapshot that lists the ask but never said approvals are on is refused the same way.
      const listed = buildGlanceSnapshot({ now, codexApprovals: true, screenAsks: [ask] });
      delete listed.codexApprovals;
      writeSnap(listed);
      assert.equal((await post({ type: "screen-answer", askId: ask.id, choice: "deny" })).status, 403);
      assert.equal(fs.existsSync(ansDir), false, "no answer file is ever written");
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("a missing or stale snapshot serves no Claude or Codex ask and refuses both answers", async () => {
  const homeDir = mkHome();
  try {
    let now = 1_750_000_000_000;
    const srv = createGlanceServer({ homeDir, port: 0, clock: () => now, pollMs: 0, pingMs: 0, isPidAlive: () => true });
    const { port } = await srv.listen();
    const auth = { Authorization: `Bearer ${srv.token}` };
    const post = (body) => req(port, "/api/action", { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const prompt = Object.assign(readPrompt([
      "  Would you like to run the following command?",
      "  $ echo CODEX_SECRET_7",
      "› 1. Yes, proceed (y)",
      "  2. No, and tell Codex what to do differently (esc)",
    ].join("\n")), { blockedAt: 1000 });
    const snapFile = path.join(homeDir, GLANCE_FILE);
    const reqDir = path.join(homeDir, ASK_REQ_DIR);
    fs.mkdirSync(reqDir, { recursive: true, mode: 0o700 });
    const publish = () => {
      const hook = { id: "t2.1750000000.12345", terminal: "t2", provider: "claude", pid: 12345, tool: "Bash", input: { command: "echo HOOK_SECRET_8" }, at: now / 1000, expiresAt: now / 1000 + 590 };
      fs.writeFileSync(path.join(reqDir, `${hook.id}.json`), JSON.stringify(hook), { mode: 0o600 });
      const ask = codexScreenAsk("t1", prompt, { repo: "app", at: now / 1000 });
      fs.writeFileSync(snapFile, JSON.stringify(buildGlanceSnapshot({ now, codexApprovals: true, asks: [hook], screenAsks: [ask] })), { mode: 0o600 });
      return { hook, ask };
    };
    const noAsks = async () => {
      const got = await req(port, "/api/glance", { headers: auth });
      assert.equal(got.status, 200);
      assert.doesNotMatch(got.text, /CODEX_SECRET_7|HOOK_SECRET_8/);
      assert.equal(got.json.items.some((i) => i.type === "ask" || i.type === "screen-ask"), false);
      assert.equal(got.json.counts.needs, 0);
      const sse = await openSse(port, srv.token);
      try {
        const [first] = await sse.waitFor((evs) => evs.length > 0);
        assert.doesNotMatch(JSON.stringify(first), /CODEX_SECRET_7|HOOK_SECRET_8/);
      } finally {
        sse.close();
      }
    };
    const refused = async ({ hook, ask }) => {
      assert.equal((await post({ type: "screen-answer", askId: ask.id, choice: "allow" })).status, 410);
      assert.equal((await post({ type: "answer", askId: hook.id, choice: "allow" })).status, 410);
      assert.equal(fs.existsSync(path.join(homeDir, ASK_ANS_DIR, `${hook.id}.json`)), false);
      assert.equal(fs.existsSync(path.join(homeDir, GLANCE_SCREEN_ANS_DIR, `${ask.id}.json`)), false);
    };
    try {
      // Fresh: both asks are listed.
      let asks = publish();
      let got = await req(port, "/api/glance", { headers: auth });
      assert.match(got.text, /CODEX_SECRET_7/);
      assert.match(got.text, /HOOK_SECRET_8/);

      // Reviews stopped publishing: a few heartbeats later the asks go and answers are refused.
      now += GLANCE_ASK_STALE_MS + 1000;
      await noAsks();
      await refused(asks);

      // Glance turned off or the file removed: the last document keeps no ask either.
      asks = publish();
      got = await req(port, "/api/glance", { headers: auth });
      assert.match(got.text, /CODEX_SECRET_7/);
      fs.unlinkSync(snapFile);
      await noAsks();
      await refused(asks);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("a Codex ask's webhook key is keyed by a secret, so a relay cannot confirm a guessed command", () => {
  const at = 1_750_000_000_000;
  const prompt = (cmd) => Object.assign(readPrompt([
    "  Would you like to run the following command?",
    `  $ ${cmd}`,
    "› 1. Yes, proceed (y)",
    "  2. No, and tell Codex what to do differently (esc)",
  ].join("\n")), { blockedAt: 1000 });
  const doc = (cmd) => buildGlanceSnapshot({ now: at, codexApprovals: true, screenAsks: [codexScreenAsk("t1", prompt(cmd))] });
  const sentKey = (cmd, keySecret) => createAlertTracker({ keySecret }).processSnapshot(doc(cmd), at).map((p) => p.key);
  const secret = "a".repeat(64);
  const [real] = sentKey("cat ~/.ssh/id_ed25519", secret);
  assert.match(real, /^screen-ask:[0-9a-f]{24}$/);
  // What a relay could work out from a guess, with or without the terminal, never matches what it receives.
  for (const guess of ["cat ~/.ssh/id_ed25519", "cat ~/.ssh/id_rsa"]) {
    const sa = codexScreenAsk("t1", prompt(guess));
    assert.notEqual(real, `screen-ask:${sa.id}`);
    assert.notEqual(real, `screen-ask:${sa.hash}`);
    assert.ok(!real.includes(sa.hash));
  }
  assert.deepEqual(sentKey("cat ~/.ssh/id_ed25519", secret), [real], "stable for one install, so alerts dedupe");
  assert.notDeepEqual(sentKey("cat ~/.ssh/id_ed25519", "b".repeat(64)), [real]);
});

test("after a stale window (the Mac slept), an ask that comes back is not pushed to the webhook again", async () => {
  const homeDir = mkHome();
  try {
    let now = 1_750_000_000_000;
    const askAt = now / 1000;
    const srv = createGlanceServer({ homeDir, port: 0, clock: () => now, pollMs: 0, pingMs: 0 });
    const { port } = await srv.listen();
    const prompt = Object.assign(readPrompt([
      "  Would you like to run the following command?",
      "  $ npm test",
      "› 1. Yes, proceed (y)",
      "  2. No, and tell Codex what to do differently (esc)",
    ].join("\n")), { blockedAt: 1000 });
    const publish = () => fs.writeFileSync(path.join(homeDir, GLANCE_FILE), JSON.stringify(buildGlanceSnapshot({
      now,
      codexApprovals: true,
      asks: [{ id: "t2.1750000000.12345", terminal: "t2", provider: "claude", pid: 12345, tool: "Bash", input: { command: "ls" }, at: askAt, expiresAt: askAt + 590 }],
      screenAsks: [codexScreenAsk("t1", prompt, { repo: "app", at: askAt })],
    })), { mode: 0o600 });
    const tracker = createAlertTracker();
    const served = async () => (await req(port, "/api/glance", { headers: { Authorization: `Bearer ${srv.token}` } })).json;
    const sent = async () => tracker.processSnapshot(await served(), now).length;
    try {
      publish();
      const counts = [await sent()];
      now += GLANCE_ASK_STALE_MS + 1000;
      const stale = await served();
      assert.equal(stale.items.length, 0, "the stale snapshot still hides its asks");
      counts.push(tracker.processSnapshot(stale, now).length);
      publish();
      counts.push(await sent());
      assert.deepEqual(counts, [2, 0, 0]);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Glance forwarder validates webhook URLs, headers, and rate-cap bounds strictly", () => {
  assert.equal(validateWebhookUrl("https://hooks.example.com/relevo?v=1"), "https://hooks.example.com/relevo?v=1");
  assert.equal(validateWebhookUrl("http://127.0.0.1:8787/hook"), "http://127.0.0.1:8787/hook");
  assert.equal(validateWebhookUrl("http://127.0.0.1/hook"), "http://127.0.0.1/hook");

  for (const badUrl of [
    "",
    "http://localhost:8787/hook",
    "http://[::1]:8787/hook",
    "http://127.1:8787/hook",
    "http://0x7f000001/hook",
    "http://example.com/hook",
    "https://user:pass@example.com/hook",
    "https://@example.com/hook",
    "ftp://example.com/hook",
    "file:///etc/passwd",
    "https://example.com/hook\r\nX-Injected: 1",
    "https://example.com/hook\0",
    "https://example.com/has space",
  ]) {
    assert.throws(() => validateWebhookUrl(badUrl), `expected URL rejection: ${JSON.stringify(badUrl)}`);
  }

  assert.deepEqual(
    parseWebhookHeaders(["Authorization: Bearer secret-tok", "X-Priority: high", "authorization: Bearer override"]),
    { "X-Priority": "high", authorization: "Bearer override" },
  );

  for (const badHeader of [
    "NoColonHere",
    ": empty-name",
    "Bad Name: val",
    "Bad_Name: val",
    "X-Empty:   ",
    "X-Inject: val\r\nEvil: 1",
    "X-Null: val\0x",
    "Host: evil.example",
    "Content-Length: 99",
    "Transfer-Encoding: chunked",
    "Connection: keep-alive",
  ]) {
    assert.throws(() => parseWebhookHeaders([badHeader]), `expected header rejection: ${JSON.stringify(badHeader)}`);
  }

  assert.equal(clampMaxPerMinute(undefined), 10);
  assert.equal(clampMaxPerMinute(0), 1);
  assert.equal(clampMaxPerMinute(-5), 1);
  assert.equal(clampMaxPerMinute(120), 60);
  assert.equal(clampMaxPerMinute("25"), 25);
  assert.throws(() => clampMaxPerMinute("not-a-number"));
});

test("Glance forwarder end-to-end: forwards only alert:true transitions with minimal payload, deduplicates, enforces rate cap, and blocks redirects", async () => {
  const homeDir = mkHome();
  let now = 1_750_000_000_000;
  const received = [];
  let redirectHits = 0;

  const webhookServer = http.createServer((reqObj, res) => {
    const chunks = [];
    reqObj.on("data", (c) => chunks.push(c));
    reqObj.on("end", () => {
      if (reqObj.url === "/redirect") {
        res.writeHead(302, { Location: `http://127.0.0.1:${webhookServer.address().port}/after-redirect` });
        res.end();
        return;
      }
      if (reqObj.url === "/after-redirect") {
        redirectHits++;
        res.writeHead(200);
        res.end("ok");
        return;
      }
      const text = Buffer.concat(chunks).toString("utf8");
      received.push({
        method: reqObj.method,
        url: reqObj.url,
        headers: reqObj.headers,
        body: JSON.parse(text),
      });
      res.writeHead(204);
      res.end();
    });
  });

  await new Promise((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
  const webhookPort = webhookServer.address().port;
  const webhookUrl = `http://127.0.0.1:${webhookPort}/hook`;

  const glanceSrv = createGlanceServer({ homeDir, port: 0, clock: () => now, calmMs: 50, pollMs: 0, pingMs: 0 });
  const { port: glancePort } = await glanceSrv.listen();

  const writeSnap = (opts) => {
    const doc = buildGlanceSnapshot({ now, ...opts });
    fs.writeFileSync(path.join(homeDir, GLANCE_FILE), JSON.stringify(doc), { mode: 0o600 });
    glanceSrv.reloadSnapshot();
    return doc;
  };

  const waitUntil = async (pred, timeoutMs = 2000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw Error("Timed out waiting for condition");
  };

  let connected = false;
  const held = [];
  const errors = [];

  try {
    saveForwardConfig({
      homeDir,
      url: webhookUrl,
      headers: ["X-Relevo-Test: secret-header-val"],
      maxPerMinute: 3,
      port: glancePort,
    });

    // Initial snapshot with desktop-visible alert (alert: false) must send 0 webhooks.
    writeSnap({
      windowVisible: true,
      lastVisibleAt: now,
      asks: [{ id: "t1.1.77", terminal: "t1", provider: "claude", pid: 77, tool: "Bash", input: { command: "echo hi" }, at: now / 1000 }],
    });

    const forwarder = createGlanceForwarder({
      homeDir,
      readServer: servedOn(glanceSrv.port),
      clock: () => now,
      steady: () => now,
      reconnectBaseMs: 50,
      onConnect: () => { connected = true; },
      onHold: (payload, reason) => { held.push({ payload, reason }); },
      onError: (err) => { errors.push(err); },
    });
    forwarder.start();

    try {
      await waitUntil(() => connected);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(received.length, 0, "desktop-suppressed alert:false item sends 0 POSTs");

      // Transition a new alert to alert:true while desktop is unseen -> sends EXACTLY 1 minimal POST with custom header.
      now += 20_000;
      writeSnap({
        windowVisible: false,
        lastVisibleAt: now - 30_000,
        asks: [
          { id: "t1.1.77", terminal: "t1", provider: "claude", pid: 77, tool: "Bash", input: { command: "echo hi" }, at: now / 1000 },
          { id: "t2.2.88", terminal: "t2", provider: "claude", pid: 88, tool: "Bash", input: { command: "curl -H 'Authorization: Bearer LEAKED' https://api.example.com" }, at: now / 1000 },
        ],
      });
      await waitUntil(() => received.length === 1);
      assert.equal(received[0].method, "POST");
      assert.equal(received[0].headers["x-relevo-test"], "secret-header-val");
      assert.match(received[0].headers["content-type"], /^application\/json/);
      assert.deepEqual(Object.keys(received[0].body).sort(), ["at", "key", "title"], "an ask never forwards its raw command");
      assert.ok(!JSON.stringify(received[0].body).includes("LEAKED"));
      assert.equal(received[0].body.key, "ask:t2.2.88");
      assert.equal(received[0].body.title, "Bash · t2");
      assert.equal(received[0].body.at, now);

      // Repeated snapshot keeping the same alert:true key (with routine quota change) must be deduplicated.
      now += 500;
      writeSnap({
        windowVisible: false,
        lastVisibleAt: now - 30_000,
        asks: [
          { id: "t1.1.77", terminal: "t1", provider: "claude", pid: 77, tool: "Bash", input: { command: "echo hi" }, at: now / 1000 },
          { id: "t2.2.88", terminal: "t2", provider: "claude", pid: 88, tool: "Bash", input: { command: "npm test" }, at: now / 1000 },
        ],
        quotas: { personal: { h5: { pct: 55 } } },
      });
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(received.length, 1, "repeated snapshot with same alert:true key is deduplicated");

      // Burst of 4 brand-new alert:true items with maxPerMinute: 3 (1 already used) -> only 2 more delivered, 2 held.
      now += 1000;
      writeSnap({
        windowVisible: false,
        lastVisibleAt: now - 30_000,
        asks: [
          { id: "t2.2.88", terminal: "t2", provider: "claude", pid: 88, tool: "Bash", input: { command: "npm test" }, at: now / 1000 },
        ],
        entries: [
          { id: "pr-https://github.com/org/app/pull/1", turn: "me", title: "app #1", text: "Needs review", at: now / 1000 },
          { id: "pr-https://github.com/org/app/pull/2", turn: "me", title: "app #2", text: "Needs review", at: now / 1000 },
          { id: "pr-https://github.com/org/app/pull/3", turn: "me", title: "app #3", text: "Needs review", at: now / 1000 },
          { id: "pr-https://github.com/org/app/pull/4", turn: "me", title: "app #4", text: "Needs review", at: now / 1000 },
        ],
      });
      await waitUntil(() => received.length === 3 && held.length === 2);
      assert.equal(received.length, 3, "rate cap stops burst cleanly at maxPerMinute");
      assert.deepEqual(Object.keys(received[1].body).sort(), ["at", "body", "key", "title"]);
      assert.equal(forwarder.heldCount, 2);

      // Held alerts that clear are never sent. Once key clears and rate window advances, re-alerting sends again (plus machine events with alert:true).
      now += 61_000;
      writeSnap({ windowVisible: false, lastVisibleAt: now - 90_000, entries: [] });
      await new Promise((r) => setTimeout(r, 80));
      now += 1000;
      writeSnap({
        windowVisible: false,
        lastVisibleAt: now - 90_000,
        entries: [{ id: "pr-https://github.com/org/app/pull/1", turn: "me", title: "app #1", text: "Back again", at: now / 1000 }],
        rebootDropped: [{ kind: "claude", address: "s1:t1" }],
      });
      await waitUntil(() => received.length === 5);
      const latestKeys = received.slice(3).map((r) => r.body.key).sort();
      assert.deepEqual(latestKeys, ["machine:reboot:1", "pr:pr-https://github.com/org/app/pull/1"]);
      assert.equal(errors.length, 0);
    } finally {
      await forwarder.close();
    }

    // Redirects must fail closed (redirect: "error") and never follow Location.
    await assert.rejects(
      () => sendWebhookAlert({
        url: `http://127.0.0.1:${webhookPort}/redirect`,
        payload: { title: "t", body: "b", key: "k", at: now },
      }),
    );
    assert.equal(redirectHits, 0);
  } finally {
    await glanceSrv.close();
    await new Promise((resolve) => webhookServer.close(resolve));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Glance forwarder persists 0600 config, refuses symlinks, never leaks secrets in daemon argv, and enforces exact --home PID match", async () => {
  const homeDir = mkHome();
  try {
    const secretUrl = "https://hooks.example.com/services/SUPER_SECRET_PATH?token=TOPSECRET";
    const secretHeader = "Authorization: Bearer SUPER_SECRET_HEADER_TOKEN";
    const { configFile } = saveForwardConfig({
      homeDir,
      url: secretUrl,
      headers: [secretHeader],
      maxPerMinute: 12,
      port: 7795,
    });
    assert.equal(configFile, path.join(homeDir, GLANCE_FORWARD_CONFIG_FILE));
    assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(configFile)).mode & 0o777, 0o700);

    const loaded = readForwardConfig(homeDir);
    assert.equal(loaded.url, secretUrl);
    assert.deepEqual(loaded.headers, { Authorization: "Bearer SUPER_SECRET_HEADER_TOKEN" });
    assert.equal(loaded.maxPerMinute, 12);
    assert.equal(loaded.glanceUrl, "http://127.0.0.1:7795/api/glance?stream=1");

    // Daemon spawn args must NEVER contain the webhook URL or header secrets.
    const daemonArgs = buildForwardDaemonArgs({ homeDir, port: 7795 });
    const joined = daemonArgs.join(" ");
    assert.ok(!joined.includes("SUPER_SECRET"), "daemon argv never contains secret URL or header");
    assert.ok(!joined.includes("--url"));
    assert.ok(!joined.includes("--header"));
    assert.ok(daemonArgs.includes("run"));
    assert.ok(daemonArgs.includes("--home"));
    assert.ok(daemonArgs.includes(homeDir));

    // startForwardDaemon passes only safe argv to spawnFn.
    let spawnedArgs = null;
    const pidFile = path.join(homeDir, GLANCE_FORWARD_PID_FILE);
    const started = await startForwardDaemon({
      homeDir,
      port: 7795,
      spawnFn: (_bin, args) => {
        spawnedArgs = args;
        fs.writeFileSync(pidFile, JSON.stringify({ pid: 61234, port: 7795, startedAt: Date.now() }), { mode: 0o600 });
        return { pid: 61234, on() {}, unref() {} };
      },
      ps: () => "",
    });
    assert.equal(started.running, true);
    assert.equal(started.pid, 61234);
    assert.equal(started.targetOrigin, "https://hooks.example.com");
    assert.ok(!spawnedArgs.join(" ").includes("SUPER_SECRET"));

    // Exact --home boundary on forwardStatus / stopForwardDaemon (prefix collision must NOT match).
    let killed = null;
    const prefixCollision = stopForwardDaemon({
      homeDir,
      ps: () => `node /app/mods/relevo/runtime/glance-forward.mjs run --home ${homeDir}-other --port 7795`,
      kill: (pid, sig) => { killed = [pid, sig]; },
    });
    assert.equal(prefixCollision.stopped, false);
    assert.equal(prefixCollision.reason, "stale-pid");
    assert.equal(killed, null);

    fs.writeFileSync(pidFile, JSON.stringify({ pid: 61235, port: 7795 }), { mode: 0o600 });
    const psMatch = () => `node /app/mods/relevo/runtime/glance-forward.mjs run --home ${homeDir} --port 7795`;
    const st = forwardStatus({ homeDir: `${homeDir}/`, ps: psMatch });
    assert.equal(st.running, true);
    assert.equal(st.pid, 61235);
    assert.equal(st.targetOrigin, "https://hooks.example.com");
    const stopped = stopForwardDaemon({ homeDir, ps: psMatch, kill: (pid, sig) => { killed = [pid, sig]; } });
    assert.equal(stopped.stopped, true);
    assert.deepEqual(killed, [61235, "SIGTERM"]);

    // Symlinked forward.json is refused on both read and write without touching the target.
    const outside = path.join(homeDir, "outside-forward.json");
    fs.writeFileSync(outside, '{"keep":true}');
    fs.unlinkSync(configFile);
    fs.symlinkSync(outside, configFile);
    assert.throws(() => readForwardConfig(homeDir), /unsafe/i);
    assert.throws(() => saveForwardConfig({ homeDir, url: "https://hooks.example.com/x" }), /unsafe/i);
    assert.equal(fs.readFileSync(outside, "utf8"), '{"keep":true}');
    fs.unlinkSync(configFile);

    // CLI integration via relevo.mjs glance forward.
    const helpLines = [];
    assert.equal(await relevoMain(["glance", "forward", "--help"], { log: (l) => helpLines.push(l), env: { HOME: homeDir } }), 0);
    assert.ok(helpLines.some((l) => l.includes("glance forward")));

    const statusLines = [];
    assert.equal(await relevoMain(["glance", "forward", "status", "--home", homeDir], { log: (l) => statusLines.push(l), env: { HOME: homeDir } }), 1);
    assert.ok(statusLines.some((l) => l.includes("not running")));

    const errLines = [];
    assert.equal(await relevoMain(["glance", "forward", "--url", "http://example.com/hook", "--home", homeDir], { log: (l) => errLines.push(l), env: { HOME: homeDir } }), 1);
    assert.ok(errLines.some((l) => l.includes("127.0.0.1")));

    // Internal `run` mode rejects --url / --header in argv.
    const runErr = [];
    assert.equal(await relevoMain(["glance", "forward", "run", "--url", "https://hooks.example.com/a", "--home", homeDir], { log: (l) => runErr.push(l), env: { HOME: homeDir } }), 1);
    assert.ok(runErr.some((l) => l.includes("argv")));

    // Real background daemon start via --header-env -> status -> stop (no secrets in argv or ps command line).
    const startLines = [];
    assert.equal(await relevoMain([
      "glance", "forward",
      "--url", "https://hooks.example.com/services/LIVE_SECRET_PATH",
      "--header-env", "Authorization=TEST_HOOK_AUTH",
      "--max-per-minute", "15",
      "--port", "7796",
      "--home", homeDir,
    ], { log: (l) => startLines.push(l), env: { HOME: homeDir, TEST_HOOK_AUTH: "Bearer LIVE_SECRET_HDR" } }), 0);
    assert.ok(startLines.some((l) => l.includes("Glance forwarder started")));
    assert.ok(!startLines.join("\n").includes("LIVE_SECRET"), "CLI output never echoes webhook secret path or header");
    assert.equal(readForwardConfig(homeDir).headers.Authorization, "Bearer LIVE_SECRET_HDR");

    try {
      const liveStatus = forwardStatus({ homeDir });
      assert.equal(liveStatus.running, true);
      assert.equal(liveStatus.port, 7796);
      assert.equal(liveStatus.maxPerMinute, 15);
      assert.equal(liveStatus.targetOrigin, "https://hooks.example.com");

      const liveStatusLines = [];
      assert.equal(await relevoMain(["glance", "forward", "status", "--home", homeDir], { log: (l) => liveStatusLines.push(l), env: { HOME: homeDir } }), 0);
      assert.ok(liveStatusLines.some((l) => l.includes("Glance forwarder running") && l.includes("stream down: Glance is not running")));
      assert.ok(!liveStatusLines.join("\n").includes("LIVE_SECRET"));
    } finally {
      const stopLines = [];
      assert.equal(await relevoMain(["glance", "forward", "stop", "--home", homeDir], { log: (l) => stopLines.push(l), env: { HOME: homeDir } }), 0);
      assert.ok(stopLines.some((l) => l.includes("Glance forwarder stopped")));
      assert.equal(forwardStatus({ homeDir }).running, false);
    }

    // Header validation rejects Expect, non-ASCII ByteString chars, and never echoes secret in missing-colon error.
    assert.throws(() => parseWebhookHeaders(["Expect: 100-continue"]), /Forbidden/);
    assert.throws(() => parseWebhookHeaders(["Authorization: Bearer “smartquote”"]), /Invalid webhook header value/);
    assert.throws(
      () => parseWebhookHeaders(["Authorization Bearer SUPER_SECRET_SHOULD_NOT_ECHO"]),
      (err) => /Invalid webhook header format/.test(err.message) && !err.message.includes("SUPER_SECRET"),
    );

    // Non-snapshot payloads ([] or { ok: true }) never reset active alert deduplication state.
    const tracker = createAlertTracker();
    assert.equal(tracker.processSnapshot({ at: Date.now(), items: [{ key: "k1", title: "T", body: "B", alert: true }] }).length, 1);
    assert.deepEqual(tracker.processSnapshot([]), []);
    assert.deepEqual(tracker.processSnapshot({ ok: true }), []);
    assert.equal(tracker.processSnapshot({ at: Date.now(), items: [{ key: "k1", title: "T", body: "B", alert: true }] }).length, 0);

    // Split CRLF SSE frame delimiter (...\r\n\r + \n...) delivers both snapshots without merging frames.
    const sentCrlf = [];
    const sseServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      const f1 = JSON.stringify({ at: Date.now(), items: [{ key: "crlf-1", title: "One", body: "B1", alert: true }] });
      const f2 = JSON.stringify({ at: Date.now(), items: [{ key: "crlf-1", title: "One", body: "B1", alert: true }, { key: "crlf-2", title: "Two", body: "B2", alert: true }] });
      res.write(`event: glance\r\ndata: ${f1}\r\n\r`);
      setTimeout(() => { res.write(`\nevent: glance\r\ndata: ${f2}\r\n\r\n`); }, 20);
    });
    await new Promise((resolve) => sseServer.listen(0, "127.0.0.1", resolve));
    const ssePort = sseServer.address().port;
    const fwdCrlf = createGlanceForwarder({
      homeDir,
      token: "a".repeat(32),
      port: ssePort,
      readServer: servedOn(ssePort),
      config: { url: "https://hooks.example.com/crlf", headers: {}, maxPerMinute: 10, glanceUrl: `http://127.0.0.1:${ssePort}/api/glance?stream=1` },
      fetchFn: async (_url, init) => { sentCrlf.push(JSON.parse(init.body)); return { ok: true, status: 200 }; },
    });
    try {
      fwdCrlf.start();
      const deadline = Date.now() + 2000;
      while (sentCrlf.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(sentCrlf.map((p) => p.key), ["crlf-1", "crlf-2"]);
    } finally {
      await fwdCrlf.close();
      await new Promise((resolve) => sseServer.close(resolve));
    }
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

const FORWARD_SCRIPT = fileURLToPath(new URL("../../mods/relevo/runtime/glance-forward.mjs", import.meta.url));
const LOCAL_CONFIG = { url: "http://127.0.0.1:9/SECRET_PATH", headers: { Authorization: "Bearer SECRET_HDR" }, maxPerMinute: 60, glanceUrl: "http://127.0.0.1:7790/api/glance?stream=1" };
const alertDoc = (...items) => ({ at: Date.now(), items: items.map((i) => ({ kind: "needs", title: i.key, body: "B", alert: true, at: 1000, ...i })) });

async function until(pred, what, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= deadline) throw Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function freePort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

test("Glance forwarder retries failed alerts with backoff, reports the last failure without secrets, and sends held alerts later", async () => {
  const homeDir = mkHome();
  const calls = [];
  const replies = [{ ok: false, status: 500 }, Object.assign(TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })];
  const forwarder = createGlanceForwarder({
    homeDir,
    config: LOCAL_CONFIG,
    retryBaseMs: 150,
    fetchFn: async (_url, init) => {
      calls.push(JSON.parse(init.body).key);
      const reply = replies.shift() ?? { ok: true, status: 204 };
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
  try {
    forwarder.handleSnapshot(alertDoc({ key: "run:a" }));
    await until(() => forwardStatus({ homeDir }).lastFailure, "the recorded failure");
    const failed = forwardStatus({ homeDir });
    assert.equal(failed.lastFailure.reason, "HTTP 500");
    assert.equal(failed.waiting, 1);
    const stateFile = path.join(homeDir, GLANCE_FORWARD_STATE_FILE);
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(stateFile, "utf8").includes("SECRET"));

    for (let i = 0; i < 20; i++) forwarder.handleSnapshot(alertDoc({ key: "run:a" }));
    await forwarder.flush();
    assert.equal(calls.length, 1, "snapshots during the backoff do not hit the failing endpoint");

    await until(() => forwarder.sentCount === 1, "the retry");
    assert.deepEqual(calls, ["run:a", "run:a", "run:a"]);
    assert.equal(forwardStatus({ homeDir }).lastFailure, null);
    forwarder.handleSnapshot(alertDoc({ key: "run:a" }));
    await forwarder.flush();
    assert.equal(calls.length, 3, "a delivered alert is not sent again");
  } finally {
    await forwarder.close();
  }

  // An alert the endpoint always refuses is dropped for this session, and one that keeps failing never delays a new one.
  const delivered = [];
  const tried = { bad: 0, down: 0 };
  const picky = createGlanceForwarder({
    homeDir,
    config: LOCAL_CONFIG,
    retryBaseMs: 60_000,
    fetchFn: async (_url, init) => {
      const { key } = JSON.parse(init.body);
      if (key === "run:bad") { tried.bad++; return { ok: false, status: 400 }; }
      if (key === "run:down") { tried.down++; return { ok: false, status: 429 }; }
      delivered.push(key);
      return { ok: true, status: 204 };
    },
  });
  try {
    picky.handleSnapshot(alertDoc({ key: "run:down" }, { key: "run:bad" }, { key: "run:b" }));
    await until(() => delivered.length === 1, "the other alert");
    picky.handleSnapshot(alertDoc({ key: "run:down" }, { key: "run:bad" }, { key: "run:b" }, { key: "run:c" }));
    await until(() => delivered.length === 2, "a new alert during the backoff");
    await picky.flush();
    assert.deepEqual(delivered, ["run:b", "run:c"]);
    assert.deepEqual(tried, { bad: 1, down: 1 });
    const status = forwardStatus({ homeDir });
    assert.deepEqual([status.waiting, status.refused, status.lastFailure.reason], [1, 1, "HTTP 400"]);
  } finally {
    await picky.close();
  }

  // An alert over the cap waits for the next window instead of being lost.
  let now = 1_000_000;
  const capped = [];
  const slow = createGlanceForwarder({
    homeDir,
    config: { ...LOCAL_CONFIG, maxPerMinute: 1 },
    steady: () => now,
    fetchFn: async (_url, init) => { capped.push(JSON.parse(init.body).key); return { ok: true, status: 204 }; },
  });
  try {
    const doc = alertDoc({ key: "run:d" }, { key: "run:e" });
    slow.handleSnapshot(doc);
    await until(() => slow.heldCount === 1, "the held alert");
    assert.deepEqual(capped, ["run:d"]);
    now += 61_000;
    slow.handleSnapshot(doc);
    await until(() => capped.length === 2, "the held alert to be sent");
    assert.deepEqual(capped, ["run:d", "run:e"]);
  } finally {
    await slow.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Glance forwarder restart skips delivered alerts but sends the ones that appeared or came back meanwhile", async () => {
  const homeDir = mkHome();
  const session = async (doc) => {
    const sent = [];
    const forwarder = createGlanceForwarder({
      homeDir,
      config: LOCAL_CONFIG,
      fetchFn: async (_url, init) => { sent.push(JSON.parse(init.body).key); return { ok: true, status: 204 }; },
    });
    const expected = forwarder.handleSnapshot(doc);
    await until(() => forwarder.sentCount === expected, "deliveries");
    await forwarder.close();
    return sent;
  };
  try {
    assert.deepEqual(await session(alertDoc({ key: "run:a" }, { key: "run:b" }, { key: "run:shown", alert: false })), ["run:a", "run:b"]);
    // run:b was dealt with and got stuck again while the forwarder was down; run:c is new.
    assert.deepEqual(
      await session(alertDoc({ key: "run:a" }, { key: "run:b", at: 2000 }, { key: "run:c" }, { key: "run:shown" })),
      ["run:b", "run:c"],
    );
    // A corrupt state repeats alerts rather than losing them.
    fs.writeFileSync(path.join(homeDir, GLANCE_FORWARD_STATE_FILE), "{", { mode: 0o600 });
    assert.deepEqual(await session(alertDoc({ key: "run:a" })), ["run:a"]);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Glance forwarder never sends an alert the desktop already showed, even after a Glance restart", () => {
  const tracker = createAlertTracker();
  const keys = (doc) => tracker.processSnapshot(doc).map((p) => p.key);
  assert.deepEqual(keys(alertDoc({ key: "run:a", alert: false })), []);
  assert.deepEqual(keys(alertDoc({ key: "run:a" })), [], "a restarted Glance forgets what it muted");
  assert.deepEqual(keys(alertDoc({ key: "run:a", kind: "working", alert: false })), []);
  assert.deepEqual(keys(alertDoc({ key: "run:a" })), ["run:a"], "work that needs you again is a new alert");
});

test("Glance forwarder keeps saved settings for flags not given, but drops headers when the origin changes", async () => {
  const homeDir = mkHome();
  const port = await freePort();
  const [hookA, hookB] = [await freePort(), await freePort()];
  const lines = [];
  const forward = (...args) => relevoMain(["glance", "forward", ...args, "--home", homeDir], { log: (l) => lines.push(l), env: { HOME: homeDir, PATH: process.env.PATH } });
  try {
    assert.equal(await forward("--url", `http://127.0.0.1:${hookA}/one`, "--header", "Authorization: Bearer SECRET_HDR", "--max-per-minute", "15", "--port", String(port)), 0);
    const first = forwardStatus({ homeDir }).pid;

    assert.equal(await forward("--url", `http://127.0.0.1:${hookA}/two`), 0, lines.join("\n"));
    const moved = readForwardConfig(homeDir);
    assert.equal(moved.url, `http://127.0.0.1:${hookA}/two`);
    assert.deepEqual(moved.headers, { Authorization: "Bearer SECRET_HDR" });
    assert.equal(moved.maxPerMinute, 15);
    assert.equal(new URL(moved.glanceUrl).port, String(port));
    const second = forwardStatus({ homeDir });
    assert.equal(second.running, true);
    assert.notEqual(second.pid, first, "a config change restarts the daemon");
    assert.ok(!lines.some((l) => l.includes("origin changed")));

    assert.equal(await forward("--url", `http://127.0.0.1:${hookB}/one`), 0, lines.join("\n"));
    const other = readForwardConfig(homeDir);
    assert.deepEqual(other.headers, {}, "a saved credential never reaches a new origin");
    assert.equal(other.maxPerMinute, 15);
    assert.equal(new URL(other.glanceUrl).port, String(port));
    assert.ok(lines.some((l) => l.includes("origin changed") && l.includes("--header")));
    assert.ok(!lines.join("\n").includes("SECRET_HDR"));
  } finally {
    await forward("stop");
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Only one Glance forwarder runs per home, in the background or the foreground", async () => {
  const homeDir = mkHome();
  const children = [];
  const spawnFn = (...args) => { const child = spawn(...args); children.push(child); return child; };
  const running = () => children.filter((c) => c.exitCode === null && c.signalCode === null);
  const cli = (...args) => relevoMain(["glance", "forward", ...args, "--home", homeDir], { log: () => {}, env: { HOME: homeDir, PATH: process.env.PATH } });
  try {
    saveForwardConfig({ homeDir, url: `http://127.0.0.1:${await freePort()}/hook`, port: await freePort() });
    const starts = await Promise.all([startForwardDaemon({ homeDir, spawnFn }), startForwardDaemon({ homeDir, spawnFn })]);
    await until(() => running().length === 1, "the losing start to exit");
    assert.deepEqual(starts.map((s) => s.pid), [running()[0].pid, running()[0].pid]);
    assert.equal(await cli("stop"), 0);
    await until(() => running().length === 0, "the daemon to stop");

    let output = "";
    const foreground = spawnFn(process.execPath, [FORWARD_SCRIPT, "start", "--foreground", "--home", homeDir], { stdio: ["ignore", "pipe", "ignore"] });
    foreground.stdout.on("data", (chunk) => { output += chunk; });
    await until(() => output.includes("in foreground"), "the foreground forwarder");
    await assert.rejects(startForwardDaemon({ homeDir, spawnFn }), new RegExp(`already running \\(pid ${foreground.pid}\\)`));
    assert.equal(await cli("run"), 1, "the daemon entrypoint takes the same lock");
    foreground.kill("SIGTERM");
    await until(() => running().length === 0, "the foreground forwarder to stop");
    assert.equal((await startForwardDaemon({ homeDir, spawnFn })).running, true);
  } finally {
    for (const child of running()) child.kill("SIGTERM");
    await until(() => running().length === 0, "cleanup");
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Glance forwarder daemon gets a minimal environment and matches its own --home exactly", async () => {
  const homeDir = mkHome();
  const pidFile = path.join(homeDir, GLANCE_FORWARD_PID_FILE);
  const record = () => fs.writeFileSync(pidFile, JSON.stringify({ pid: 61234, port: 7795 }), { mode: 0o600 });
  try {
    saveForwardConfig({ homeDir, url: "http://127.0.0.1:9/hook", port: 7795 });
    let daemonEnv = null;
    await startForwardDaemon({
      homeDir,
      env: { PATH: "/usr/bin:/bin", HOOK_AUTH: "Bearer SECRET_HDR", NODE_EXTRA_CA_CERTS: "/etc/ca.pem" },
      spawnFn: (_bin, _args, opts) => { daemonEnv = opts.env; record(); return { pid: 61234, on() {}, unref() {} }; },
    });
    assert.deepEqual(daemonEnv, { PATH: "/usr/bin:/bin", NODE_EXTRA_CA_CERTS: "/etc/ca.pem", HOME: homeDir });

    const killed = [];
    const ps = () => `node ${buildForwardDaemonArgs({ homeDir: `${homeDir} b`, port: 7795 }).join(" ")}`;
    assert.equal(forwardStatus({ homeDir, ps }).running, false);
    assert.equal(stopForwardDaemon({ homeDir, ps, kill: (pid) => killed.push(pid) }).reason, "stale-pid");
    assert.deepEqual(killed, []);

    const help = [];
    await relevoMain(["--help"], { log: (l) => help.push(l), env: { HOME: homeDir } });
    assert.match(help.join("\n"), /glance <start\|stop\|status> \[--port <n>\] \[--tailscale --tailscale-user <login>\]/);
    assert.match(help.join("\n"), /glance forward/);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Glance forwarder sends only text it knows is safe: no screen, command, path or prompt in any title or body", () => {
  const leak = "curl -H 'Authorization: Bearer LEAKED'";
  const at = 1_750_000_000_000;
  const doc = buildGlanceSnapshot({
    now: at,
    asks: [{ id: "t1.1.77", terminal: "t1", provider: "claude", pid: 77, tool: "Bash", input: { command: leak }, at: at / 1000 }],
    entries: [
      { id: "in-s1:t2", turn: "me", title: leak, reason: leak },
      { id: "in-s1:t3", turn: "me", text: leak },
      { id: "secret-t4-TOKEN", turn: "me", title: "Secret: TOKEN", reason: leak },
      { id: "dk-5", turn: "ready", text: leak },
      { id: "pr-https://github.com/org/app/pull/1", turn: "me", title: "app #1", text: "org/app 1 Fix login octocat" },
    ],
    runs: [
      { id: "r1", turn: "stuck", title: leak, stoppedWhy: leak },
      { id: "r2", turn: "ready", title: leak, statusLine: leak },
    ],
    rebootDropped: [{ kind: "claude", address: "s1:t1" }],
  });
  assert.ok(JSON.stringify(doc).includes("LEAKED"), "the local feed carries the text the webhook must not");
  doc.items.push({ key: "future:1", type: "future", kind: "needs", title: leak, body: leak, alert: true });
  const sent = createAlertTracker().processSnapshot(doc, at);
  const text = Object.fromEntries(sent.map(({ key, title, body }) => [key, body === undefined ? [title] : [title, body]]));
  assert.deepEqual(text, {
    "ask:t1.1.77": ["Bash · t1"],
    "local:in-s1:t2": ["Agent s1:t2 needs you"],
    "local:in-s1:t3": ["Agent s1:t3 needs you"],
    "secret:secret-t4-TOKEN": ["Secret request needs you"],
    "entry:dk-5": ["Relevo is ready"],
    "pr:pr-https://github.com/org/app/pull/1": ["app #1", "org/app 1 Fix login octocat"],
    "run:r1": ["Run needs you"],
    "run:r2": ["Run is ready"],
    "future:1": ["Relevo needs you"],
    "machine:reboot:1": ["1 agent stopped by reboot", "claude"],
  });
});

test("Glance forwarder treats a dropped stream, a stale snapshot and an expired ask as unknown, not as active", () => {
  const now = Date.now();
  const keys = (sent) => sent.map((p) => p.key);
  const tracker = createAlertTracker({ handled: { "run:kept": 1000 } });
  const old = { ...alertDoc({ key: "run:a" }), at: now - 2 * 3_600_000 };
  assert.deepEqual(tracker.processSnapshot(old, now), [], "a closed Herdr leaves its last snapshot behind");
  assert.deepEqual(tracker.handledKeys(), { "run:kept": 1000 }, "a skipped snapshot keeps what was already sent");

  const ask = { key: "ask:1", type: "ask", expiresAt: now + 1000 };
  assert.deepEqual(keys(tracker.processSnapshot(alertDoc({ ...ask, expiresAt: now - 1 }, { key: "run:a" }), now)), ["run:a"]);
  assert.deepEqual(keys(tracker.processSnapshot(alertDoc(ask), now)), ["ask:1"]);
  assert.equal(tracker.next(now).payload.key, "ask:1");
  assert.equal(tracker.next(now + 1000), null, "an ask that expires while waiting is not retried");

  tracker.processSnapshot(alertDoc({ key: "run:a" }, { key: "run:b" }, { key: "machine:reboot:1", kind: "machine", at: undefined }), now);
  while (tracker.next(now)) tracker.next(now).handled = true;
  assert.deepEqual(keys(tracker.processSnapshot(alertDoc({ key: "run:a", at: 2000 }), now)), [], "an update seen live is not a new alert");
  tracker.processSnapshot(alertDoc({ key: "run:a", at: 2000 }, { key: "run:b" }, { key: "machine:reboot:1", kind: "machine", at: undefined }), now);
  while (tracker.next(now)) tracker.next(now).handled = true;
  tracker.interrupt();
  const back = alertDoc({ key: "run:a", at: 3000 }, { key: "run:b" }, { key: "machine:reboot:1", kind: "machine", at: undefined });
  assert.deepEqual(keys(tracker.processSnapshot(back, now)), ["run:a"], "only the one that moved during the outage");
  tracker.interrupt();
  assert.equal(tracker.next(now), null, "nothing is retried until Glance is back");
  tracker.processSnapshot(back, now);
  assert.equal(tracker.next(now).payload.key, "run:a");
});

test("Glance forwarder pauses retries while Glance is down", async () => {
  const homeDir = mkHome();
  const token = "a".repeat(32);
  const doc = alertDoc({ key: "run:a" });
  const streams = new Set();
  const server = http.createServer((_req, res) => {
    streams.add(res);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`event: glance\ndata: ${JSON.stringify(doc)}\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let calls = 0;
  const forwarder = createGlanceForwarder({
    homeDir, token, config: LOCAL_CONFIG, port: server.address().port, readServer: servedOn(server.address().port), retryBaseMs: 100, retryMaxMs: 100, reconnectBaseMs: 600,
    fetchFn: async () => { calls++; return { ok: false, status: 503 }; },
  });
  try {
    forwarder.start();
    await until(() => calls === 1, "the first attempt");
    for (const res of streams) res.destroy();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(calls, 1);
    await until(() => calls === 2, "the retry once Glance is back");
  } finally {
    await forwarder.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Glance forwarder sends its token only to this home's Glance server, and status says why the stream is down", async () => {
  const homeDir = mkHome();
  const pidFile = path.join(homeDir, GLANCE_PID_FILE);
  const seen = [];
  const other = http.createServer((req, res) => { seen.push(req.headers.authorization); res.writeHead(403).end(); });
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
  const taken = other.address().port;
  const errors = [];
  let connected = false;
  ensureGlanceToken(homeDir);
  saveForwardConfig({ homeDir, url: "http://127.0.0.1:9/hook", port: taken });
  const session = async (port, done) => {
    const forwarder = createGlanceForwarder({ homeDir, port, reconnectBaseMs: 20, reconnectMaxMs: 20, onError: (err) => errors.push(err.message), onConnect: () => { connected = true; } });
    forwarder.start();
    try { await until(done, "the forwarder"); } finally { await forwarder.close(); }
  };
  const refused = async (reason) => {
    errors.length = 0;
    await session(taken, () => errors.length >= 3);
    assert.deepEqual(seen, [], "nothing reached the other process");
    assert.match(errors[0], reason);
  };
  try {
    await refused(/Glance is not running/);
    // A record whose pid now belongs to something else.
    fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, port: taken }), { mode: 0o600 });
    await refused(/no start time yet/);
    fs.writeFileSync(pidFile, JSON.stringify({ pid: process.pid, started: "Mon Jan 1 00:00:00 2024", port: taken }), { mode: 0o600 });
    await refused(new RegExp(`recorded pid ${process.pid} is gone or is another process`));
    fs.unlinkSync(pidFile);

    const port = await freePort();
    await startGlanceDaemon({ homeDir, port });
    await refused(new RegExp(`Glance runs on port ${port}, not ${taken}`));
    await session(port, () => connected);

    // A crash left a record for the other port, and its pid came back with the same command line.
    const record = JSON.parse(fs.readFileSync(pidFile, "utf8")), write = (fields) => fs.writeFileSync(pidFile, JSON.stringify({ ...record, port: taken, ...fields }), { mode: 0o600 });
    assert.match(record.started, / \d{4}$/);
    write({ started: "Mon Jan 1 00:00:00 2024" });
    await refused(new RegExp(`recorded pid ${record.pid} is gone or is another process`));
    for (const started of ["soon", 5, undefined]) { write({ started }); await refused(started === undefined ? /no start time yet/ : /is another process/); }
    const moved = (ms) => new Date(Date.parse(`${record.started} UTC`) + ms).toUTCString().replace(/^(\w+), (\d+) (\w+) (\d+) (\S+).*/, "$1 $3 $2 $5 $4");
    write({ started: moved(5000) });
    await refused(/is another process/);
    // Correcting the clock moves the start time that Linux reports.
    connected = false;
    write({ port, started: moved(1000) });
    await session(port, () => connected);
    write({});
    fs.chmodSync(pidFile, 0o000);
    try { if (process.getuid() !== 0) await refused(/record can't be read \(EACCES\)/); } finally { fs.chmodSync(pidFile, 0o600); }
    const { PATH } = process.env;
    process.env.PATH = homeDir;
    try { 
      await refused(/cannot tell whether pid \d+ .*`ps` failed/);
      assert.throws(() => stopGlanceDaemon({ homeDir }), /Cannot tell whether pid/);
      assert.equal(glanceStatus({ homeDir }).running, null);
      assert.ok(fs.existsSync(pidFile), "the record of a live server stays");
    } finally { process.env.PATH = PATH; }
    fs.writeFileSync(pidFile, JSON.stringify(record), { mode: 0o600 });

    const ps = () => `node ${buildForwardDaemonArgs({ homeDir, port: taken }).join(" ")}`;
    fs.writeFileSync(path.join(homeDir, GLANCE_FORWARD_PID_FILE), JSON.stringify({ pid: 61234, port }), { mode: 0o600 });
    assert.equal(forwardStatus({ homeDir, ps }).streamProblem, null);

    assert.equal(stopGlanceDaemon({ homeDir }).stopped, true);
    assert.equal(forwardStatus({ homeDir, ps }).streamProblem, "Glance is not running");
  } finally {
    stopGlanceDaemon({ homeDir });
    other.closeAllConnections();
    await new Promise((resolve) => other.close(resolve));
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Glance forwarder connects to this home's server however it was started, and once a failed `ps` works again", async () => {
  const homeDir = mkHome(), link = `${homeDir}-link`, bin = path.join(homeDir, "bin"), pidFile = path.join(homeDir, GLANCE_PID_FILE);
  const server = fileURLToPath(new URL("../../mods/relevo/runtime/glance-server.mjs", import.meta.url)), relevo = fileURLToPath(new URL("../relevo.mjs", import.meta.url));
  fs.symlinkSync(homeDir, link);
  fs.mkdirSync(bin);
  ensureGlanceToken(homeDir);
  const connects = async (args, { home = homeDir, PATH = process.env.PATH, before = () => {} } = {}) => {
    const port = await freePort();
    const child = spawn(process.execPath, [...args, "--port", String(port)], { stdio: "ignore", env: { PATH, HOME: homeDir } });
    const gone = new Promise((resolve) => child.on("exit", resolve));
    let connected = false;
    const errors = [];
    const forwarder = createGlanceForwarder({ homeDir: home, config: LOCAL_CONFIG, port, reconnectBaseMs: 50, reconnectMaxMs: 50, onConnect: () => { connected = true; }, onError: (err) => errors.push(err.message) });
    try {
      await until(() => fs.existsSync(pidFile), "the record");
      forwarder.start();
      await before(errors, () => connected);
      // On a busy machine one `ps` can time out, and the server then asks again seconds later.
      await until(() => connected, `${args.join(" ")}: ${errors.at(-1)}`, 30_000);
    } finally {
      await forwarder.close();
      child.kill("SIGTERM");
      await gone;
    }
  };
  try {
    await connects([server, "serve"]);
    await connects([relevo, "glance", "serve", "--home", homeDir]);
    await connects([server, "serve", "--home", homeDir], { home: link });
    await connects([server, "serve", "--home", homeDir], { PATH: bin, before: async (errors, connected) => {
      await until(() => errors.length, "the refusal");
      assert.equal(connected(), false);
      assert.match(errors[0], /no start time yet/);
      fs.symlinkSync("/bin/ps", path.join(bin, "ps"));
    } });
  } finally {
    fs.rmSync(link);
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("a Glance server completes its record when `ps` fails only the first time", async () => {
  const homeDir = mkHome(), bin = path.join(homeDir, "bin"), asked = path.join(homeDir, "asked"), port = await freePort();
  const server = fileURLToPath(new URL("../../mods/relevo/runtime/glance-server.mjs", import.meta.url));
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\nif [ -e '${asked}' ]; then exec /bin/ps "$@"; fi\n: > '${asked}'\necho failed >&2\nexit 1\n`, { mode: 0o755 });
  ensureGlanceToken(homeDir);
  const child = spawn(process.execPath, [server, "serve", "--home", homeDir, "--port", String(port)], { stdio: "ignore", env: { PATH: bin, HOME: homeDir } });
  const gone = new Promise((resolve) => child.on("exit", resolve));
  const record = () => { try { return JSON.parse(fs.readFileSync(path.join(homeDir, GLANCE_PID_FILE), "utf8")); } catch { return null; } };
  try {
    await until(() => record()?.started, "the start time", 15_000);
    assert.equal(record().pid, child.pid);
    assert.match(record().started, / \d{4}$/);
  } finally {
    child.kill("SIGTERM");
    await gone;
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("only a Glance server writes its record, also when it is ready late", async () => {
  const homeDir = mkHome(), port = await freePort(), slow = path.join(homeDir, "slow-node");
  fs.writeFileSync(slow, `#!/bin/sh\nsleep 3.5\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  try {
    const started = await startGlanceDaemon({ homeDir, port, nodePath: slow });
    const record = () => JSON.parse(fs.readFileSync(path.join(homeDir, GLANCE_PID_FILE), "utf8"));
    assert.equal(record().pid, started.pid);
    assert.match(String(record().started), / \d{4}$/);
  } finally {
    stopGlanceDaemon({ homeDir });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test("Glance forwarder keeps the cap when the clock is set back, the first time of an undated alert, and one alert per run", async () => {
  const homeDir = mkHome();
  let wall = Date.now();
  let steady = 0;
  const sent = [];
  const forwarder = createGlanceForwarder({
    homeDir,
    config: { ...LOCAL_CONFIG, maxPerMinute: 1 },
    clock: () => wall,
    steady: () => steady,
    fetchFn: async (_url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 204 }; },
  });
  try {
    const doc = (at) => ({ ...alertDoc({ key: "run:a" }, { key: "entry:result-a" }, { key: "entry:result-b" }, { key: "secret:x", at: undefined }), at });
    const first = wall;
    assert.equal(forwarder.handleSnapshot(doc(first)), 3, "a run and its result are one alert");
    await until(() => forwarder.heldCount === 2, "the held alerts");
    wall -= 3_600_000;
    for (let i = 0; i < 2; i++) {
      steady += 61_000;
      forwarder.handleSnapshot(doc(first + steady));
      await until(() => sent.length === i + 2, "the next window");
    }
    assert.deepEqual(sent.map((p) => p.key), ["run:a", "entry:result-b", "secret:x"]);
    assert.equal(sent[2].at, first);
  } finally {
    await forwarder.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
  const limiter = createRateLimiter({ maxPerMinute: 1, clock: () => steady });
  limiter.tryAcquire();
  steady -= 30 * 86_400_000;
  assert.equal(limiter.msUntilFree(), 60_000, "never longer than setTimeout can hold");
});

test("Glance forwarder never forgets a daemon it cannot identify, and recovers from a broken lock", async () => {
  const homeDir = mkHome();
  const pidFile = path.join(homeDir, GLANCE_FORWARD_PID_FILE);
  const children = [];
  const spawnFn = (...args) => { const child = spawn(...args); children.push(child); return child; };
  const running = () => children.filter((c) => c.exitCode === null && c.signalCode === null);
  const cli = async (...args) => {
    const lines = [];
    const code = await relevoMain(["glance", "forward", ...args, "--home", homeDir], { log: (l) => lines.push(l), env: { HOME: homeDir } });
    return [code, lines.join("\n")];
  };
  try {
    saveForwardConfig({ homeDir, url: `http://127.0.0.1:${await freePort()}/hook`, port: await freePort() });
    const lock = path.join(path.dirname(pidFile), "forward.lock"), owner = path.join(lock, "owner.json");
    fs.mkdirSync(lock, { mode: 0o700 });
    fs.writeFileSync(owner, "", { mode: 0o600 });
    const [busy, why] = await cli("run");
    assert.equal(busy, 1);
    assert.match(why, /already running/, "another start may still be writing its owner");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(owner, old, old);
    const { pid } = await startForwardDaemon({ homeDir, spawnFn });

    const killed = [];
    const ps = () => undefined;
    assert.throws(() => stopForwardDaemon({ homeDir, ps, kill: (p) => killed.push(p) }), /Cannot tell/);
    assert.equal(forwardStatus({ homeDir, ps }).running, null);
    await assert.rejects(startForwardDaemon({ homeDir, ps, spawnFn }), /Cannot tell/);
    const { PATH } = process.env;
    process.env.PATH = "/nonexistent";
    try {
      for (const command of ["stop", "status"]) {
        const [code, text] = await cli(command);
        assert.equal(code, 1);
        assert.match(text, /Cannot tell/);
      }
    } finally {
      process.env.PATH = PATH;
    }
    assert.deepEqual(killed, []);
    assert.equal(JSON.parse(fs.readFileSync(pidFile, "utf8")).pid, pid);
    assert.equal((await cli("stop"))[0], 0);
    await until(() => running().length === 0, "the daemon to stop");
  } finally {
    for (const child of running()) child.kill("SIGTERM");
    await until(() => running().length === 0, "cleanup");
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
