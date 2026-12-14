import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout, clearTimeout } from "node:timers";
import { URL, fileURLToPath } from "node:url";
import { ASK_ANS_DIR, ASK_REQ_DIR } from "../../mods/relevo/lib/asks.js";
import {
  GLANCE_FILE,
  GLANCE_FORWARD_CONFIG_FILE,
  GLANCE_FORWARD_PID_FILE,
  GLANCE_PID_FILE,
  GLANCE_TOKEN_FILE,
  buildGlanceSnapshot,
} from "../../mods/relevo/lib/glance.js";
import { createGlanceServer, ensureGlanceToken, glanceStatus, stopGlanceDaemon } from "../../mods/relevo/runtime/glance-server.mjs";
import {
  buildForwardDaemonArgs,
  clampMaxPerMinute,
  createAlertTracker,
  createGlanceForwarder,
  forwardStatus,
  parseWebhookHeaders,
  readForwardConfig,
  saveForwardConfig,
  sendWebhookAlert,
  startForwardDaemon,
  stopForwardDaemon,
  validateWebhookUrl,
} from "../../mods/relevo/runtime/glance-forward.mjs";
import { main as relevoMain } from "../relevo.mjs";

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
  const dropped = [];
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
      clock: () => now,
      reconnectBaseMs: 50,
      onConnect: () => { connected = true; },
      onDrop: (payload, reason) => { dropped.push({ payload, reason }); },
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
          { id: "t2.2.88", terminal: "t2", provider: "claude", pid: 88, tool: "Bash", input: { command: "npm test" }, at: now / 1000 },
        ],
      });
      await waitUntil(() => received.length === 1);
      assert.equal(received[0].method, "POST");
      assert.equal(received[0].headers["x-relevo-test"], "secret-header-val");
      assert.match(received[0].headers["content-type"], /^application\/json/);
      assert.deepEqual(Object.keys(received[0].body).sort(), ["at", "body", "key", "title"]);
      assert.equal(received[0].body.key, "ask:t2.2.88");
      assert.equal(received[0].body.title, "Bash · t2");
      assert.equal(received[0].body.body, "npm test");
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

      // Burst of 4 brand-new alert:true items with maxPerMinute: 3 (1 already used) -> only 2 more delivered, 2 dropped.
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
      await waitUntil(() => received.length === 3 && dropped.length === 2);
      assert.equal(received.length, 3, "rate cap stops burst cleanly at maxPerMinute");
      assert.equal(dropped.length, 2);
      assert.equal(forwarder.droppedCount, 2);

      // Once key clears and rate window advances, re-alerting sends again (plus machine events with alert:true).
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
      assert.ok(liveStatusLines.some((l) => l.includes("Glance forwarder running")));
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
    assert.equal(tracker.processSnapshot({ at: 1000, items: [{ key: "k1", title: "T", body: "B", alert: true }] }).length, 1);
    assert.deepEqual(tracker.processSnapshot([]), []);
    assert.deepEqual(tracker.processSnapshot({ ok: true }), []);
    assert.equal(tracker.processSnapshot({ at: 2000, items: [{ key: "k1", title: "T", body: "B", alert: true }] }).length, 0);

    // Split CRLF SSE frame delimiter (...\r\n\r + \n...) delivers both snapshots without merging frames.
    const sentCrlf = [];
    const sseServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
      const f1 = JSON.stringify({ at: 1000, items: [{ key: "crlf-1", title: "One", body: "B1", alert: true }] });
      const f2 = JSON.stringify({ at: 2000, items: [{ key: "crlf-1", title: "One", body: "B1", alert: true }, { key: "crlf-2", title: "Two", body: "B2", alert: true }] });
      res.write(`event: glance\r\ndata: ${f1}\r\n\r`);
      setTimeout(() => { res.write(`\nevent: glance\r\ndata: ${f2}\r\n\r\n`); }, 20);
    });
    await new Promise((resolve) => sseServer.listen(0, "127.0.0.1", resolve));
    const ssePort = sseServer.address().port;
    const fwdCrlf = createGlanceForwarder({
      homeDir,
      token: "a".repeat(32),
      port: ssePort,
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
